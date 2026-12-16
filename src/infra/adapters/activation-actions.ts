import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ActivationActions } from "../../config/session-config.js";
import type { ArchiveStore, ConversationStateHolder, ConversationSummaryState } from "../../use-cases/ports.js";
import { restoreConversation } from "../../use-cases/restore-conversation.js";
import { createPiRecordsAdapter } from "./pi-records-adapter.js";
import { createSessionReader } from "./pi-session-totals-adapter.js";
import { createPiSizeEstimatorAdapter } from "./pi-size-estimator-adapter.js";

export function createActivationActions(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	deps: {
		store: ArchiveStore;
		conversation: ConversationStateHolder;
		summary: ConversationSummaryState;
		initialize(ctx: ExtensionContext): void;
		revoke(): void;
	},
): ActivationActions {
	return {
		readLeafId: () => ctx.sessionManager.getLeafId() ?? undefined,
		restore: (kind, anchorLeafId) =>
			restoreConversation(
				kind === "first"
					? { kind: "start", summary: deps.summary }
					: { kind: "resume", anchorLeafId, summary: deps.summary },
				{
					conversation: deps.conversation,
					store: deps.store,
					records: createPiRecordsAdapter(pi, ctx),
					sessionReader: createSessionReader(ctx),
					estimator: createPiSizeEstimatorAdapter(),
				},
			),
		initialize: () => deps.initialize(ctx),
		revoke: deps.revoke,
	};
}
