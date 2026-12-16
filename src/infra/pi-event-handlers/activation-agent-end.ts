import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { createSessionActivation } from "../../app/extension/session-activation.js";

export function registerActivationAgentEndHandler(
	pi: ExtensionAPI,
	deps: { activation: ReturnType<typeof createSessionActivation> },
): void {
	pi.on("agent_end", () => deps.activation.closeTurn());
}
