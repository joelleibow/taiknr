import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { createSessionActivation } from "../../app/extension/session-activation.js";

export function registerActivationTurnEndHandler(
	pi: ExtensionAPI,
	deps: { activation: ReturnType<typeof createSessionActivation> },
): void {
	pi.on("turn_end", () => deps.activation.closeTurn());
}
