import { expect, test } from "vitest";
import { createConversationStateHolder } from "../../src/app/extension/conversation-state-holder.js";
import { type ArchivedItem, type ArchivedToolOutput, itemViews } from "../../src/domain/archived-output.js";
import {
	type PreviousRequestEntry,
	type RoundDeltas,
	type RoundRecord,
	TAIKNR_PREVIOUS_REQUEST_TYPE,
	TAIKNR_ROUND_RECORD_TYPE,
	TAIKNR_SUMMARY_ENTRY_TYPE,
} from "../../src/domain/conversation-record.js";
import { type ConversationState, emptyState } from "../../src/domain/conversation-state.js";
import { turnHeldBack } from "../../src/domain/held-back.js";
import type { PathEntry } from "../../src/domain/path-entry.js";
import type { PreviousRequest } from "../../src/domain/request-facts.js";
import type { Usage } from "../../src/domain/usage.js";
import { InMemoryArchiveStore } from "../../src/infra/adapters/pi-archive-adapter.js";
import type { ConversationSummaryState, RecordStore, SessionReader, SizeEstimator } from "../../src/use-cases/ports.js";
import { deriveStart, restoreConversation } from "../../src/use-cases/restore-conversation.js";
import { settleRoundRecord } from "../../src/use-cases/settle-round-record.js";

const ESTIMATOR: SizeEstimator = { estimate: (text) => text.length };

/** A user message on the path. */
function user(id: string): PathEntry {
	return { kind: "user", id, timestampMs: 1_000, omitted: false };
}

/** A usage with the four counts and pi's cost, which a case overrides only where it cares. */
function usageOf(overrides: Partial<Usage> = {}): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costTotal: 0, ...overrides };
}

/** An assistant response on the path, carrying no usage unless a case gives it some. */
function assistant(
	id: string,
	usage: Usage = usageOf(),
	overrides: Partial<Extract<PathEntry, { kind: "assistant" }>> = {},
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
		...overrides,
	};
}

