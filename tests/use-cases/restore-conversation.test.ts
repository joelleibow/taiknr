import { expect, test } from "vitest";
import { createConversationStateHolder } from "../../src/app/extension/conversation-state-holder.js";
import type { ArchivedItem, ArchivedToolOutput } from "../../src/domain/archived-output.js";
import {
	type RoundDeltas,
	type RoundRecord,
	TAIKNR_ROUND_RECORD_TYPE,
	TAIKNR_SUMMARY_ENTRY_TYPE,
} from "../../src/domain/conversation-record.js";
import { type ConversationState, emptyState } from "../../src/domain/conversation-state.js";
import type { PathEntry } from "../../src/domain/path-entry.js";
import type { Usage } from "../../src/domain/usage.js";
import { InMemoryArchiveStore } from "../../src/infra/adapters/pi-archive-adapter.js";
import type { ConversationSummaryState, RecordStore, SessionReader, SizeEstimator } from "../../src/use-cases/ports.js";
import { restoreConversation } from "../../src/use-cases/restore-conversation.js";

const ESTIMATOR: SizeEstimator = { estimate: (text) => text.length };

/** A user message on the path. */
function user(id: string): PathEntry {
	return { kind: "user", id, timestampMs: 1_000, omitted: false };
}

/** An assistant response on the path, carrying no usage unless a case gives it some. */
function assistant(
	id: string,
	usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costTotal: 0 },
): PathEntry {
	return {
		kind: "assistant",
		id,
		timestampMs: 1_000,
		omitted: false,
		provider: "anthropic",
		model: "claude-opus-5-5",
		stopReason: "stop",
		contextTokens: 0,
		usage,
	};
}

/** A persisted tool result on the path. */
function toolResult(id: string): PathEntry {
	return { kind: "toolResult", id, timestampMs: 1_000, omitted: false, hasNonTextBlock: false };
}

/** A compaction boundary on the path. */
function compaction(id: string, firstKeptEntryId: string): PathEntry {
	return { kind: "compaction", id, firstKeptEntryId };
}

/** A complete archived item, as a side-store batch carries it. */
function archived(id: string): ArchivedToolOutput {
	return {
		id,
		toolName: "bash",
		argsSummary: "{}",
		isError: false,
		stub: `[stub ${id}]`,
		rawText: "x".repeat(100),
	};
}

/** A round record's deltas with the named fields set and the rest zero. */
function deltasOf(overrides: Partial<RoundDeltas> = {}): RoundDeltas {
	return { ...emptyState().round, ...overrides };
}

/** A round record carrying the given deltas and path state. */
function recordOf(deltas: Partial<RoundDeltas>, path: RoundRecord["path"]): RoundRecord {
	return { deltas: deltasOf(deltas), path };
}

/** A session reader over a fixed path, batches and two facts. */
function readerOf(input: {
	path: readonly PathEntry[];
	batches?: readonly (readonly ArchivedToolOutput[])[];
	newestAssistantEntryId?: string;
	latestPromptKey?: string;
}): SessionReader {
	return {
		path: () => [...input.path],
		newestAssistantEntryId: () => input.newestAssistantEntryId,
		latestPromptKey: () => input.latestPromptKey,
		sideStoreBatches: () => (input.batches ?? []).map((batch) => [...batch]),
	};
}

/** A record store over a fixed file and path, whose path read can be made to throw. */
function recordsOf(input: {
	fileRecords?: readonly unknown[];
	fileSummaries?: readonly unknown[];
	pathRecords?: readonly { entryId: string; data: unknown }[];
	readThrows?: boolean;
}): RecordStore {
	return {
		append: () => {},
		readFile: (customType) => {
			if (customType === TAIKNR_ROUND_RECORD_TYPE) return [...(input.fileRecords ?? [])];
			if (customType === TAIKNR_SUMMARY_ENTRY_TYPE) return [...(input.fileSummaries ?? [])];
			return [];
		},
		readPath: (customType) => {
			if (input.readThrows === true) throw new Error(`${customType} read failed`);
			return customType === TAIKNR_ROUND_RECORD_TYPE ? [...(input.pathRecords ?? [])] : [];
		},
	};
}

