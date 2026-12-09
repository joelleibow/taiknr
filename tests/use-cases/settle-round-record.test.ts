import { expect, test } from "vitest";
import { createConversationStateHolder } from "../../src/app/extension/conversation-state-holder.js";
import type { ArchivedItem } from "../../src/domain/archived-output.js";
import {
	addDeltas,
	type RoundDeltas,
	TAIKNR_PREVIOUS_REQUEST_TYPE,
	TAIKNR_ROUND_RECORD_TYPE,
} from "../../src/domain/conversation-record.js";
import { type ConversationState, emptyState } from "../../src/domain/conversation-state.js";
import type { PreviousRequest } from "../../src/domain/request-facts.js";
import type { RecordStore } from "../../src/use-cases/ports.js";
import { settleRoundRecord } from "../../src/use-cases/settle-round-record.js";

/** An archived item with the sizes a settled run's pending list carries. */
function item(id: string): ArchivedItem {
	return {
		id,
		toolName: "bash",
		argsSummary: "",
		isError: false,
		stub: `[archived ${id}]`,
		rawText: "x",
		stubSize: 20,
		outputSize: 1_500,
		measured: false,
	};
}

/** The previous request a settled run's state holds, with the facts the entry carries. */
function previous(overrides: Partial<PreviousRequest> = {}): PreviousRequest {
	return {
		entryId: "r2",
		provider: "anthropic",
		model: "claude-opus-5-5",
		timestampMs: 1_000,
		usage: { input: 10, output: 20, cacheRead: 1_000, cacheWrite: 0, costTotal: 0.001 },
		valid: true,
		heldBack: -20,
		blockState: null,
		recalledIds: ["aaaa1111"],
		origin: "observed",
		thinkingLevel: "off",
		sigma: undefined,
		...overrides,
	};
}

/** A record store that records every append and reads nothing back. */
function recordingStore(append?: (customType: string, data: unknown) => void) {
	const appends: { customType: string; data: unknown }[] = [];
	const records: RecordStore = {
		append: (customType, data) => {
			if (append !== undefined) append(customType, data);
			appends.push({ customType, data });
		},
		readFile: () => [],
		readPath: () => [],
	};
	return { records, appends };
}

/** A holder seeded with the given state: the holder takes no seed parameter. */
function holderOf(state: ConversationState) {
	const conversation = createConversationStateHolder();
	conversation.update(() => state);
	return conversation;
}

/** A state whose round accrued the given deltas over the empty one. */
function stateWith(round: Partial<RoundDeltas>, overrides: Partial<ConversationState> = {}): ConversationState {
	return { ...emptyState(), ...overrides, round: { ...emptyState().round, ...round } };
}

/** The deltas a settled run's record carries, as a plain comparison value. */
function deltasOf(round: RoundDeltas): RoundDeltas {
	return { ...round };
}

test("a settled run appends one record and moves its deltas to the file totals", () => {
	const round: RoundDeltas = {
		heldBack: 1_480,
		stubSavingDollars: 0.000444,
		rewriteDollars: -0.1,
		recallDollars: -0.2,
		spendDollars: 0.5,
		cancelledSummaries: 1,
		unreportedCalls: [{ kind: "chat", sentSize: 2_000, provider: "anthropic", model: "claude" }],
		unpricedCalls: 2,
	};
	const state = stateWith(round, { turnOrdinal: 12, recalledTurns: { a1: 2 }, pendingItems: [item("a1")] });
	const { records, appends } = recordingStore();
	const conversation = holderOf(state);

	settleRoundRecord({ conversation, records });

	expect(appends).toHaveLength(1);
	expect(appends[0]?.customType).toBe(TAIKNR_ROUND_RECORD_TYPE);
	expect(appends[0]?.data).toEqual({ deltas: deltasOf(round), path: { turnOrdinal: 12, recalledTurns: { a1: 2 } } });

	const next = conversation.current();
	expect(next.round).toEqual(emptyState().round);
	expect(next.fileTotals).toEqual(addDeltas(emptyState().fileTotals, round));
	expect(next.pendingItems).toEqual([item("a1")]);
});

test("a run that accrued nothing still writes one record carrying zeros", () => {
	const { records, appends } = recordingStore();
	const conversation = holderOf(emptyState());

	settleRoundRecord({ conversation, records });

	expect(appends).toHaveLength(1);
	expect(appends[0]?.data).toEqual({
		deltas: emptyState().round,
		path: { turnOrdinal: 0, recalledTurns: {} },
	});
	expect(conversation.current().fileTotals).toEqual(emptyState().fileTotals);
});

test("an append that throws leaves the accrual and the file totals unchanged", () => {
	const round: RoundDeltas = { ...emptyState().round, heldBack: 1_480, spendDollars: 0.5 };
	const state = stateWith(round, { pendingItems: [item("a1")] });
	const { records } = recordingStore(() => {
		throw new Error(`${TAIKNR_ROUND_RECORD_TYPE} write failed at leaf L1`);
	});
	const conversation = holderOf(state);

	expect(() => settleRoundRecord({ conversation, records })).toThrow(
		`${TAIKNR_ROUND_RECORD_TYPE} write failed at leaf L1`,
	);

	const next = conversation.current();
	expect(next.round).toEqual(round);
	expect(next.fileTotals).toEqual(emptyState().fileTotals);
	expect(next.pendingItems).toEqual([item("a1")]);
});

