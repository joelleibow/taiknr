import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ConversationStateHolder } from "../../use-cases/ports.js";
import { settleRoundRecord } from "../../use-cases/settle-round-record.js";
import { createPiRecordsAdapter } from "../adapters/pi-records-adapter.js";

/**
 * Settle the round's record once per settled run. The records adapter is built in the event body,
 * because it needs the event's `ctx`; a failed append reaches pi's extension error channel, so no
 * catch is added here.
 */
export function registerRoundRecordSettledHandler(
	pi: ExtensionAPI,
	deps: { conversation: ConversationStateHolder },
): void {
	pi.on("agent_settled", (_event, ctx) => {
		settleRoundRecord({ conversation: deps.conversation, records: createPiRecordsAdapter(pi, ctx) });
	});
}