/** A summary state that records each restore and keeps what it was seeded with. */
function summaryOf(seeded?: { key: string; text: string }) {
	const restored: { key: string; text: string }[] = [];
	let current = seeded;
	const summary: ConversationSummaryState = {
		current: () => current,
		write: async () => "stored",
		cancel: () => {},
		restore: (key, text) => {
			restored.push({ key, text });
			current = { key, text };
		},
		shutdown: () => {},
	};
	return { summary, restored };
}

/** A holder seeded with the given state. */
function holderOf(state: ConversationState) {
	const conversation = createConversationStateHolder();
	conversation.update(() => state);
	return conversation;
}

test("a start restores the path's latest record, the file's totals and the branch's items", () => {
	const path = [user("u1"), assistant("r1"), toolResult("a1"), assistant("r2")];
	const first = recordOf({ heldBack: 100 }, { turnOrdinal: 3, recalledTurns: {} });
	const second = recordOf({ heldBack: 200 }, { turnOrdinal: 12, recalledTurns: { a1: 2 } });
	const conversation = holderOf(emptyState());
	const store = new InMemoryArchiveStore();
	const { summary } = summaryOf();

	restoreConversation(
		{ kind: "start", summary },
		{
			conversation,
			store,
			records: recordsOf({
				fileRecords: [first, second],
				pathRecords: [
					{ entryId: "r1", data: first },
					{ entryId: "r2", data: second },
				],
			}),
			sessionReader: readerOf({ path, batches: [[archived("a1")]], latestPromptKey: "prompt-1" }),
			estimator: ESTIMATOR,
		},
	);

	const state = conversation.current();
	expect(state.turnOrdinal).toBe(12);
	expect(state.recalledTurns).toEqual({ a1: 2 });
	expect(state.fileTotals.heldBack).toBe(300);
	expect(state.openingKey).toBe("prompt-1");
	expect(store.getAll().map((item) => item.id)).toEqual(["a1"]);
});

test("running the same start twice leaves the state identical and the totals folded once", () => {
	const path = [user("u1"), assistant("r1"), toolResult("a1")];
	const first = recordOf({ heldBack: 100 }, { turnOrdinal: 3, recalledTurns: {} });
	const second = recordOf({ heldBack: 200 }, { turnOrdinal: 12, recalledTurns: { a1: 2 } });
	const conversation = holderOf(emptyState());
	const store = new InMemoryArchiveStore();
	const { summary } = summaryOf();
	const deps = {
		conversation,
		store,
		records: recordsOf({
			fileRecords: [first, second],
			pathRecords: [
				{ entryId: "r1", data: first },
				{ entryId: "r2", data: second },
			],
		}),
		sessionReader: readerOf({ path, batches: [[archived("a1")]] }),
		estimator: ESTIMATOR,
	};

	restoreConversation({ kind: "start", summary }, deps);
	const once = conversation.current();
	restoreConversation({ kind: "start", summary }, deps);

	expect(conversation.current()).toEqual(once);
	expect(conversation.current().fileTotals.heldBack).toBe(300);
});

test("a path and a file with no records restore the initial state", () => {
	const conversation = holderOf({ ...emptyState(), turnOrdinal: 7, recalledTurns: { a1: 2 } });
	const store = new InMemoryArchiveStore();
	const { summary } = summaryOf();

	restoreConversation(
		{ kind: "start", summary },
		{
			conversation,
			store,
			records: recordsOf({}),
			sessionReader: readerOf({ path: [user("u1")] }),
			estimator: ESTIMATOR,
		},
	);

	expect(conversation.current()).toEqual(emptyState());
});

test("a branch whose latest user message gives no prompt key opens no round", () => {
	const conversation = holderOf({ ...emptyState(), openingKey: "old-key" });
	const { summary } = summaryOf();

	restoreConversation(
		{ kind: "start", summary },
		{
			conversation,
			store: new InMemoryArchiveStore(),
			records: recordsOf({}),
			sessionReader: readerOf({ path: [user("u1")], latestPromptKey: undefined }),
			estimator: ESTIMATOR,
		},
	);

	expect(conversation.current().openingKey).toBeUndefined();
});

