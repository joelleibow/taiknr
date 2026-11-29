import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SessionConfig } from "../../config/session-config.js";
import type { ArchiveStore, ConversationStateHolder, DisplayHolder } from "../../use-cases/ports.js";
import { indicatorPush, publishFigures } from "../../use-cases/publish-figures.js";
import { createJeffersonBusAdapter, declareVariables } from "../adapters/jefferson-bus-adapter.js";
import { readEligibleArchivedIds } from "../adapters/pi-archive-adapter.js";
import { readContextUsage } from "../adapters/pi-context-usage-adapter.js";
import { readPiTotal } from "../adapters/pi-session-totals-adapter.js";

/**
 * The Jefferson display's session start, and the switch's only reader (design §2.4, §2.5). With the
 * switch on it declares taiknr's variables before its first await, because the bus keeps no history,
 * installs the display, and pushes a value for every declared variable, so no row can render a
 * variable that carries nothing yet.
 */
export function registerJeffersonSessionStartHandler(
	pi: ExtensionAPI,
	deps: {
		config: SessionConfig;
		displays: DisplayHolder;
		conversation: ConversationStateHolder;
		store: ArchiveStore;
	},
): void {
	pi.on("session_start", (_event, ctx) => {
		const state = deps.config.state;
		// The gate at the composition root already holds this handler while the session is inactive.
		if (state.status !== "ready" || !state.config.jeffersonInstruments) return;

		declareVariables(pi);
		deps.displays.install(createJeffersonBusAdapter(pi));
		// The reading stays unevaluated until `publishFigures` finds the display it just installed.
		publishFigures(
			() => ({
				eligibleIds: readEligibleArchivedIds(ctx.sessionManager.getBranch()),
				context: readContextUsage(ctx),
				piTotal: readPiTotal(ctx),
			}),
			deps,
		);
		// No scoring is running yet, so the decision indicator's two variables carry their zeros too.
		indicatorPush(deps.displays)(false, 0);
	});
}