/** A predecessor entry keyed to an assistant entry, as a settled run writes it. */
function predecessorOf(overrides: Partial<PreviousRequestEntry> = {}): PreviousRequestEntry {
	return { assistantEntryId: "r2", recalledIds: ["a1"], blockState: "cached", heldBack: 1_480, ...overrides };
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

/**
 * A record store over a fixed file and path. Its path read can be made to throw for one custom type,
 * and it serves predecessor entries on the path and file-only ones in the file, as the two reads see them.
 */
function recordsOf(input: {
	fileRecords?: readonly unknown[];
	fileSummaries?: readonly unknown[];
	filePredecessors?: readonly unknown[];
	pathRecords?: readonly { entryId: string; data: unknown }[];
	pathPredecessors?: readonly unknown[];
	readThrowsFor?: string;
}): RecordStore {
	return {
		append: () => {},
		readFile: (customType) => {
			if (customType === TAIKNR_ROUND_RECORD_TYPE) return [...(input.fileRecords ?? [])];
			if (customType === TAIKNR_SUMMARY_ENTRY_TYPE) return [...(input.fileSummaries ?? [])];
			if (customType === TAIKNR_PREVIOUS_REQUEST_TYPE) return [...(input.filePredecessors ?? [])];
			return [];
		},
		readPath: (customType) => {
			if (input.readThrowsFor === customType) throw new Error(`${customType} read failed`);
			if (customType === TAIKNR_ROUND_RECORD_TYPE) return [...(input.pathRecords ?? [])];
			if (customType === TAIKNR_PREVIOUS_REQUEST_TYPE) {
				return (input.pathPredecessors ?? []).map((data, index) => ({ entryId: `e${index + 1}`, data }));
			}
			return [];
		},
	};
}

/** A summary state that records each restore and keeps what it was seeded with. */
function summaryOf(seeded?: { key: string; text: string }) {
	const restored: { key: string; text: string }[] = [];
	let current = seeded;
	const summary: ConversationSummaryState = {
		current: () => current,
		write: async () => ({ outcome: "failed", text: undefined, canCommit: () => false, complete: () => {} }),
		cancel: () => {},
		restore: (key?: string, text?: string) => {
			if (key === undefined || text === undefined) {
				current = undefined;
				return;
			}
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

test("read-only start matches first activation without folding saved totals twice", () => {
	const path = [user("u1"), toolResult("a1"), assistant("r2", usageOf({ input: 100 }))];
	const onPath = recordOf({ heldBack: 100 }, { turnOrdinal: 3, recalledTurns: { a1: 2 } });
	const offPath = recordOf({ heldBack: 200 }, { turnOrdinal: 9, recalledTurns: {} });
	const records = recordsOf({
		fileRecords: [onPath, offPath],
		pathRecords: [{ entryId: "r2", data: onPath }],
		pathPredecessors: [predecessorOf({ heldBack: -20 })],
		fileSummaries: [{ assistantEntryId: "r2", text: "saved", spendDollars: 0.25 }],
	});
	const sessionReader = readerOf({
		path,
		batches: [[archived("a1")], [{ ...archived("a1"), rawText: "new" }]],
		newestAssistantEntryId: "r2",
		latestPromptKey: "prompt",
	});
	const deps = { records, sessionReader, estimator: ESTIMATOR };
	const seeded = { ...emptyState(), fileTotals: { ...emptyState().fileTotals, heldBack: 999 } };
	const conversation = holderOf(seeded);
	const store = new InMemoryArchiveStore();
	const { summary } = summaryOf({ key: "prior", text: "prior" });

	const opening = deriveStart(deps);
	expect(conversation.current()).toEqual(seeded);
	expect(store.getAll()).toEqual([]);
	expect(summary.current()).toEqual({ key: "prior", text: "prior" });
	expect(opening.state.fileTotals.heldBack).toBe(300);
	expect(opening.state.fileTotals.spendDollars).toBe(0.25);
	expect(opening.items.map((item) => item.rawText)).toEqual(["new"]);
	expect(opening.state.previousRequest).toEqual({
		entryId: "r2",
		provider: "anthropic",
		model: "claude-opus-5-5",
		timestampMs: 1000,
		usage: usageOf({ input: 100 }),
		valid: true,
		heldBack: -20,
		blockState: "cached",
		recalledIds: ["a1"],
		sigma: undefined,
		origin: "rebuilt",
	});
	expect(opening.state.sigma.size).toBe(0);
	expect(opening.state.openingKey).toBeUndefined();
	expect(opening.state.pendingItems).toEqual([]);
	expect(opening.state.round).toEqual(emptyState().round);

	restoreConversation({ kind: "start", summary }, { ...deps, conversation, store });
	expect(conversation.current().fileTotals.heldBack).toBe(300);
	expect(conversation.current().fileTotals).toEqual(opening.state.fileTotals);
	expect(store.getAll()).toEqual(opening.items);
	expect(summary.current()).toEqual({ key: "r2", text: "saved" });
});

test("opening and operational start share compaction pruning and marked survivors", () => {
	const path = [
		user("u1"),
		toolResult("a1"),
		user("u2"),
		toolResult("a2"),
		compaction("c1", "u2"),
		user("u3"),
		compaction("c2", "u3"),
	];
	const record = recordOf({ heldBack: 100 }, { turnOrdinal: 7, recalledTurns: { a1: 1, a2: 2 } });
	const deps = {
		records: recordsOf({ pathRecords: [{ entryId: "u3", data: record }], fileRecords: [record] }),
		sessionReader: readerOf({ path, batches: [[archived("a1"), archived("a2")]] }),
		estimator: ESTIMATOR,
	};
	const opening = deriveStart(deps);
	const conversation = holderOf(emptyState());
	const store = new InMemoryArchiveStore();
	const { summary } = summaryOf();
	restoreConversation({ kind: "start", summary }, { ...deps, conversation, store });
	expect(opening.items.map((item) => item.id)).toEqual(["a2"]);
	expect(opening.state.marks.get("a2")).toEqual({ turn: 7, recalledTurns: 2 });
	expect(opening.state.marks.has("a1")).toBe(false);
	expect(opening.state.recalledTurns).toEqual({ a2: 2 });
	expect(store.getAll()).toEqual(opening.items);
	expect(conversation.current().marks).toEqual(opening.state.marks);
	expect(conversation.current().fileTotals).toEqual(opening.state.fileTotals);
});

test("read-only start on empty history yields empty state and no items", () => {
	const opening = deriveStart({ records: recordsOf({}), sessionReader: readerOf({ path: [] }), estimator: ESTIMATOR });
	expect(opening).toEqual({ state: emptyState(), items: [] });
});

test("read-only start ignores unmatched older predecessor records", () => {
	const opening = deriveStart({
		records: recordsOf({ pathPredecessors: [predecessorOf({ assistantEntryId: "r1" })] }),
		sessionReader: readerOf({
			path: [assistant("r1", usageOf({ input: 100 })), assistant("r2", usageOf({ input: 200 }))],
		}),
		estimator: ESTIMATOR,
	});
	expect(opening.state.previousRequest).toBeUndefined();
});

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

test("a fork folds only its copied file records once on each start", () => {
	const first = recordOf({ heldBack: 100, spendDollars: 0.1 }, { turnOrdinal: 3, recalledTurns: {} });
	const second = recordOf({ heldBack: 250, spendDollars: 0.2 }, { turnOrdinal: 7, recalledTurns: {} });
	const conversation = holderOf(emptyState());
	const { summary } = summaryOf();
	const deps = {
		conversation,
		store: new InMemoryArchiveStore(),
		records: recordsOf({
			fileRecords: [first, second],
			pathRecords: [
				{ entryId: "r1", data: first },
				{ entryId: "r2", data: second },
			],
		}),
		sessionReader: readerOf({ path: [user("u1"), assistant("r1"), assistant("r2")] }),
		estimator: ESTIMATOR,
	};
	for (let start = 0; start < 2; start++) {
		restoreConversation({ kind: "start", summary }, deps);
		expect(conversation.current().fileTotals.heldBack).toBe(350);
		expect(conversation.current().fileTotals.spendDollars).toBeCloseTo(0.3);
		expect(conversation.current().turnOrdinal).toBe(7);
	}
});

test("a first activation folds file totals without carrying prior session work", () => {
	const conversation = holderOf({
		...emptyState(),
		turnOrdinal: 9,
		round: deltasOf({ heldBack: 25 }),
		pendingItems: [pendingItem("old")],
	});
	const { summary } = summaryOf();
	const persisted = recordOf({ heldBack: 100 }, { turnOrdinal: 4, recalledTurns: {} });
	restoreConversation(
		{ kind: "start", summary },
		{
			conversation,
			store: new InMemoryArchiveStore(),
			records: recordsOf({ fileRecords: [persisted], pathRecords: [{ entryId: "r1", data: persisted }] }),
			sessionReader: readerOf({ path: [user("u1"), assistant("r1")] }),
			estimator: ESTIMATOR,
		},
	);

	expect(conversation.current().fileTotals.heldBack).toBe(100);
	expect(conversation.current().turnOrdinal).toBe(4);
	expect(conversation.current().round).toEqual(emptyState().round);
	expect(conversation.current().pendingItems).toEqual([]);
});

test("an activation continuing from its anchor retains live work rather than the last path record", () => {
	const conversation = holderOf({
		...emptyState(),
		turnOrdinal: 9,
		recalledTurns: { a1: 5 },
		round: deltasOf({ heldBack: 25 }),
	});
	const { summary } = summaryOf();
	const persisted = recordOf({ heldBack: 100 }, { turnOrdinal: 4, recalledTurns: { a1: 1 } });

	restoreConversation(
		{ kind: "resume", anchorLeafId: "u1", summary },
		{
			conversation,
			store: new InMemoryArchiveStore(),
			records: recordsOf({ pathRecords: [{ entryId: "r1", data: persisted }] }),
			sessionReader: readerOf({ path: [user("u1"), assistant("r1")], batches: [[archived("a1")]] }),
			estimator: ESTIMATOR,
		},
	);

	expect(conversation.current().turnOrdinal).toBe(9);
	expect(conversation.current().recalledTurns).toEqual({ a1: 5 });
	expect(conversation.current().round.heldBack).toBe(25);
});

test.each([undefined, "missing"])("an absent or off-path anchor %s restores the target snapshot", (anchorLeafId) => {
	const conversation = holderOf({ ...emptyState(), turnOrdinal: 9, recalledTurns: { a1: 5 } });
	const { summary } = summaryOf();
	const persisted = recordOf({}, { turnOrdinal: 4, recalledTurns: { a1: 1 } });
	restoreConversation(
		{ kind: "resume", anchorLeafId, summary },
		{
			conversation,
			store: new InMemoryArchiveStore(),
			records: recordsOf({ pathRecords: [{ entryId: "r1", data: persisted }] }),
			sessionReader: readerOf({ path: [user("u1"), assistant("r1")], batches: [[archived("a1")]] }),
			estimator: ESTIMATOR,
		},
	);

	expect(conversation.current().turnOrdinal).toBe(4);
	expect(conversation.current().recalledTurns).toEqual({ a1: 1 });
});

test("a continuing activation retains the live predecessor when it is the last usage-bearing response", () => {
	const prior: PreviousRequest = {
		entryId: "r1",
		provider: "anthropic",
		model: "claude-opus-5-5",
		timestampMs: 1000,
		usage: usageOf({ input: 10 }),
		valid: true,
		heldBack: 5,
		blockState: null,
		recalledIds: [],
		origin: "observed",
		thinkingLevel: "off",
		sigma: undefined,
	};
	const conversation = holderOf({ ...emptyState(), previousRequest: prior });
	const { summary } = summaryOf();
	restoreConversation(
		{ kind: "resume", anchorLeafId: "u1", summary },
		{
			conversation,
			store: new InMemoryArchiveStore(),
			records: recordsOf({}),
			sessionReader: readerOf({ path: [user("u1"), assistant("r1", usageOf({ input: 10 }))] }),
			estimator: ESTIMATOR,
		},
	);

	expect(conversation.current().previousRequest).toEqual(prior);
});

test("a disabled usage-bearing successor replaces the live predecessor by exact path record", () => {
	const prior: PreviousRequest = {
		entryId: "r1",
		provider: "anthropic",
		model: "claude-opus-5-5",
		timestampMs: 1000,
		usage: usageOf({ input: 10 }),
		valid: true,
		heldBack: 5,
		blockState: null,
		recalledIds: [],
		origin: "observed",
		thinkingLevel: "off",
		sigma: undefined,
	};
	const conversation = holderOf({ ...emptyState(), previousRequest: prior });
	const { summary } = summaryOf();
	restoreConversation(
		{ kind: "resume", anchorLeafId: "u1", summary },
		{
			conversation,
			store: new InMemoryArchiveStore(),
			records: recordsOf({ pathPredecessors: [predecessorOf({ assistantEntryId: "r2", heldBack: 20 })] }),
			sessionReader: readerOf({
				path: [user("u1"), assistant("r1", usageOf({ input: 10 })), assistant("r2", usageOf({ input: 20 }))],
			}),
			estimator: ESTIMATOR,
		},
	);

	expect(conversation.current().previousRequest?.entryId).toBe("r2");
	expect(conversation.current().previousRequest?.heldBack).toBe(20);
	expect(conversation.current().previousRequest?.origin).toBe("rebuilt");
});

test("a disabled successor without its own predecessor clears the live predecessor without incrementing path state", () => {
	const prior: PreviousRequest = {
		entryId: "r1",
		provider: "anthropic",
		model: "claude-opus-5-5",
		timestampMs: 1000,
		usage: usageOf({ input: 10 }),
		valid: true,
		heldBack: 5,
		blockState: null,
		recalledIds: [],
		origin: "observed",
		thinkingLevel: "off",
		sigma: undefined,
	};
	const conversation = holderOf({
		...emptyState(),
		turnOrdinal: 9,
		recalledTurns: { a1: 5, absent: 7 },
		previousRequest: prior,
	});
	const persisted = recordOf({}, { turnOrdinal: 4, recalledTurns: { a1: 1 } });
	const { summary } = summaryOf();
	restoreConversation(
		{ kind: "resume", anchorLeafId: "u1", summary },
		{
			conversation,
			store: new InMemoryArchiveStore(),
			records: recordsOf({
				pathRecords: [{ entryId: "r1", data: persisted }],
				pathPredecessors: [predecessorOf({ assistantEntryId: "r1" })],
			}),
			sessionReader: readerOf({
				path: [
					user("u1"),
					assistant("r1", usageOf({ input: 10 })),
					assistant("r2", usageOf({ input: 20, costTotal: 2 })),
				],
				batches: [[archived("a1")]],
			}),
			estimator: ESTIMATOR,
		},
	);

	expect(conversation.current().turnOrdinal).toBe(9);
	expect(conversation.current().recalledTurns).toEqual({ a1: 5 });
	expect(conversation.current().previousRequest).toBeUndefined();
});

test("navigation to a response rebuilds only its exact predecessor entry", () => {
	const conversation = holderOf(emptyState());
	const { summary } = summaryOf();
	restoreConversation(
		{ kind: "resume", anchorLeafId: "lost", summary },
		{
			conversation,
			store: new InMemoryArchiveStore(),
			records: recordsOf({ pathPredecessors: [predecessorOf({ assistantEntryId: "r1" })] }),
			sessionReader: readerOf({
				path: [user("u1"), assistant("r1", usageOf({ input: 10 })), assistant("r2", usageOf({ input: 20 }))],
			}),
			estimator: ESTIMATOR,
		},
	);

	expect(conversation.current().previousRequest).toBeUndefined();
});

test("the next settled record after resume retains live accrual and writes the reconciled predecessor", () => {
	const prior: PreviousRequest = {
		entryId: "r1",
		provider: "anthropic",
		model: "claude-opus-5-5",
		timestampMs: 1000,
		usage: usageOf({ input: 10 }),
		valid: true,
		heldBack: 5,
		blockState: null,
		recalledIds: ["a1"],
		origin: "observed",
		thinkingLevel: "off",
		sigma: undefined,
	};
	const conversation = holderOf({
		...emptyState(),
		turnOrdinal: 9,
		previousRequest: prior,
		round: deltasOf({ heldBack: 25 }),
	});
	const appended: { type: string; data: unknown }[] = [];
	const records: RecordStore = {
		...recordsOf({}),
		append: (type, data) => appended.push({ type, data }),
	};
	const { summary } = summaryOf();
	restoreConversation(
		{ kind: "resume", anchorLeafId: "u1", summary },
		{
			conversation,
			store: new InMemoryArchiveStore(),
			records,
			sessionReader: readerOf({ path: [user("u1"), assistant("r1", usageOf({ input: 10 }))] }),
			estimator: ESTIMATOR,
		},
	);
	settleRoundRecord({ conversation, records });

	expect(appended).toEqual([
		{ type: TAIKNR_ROUND_RECORD_TYPE, data: recordOf({ heldBack: 25 }, { turnOrdinal: 9, recalledTurns: {} }) },
		{
			type: TAIKNR_PREVIOUS_REQUEST_TYPE,
			data: predecessorOf({ assistantEntryId: "r1", heldBack: 5, blockState: null }),
		},
	]);
});

test("resume restores only the summary keyed to the newest assistant entry", () => {
	const { summary } = summaryOf({ key: "old", text: "old text" });
	restoreConversation(
		{ kind: "resume", anchorLeafId: "u1", summary },
		{
			conversation: holderOf(emptyState()),
			store: new InMemoryArchiveStore(),
			records: recordsOf({
				fileSummaries: [
					{ assistantEntryId: "r1", text: "matching", spendDollars: 0.25 },
					{ assistantEntryId: "other", text: "newer but wrong", spendDollars: 0.5 },
				],
			}),
			sessionReader: readerOf({ path: [user("u1"), assistant("r1")], newestAssistantEntryId: "r1" }),
			estimator: ESTIMATOR,
		},
	);

	expect(summary.current()).toEqual({ key: "r1", text: "matching" });
});

test("resume clears a stored summary when the newest assistant has no exact matching entry", () => {
	const { summary } = summaryOf({ key: "old", text: "old text" });
	restoreConversation(
		{ kind: "resume", anchorLeafId: "u1", summary },
		{
			conversation: holderOf(emptyState()),
			store: new InMemoryArchiveStore(),
			records: recordsOf({}),
			sessionReader: readerOf({ path: [user("u1"), assistant("r1")], newestAssistantEntryId: "r1" }),
			estimator: ESTIMATOR,
		},
	);

	expect(summary.current()).toBeUndefined();
});

test("resume onto an empty branch clears path state but preserves live financial accrual", () => {
	const conversation = holderOf({
		...emptyState(),
		turnOrdinal: 9,
		recalledTurns: { a1: 5 },
		round: deltasOf({ heldBack: 25 }),
	});
	const store = new InMemoryArchiveStore();
	store.addBatch([{ ...archived("a1"), stubSize: 20, outputSize: 100, measured: true }]);
	const { summary } = summaryOf({ key: "old", text: "old text" });
	restoreConversation(
		{ kind: "resume", anchorLeafId: undefined, summary },
		{ conversation, store, records: recordsOf({}), sessionReader: readerOf({ path: [] }), estimator: ESTIMATOR },
	);

	expect(conversation.current().turnOrdinal).toBe(0);
	expect(conversation.current().recalledTurns).toEqual({});
	expect(conversation.current().round.heldBack).toBe(25);
	expect(store.getAll()).toEqual([]);
	expect(summary.current()).toBeUndefined();
});

test("a failed resume leaves the archive, live state and summary untouched", () => {
	const seeded = { ...emptyState(), turnOrdinal: 9, round: deltasOf({ heldBack: 25 }) };
	const conversation = holderOf(seeded);
	const store = new InMemoryArchiveStore();
	store.addBatch([{ ...archived("a1"), stubSize: 20, outputSize: 100, measured: true }]);
	const { summary } = summaryOf({ key: "old", text: "old text" });
	const reader = readerOf({ path: [user("u1")], batches: [[archived("a2")]] });

	expect(() =>
		restoreConversation(
			{ kind: "resume", anchorLeafId: "u1", summary },
			{
				conversation,
				store,
				records: recordsOf({}),
				sessionReader: {
					...reader,
					path: () => {
						throw new Error("branch read failed");
					},
				},
				estimator: ESTIMATOR,
			},
		),
	).toThrow("branch read failed");
	expect(conversation.current()).toEqual(seeded);
	expect(store.getAll().map((item) => item.id)).toEqual(["a1"]);
	expect(summary.current()).toEqual({ key: "old", text: "old text" });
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

test("a tree jump matching no predecessor entry keeps the file totals and the accrual and empties the previous request", () => {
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
				records: recordsOf({ readThrowsFor: TAIKNR_ROUND_RECORD_TYPE }),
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

test("continuing after compaction prunes staged items while retaining the live turn and accrual", () => {
	const conversation = holderOf({
		...emptyState(),
		turnOrdinal: 7,
		round: deltasOf({ heldBack: 25 }),
		pendingItems: [pendingItem("p1"), pendingItem("p2"), pendingItem("p3")],
	});
	const { summary } = summaryOf();
	restoreConversation(
		{ kind: "resume", anchorLeafId: "u1", summary },
		{
			conversation,
			store: new InMemoryArchiveStore(),
			records: recordsOf({}),
			sessionReader: readerOf({ path: twoCompactionPendingPath() }),
			estimator: ESTIMATOR,
		},
	);

	expect(conversation.current().pendingItems.map((entry) => entry.id)).toEqual(["p2", "p3"]);
	expect(conversation.current().marks.get("p2")).toEqual({ turn: 0, recalledTurns: 0 });
	expect(conversation.current().turnOrdinal).toBe(7);
	expect(conversation.current().round.heldBack).toBe(25);
});

test("a continued two-compaction path retains only live tally for held committed items", () => {
	const path = [
		toolResult("p1"),
		toolResult("a1"),
		user("u1"),
		compaction("c1", "u1"),
		toolResult("p2"),
		toolResult("a2"),
		user("u2"),
		toolResult("p3"),
		toolResult("a3"),
		compaction("c2", "u2"),
	];
	const conversation = holderOf({
		...emptyState(),
		turnOrdinal: 9,
		recalledTurns: { a1: 2, a2: 5, a3: 7, p2: 11 },
		pendingItems: [pendingItem("p1"), pendingItem("p2"), pendingItem("p3")],
	});
	const persisted = recordOf({}, { turnOrdinal: 4, recalledTurns: { a2: 1, a3: 1 } });
	const store = new InMemoryArchiveStore();
	const { summary } = summaryOf();
	restoreConversation(
		{ kind: "resume", anchorLeafId: "u1", summary },
		{
			conversation,
			store,
			records: recordsOf({ pathRecords: [{ entryId: "u2", data: persisted }] }),
			sessionReader: readerOf({ path, batches: [[archived("a1"), archived("a2"), archived("a3")]] }),
			estimator: ESTIMATOR,
		},
	);
	const state = conversation.current();
	expect(state.pendingItems.map((item) => item.id)).toEqual(["p2", "p3"]);
	expect(state.marks.has("p2")).toBe(true);
	expect(state.marks.has("a2")).toBe(true);
	expect(store.getAll().map((item) => item.id)).toEqual(["a2", "a3"]);
	expect(state.turnOrdinal).toBe(9);
	expect(state.recalledTurns).toEqual({ a2: 5, a3: 7 });
});

test("a restored marked item contributes no stub credit and its recall makes held back negative", () => {
	const conversation = holderOf(emptyState());
	const store = new InMemoryArchiveStore();
	const { summary } = summaryOf();
	const item: ArchivedItem = { ...archived("a1"), outputSize: 100, stubSize: 10, measured: false };
	restoreConversation(
		{ kind: "resume", anchorLeafId: "a1", summary },
		{
			conversation,
			store,
			records: recordsOf({}),
			sessionReader: readerOf({ path: [toolResult("a1"), user("u1"), compaction("c1", "u1")], batches: [[item]] }),
			estimator: ESTIMATOR,
		},
	);
	const views = itemViews(store.getAll(), new Set(["a1"]), conversation.current().marks);
	expect(views).toHaveLength(1);
	expect(views[0].mark).toBeDefined();
	expect(turnHeldBack(views, [])).toBe(0);
	expect(turnHeldBack(views, ["a1"])).toBe(-100);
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

/** The predecessor a start or tree restore on the given path rebuilds, over one holding fixture. */
function restoredPredecessor(input: {
	path: readonly PathEntry[];
	kind?: "start" | "tree";
	records?: Parameters<typeof recordsOf>[0];
}): PreviousRequest | undefined {
	const conversation = holderOf(emptyState());
	const { summary } = summaryOf();
	const deps = {
		conversation,
		store: new InMemoryArchiveStore(),
		records: recordsOf(input.records ?? {}),
		sessionReader: readerOf({ path: input.path }),
		estimator: ESTIMATOR,
	};
	if (input.kind === "tree") restoreConversation({ kind: "tree", summary }, deps);
	else restoreConversation({ kind: "start", summary }, deps);
	return conversation.current().previousRequest;
}

test("A24 a start rebuilds every field of the predecessor from its on-path entry, never from the file", () => {
	const path = [user("u1"), assistant("r1"), toolResult("a1"), assistant("r2", usageOf({ input: 1_000, output: 20 }))];
	const previous = restoredPredecessor({
		path,
		records: {
			pathPredecessors: [predecessorOf()],
			filePredecessors: [predecessorOf({ heldBack: 999, recalledIds: [] })],
		},
	});

	expect(previous).toEqual({
		entryId: "r2",
		provider: "anthropic",
		model: "claude-opus-5-5",
		timestampMs: 1_000,
		usage: usageOf({ input: 1_000, output: 20 }),
		valid: true,
		heldBack: 1_480,
		blockState: "cached",
		recalledIds: ["a1"],
		// σ is what the path up to *p* gives: r1 carries no usage, so r2's own 1,000 read prompt is 500.
		sigma: 500,
		origin: "rebuilt",
	});
	// A rebuilt predecessor records no thinking level, so the warmer is never asked to replay it.
	expect(previous !== undefined && "thinkingLevel" in previous).toBe(false);

	// An entry the file holds and the path does not rebuilds nothing.
	expect(restoredPredecessor({ path, records: { filePredecessors: [predecessorOf()] } })).toBeUndefined();
});

test("A25 a tree jump rebuilds the predecessor from the restored path's own entry", () => {
	const path = [user("u1"), assistant("r1", usageOf({ input: 500, output: 10 }))];
	const previous = restoredPredecessor({
		kind: "tree",
		path,
		records: {
			pathPredecessors: [
				predecessorOf({ assistantEntryId: "r1", heldBack: -20, blockState: null, recalledIds: ["a1"] }),
			],
		},
	});

	expect(previous?.entryId).toBe("r1");
	expect(previous?.heldBack).toBe(-20);
	expect(previous?.origin).toBe("rebuilt");
});

test("A26 the rebuilt σ is the predecessor's own compaction epoch, and an absent one is legal", () => {
	const p = assistant("r2", usageOf({ input: 0, output: 10, cacheRead: 4_000 }));
	const afterCompaction = restoredPredecessor({
		path: [user("u1"), p, toolResult("a1"), compaction("k1", "a1")],
		records: { pathPredecessors: [predecessorOf()] },
	});

	// *p* read its whole 4,000-token prompt from the cache, so its own epoch's σ is 4,000; the path's
	// latest epoch holds no response at all, so a whole-path read would have given nothing.
	expect(afterCompaction?.sigma).toBe(4_000);

	// A predecessor whose epoch holds no valid response has no σ, and the restore still succeeds.
	const aborted = assistant("r2", usageOf({ input: 200 }), { stopReason: "aborted" });
	const withoutSigma = restoredPredecessor({
		path: [user("u1"), aborted],
		records: { pathPredecessors: [predecessorOf()] },
	});

	expect(withoutSigma?.entryId).toBe("r2");
	expect(withoutSigma?.sigma).toBeUndefined();
	expect(withoutSigma?.valid).toBe(false);
});

test("A27 the predecessor is the last response carrying usage, whatever its stop reason", () => {
	const earlier = predecessorOf({ assistantEntryId: "r1", recalledIds: [] });
	const later = predecessorOf({ assistantEntryId: "r2", recalledIds: [] });
	const valid = assistant("r1", usageOf({ input: 1_000, output: 20 }));
	const entries = { pathPredecessors: [earlier, later] };

	const aborted = assistant("r2", usageOf({ input: 200 }), { stopReason: "aborted" });
	const errored = restoredPredecessor({ path: [user("u1"), valid, aborted], records: entries });
	expect(errored?.entryId).toBe("r2");
	expect(errored?.valid).toBe(false);

	// A trailing response with no usage is skipped, and the one before it is the predecessor.
	const trailing = restoredPredecessor({ path: [user("u1"), valid, assistant("r2")], records: entries });
	expect(trailing?.entryId).toBe("r1");
	expect(trailing?.valid).toBe(true);

	// A response whose usage the intake would refuse is skipped for the one before it.
	const refused = assistant("r2", usageOf({ input: 200, cacheRead: -1 }));
	const skipped = restoredPredecessor({ path: [user("u1"), valid, refused], records: entries });
	expect(skipped?.entryId).toBe("r1");
});

test("an opening skips a trailing zero-usage response when rebuilding the predecessor", () => {
	const path = [user("u1"), assistant("r1", usageOf({ input: 1_000, output: 20 })), assistant("r2")];
	const records = recordsOf({
		pathPredecessors: [predecessorOf({ assistantEntryId: "r1" }), predecessorOf({ assistantEntryId: "r2" })],
	});
	const opening = deriveStart({ records, sessionReader: readerOf({ path }), estimator: ESTIMATOR });
	expect(opening.state.previousRequest?.entryId).toBe("r1");
});

test("A28 a newer malformed matching entry is skipped and the earlier well-formed one rebuilds", () => {
	const previous = restoredPredecessor({
		path: [user("u1"), assistant("r2", usageOf({ input: 1_000 }))],
		records: {
			pathPredecessors: [
				predecessorOf({ heldBack: 40 }),
				{ ...predecessorOf({ heldBack: 90 }), blockState: "elsewhere" },
			],
		},
	});

	expect(previous?.heldBack).toBe(40);
});

test("A29 a negative held-back count and a null placement round-trip through a restore", () => {
	const previous = restoredPredecessor({
		path: [user("u1"), assistant("r2", usageOf({ input: 1_000 })), toolResult("a1")],
		records: {
			pathPredecessors: [predecessorOf({ heldBack: -20, blockState: null, recalledIds: ["a1"] })],
		},
	});

	expect(previous?.heldBack).toBe(-20);
	expect(previous?.blockState).toBeNull();
	expect(previous?.recalledIds).toEqual(["a1"]);
});

test("A30 no match rebuilds no predecessor, and nothing scans back to an earlier response", () => {
	const earlier = assistant("r1", usageOf({ input: 900, output: 10 }));
	const p = assistant("r2", usageOf({ input: 1_000, output: 20 }));
	const forEarlier = { pathPredecessors: [predecessorOf({ assistantEntryId: "r1" })] };

	// A tree jump onto *p* itself: *p*'s settlement entry is off the path, and an entry keyed to the
	// response before it is not *p*'s, so nothing is restored rather than scanning back.
	expect(restoredPredecessor({ kind: "tree", path: [user("u1"), earlier, p], records: forEarlier })).toBeUndefined();
	// A tree jump onto a mid-run response, which no entry is keyed to.
	expect(restoredPredecessor({ kind: "tree", path: [user("u1"), earlier], records: {} })).toBeUndefined();
	// A session written before this change, and a run that never settled: no predecessor entry at all.
	expect(restoredPredecessor({ path: [user("u1"), earlier, p] })).toBeUndefined();
	// A failed entry write: the path holds the run's settled round record and *p* alone.
	expect(
		restoredPredecessor({
			path: [user("u1"), earlier, p, toolResult("a1")],
			records: { pathRecords: [{ entryId: "e1", data: recordOf({}, { turnOrdinal: 3, recalledTurns: {} }) }] },
		}),
	).toBeUndefined();
	// A fork or clone that changed the ids, so the entry's key names no response on the path.
	expect(
		restoredPredecessor({
			path: [user("u1"), assistant("r2x", usageOf({ input: 1_000, output: 20 }))],
			records: { pathPredecessors: [predecessorOf()] },
		}),
	).toBeUndefined();
	// A branch with no assistant entry carrying usage.
	expect(
		restoredPredecessor({ path: [user("u1"), assistant("r1")], records: { pathPredecessors: [predecessorOf()] } }),
	).toBeUndefined();
});

test("a predecessor read that throws leaves the store and the state as they were", () => {
	const path = [user("u1"), assistant("r1", usageOf({ input: 1_000, output: 20 }))];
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
				records: recordsOf({ readThrowsFor: TAIKNR_PREVIOUS_REQUEST_TYPE }),
				sessionReader: readerOf({ path, batches: [[archived("a2")]] }),
				estimator: ESTIMATOR,
			},
		),
	).toThrow(`${TAIKNR_PREVIOUS_REQUEST_TYPE} read failed`);

	expect(conversation.current()).toEqual(seeded);
	expect(store.getAll().map((item) => item.id)).toEqual(["a1"]);
});
