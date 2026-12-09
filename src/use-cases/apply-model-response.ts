import {
	type ArchivedItem,
	committedSinceLastResponse,
	type ItemView,
	isCarried,
	itemViews,
} from "../domain/archived-output.js";
import {
	attributeRefreshes,
	liveness,
	modelKey,
	readAlive,
	recallBlockMoved,
	shaping,
	sigmaFor,
	warmingPhase,
} from "../domain/cache-liveness.js";
import { contextMiss } from "../domain/context-figure.js";
import {
	addSigma,
	addStubSaving,
	applyResponse,
	replaceItemSize,
	replacePreviousRequest,
} from "../domain/conversation-state.js";
import { turnHeldBack } from "../domain/held-back.js";
import { gatePasses, measuredSize, measuredWrite } from "../domain/measurement-gate.js";
import { catR, catS, scaleOf, xTerm, yTerm, zTerm } from "../domain/money-terms.js";
import type { PathEntry } from "../domain/path-entry.js";
import type { PreviousRequest } from "../domain/request-facts.js";
import { carriesUsage, isValidResponse, prompt, refusedUsageField, type Usage } from "../domain/usage.js";
import type { AppliedPlacement } from "./payload-cache.js";
import type { CacheWarming, ConversationStateHolder, FailureNotifier, Pricing, SessionReader } from "./ports.js";

/** The facts one applied response hands over: its entry id, the store snapshot and the placement. */
export interface ResponseIntake {
	entryId: string;
	items: readonly ArchivedItem[];
	eligibleIds: ReadonlySet<string>;
	placement: AppliedPlacement | null;
}

export interface ApplyModelResponseDeps {
	conversation: ConversationStateHolder;
	sessionReader: SessionReader;
	cacheWarming: CacheWarming;
	pricing: Pricing;
	invalidFact: FailureNotifier;
	unresolvedModel: FailureNotifier;
}

type AssistantEntry = Extract<PathEntry, { kind: "assistant" }>;

/** The assistant entry the intake names, or `undefined` when the path does not carry it. */
function assistantOn(path: readonly PathEntry[], entryId: string): AssistantEntry | undefined {
	const found = path.find((entry) => entry.id === entryId);
	return found?.kind === "assistant" ? found : undefined;
}

/** The entries strictly between the previous request's response and *x*, in path order. */
function between(path: readonly PathEntry[], previous: PreviousRequest | undefined, x: AssistantEntry): PathEntry[] {
	const start = previous === undefined ? 0 : path.findIndex((entry) => entry.id === previous.entryId) + 1;
	const end = path.findIndex((entry) => entry.id === x.id);
	if (end === -1) return [];
	return path.slice(Math.max(start, 0), end);
}

/** The single persisted tool result between the two responses, whose id names the item to measure. */
function measuredEntryId(between: readonly PathEntry[]): string | undefined {
	const results = between.filter((entry) => entry.kind === "toolResult" && !entry.omitted);
	return results.length === 1 ? results[0]?.id : undefined;
}

/**
 * Apply one response to the conversation's state, in design §2.2's order. The response's usage, its
 * provider and model, and its timestamp come from the persisted `assistant` entry the intake names, so
 * a response whose entry is not on the path is applied to nothing, as one carrying no usage is. The
 * pending item's size is replaced here and nowhere else.
 */
