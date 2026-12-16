import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SessionConfig } from "../../config/session-config.js";
import type { ArchiveStore, ConversationStateHolder, DisplayHolder } from "../../use-cases/ports.js";
import { indicatorPush, publishFigures } from "../../use-cases/publish-figures.js";
import { createJeffersonBusAdapter, declareVariables } from "./jefferson-bus-adapter.js";
import { readFigureReadings } from "./pi-figure-readings.js";

export function createJeffersonActivation(deps: {
	config: SessionConfig;
	displays: DisplayHolder;
	conversation: ConversationStateHolder;
	store: ArchiveStore;
}) {
	let outcome: "uninitialized" | "declined" | "installed" = "uninitialized";
	return (pi: ExtensionAPI, ctx: ExtensionContext): void => {
		if (outcome === "declined") return;
		if (outcome === "uninitialized") {
			const state = deps.config.state;
			if (state.status !== "ready") return;
			if (!state.config.jeffersonInstruments) {
				outcome = "declined";
				return;
			}
			declareVariables(pi);
			deps.displays.install(createJeffersonBusAdapter(pi));
			outcome = "installed";
		}
		publishFigures(() => readFigureReadings(ctx), deps);
		indicatorPush(deps.displays)(false, 0);
	};
}
