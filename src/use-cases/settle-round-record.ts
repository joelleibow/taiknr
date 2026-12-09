import {
	previousRequestEntryOf,
	TAIKNR_PREVIOUS_REQUEST_TYPE,
	TAIKNR_ROUND_RECORD_TYPE,
} from "../domain/conversation-record.js";
import { recordOf, settled } from "../domain/conversation-state.js";
import type { ConversationStateHolder, RecordStore } from "./ports.js";

export interface SettleRoundRecordDeps {
	conversation: ConversationStateHolder;
	records: RecordStore;
}

/**
 * Settle the round's record once per settled run, as design §3.10(c) states it. The record carries no
 * abort field, so an aborted run settles the same way. Both entries are built from the state before
 * anything is written, then the record is appended and the accrual reset, then the predecessor entry is
 * appended: a failed record append leaves the round's deltas in the accrual and writes no predecessor,
 * so the next record covers the lost round; a failed predecessor append leaves the committed record and
 * settled accrual standing, so nothing is counted twice and only the next restore's rebuild is lost.
 * Neither failure is caught, and the append's throw reaches the caller.
 */
export function settleRoundRecord(deps: SettleRoundRecordDeps): void {
	const state = deps.conversation.current();
	const record = recordOf(state);
	const predecessor = previousRequestEntryOf(state.previousRequest);
	deps.records.append(TAIKNR_ROUND_RECORD_TYPE, record);
	deps.conversation.update((current) => settled(current, record.deltas));
	if (predecessor !== undefined) deps.records.append(TAIKNR_PREVIOUS_REQUEST_TYPE, predecessor);
}
