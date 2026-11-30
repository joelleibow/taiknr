import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ArchiveStore, ConversationStateHolder, ConversationSummaryState } from "../../use-cases/ports.js";
import { restoreConversation } from "../../use-cases/restore-conversation.js";
import { createPiRecordsAdapter } from "../adapters/pi-records-adapter.js";
import { createSessionReader } from "../adapters/pi-session-totals-adapter.js";
import { createPiSizeEstimatorAdapter } from "../adapters/pi-size-estimator-adapter.js";

/**
 * Restore the store, the marks and the summary after a `/tree` jump. The whole active branch is read
 * before `replaceAll` runs, so a jump back to the same leaf restores what was there.
 */
export function registerSessionTreeHandler(
	pi: ExtensionAPI,
	store: ArchiveStore,
	conversation: ConversationStateHolder,
	summary: ConversationSummaryState,
): void {
	pi.on("session_tree", (_event, ctx) => {
		restoreConversation(
			{ kind: "tree", summary },
			{
				conversation,
				store,
				records: createPiRecordsAdapter(pi, ctx),
				sessionReader: createSessionReader(ctx),
				estimator: createPiSizeEstimatorAdapter(),
			},
		);
	});
}
