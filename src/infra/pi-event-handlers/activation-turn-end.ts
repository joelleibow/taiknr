import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export function registerActivationTurnEndHandler(pi: ExtensionAPI, deps: { activation: { closeTurn(): void } }): void {
	pi.on("turn_end", () => deps.activation.closeTurn());
}
