import {
	isValidSummaryEntry,
	type SummaryCallFacts,
	type SummaryEntry,
	TAIKNR_SUMMARY_ENTRY_TYPE,
} from "../domain/conversation-record.js";
import { summaryStored, summaryToAccrual } from "../domain/conversation-state.js";
import type { ConversationStateHolder, FailureNotifier, RecordStore, SummaryWriteOutcome } from "./ports.js";

/** The facts one summarizer call hands over: its key, its text, its accounting and its outcome. */
export interface RecordSummaryInput {
	assistantEntryId: string;
	text: string | undefined;
	facts: SummaryCallFacts | undefined;
	outcome: SummaryWriteOutcome;
}

export interface RecordSummaryDeps {
	conversation: ConversationStateHolder;
	records: RecordStore;
	invalidFact: FailureNotifier;
	writeFailed: FailureNotifier;
	authorized: () => boolean;
}

/**
 * The accounting shape a summary's facts carry, or `undefined` when they are facts. The entry's own
 * validity rule is the one home of the three shapes' checks, so this asks it with a key and text that
 * are always valid and names the shape's own key as the field when it refuses.
 */
function refusedField(facts: SummaryCallFacts): string | undefined {
	const probe: SummaryEntry = { assistantEntryId: "key", text: "text", ...facts };
	if (isValidSummaryEntry(probe)) return undefined;
	return Object.keys(facts)[0] ?? "facts";
}

/** The notice a refused summary fact reports, naming the field and its source. */
function refusal(field: string): string {
	return `taiknr refused a summary's accounting fact. source=summary field=${field}`;
}

/** The notice a failed summary-entry write reports, naming the type and the append's own message. */
function writeFailure(cause: unknown): string {
	const message = cause instanceof Error ? cause.message : String(cause);
	return `taiknr could not write a summary entry. type=${TAIKNR_SUMMARY_ENTRY_TYPE} cause=${message}`;
}

/**
 * Count one summarizer call's accounting facts exactly once, by design §3.3's matrix: a `stored` call
 * whose text is usable appends its entry and, once that append returns, moves its facts into the file
 * totals; every other outcome moves them into the round's accrual and writes no entry, counting a
 * cancellation only when `write` resolved `cancelled`. A failed append reports through its own notice
 * and sends the facts to the accrual, so the next round record carries them. A call that made no
 * provider request hands over no facts and records nothing. No fact is applied before it is validated.
 */
export function recordSummary(input: RecordSummaryInput, deps: RecordSummaryDeps): boolean {
	const { facts, outcome } = input;
	if (facts === undefined) return false;
	const refused = refusedField(facts);
	if (refused !== undefined) {
		if (deps.authorized()) deps.invalidFact.notifyOnce(refusal(refused));
		return false;
	}
	const text = input.text;
	if (outcome === "stored" && text !== undefined && text.length > 0) {
		if (!deps.authorized()) {
			deps.conversation.update((state) => summaryToAccrual(state, facts, false));
			return false;
		}
		try {
			deps.records.append(TAIKNR_SUMMARY_ENTRY_TYPE, { assistantEntryId: input.assistantEntryId, text, ...facts });
		} catch (cause) {
			deps.conversation.update((state) => summaryToAccrual(state, facts, false));
			if (deps.authorized()) deps.writeFailed.notifyOnce(writeFailure(cause));
			return false;
		}
		deps.conversation.update((state) => summaryStored(state, facts));
		return true;
	}
	deps.conversation.update((state) => summaryToAccrual(state, facts, outcome === "cancelled"));
	return false;
}
