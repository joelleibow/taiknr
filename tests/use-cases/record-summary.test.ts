import { expect, test } from "vitest";
import { createConversationStateHolder } from "../../src/app/extension/conversation-state-holder.js";
import { type SummaryCallFacts, TAIKNR_SUMMARY_ENTRY_TYPE } from "../../src/domain/conversation-record.js";
import { type ConversationState, emptyState } from "../../src/domain/conversation-state.js";
import type { FailureNotifier, RecordStore, SummaryWriteOutcome } from "../../src/use-cases/ports.js";
import { recordSummary } from "../../src/use-cases/record-summary.js";

/** A holder seeded with the given state: the holder takes no seed argument. */
function holderOf(state: ConversationState) {
	const conversation = createConversationStateHolder();
	conversation.update(() => state);
	return conversation;
}

/** A record store that records every append and can be made to fail. */
function recordingStore(fail = false) {
	const appends: { customType: string; data: unknown }[] = [];
	const store: RecordStore = {
		append(customType, data) {
			if (fail) throw new Error(`${customType} write failed at leaf L1`);
			appends.push({ customType, data });
		},
		readFile: () => [],
		readPath: () => [],
	};
	return { store, appends };
}

/** A notifier that records every message it is asked to show once. */
function recordingNotifier() {
	const messages: string[] = [];
	const notifier: FailureNotifier = {
		notifyOnce(message) {
			messages.push(message);
		},
	};
	return { notifier, messages };
}

const REPORTED: SummaryCallFacts = { spendDollars: 0.0021 };
const UNREPORTED: SummaryCallFacts = {
	unreportedCall: { sentSize: 2_000, provider: "anthropic", model: "claude", kind: "chat" },
};
const UNPRICED: SummaryCallFacts = { unpriced: true };

test("a stored summary is appended once and its facts enter the file totals", () => {
	const { store, appends } = recordingStore();
	const { notifier } = recordingNotifier();
	const conversation = holderOf(emptyState());

	recordSummary(
		{ assistantEntryId: "r2", text: "Goal: ship it", facts: REPORTED, outcome: "stored" },
		{ conversation, records: store, invalidFact: notifier, writeFailed: notifier },
	);

	expect(appends).toHaveLength(1);
	expect(appends[0]?.customType).toBe(TAIKNR_SUMMARY_ENTRY_TYPE);
	expect(appends[0]?.data).toEqual({ assistantEntryId: "r2", text: "Goal: ship it", spendDollars: 0.0021 });
	expect(conversation.current().fileTotals.spendDollars).toBeCloseTo(0.0021, 12);
	expect(conversation.current().round.spendDollars).toBe(0);
});

test("an unreported summary call is appended as its own shape and joins the file's calls", () => {
	const { store, appends } = recordingStore();
	const { notifier } = recordingNotifier();
	const conversation = holderOf(emptyState());

	recordSummary(
		{ assistantEntryId: "r2", text: "Goal: ship it", facts: UNREPORTED, outcome: "stored" },
		{ conversation, records: store, invalidFact: notifier, writeFailed: notifier },
	);

	expect(appends[0]?.data).toEqual({
		assistantEntryId: "r2",
		text: "Goal: ship it",
		unreportedCall: { sentSize: 2_000, provider: "anthropic", model: "claude", kind: "chat" },
	});
	expect(conversation.current().fileTotals.unreportedCalls).toEqual([UNREPORTED.unreportedCall]);
});

test("an unpriced summary call is appended as its own shape and raises the file's count", () => {
	const { store, appends } = recordingStore();
	const { notifier } = recordingNotifier();
	const conversation = holderOf(emptyState());

	recordSummary(
		{ assistantEntryId: "r2", text: "Goal: ship it", facts: UNPRICED, outcome: "stored" },
		{ conversation, records: store, invalidFact: notifier, writeFailed: notifier },
	);

	expect(appends[0]?.data).toEqual({ assistantEntryId: "r2", text: "Goal: ship it", unpriced: true });
	expect(conversation.current().fileTotals.unpricedCalls).toBe(1);
});

