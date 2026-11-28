import { TAIKNR_ROUND_RECORD_TYPE } from "../domain/conversation-record.js";
import { recordOf, settled } from "../domain/conversation-state.js";
import type { ConversationStateHolder, RecordStore } from "./ports.js";

export interface SettleRoundRecordDeps {
	conversation: ConversationStateHolder;
	records: RecordStore;
}

/**
 * Settle the round's record once per settled run, as design §3.10(c) states it. The record carries no
 * abort field, so an aborted run settles the same way. The accrual is read and appended before it is
 * reset: a failed append leaves the round's deltas in the accrual, so the next record covers the lost
 * round, and the append's throw reaches the caller uncaught.
 */
export function settleRoundRecord(deps: SettleRoundRecordDeps): void {
	const record = recordOf(deps.conversation.current());
	deps.records.append(TAIKNR_ROUND_RECORD_TYPE, record);
	deps.conversation.update((state) => settled(state, record.deltas));
}
