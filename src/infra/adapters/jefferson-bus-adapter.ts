import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Display, FigureSet } from "../../use-cases/ports.js";
import { figureReports, indicatorReports, TAIKNR_REGISTRATION } from "./jefferson-instruments-declaration.js";

const REGISTRATION_CHANNEL = "jefferson:registration";
const UPDATE_CHANNEL = "jefferson:update";

/** Each emit in its own catch: loader.js's assertActive throws on a stale instance, and nobody is left to tell. */
function emit(pi: ExtensionAPI, channel: string, data: unknown): void {
	try {
		pi.events.emit(channel, data);
	} catch {
		// Silent on purpose: a notice's ctx.ui is stale in the same case, so there is no one to notify (D9).
	}
}

/** Declare taiknr's fields and variables, once per session, before the first value is pushed. */
export function declareVariables(pi: ExtensionAPI): void {
	emit(pi, REGISTRATION_CHANNEL, TAIKNR_REGISTRATION);
}

/** The display every figure push and indicator push reaches Jefferson through, reading `pi.events` only when it emits. */
export function createJeffersonBusAdapter(pi: ExtensionAPI): Display {
	return {
		pushFigures(figures: FigureSet) {
			// Every report is built before the first emit, so a throw can never lose the rest of the update.
			for (const report of figureReports(figures)) emit(pi, UPDATE_CHANNEL, report);
		},
		pushIndicator(indicator) {
			for (const report of indicatorReports(indicator)) emit(pi, UPDATE_CHANNEL, report);
		},
	};
}
