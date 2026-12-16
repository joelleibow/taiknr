import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export function registerActivationAgentEndHandler(pi: ExtensionAPI, deps: { activation: { closeTurn(): void } }): void {
	pi.on("agent_end", () => deps.activation.closeTurn());
}
