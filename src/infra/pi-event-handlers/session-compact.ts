import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ArchiveStore, ConversationStateHolder } from "../../use-cases/ports.js";
import { restoreConversation } from "../../use-cases/restore-conversation.js";
import { createPiRecordsAdapter } from "../adapters/pi-records-adapter.js";
import { createSessionReader } from "../adapters/pi-session-totals-adapter.js";
import { createPiSizeEstimatorAdapter } from "../adapters/pi-size-estimator-adapter.js";

/**
 * Restore the store and the marks after a compaction. A cancelled compaction fires
 * `session_compact_failed`, which taiknr does not register, so there is nothing to derive or restore.
 */
export function registerSessionCompactHandler(
	pi: ExtensionAPI,
	store: ArchiveStore,
	conversation: ConversationStateHolder,
): void {
	pi.on("session_compact", (_event, ctx) => {
		restoreConversation(
			{ kind: "compact" },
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
