import { expect, test } from "vitest";
import { createConversationStateHolder } from "../../src/app/extension/conversation-state-holder.js";
import type { ArchivedItem } from "../../src/domain/archived-output.js";
import { addDeltas, type RoundDeltas, TAIKNR_ROUND_RECORD_TYPE } from "../../src/domain/conversation-record.js";
import { type ConversationState, emptyState } from "../../src/domain/conversation-state.js";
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
