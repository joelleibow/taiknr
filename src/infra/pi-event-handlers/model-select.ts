import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ActivationActions, ModelSelection } from "../../config/session-config.js";
import type { ArchiveStore, ConversationStateHolder, ConversationSummaryState } from "../../use-cases/ports.js";
import { restoreConversation } from "../../use-cases/restore-conversation.js";
import { createPiRecordsAdapter } from "../adapters/pi-records-adapter.js";
import { createSessionReader } from "../adapters/pi-session-totals-adapter.js";
import { createPiSizeEstimatorAdapter } from "../adapters/pi-size-estimator-adapter.js";

export function registerModelSelectHandler(
	pi: ExtensionAPI,
	deps: {
		activation: {
			select(
				model: ModelSelection | undefined,
				live: ModelSelection | undefined,
				previous: ModelSelection | undefined,
				actions: ActivationActions,
			): void;
		};
		store: ArchiveStore;
		conversation: ConversationStateHolder;
		summary: ConversationSummaryState;
		initialize(ctx: ExtensionContext): void;
		revoke(): void;
	},
): void {
	pi.on("model_select", (event, ctx) => {
		const selected = { provider: event.model.provider, id: event.model.id };
		const liveModel = ctx.model;
		const live = liveModel === undefined ? undefined : { provider: liveModel.provider, id: liveModel.id };
		const previous =
			event.previousModel === undefined
				? undefined
				: { provider: event.previousModel.provider, id: event.previousModel.id };
		deps.activation.select(selected, live, previous, {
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
		});
	});
}
