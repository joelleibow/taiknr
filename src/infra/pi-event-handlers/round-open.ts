import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { openRound } from "../../use-cases/open-round.js";
import type { ConversationStateHolder, ConversationSummaryState } from "../../use-cases/ports.js";
import { extractLatestUserPrompt } from "../adapters/pi-context-adapter.js";

/**
 * The round's opening bridge: read the latest user message's prompt key and hand it to `open-round`,
 * which takes a new key into the path state, empties the round's recalled ids and cancels the summary
 * in flight. A request with no user message opens nothing. Registered immediately before `context.ts`,
 * so the round's opening is cancelled before recall reads a summary (design §2.5, row 17).
 */
export function registerRoundOpenHandler(
	pi: ExtensionAPI,
	deps: { conversation: ConversationStateHolder; summary: ConversationSummaryState },
): void {
	pi.on("context_with_system", (event) => {
		const prompt = extractLatestUserPrompt(event.messages);
		if (prompt === undefined) return;
		openRound({ promptKey: prompt.promptKey }, deps);
	});
}
