import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ArchiveStore, ConversationStateHolder, DisplayHolder } from "../../use-cases/ports.js";
import { publishFigures } from "../../use-cases/publish-figures.js";
import { readFigureReadings } from "../adapters/pi-figure-readings.js";

/**
 * The settled run's figure push, at `agent_settled`, registered after the round's record so the figures
 * carry the totals the record just added. It pushes nothing itself: `publishFigures` composes the set
 * and hands it to every installed display (design §2.5, §3.10(c)).
 */
export function registerFiguresSettledHandler(
	pi: ExtensionAPI,
	deps: { displays: DisplayHolder; conversation: ConversationStateHolder; store: ArchiveStore },
): void {
	pi.on("agent_settled", (_event, ctx) => {
		// The reading stays unevaluated: `publishFigures` calls it only when a display is installed.
		publishFigures(() => readFigureReadings(ctx), deps);
	});
}
