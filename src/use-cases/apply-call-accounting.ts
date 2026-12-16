import { applyCallAccounting } from "../domain/conversation-state.js";
import type { RequestFacts, ScoringEnd } from "../domain/request-facts.js";
import type { ConversationStateHolder, FailureNotifier, Metrics } from "./ports.js";

/** The field a refused fact named, with the source it came from. */
type FactField = { source: "scoringEnd" | "requestFacts"; field: string };

/** A number a fact may carry: finite and non-negative. */
function isFactNumber(value: number): boolean {
	return Number.isFinite(value) && value >= 0;
}

/** The first field of a scoring end that is not a fact, or `undefined` when every field is. */
function refusedScoringEnd(end: ScoringEnd): FactField | undefined {
	if (!isFactNumber(end.costDollars)) return { source: "scoringEnd", field: "costDollars" };
	if (!isFactNumber(end.unpricedCalls)) return { source: "scoringEnd", field: "unpricedCalls" };
	for (const call of end.unreportedCalls) {
		if (!isFactNumber(call.sentSize)) return { source: "scoringEnd", field: "unreportedCalls.sentSize" };
	}
	return undefined;
}

/** The first field of a request's facts that is not a fact, or `undefined` when every field is. */
function refusedRequestFacts(facts: RequestFacts): FactField | undefined {
	if (facts.estimatedTokens !== undefined && !isFactNumber(facts.estimatedTokens)) {
		return { source: "requestFacts", field: "estimatedTokens" };
	}
	return undefined;
}

/** The notice a refused fact reports, naming the field and its source. */
function refusal({ source, field }: FactField): string {
	return `taiknr refused a scoring fact. source=${source} field=${field}`;
}

/**
 * The metrics port's implementation: record a scoring's structured end and the request's facts as pure
 * replacements of the state's accrual, composing no figure set and reading no host state. A fact that is
 * not finite or is negative is refused through the once-per-session notice rather than applied, and the
 * refusal cannot throw, so an invalid end never costs recall the block it built.
 */
export function createMetrics(deps: {
	conversation: ConversationStateHolder;
	indicator: (running: boolean, ids: number) => void;
	invalidFact: FailureNotifier;
	authorized: () => boolean;
}): Metrics {
	let ended = false;
	return {
		started(totalIds: number): void {
			if (deps.authorized()) deps.indicator(true, totalIds);
		},
		ended(payload: ScoringEnd): void {
			if (ended) return;
			ended = true;
			const refused = refusedScoringEnd(payload);
			// The indicator says the scoring stopped before the accrual moves, so a reader between the two
			// sees the scoring's own count rather than the end's.
			if (deps.authorized()) deps.indicator(false, 0);
			if (refused !== undefined) {
				if (deps.authorized()) deps.invalidFact.notifyOnce(refusal(refused));
				return;
			}
			deps.conversation.update((state) => applyCallAccounting(state, { kind: "end", end: payload }));
		},
		requestFacts(facts: RequestFacts): void {
			if (!deps.authorized()) return;
			const refused = refusedRequestFacts(facts);
			if (refused !== undefined) {
				deps.invalidFact.notifyOnce(refusal(refused));
				return;
			}
			deps.conversation.update((state) => applyCallAccounting(state, { kind: "request", facts }));
		},
	};
}
