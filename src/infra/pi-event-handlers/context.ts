import {
	type CompactionSettings,
	DEFAULT_COMPACTION_SETTINGS,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { ActivationLease, SessionConfig } from "../../config/session-config.js";
import { formatRecalledContext } from "../../domain/recall.js";
import { createMetrics } from "../../use-cases/apply-call-accounting.js";
import type { PayloadCacheState } from "../../use-cases/payload-cache.js";
import type { ArchiveStore, ConversationStateHolder, ConversationSummaryState } from "../../use-cases/ports.js";
import type { RecallCache, RequestLease } from "../../use-cases/recall-relevant-context.js";
import { commitRecallOutcome, recallRelevantContext } from "../../use-cases/recall-relevant-context.js";
import { readEligibleArchivedIds } from "../adapters/pi-archive-adapter.js";
import {
	appendRecalledContextToMessages,
	extractLatestUserPrompt,
	newestAssistantEntryId,
} from "../adapters/pi-context-adapter.js";
import { estimateMessagesTokens } from "../adapters/pi-context-usage-adapter.js";
import { createPiJevScorerAdapter } from "../adapters/pi-jev-scorer-adapter.js";
import { createOncePerSessionNotifier } from "../adapters/pi-notifier-adapter.js";

/** The reserve pi's compaction settings leave, from the model's own override or the default chain. */
function resolveReserveTokens(
	compaction: CompactionSettings | undefined,
	model: { provider: string; id: string } | undefined,
): number {
	// shortcut: pi exposes no resolved reserve accessor, so this repeats the chain settings-manager
	// L654-683 applies, and it drifts.
	const override = model === undefined ? undefined : compaction?.modelOverrides?.[`${model.provider}/${model.id}`];
	return override?.reserveTokens ?? compaction?.reserveTokens ?? DEFAULT_COMPACTION_SETTINGS.reserveTokens;
}

/**
 * Recall's request bridge: score the archive, append the recalled block and report the request's three
 * facts to the metrics port. Registering on `context_with_system` keeps every system message, the
 * mid-conversation ones included, where the host put it (ADR 0007).
 */
export function registerContextHandler(
	pi: ExtensionAPI,
	deps: {
		config: SessionConfig;
		activation: {
			admitRequest(context: object, owner: ActivationLease): RequestLease;
			scoringIndicator(owner: Pick<ActivationLease, "isAuthorized">): (running: boolean, ids: number) => void;
		};
		captureConversation(): ConversationStateHolder;
		store: ArchiveStore;
		recallCache: RecallCache;
		payloadCache: PayloadCacheState;
		summary: ConversationSummaryState;
	},
): void {
	// One cell and two notifiers per registration, so one per session: the classifier's own notice and
	// the invalid scoring fact's beside it.
	let current: ExtensionContext;
	const notifier = createOncePerSessionNotifier(() => current);
	const invalidFact = createOncePerSessionNotifier(() => current);

	pi.on("context_with_system", async (event, ctx) => {
		const owner = deps.config.captureActivation();
		if (owner === undefined) return;
		const lease = deps.activation.admitRequest(ctx, owner);
		const conversation = deps.captureConversation();
		deps.payloadCache.recallBlock = null;
		deps.payloadCache.nextCarrier = null;
		deps.payloadCache.applied = null;
		deps.payloadCache.responsePlacement = null;
		// The cell carries this event's ctx, so a notice reaches the request that failed.
		current = ctx;

		const state = deps.config.state;
		// The gate at the composition root is the whole inertness mechanism for this handler (D3).
		if (state.status !== "ready") return;

		// The request's three facts, read once so every path below reports the same reading: pi's own
		// pre-request estimate, the window beside it, and the thinking level in force. The recalled ids
		// are each path's own, and empty on every path but the one that appends the block.
		const reading = ctx.getContextUsage();
		const estimatedTokens = reading?.tokens ?? undefined;
		const window = reading?.contextWindow;
		const thinkingLevel = pi.getThinkingLevel();
		const metrics = createMetrics({
			conversation,
			indicator: deps.activation.scoringIndicator(lease),
			invalidFact,
			authorized: () => lease.isAuthorized(),
		});
		const report = (recalledIds: string[]): void => {
			metrics.requestFacts({ recalledIds, estimatedTokens, thinkingLevel });
			lease.complete();
		};

		const prompt = extractLatestUserPrompt(event.messages);
		if (prompt === undefined) {
			report([]);
			return;
		}

		// Pi's window for the routed model, which its limits are read against (ruling 4).
		if (window === undefined) {
			report([]);
			return;
		}

		const reserve = resolveReserveTokens(pi.getSettings().compaction, ctx.model);
		const estimate = estimateMessagesTokens(event.messages);
		// Pi's chars-per-token ratio, inverted, so the block's budget stays in the units recall measures.
		const budgetCharacters = 4 * (window - reserve - estimate);
		if (budgetCharacters <= 0) {
			report([]);
			return;
		}

		// Every value is read before the recall runs, and the summary is used only on an exact key match.
		const branch = ctx.sessionManager.getBranch();
		const lastUserIndex = branch.findLastIndex((entry) => entry.type === "message" && entry.message.role === "user");
		const key = lastUserIndex === -1 ? undefined : newestAssistantEntryId(branch.slice(0, lastUserIndex));
		const stored = deps.summary.current();
		const summary = key === undefined || stored?.key !== key ? undefined : stored.text;
		const scorer = createPiJevScorerAdapter(ctx, state.config, metrics);
		const outcome = await recallRelevantContext(
			{
				promptKey: prompt.promptKey,
				promptText: prompt.promptText,
				lease,
				decisionThreshold: state.config.decisionThreshold,
				budgetCharacters,
				eligibleIds: readEligibleArchivedIds(branch),
				summary,
			},
			{ store: deps.store, scorer, cache: deps.recallCache },
		);
		if (outcome.kind === "abandoned" || !lease.isAuthorized()) return;
		const outputs = outcome.outputs;
		const block = outputs.length === 0 ? undefined : formatRecalledContext(outputs);
		const messages =
			outputs.length === 0 ? undefined : appendRecalledContextToMessages(event.messages, prompt.messageIndex, outputs);
		if (commitRecallOutcome(outcome, { lease, cache: deps.recallCache, notifier }) === undefined) return;
		if (block !== undefined) deps.payloadCache.recallBlock = block;
		report(outputs.map((output) => output.id));
		return messages === undefined ? undefined : { messages };
	});
}