test("a second settle after a failed write covers the lost round's deltas", () => {
	const round: RoundDeltas = { ...emptyState().round, heldBack: 1_480, spendDollars: 0.5 };
	const state = stateWith(round);
	let failed = false;
	const { records, appends } = recordingStore(() => {
		if (failed) return;
		failed = true;
		throw new Error(`${TAIKNR_ROUND_RECORD_TYPE} write failed at leaf L1`);
	});
	const conversation = holderOf(state);

	expect(() => settleRoundRecord({ conversation, records })).toThrow();
	expect(conversation.current().round).toEqual(round);

	settleRoundRecord({ conversation, records });

	// The failed append wrote nothing, so the one record the file holds is the second settle's, and its
	// deltas are the accrual's as they still stood: the lost round's too.
	expect(appends).toHaveLength(1);
	expect(appends[0]?.data).toEqual({ deltas: deltasOf(round), path: { turnOrdinal: 0, recalledTurns: {} } });
	expect(conversation.current().fileTotals).toEqual(addDeltas(emptyState().fileTotals, round));
	expect(conversation.current().round).toEqual(emptyState().round);
});

test("A19 a settled run appends the record, commits the accrual and then appends the predecessor", () => {
	const round: RoundDeltas = { ...emptyState().round, heldBack: 1_480, spendDollars: 0.5 };
	const state = stateWith(round, { previousRequest: previous() });
	const conversation = holderOf(state);
	// Each append sees the state as it stands when it is written, so the order names the commit.
	const seen: { customType: string; data: unknown; fileHeldBack: number }[] = [];
	const { records } = recordingStore();
	const store: RecordStore = {
		...records,
		append: (customType, data) => {
			seen.push({ customType, data, fileHeldBack: conversation.current().fileTotals.heldBack });
			records.append(customType, data);
		},
	};

	settleRoundRecord({ conversation, records: store });

	expect(seen.map(({ customType }) => customType)).toEqual([TAIKNR_ROUND_RECORD_TYPE, TAIKNR_PREVIOUS_REQUEST_TYPE]);
	expect(seen[1].data).toEqual({
		assistantEntryId: "r2",
		recalledIds: ["aaaa1111"],
		blockState: null,
		heldBack: -20,
	});
	// The round record goes first, so the predecessor's write sees the file totals already carrying it.
	expect(seen[0].fileHeldBack).toBe(0);
	expect(seen[1].fileHeldBack).toBe(1_480);
	expect(conversation.current().round).toEqual(emptyState().round);
});

test("A20 a round-record write that throws writes no predecessor and leaves the accrual authoritative", () => {
	const round: RoundDeltas = { ...emptyState().round, heldBack: 1_480, spendDollars: 0.5 };
	const state = stateWith(round, { previousRequest: previous() });
	const { records, appends } = recordingStore((customType) => {
		if (customType === TAIKNR_ROUND_RECORD_TYPE) {
			throw new Error(`${TAIKNR_ROUND_RECORD_TYPE} write failed at leaf L1`);
		}
	});
	const conversation = holderOf(state);

	expect(() => settleRoundRecord({ conversation, records })).toThrow(
		`${TAIKNR_ROUND_RECORD_TYPE} write failed at leaf L1`,
	);

	expect(appends).toEqual([]);
	expect(conversation.current().round).toEqual(round);
	expect(conversation.current().fileTotals).toEqual(emptyState().fileTotals);
});

test("A21 a predecessor write that throws leaves the committed record and the reset accrual standing", () => {
	const round: RoundDeltas = { ...emptyState().round, heldBack: 1_480, spendDollars: 0.5 };
	const state = stateWith(round, { previousRequest: previous() });
	const { records, appends } = recordingStore((customType) => {
		if (customType === TAIKNR_PREVIOUS_REQUEST_TYPE) {
			throw new Error(`${TAIKNR_PREVIOUS_REQUEST_TYPE} write failed at leaf L1`);
		}
	});
	const conversation = holderOf(state);

	expect(() => settleRoundRecord({ conversation, records })).toThrow(
		`${TAIKNR_PREVIOUS_REQUEST_TYPE} write failed at leaf L1`,
	);

	expect(appends.map(({ customType }) => customType)).toEqual([TAIKNR_ROUND_RECORD_TYPE]);
	expect(conversation.current().round).toEqual(emptyState().round);
	expect(conversation.current().fileTotals).toEqual(addDeltas(emptyState().fileTotals, round));
});

test("A22 a settle with no usage after an earlier one writes the same predecessor entry again", () => {
	const state = stateWith({}, { previousRequest: previous() });
	const { records, appends } = recordingStore();
	const conversation = holderOf(state);

	settleRoundRecord({ conversation, records });
	settleRoundRecord({ conversation, records });

	const predecessors = appends.filter(({ customType }) => customType === TAIKNR_PREVIOUS_REQUEST_TYPE);
	expect(predecessors).toHaveLength(2);
	expect(predecessors[0]?.data).toEqual(predecessors[1]?.data);
	expect(conversation.current().previousRequest).toEqual(previous());
});
