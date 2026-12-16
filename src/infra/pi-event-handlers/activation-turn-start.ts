import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ActivationActions, ModelSelection } from "../../config/session-config.js";
import type { ArchiveStore, ConversationStateHolder, ConversationSummaryState } from "../../use-cases/ports.js";
import { createActivationActions } from "../adapters/activation-actions.js";

export function registerActivationTurnStartHandler(
	pi: ExtensionAPI,
	deps: {
		activation: { openTurn(live: ModelSelection | undefined, actions: ActivationActions): void };
		store: ArchiveStore;
		conversation: ConversationStateHolder;
		summary: ConversationSummaryState;
		initialize(ctx: ExtensionContext): void;
		revoke(): void;
	},
): void {
	pi.on("turn_start", (_event, ctx) => {
		const model = ctx.model;
		const selection = model === undefined ? undefined : { provider: model.provider, id: model.id };
		deps.activation.openTurn(selection, createActivationActions(pi, ctx, deps));
	});
}