export function applyModelResponse(intake: ResponseIntake, deps: ApplyModelResponseDeps): void {
	const path = deps.sessionReader.path();
	const x = assistantOn(path, intake.entryId);
	if (x === undefined) return;
	const refused = refusedUsageField(x.usage);
	if (refused !== undefined) {
		deps.invalidFact.notifyOnce(`taiknr refused a response's usage. source=turn_end field=${refused}`);
		return;
	}
	// Step (a): a response carrying no usage is applied to nothing, and the previous-request group stands.
	if (!carriesUsage(x.usage)) return;

	// The model pi priced *x* with depends on nothing in the state, so it is read before the one update
	// and the once-per-session notice stays outside the updater, which is a pure transition.
	const lookup = deps.pricing.find("chat", x.provider, x.model);
	const resolved = lookup.kind === "resolved" ? lookup : undefined;
	if (resolved === undefined) {
		deps.unresolvedModel.notifyOnce(`taiknr could not price a response. provider=${x.provider} model=${x.model}`);
	}
	const price = (usage: Usage): number => (resolved === undefined ? 0 : deps.pricing.price(usage, resolved.model));

	deps.conversation.update((state) => {
		const previous = state.previousRequest;
		const stretch = between(path, previous, x);
		const views: ItemView[] = itemViews(intake.items, intake.eligibleIds, state.marks);
		const heldBack = turnHeldBack(views, state.requestRecalledIds);
		const previousHeldBack = previous?.heldBack ?? 0;
		const key = modelKey(x.provider, x.model);
		const sigma = state.sigma.get(key);
		const carriedAny = views.some(isCarried);
		// Only a user message moves the recall block: recall attaches it to the latest user message, and a
		// custom message opens no round (design §4.4, §4.5). Worked out once, before either reader.
		const userMessageBetween = stretch.some((entry) => entry.kind === "user");
		// The ordinal is this response's to read before the bump, and each view is asked through the
		// closure: `views.some(committedSinceLastResponse)` would hand the item's index over as the turn.
		const committedSince = views.some((view) => committedSinceLastResponse(view, state.turnOrdinal));
		const shapingNow = shaping({
			committedSince,
			xRecalledIds: state.requestRecalledIds,
			pRecalledIds: previous?.recalledIds ?? [],
			userMessageBetween,
		});

		// The measurement gate's size and write, against the previous-request group as it stood.
		const gateInput = {
			r1: previous,
			r2: {
				usage: x.usage,
				provider: x.provider,
				model: x.model,
				stopReason: x.stopReason,
				recalledIds: state.requestRecalledIds,
			},
			between: stretch,
		};
		const measuredId = measuredEntryId(stretch);
		const pending = measuredId === undefined ? undefined : state.pendingItems.find((item) => item.id === measuredId);
		const size = gatePasses(gateInput) ? measuredSize(gateInput) : undefined;
		// A model with no price cannot price the write, and design §5 records no w_i for it: 0 would be
		// a measured write worth nothing for the item's whole life, and by Joel's ruling it is never redone.
		const write =
			size === undefined || resolved === undefined
				? undefined
				: measuredWrite({ ...gateInput, price, scale: scaleOf(x.usage, price) });

		// The warming answers, at the model that served *x*, and the decision at the phase the entries give.
		// An unresolved model has no lifetime and no replay, so nothing can be credited for it, but the
		// answers are still worked out so the category questions read the same rule as a priced request.
		const mode = deps.cacheWarming.mode();
		const ttlMs = resolved === undefined ? undefined : deps.cacheWarming.ttlMs(resolved.model);
		const decision =
			resolved === undefined
				? { action: "stop" as const, warmCost: 0 }
				: deps.cacheWarming.decide(
						resolved.model,
						prompt(previous?.usage ?? x.usage) + previousHeldBack,
						warmingPhase(stretch),
					);
		const answers = liveness({
			x: { usage: x.usage, provider: x.provider, model: x.model, timestampMs: x.timestampMs },
			previous,
			between: stretch,
			context: path.slice(0, path.indexOf(x)),
			sigma,
			carriedAny,
			shaping: shapingNow,
			committedSince,
			userMessageBetween,
			longestDeclaredTierMs:
				resolved === undefined ? undefined : deps.cacheWarming.longestDeclaredTierMs(resolved.model),
			warming: {
				mode,
				ttlMs,
				delayMs: ttlMs === undefined ? undefined : deps.cacheWarming.delayMs(ttlMs),
				maxIdleAgeMs: deps.cacheWarming.maxIdleAgeMs,
				maxAgeMs: deps.cacheWarming.maxAgeMs,
				// Only a request this process applied has a level pi's warmer could replay at: a rebuilt
				// predecessor records none, so no rescue is claimed for it.
				replayable:
					resolved === undefined || previous?.origin !== "observed"
						? false
						: deps.cacheWarming.replayable(resolved.model, previous.thinkingLevel),
				decision,
			},
		});
		const warmCost = decision.warmCost;
		const refresh = attributeRefreshes(stretch);

		// X: the withheld tokens priced in their category, at the model that served *x*. A response's X is
		// over S(x) alone: Z prices its recall block, so the block stays out of X.
		const xValue =
			resolved === undefined
				? 0
				: xTerm({
						usage: x.usage,
						heldBack: turnHeldBack(views, []),
						category: catS(answers.cfAlive, x.usage),
						price,
						scale: scaleOf(x.usage, price),
					});

		// Z: the recalled output priced where the block sat.
		const recalled = state.requestRecalledIds.flatMap((id) => {
			const item = intake.items.find((candidate) => candidate.id === id);
			return item === undefined ? [] : [item];
		});
		const blockCategory = catR({
			block: intake.placement?.block ?? null,
			previousBlock: previous?.blockState,
			xRecalledIds: state.requestRecalledIds,
			pRecalledIds: previous?.recalledIds ?? [],
			moved: recallBlockMoved({
				pRecalledIds: previous?.recalledIds ?? [],
				xRecalledIds: state.requestRecalledIds,
				userMessageBetween,
			}),
			readAlive: answers.readAlive,
			usage: x.usage,
		});
		const zValue =
			resolved === undefined
				? 0
				: zTerm({
						usage: x.usage,
						recalled,
						category: blockCategory,
						price,
						scale: scaleOf(x.usage, price),
					});

		// Y: only when *p* is observed, no compaction sits between and the pair shares a model.
		const yInDomain =
			previous !== undefined &&
			previous.provider === x.provider &&
			previous.model === x.model &&
			!stretch.some((entry) => entry.kind === "compaction");
		// The block's tokens *x* did not read are Z's, so the rewrite leaves them out.
		const unreadBlock = blockCategory === "cacheRead" ? 0 : recalled.reduce((sum, item) => sum + item.outputSize, 0);
		const yValue =
			resolved === undefined || !yInDomain
				? 0
				: yTerm({
						previousPrompt: prompt(previous.usage),
						previousHeldBack,
						usage: x.usage,
						heldBack,
						cfAlive: answers.cfAlive,
						readAlive: answers.readAlive,
						shaping: shapingNow,
						warmerRan: answers.warmerRan,
						k: answers.k,
						warmCost,
						unreadBlock,
						price,
						scale: scaleOf(x.usage, price),
					}).y;

		// The refreshes replaying *p*, priced at *p*'s model with *H(p)*, against σ_p.
		const pLookup = previous === undefined ? undefined : deps.pricing.find("chat", previous.provider, previous.model);
		const pPrice = (usage: Usage): number =>
			pLookup?.kind === "resolved" ? deps.pricing.price(usage, pLookup.model) : 0;
		const replayingP =
			previous === undefined || pLookup?.kind !== "resolved"
				? 0
				: refresh.replaysP.reduce(
						(sum, entry) =>
							sum +
							xTerm({
								usage: entry.usage,
								heldBack: previousHeldBack,
								category: catS(readAlive(entry.usage, previous.sigma), entry.usage),
								price: pPrice,
								scale: scaleOf(entry.usage, pPrice),
							}),
						0,
					);

		// (d) and (e): the terms, the held back, the ordinal, the tally and the miss. Step (c) priced the
		// refreshes replaying *p* too, and they are X's, so they land in the accrual's stub saving with it.
		let next = applyResponse(state, {
			heldBack,
			terms: { x: xValue + replayingP, y: yValue, z: zValue },
			recalledIds: state.requestRecalledIds,
			miss: contextMiss(state.estimatedTokens, x.contextTokens),
		});

		// (c) the pending item's measurement, constructed anew.
		if (pending !== undefined && size !== undefined) {
			next = replaceItemSize(next, { id: pending.id, outputSize: size, cacheWriteCost: write });
		}

		// (f): *x*'s σ, when it is its model's first valid response in the epoch.
		const valid = isValidResponse({ stopReason: x.stopReason, usage: x.usage });
		if (sigma === undefined && valid) next = addSigma(next, key, sigmaFor(x.usage));

		// (g): the refreshes replaying *x*, priced at *x*'s model with *H(x)*, against σ after (f).
		if (resolved !== undefined) {
			const sigmaAfter = next.sigma.get(key);
			const replayingX = refresh.replaysX.reduce(
				(sum, entry) =>
					sum +
					xTerm({
						usage: entry.usage,
						heldBack,
						category: catS(readAlive(entry.usage, sigmaAfter), entry.usage),
						price,
						scale: scaleOf(entry.usage, price),
					}),
				0,
			);
			if (replayingX !== 0) next = addStubSaving(next, replayingX);
		}

		// (h): the previous-request group, replaced last.
		return replacePreviousRequest(next, {
			entryId: x.id,
			provider: x.provider,
			model: x.model,
			timestampMs: x.timestampMs,
			usage: x.usage,
			valid,
			heldBack,
			blockState: intake.placement?.block ?? null,
			recalledIds: state.requestRecalledIds,
			origin: "observed",
			thinkingLevel: state.requestThinkingLevel,
			sigma: next.sigma.get(key),
		});
	});
}