test("a malformed newest record is skipped whole and the nearest readable one is used", () => {
	const path = [user("u1"), assistant("r1"), assistant("r2")];
	const readable = recordOf({ heldBack: 100 }, { turnOrdinal: 3, recalledTurns: {} });
	const conversation = holderOf(emptyState());
	const { summary } = summaryOf();

	restoreConversation(
		{ kind: "start", summary },
		{
			conversation,
			store: new InMemoryArchiveStore(),
			records: recordsOf({
				fileRecords: [readable, { deltas: { heldBack: "not a number" }, path: { turnOrdinal: 99 } }],
				pathRecords: [
					{ entryId: "r1", data: readable },
					{ entryId: "r2", data: { deltas: { heldBack: "not a number" }, path: { turnOrdinal: 99 } } },
				],
			}),
			sessionReader: readerOf({ path }),
			estimator: ESTIMATOR,
		},
	);

	expect(conversation.current().turnOrdinal).toBe(3);
	expect(conversation.current().fileTotals.heldBack).toBe(100);
});

test("the summary entry matching the newest assistant entry is restored, and its spend folded", () => {
	const path = [user("u1"), assistant("r1"), assistant("r2")];
	const { summary, restored } = summaryOf({ key: "old", text: "old text" });
	const conversation = holderOf(emptyState());

	restoreConversation(
		{ kind: "start", summary },
		{
			conversation,
			store: new InMemoryArchiveStore(),
			records: recordsOf({
				fileSummaries: [
					{ assistantEntryId: "r1", text: "older", spendDollars: 0.25 },
					{ assistantEntryId: "r2", text: "fresh", spendDollars: 0.5 },
				],
			}),
			sessionReader: readerOf({ path, newestAssistantEntryId: "r2" }),
			estimator: ESTIMATOR,
		},
	);

	expect(restored).toEqual([{ key: "r2", text: "fresh" }]);
	expect(conversation.current().fileTotals.spendDollars).toBeCloseTo(0.75, 12);
});

test("a summary entry matching nothing leaves the summary as it stood", () => {
	const path = [user("u1"), assistant("r1")];
	const { summary, restored } = summaryOf({ key: "old", text: "old text" });
	const conversation = holderOf(emptyState());

	restoreConversation(
		{ kind: "start", summary },
		{
			conversation,
			store: new InMemoryArchiveStore(),
			records: recordsOf({ fileSummaries: [{ assistantEntryId: "elsewhere", text: "other", spendDollars: 1 }] }),
			sessionReader: readerOf({ path, newestAssistantEntryId: "r1" }),
			estimator: ESTIMATOR,
		},
	);

	expect(restored).toEqual([]);
	expect(summary.current()).toEqual({ key: "old", text: "old text" });
});

test("a compaction prunes the dropped item, marks the kept one and leaves the live state standing", () => {
	const path = [
		user("u1"),
		toolResult("a1"),
		compaction("c1", "u2"),
		user("u2"),
		assistant("r2"),
		toolResult("a2"),
		compaction("c2", "u3"),
		user("u3"),
		assistant("r3"),
	];
	const second = recordOf({ heldBack: 60 }, { turnOrdinal: 7, recalledTurns: { a1: 2, a2: 2 } });
	const live = {
		...emptyState(),
		turnOrdinal: 9,
		recalledTurns: { a1: 2, a2: 2 },
		round: deltasOf({ heldBack: 25 }),
		fileTotals: { ...emptyState().fileTotals, heldBack: 500 },
		sigma: new Map([["anthropic\u0000claude-opus-5-5", 3_000]]),
		previousRequest: {
			entryId: "r3",
			provider: "anthropic",
			model: "claude-opus-5-5",
			timestampMs: 1_000,
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, costTotal: 0 },
			valid: true,
			heldBack: 0,
			blockState: null,
			recalledIds: [],
			origin: "observed" as const,
			thinkingLevel: "off" as const,
			sigma: 3_000,
		},
	};
	const conversation = holderOf(live);
	const store = new InMemoryArchiveStore();
	store.addBatch([{ ...archived("a1"), stubSize: 20, outputSize: 1_500, measured: true }]);
	const { summary, restored } = summaryOf({ key: "old", text: "old text" });

	restoreConversation(
		{ kind: "compact" },
		{
			conversation,
			store,
			records: recordsOf({ pathRecords: [{ entryId: "r2", data: second }] }),
			sessionReader: readerOf({ path, batches: [[archived("a1"), archived("a2")]] }),
			estimator: ESTIMATOR,
		},
	);

	const state = conversation.current();
	expect(store.getAll().map((item) => item.id)).toEqual(["a2"]);
	expect(state.marks.get("a2")).toEqual({ turn: 7, recalledTurns: 2 });
	expect(state.marks.has("a1")).toBe(false);
	expect(state.recalledTurns).toEqual({ a2: 2 });
	expect(state.turnOrdinal).toBe(9);
	expect(state.round.heldBack).toBe(25);
	expect(state.fileTotals.heldBack).toBe(500);
	expect(state.sigma.size).toBe(0);
	expect(state.previousRequest?.sigma).toBe(3_000);
	expect(restored).toEqual([]);
	expect(summary.current()).toEqual({ key: "old", text: "old text" });
});

