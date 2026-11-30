import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ArchiveStore, ConversationStateHolder, DisplayHolder } from "../../use-cases/ports.js";
import { publishFigures } from "../../use-cases/publish-figures.js";
import { readFigureReadings } from "../adapters/pi-figure-readings.js";

/**
 * The request's figure push, at `context_with_system`, registered immediately after `context.ts` so the
 * figures carry the facts that handler reported. It pushes nothing itself: `publishFigures` composes the
 * set and hands it to every installed display (design §2.5, §3.10(c)).
 */
export function registerFiguresRequestHandler(
	pi: ExtensionAPI,
	deps: { displays: DisplayHolder; conversation: ConversationStateHolder; store: ArchiveStore },
): void {
	pi.on("context_with_system", (_event, ctx) => {
		// The reading stays unevaluated: `publishFigures` calls it only when a display is installed.
		publishFigures(() => readFigureReadings(ctx), deps);
	});
}
