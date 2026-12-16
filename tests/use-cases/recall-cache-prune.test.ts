import { expect, test } from "vitest";
import { type ArchivedItem, excerptOf } from "../../src/domain/archived-output.js";
import type { RelevanceScore } from "../../src/domain/recall.js";
import type { ArchiveStore, FailureNotifier, RelevanceScorer, ScoringRequest } from "../../src/use-cases/ports.js";
import {
	commitRecallOutcome,
	type RecallCache,
	type RecallRelevantContextInput,
	recallRelevantContext,
} from "../../src/use-cases/recall-relevant-context.js";

/** An archived item carrying just the fields the recall path reads. */
function item(id: string, rawText = `raw of ${id}`): ArchivedItem {
	return {
		id,
		toolName: "bash",
		argsSummary: "",
		isError: false,
		stub: `[archived ${id}]`,
		rawText,
		stubSize: 0,
		outputSize: 0,
		measured: false,
	};
}

const A = item("a1b2c3d4");
const B = item("bbbb2222");
const C = item("cccc3333");

/** A store over `items`, in the order given, with the port's write members inert. */
function fakeStore(items: ArchivedItem[]): ArchiveStore {
	const byId = new Map(items.map((archived) => [archived.id, archived]));
	return {
		get: (id) => byId.get(id),
		getAll: () => [...byId.values()],
		addBatch: () => {},
		replaceAll: () => {},
	};
}

type ScorerCalls = { request: ScoringRequest; signal?: AbortSignal }[];

/** A scorer answering as the case says, recording every call it gets. */
function fakeScorer(result: RelevanceScore[]): { scorer: RelevanceScorer; calls: ScorerCalls } {
	const calls: ScorerCalls = [];
	return {
		calls,
		scorer: {
			async score(request, signal) {
				calls.push({ request, signal });
				return result;
			},
		},
	};
}

/** A notifier the cases never expect to hear from. */
const NOTIFIER: FailureNotifier = { notifyOnce: () => {} };

/** The input every case varies: one key, one prompt, a budget wide enough for all three items. */
function input(eligibleIds: ReadonlySet<string>): RecallRelevantContextInput {
	return {
		promptKey: "1731|why did it fail?",
		promptText: "why did it fail?",
		lease: { signal: new AbortController().signal, isAuthorized: () => true, complete: () => {} },
		decisionThreshold: 0.5,
		budgetCharacters: 10_000,
		eligibleIds,
	};
}

/** What the use case recalls, as the ids it returns in block order. */
async function recalledIds(
	entry: RecallRelevantContextInput,
	deps: { store: ArchiveStore; scorer: RelevanceScorer; notifier: FailureNotifier; cache: RecallCache },
): Promise<string[]> {
	const outcome = await recallRelevantContext(entry, deps);
	const outputs = commitRecallOutcome(outcome, { lease: entry.lease, cache: deps.cache, notifier: deps.notifier });
	return (outputs ?? []).map(({ id }) => id);
}

test("M1: a prune under the same key reuses the cached decisions with no second call", async () => {
	const cache: RecallCache = {
		lastPromptKey: "1731|why did it fail?",
		lastScoredIds: [A.id, B.id, C.id],
		lastRecalledIds: [A.id, B.id],
	};
	const { scorer, calls } = fakeScorer([{ id: A.id, probability: 0.9 }]);

	const ids = await recalledIds(input(new Set([A.id, B.id])), {
		store: fakeStore([A, B]),
		scorer,
		notifier: NOTIFIER,
		cache,
	});

	expect(calls).toEqual([]);
	expect(ids).toEqual([A.id, B.id]);
});

test("M2: growth under the same key scores again, because the new candidate is unscored", async () => {
	const cache: RecallCache = {
		lastPromptKey: "1731|why did it fail?",
		lastScoredIds: [A.id],
		lastRecalledIds: [A.id],
	};
	const { scorer, calls } = fakeScorer([
		{ id: A.id, probability: 0.9 },
		{ id: B.id, probability: 0.9 },
	]);

	const ids = await recalledIds(input(new Set([A.id, B.id])), {
		store: fakeStore([A, B]),
		scorer,
		notifier: NOTIFIER,
		cache,
	});

	expect(calls).toHaveLength(1);
	expect(ids).toEqual([A.id, B.id]);
});

test("M3: the same key with the same candidates reuses the cached decisions", async () => {
	const cache: RecallCache = {
		lastPromptKey: "1731|why did it fail?",
		lastScoredIds: [A.id, B.id],
		lastRecalledIds: [A.id],
	};
	const { scorer, calls } = fakeScorer([{ id: B.id, probability: 0.9 }]);

	const ids = await recalledIds(input(new Set([A.id, B.id])), {
		store: fakeStore([A, B]),
		scorer,
		notifier: NOTIFIER,
		cache,
	});

	expect(calls).toEqual([]);
	expect(ids).toEqual([A.id]);
});

test("M4: a new key scores the candidates afresh", async () => {
	const cache: RecallCache = {
		lastPromptKey: "another prompt",
		lastScoredIds: [A.id, B.id],
		lastRecalledIds: [A.id],
	};
	const { scorer, calls } = fakeScorer([{ id: B.id, probability: 0.9 }]);

	const ids = await recalledIds(input(new Set([A.id, B.id])), {
		store: fakeStore([A, B]),
		scorer,
		notifier: NOTIFIER,
		cache,
	});

	expect(calls).toHaveLength(1);
	expect(ids).toEqual([B.id]);
	expect(cache.lastPromptKey).toBe("1731|why did it fail?");
	expect(cache.lastScoredIds).toEqual([A.id, B.id]);
});

test("M5: the excerpt the scorer receives is the domain's excerpt helper", async () => {
	const { scorer, calls } = fakeScorer([{ id: A.id, probability: 0.9 }]);

	await recalledIds(input(new Set([A.id])), {
		store: fakeStore([A]),
		scorer,
		notifier: NOTIFIER,
		cache: { lastPromptKey: "", lastScoredIds: [], lastRecalledIds: [] },
	});

	expect(calls[0]?.request.items).toEqual([{ id: A.id, stub: A.stub, excerpt: excerptOf(A.rawText) }]);
});
