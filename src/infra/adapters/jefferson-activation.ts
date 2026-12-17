import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SessionConfig } from "../../config/session-config.js";
import type { ArchiveStore, ConversationStateHolder, DisplayHolder, FigureSet } from "../../use-cases/ports.js";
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
	return (pi: ExtensionAPI, ctx: ExtensionContext, opening?: () => FigureSet): void => {
		const state = deps.config.state;
		if (state.status !== "ready" || !state.config.enabled) return;
		if (outcome === "declined") return;
		if (outcome === "uninitialized") {
			if (!state.config.jeffersonInstruments) {
				outcome = "declined";
				return;
			}
			declareVariables(pi);
			deps.displays.install(createJeffersonBusAdapter(pi));
			outcome = "installed";
		}
		if (opening !== undefined) {
			if (deps.displays.hasDisplay()) deps.displays.pushFigures(opening());
		} else {
			publishFigures(() => readFigureReadings(ctx), deps);
		}
		indicatorPush(deps.displays)(false, 0);
	};
}