test("a tree jump keeps the file totals and the accrual and empties the previous request", () => {
	const path = [user("u1"), assistant("r1", { input: 1_000, output: 10, cacheRead: 0, cacheWrite: 0, costTotal: 0 })];
	const live = {
		...emptyState(),
		turnOrdinal: 9,
		round: deltasOf({ heldBack: 25 }),
		fileTotals: { ...emptyState().fileTotals, heldBack: 500 },
		previousRequest: {
			entryId: "r1",
			provider: "anthropic",
			model: "claude-opus-5-5",
			timestampMs: 1_000,
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, costTotal: 0 },
			valid: true,
			heldBack: 0,
			blockState: null,
			recalledIds: [],
			origin: "observed" as const,
			thinkingLevel: "off" as const,
			sigma: undefined,
		},
	};
	const conversation = holderOf(live);
	const { summary } = summaryOf();

	restoreConversation(
		{ kind: "tree", summary },
		{
			conversation,
			store: new InMemoryArchiveStore(),
			records: recordsOf({}),
			sessionReader: readerOf({ path, latestPromptKey: "prompt-2" }),
			estimator: ESTIMATOR,
		},
	);

	const state = conversation.current();
	expect(state.fileTotals.heldBack).toBe(500);
	expect(state.round.heldBack).toBe(25);
	expect(state.previousRequest).toBeUndefined();
	expect(state.openingKey).toBe("prompt-2");
	expect(state.sigma.size).toBe(1);
});

test("a record read that throws leaves the store and the state as they were", () => {
	const path = [user("u1"), assistant("r1")];
	const seeded = { ...emptyState(), turnOrdinal: 5 };
	const conversation = holderOf(seeded);
	const store = new InMemoryArchiveStore();
	store.addBatch([{ ...archived("a1"), stubSize: 20, outputSize: 1_500, measured: true }]);
	const { summary } = summaryOf();

	expect(() =>
		restoreConversation(
			{ kind: "start", summary },
			{
				conversation,
				store,
				records: recordsOf({ readThrows: true }),
				sessionReader: readerOf({ path, batches: [[archived("a2")]] }),
				estimator: ESTIMATOR,
			},
		),
	).toThrow("taiknr-round-record read failed");

	expect(conversation.current()).toEqual(seeded);
	expect(store.getAll().map((item) => item.id)).toEqual(["a1"]);
});

test("a valid record on a branch a tree jump left behind counts in the totals and not in the path state", () => {
	const path = [user("u1"), assistant("r1")];
	const onPath = recordOf({ heldBack: 100 }, { turnOrdinal: 12, recalledTurns: {} });
	const leftBehind = recordOf({ heldBack: 400 }, { turnOrdinal: 40, recalledTurns: {} });
	const conversation = holderOf(emptyState());
	const { summary } = summaryOf();

	restoreConversation(
		{ kind: "start", summary },
		{
			conversation,
			store: new InMemoryArchiveStore(),
			records: recordsOf({
				fileRecords: [onPath, leftBehind],
				pathRecords: [{ entryId: "r1", data: onPath }],
			}),
			sessionReader: readerOf({ path }),
			estimator: ESTIMATOR,
		},
	);

	expect(conversation.current().fileTotals.heldBack).toBe(500);
	expect(conversation.current().turnOrdinal).toBe(12);
});