test("a cancelled summary with text still writes no entry and its facts go to the accrual", () => {
	const { store, appends } = recordingStore();
	const { notifier } = recordingNotifier();
	const conversation = holderOf(emptyState());

	recordSummary(
		{ assistantEntryId: "r2", text: "Goal: ship it", facts: REPORTED, outcome: "cancelled" },
		{ conversation, records: store, invalidFact: notifier, writeFailed: notifier },
	);

	expect(appends).toHaveLength(0);
	const state = conversation.current();
	expect(state.round.spendDollars).toBeCloseTo(0.0021, 12);
	expect(state.round.cancelledSummaries).toBe(1);
	expect(state.fileTotals.spendDollars).toBe(0);
});

test("superseded, shutdown and failed each send the facts to the accrual without counting a cancel", () => {
	const outcomes: SummaryWriteOutcome[] = ["superseded", "shutdown", "failed"];
	for (const outcome of outcomes) {
		const { store, appends } = recordingStore();
		const { notifier } = recordingNotifier();
		const conversation = holderOf(emptyState());

		recordSummary(
			{ assistantEntryId: "r2", text: "Goal: ship it", facts: REPORTED, outcome },
			{ conversation, records: store, invalidFact: notifier, writeFailed: notifier },
		);

		expect(appends).toHaveLength(0);
		expect(conversation.current().round.spendDollars).toBeCloseTo(0.0021, 12);
		expect(conversation.current().round.cancelledSummaries).toBe(0);
	}
});

test("a stored summary whose append throws sends its facts to the accrual and reports the type", () => {
	const { store, appends } = recordingStore(true);
	const { notifier, messages } = recordingNotifier();
	const conversation = holderOf(emptyState());

	recordSummary(
		{ assistantEntryId: "r2", text: "Goal: ship it", facts: REPORTED, outcome: "stored" },
		{ conversation, records: store, invalidFact: notifier, writeFailed: notifier },
	);

	expect(appends).toHaveLength(0);
	const state = conversation.current();
	expect(state.fileTotals.spendDollars).toBe(0);
	expect(state.round.spendDollars).toBeCloseTo(0.0021, 12);
	expect(messages).toHaveLength(1);
	expect(messages[0]).toContain(TAIKNR_SUMMARY_ENTRY_TYPE);
});

test("a call that made no provider request records nothing", () => {
	const { store, appends } = recordingStore();
	const { notifier } = recordingNotifier();
	const conversation = holderOf(emptyState());

	recordSummary(
		{ assistantEntryId: "r2", text: "Goal: ship it", facts: undefined, outcome: "stored" },
		{ conversation, records: store, invalidFact: notifier, writeFailed: notifier },
	);

	expect(appends).toHaveLength(0);
	expect(conversation.current()).toEqual(emptyState());
});

test("a stored summary with no usable text writes no entry and its facts go to the accrual", () => {
	const { store, appends } = recordingStore();
	const { notifier } = recordingNotifier();
	const conversation = holderOf(emptyState());

	recordSummary(
		{ assistantEntryId: "r2", text: undefined, facts: REPORTED, outcome: "stored" },
		{ conversation, records: store, invalidFact: notifier, writeFailed: notifier },
	);

	expect(appends).toHaveLength(0);
	expect(conversation.current().round.spendDollars).toBeCloseTo(0.0021, 12);
	expect(conversation.current().fileTotals.spendDollars).toBe(0);
});

test("a summary fact that is not a fact is refused, not applied", () => {
	const { store, appends } = recordingStore();
	const { notifier, messages } = recordingNotifier();
	const conversation = holderOf(emptyState());

	recordSummary(
		{ assistantEntryId: "r2", text: "Goal: ship it", facts: { spendDollars: -1 }, outcome: "stored" },
		{ conversation, records: store, invalidFact: notifier, writeFailed: notifier },
	);

	expect(appends).toHaveLength(0);
	expect(conversation.current()).toEqual(emptyState());
	expect(messages).toHaveLength(1);
	expect(messages[0]).toContain("spendDollars");
});
