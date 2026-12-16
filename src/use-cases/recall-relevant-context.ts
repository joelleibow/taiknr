import { type ArchivedToolOutput, excerptOf } from "../domain/archived-output.js";
import {
	formatRecalledContext,
	type RecalledOutput,
	type RelevanceScore,
	selectRecalledIds,
} from "../domain/recall.js";
import type { ArchiveStore, FailureNotifier, RelevanceScorer, ScoringRequest } from "./ports.js";

export interface RequestLease {
	readonly signal: AbortSignal;
	isAuthorized(): boolean;
	complete(): void;
}

export interface RecallRelevantContextInput {
	promptKey: string;
	promptText: string;
	lease: RequestLease;
	decisionThreshold: number;
	/** The request's room for the block, in UTF-16 code units, read from the host per request. */
	budgetCharacters: number;
	/** The ids the branch still admits: the only items scored, and the only cached ids kept. */
	eligibleIds: ReadonlySet<string>;
	/** The session's summary when one matches this request, passed unchanged as the request's. */
	summary?: string;
}

export interface RecallCache {
	/** The prompt key alone, with no size prefix, so a prune under one prompt reuses the decisions (design §3.7). */
	lastPromptKey: string;
	/** The candidate ids the cached decisions were computed over, in store order. */
	lastScoredIds: string[];
	lastRecalledIds: string[];
}

export type RecallOutcome =
	| { kind: "abandoned" }
	| { kind: "ready"; outputs: RecalledOutput[]; cacheUpdate?: RecallCache; notice?: string };

export function commitRecallOutcome(
	outcome: RecallOutcome,
	deps: { lease: RequestLease; cache: RecallCache; notifier: FailureNotifier },
): RecalledOutput[] | undefined {
	if (outcome.kind === "abandoned" || !deps.lease.isAuthorized()) return undefined;
	if (outcome.notice !== undefined) deps.notifier.notifyOnce(outcome.notice);
	if (outcome.cacheUpdate !== undefined) Object.assign(deps.cache, outcome.cacheUpdate);
	return outcome.outputs;
}

/** The four fields the block needs, taken from the store's own item. */
function toRecalledOutput(item: ArchivedToolOutput): RecalledOutput {
	return { id: item.id, toolName: item.toolName, argsSummary: item.argsSummary, rawText: item.rawText };
}

/** The selected scores by descending probability, ties by id ascending, so the block is deterministic. */
function rankedSelection(scores: RelevanceScore[], decisionThreshold: number): RelevanceScore[] {
	const selected = new Set(selectRecalledIds(scores, decisionThreshold));
	return scores
		.filter(({ id }) => selected.has(id))
		.sort((left, right) => right.probability - left.probability || (left.id < right.id ? -1 : 1));
}

/** The longest prefix of `outputs` whose formatted block fits `budgetCharacters`, whole items only. */
function fittingPrefix(outputs: RecalledOutput[], budgetCharacters: number): RecalledOutput[] {
	const kept: RecalledOutput[] = [];
	for (const output of outputs) {
		const candidate = [...kept, output];
		if (formatRecalledContext(candidate).length > budgetCharacters) break;
		kept.push(output);
	}
	return kept;
}

/**
 * Score archived stubs against the current prompt (cached per user message key)
 * and return recalled outputs. Fails open and notifies once if scoring fails.
 */
export async function recallRelevantContext(
	input: RecallRelevantContextInput,
	deps: {
		store: ArchiveStore;
		scorer: RelevanceScorer;
		cache: RecallCache;
	},
): Promise<RecallOutcome> {
	if (!input.lease.isAuthorized()) return { kind: "abandoned" };
	const candidates = deps.store.getAll().filter(({ id }) => input.eligibleIds.has(id));
	const scored = new Set(deps.cache.lastScoredIds);
	// A hit needs the same key and no candidate outside the cached decisions, so a prune still hits.
	const hit = deps.cache.lastPromptKey === input.promptKey && candidates.every(({ id }) => scored.has(id));
	if (hit) {
		const cached = deps.cache.lastRecalledIds.flatMap((id) => {
			const item = input.eligibleIds.has(id) ? deps.store.get(id) : undefined;
			return item === undefined ? [] : [toRecalledOutput(item)];
		});
		// The block's bytes stay as scored: appended whole or not at all (design decision 9).
		return { kind: "ready", outputs: formatRecalledContext(cached).length <= input.budgetCharacters ? cached : [] };
	}

	// An empty scoreable set and a request with no room are the request's, not the key's: nothing recorded.
	if (candidates.length === 0 || input.budgetCharacters <= 0) return { kind: "ready", outputs: [] };

	const request: ScoringRequest = {
		promptText: input.promptText,
		summary: input.summary,
		items: candidates.map(({ id, stub, rawText }) => ({ id, stub, excerpt: excerptOf(rawText) })),
	};
	let scores: RelevanceScore[] | undefined;
	try {
		scores = await deps.scorer.score(request, input.lease.signal);
	} catch (error) {
		if (!input.lease.isAuthorized()) return { kind: "abandoned" };
		return {
			kind: "ready",
			outputs: [],
			notice: error instanceof Error ? error.message : String(error),
			cacheUpdate: {
				lastPromptKey: input.promptKey,
				lastScoredIds: candidates.map(({ id }) => id),
				lastRecalledIds: [],
			},
		};
	}
	if (!input.lease.isAuthorized()) return { kind: "abandoned" };
	// A caller's cancel: nothing recalled, no notice, and no token, so a later request can still score.
	if (scores === undefined) return { kind: "ready", outputs: [] };

	const byId = new Map(candidates.map((item) => [item.id, item]));
	const outputs = rankedSelection(scores, input.decisionThreshold).flatMap(({ id }) => {
		const item = byId.get(id);
		return item === undefined ? [] : [toRecalledOutput(item)];
	});
	const kept = fittingPrefix(outputs, input.budgetCharacters);

	return {
		kind: "ready",
		outputs: kept,
		cacheUpdate: {
			lastPromptKey: input.promptKey,
			lastScoredIds: candidates.map(({ id }) => id),
			lastRecalledIds: kept.map(({ id }) => id),
		},
	};
}