/** A pending item carrying just the id a case asserts on, and complete metrics. */
function pendingItem(id: string): ArchivedItem {
	return { ...archived(id), stubSize: 0, outputSize: 1_000, measured: false };
}

/**
 * A path over two compactions, with three tool results: p1 before the first compaction's kept entry,
 * p2 between the two kept boundaries, and p3 after the latest one.
 */
function twoCompactionPendingPath(): PathEntry[] {
	return [
		toolResult("p1"),
		user("u1"),
		compaction("c1", "u1"),
		toolResult("p2"),
		user("u2"),
		toolResult("p3"),
		compaction("c2", "u2"),
	];
}

test("a compaction prunes p1 from the pending list and marks p2, over one derivation", () => {
	const conversation = holderOf({
		...emptyState(),
		turnOrdinal: 7,
		recalledTurns: { p2: 1 },
		pendingItems: [pendingItem("p1"), pendingItem("p2"), pendingItem("p3")],
	});

	restoreConversation(
		{ kind: "compact" },
		{
			conversation,
			store: new InMemoryArchiveStore(),
			records: recordsOf({}),
			sessionReader: readerOf({ path: twoCompactionPendingPath() }),
			estimator: ESTIMATOR,
		},
	);

	const state = conversation.current();
	expect(state.pendingItems.map((item) => item.id)).toEqual(["p2", "p3"]);
	expect(state.marks.get("p2")).toEqual({ turn: 0, recalledTurns: 0 });
	expect(state.marks.has("p3")).toBe(false);
	// heldIds stays store-only, so no pending id reaches the store-backed tally.
	expect(state.recalledTurns).toEqual({});
	expect(state.turnOrdinal).toBe(7);
});

test("a tree jump prunes p1 from the pending list and marks p2 on the new path", () => {
	const path = twoCompactionPendingPath();
	const { summary } = summaryOf();
	const conversation = holderOf({
		...emptyState(),
		turnOrdinal: 7,
		recalledTurns: { p2: 1 },
		pendingItems: [pendingItem("p1"), pendingItem("p2"), pendingItem("p3")],
	});

	restoreConversation(
		{ kind: "tree", summary },
		{
			conversation,
			store: new InMemoryArchiveStore(),
			records: recordsOf({
				pathRecords: [{ entryId: "u2", data: recordOf({}, { turnOrdinal: 4, recalledTurns: { p2: 1 } }) }],
			}),
			sessionReader: readerOf({ path }),
			estimator: ESTIMATOR,
		},
	);

	const state = conversation.current();
	expect(state.pendingItems.map((item) => item.id)).toEqual(["p2", "p3"]);
	expect(state.marks.get("p2")).toEqual({ turn: 4, recalledTurns: 1 });
	expect(state.marks.has("p3")).toBe(false);
	expect(state.recalledTurns).toEqual({});
	expect(state.turnOrdinal).toBe(4);
});

test("a start still resets the pending list, and an empty pending list restores nothing", () => {
	const path = twoCompactionPendingPath();
	const { summary } = summaryOf();
	const conversation = holderOf({
		...emptyState(),
		turnOrdinal: 7,
		pendingItems: [pendingItem("p1"), pendingItem("p2")],
	});

	restoreConversation(
		{ kind: "start", summary },
		{
			conversation,
			store: new InMemoryArchiveStore(),
			records: recordsOf({}),
			sessionReader: readerOf({ path }),
			estimator: ESTIMATOR,
		},
	);

	expect(conversation.current().pendingItems).toEqual([]);
});

test("a branch with no item at all prunes and marks nothing", () => {
	const conversation = holderOf(emptyState());

	restoreConversation(
		{ kind: "compact" },
		{
			conversation,
			store: new InMemoryArchiveStore(),
			records: recordsOf({}),
			sessionReader: readerOf({ path: twoCompactionPendingPath() }),
			estimator: ESTIMATOR,
		},
	);

	const state = conversation.current();
	expect(state.pendingItems).toEqual([]);
	expect(state.marks.size).toBe(0);
});
