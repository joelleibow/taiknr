import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ArchiveStore, ConversationStateHolder, DisplayHolder } from "../../use-cases/ports.js";
import { publishFigures } from "../../use-cases/publish-figures.js";
import { readEligibleArchivedIds } from "../adapters/pi-archive-adapter.js";
import { readContextUsage } from "../adapters/pi-context-usage-adapter.js";
import { readPiTotal } from "../adapters/pi-session-totals-adapter.js";

/**
 * The tree jump's figure push, at `session_tree`, registered after the restore so the figures read the
 * re-hydrated store and the emptied previous-request group. It pushes nothing itself: `publishFigures`
 * composes the set and hands it to every installed display (design §2.5, §3.10(c)).
 */
export function registerFiguresTreeHandler(
	pi: ExtensionAPI,
	deps: { displays: DisplayHolder; conversation: ConversationStateHolder; store: ArchiveStore },
): void {
	pi.on("session_tree", (_event, ctx) => {
		// The reading stays unevaluated: `publishFigures` calls it only when a display is installed.
		publishFigures(
			() => ({
				eligibleIds: readEligibleArchivedIds(ctx.sessionManager.getBranch()),
				context: readContextUsage(ctx),
				piTotal: readPiTotal(ctx),
			}),
			deps,
		);
	});
}
