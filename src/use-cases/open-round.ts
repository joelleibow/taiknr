import { openRound as openRoundIn } from "../domain/conversation-state.js";
import type { ConversationStateHolder, ConversationSummaryState } from "./ports.js";

/**
 * Detect the round's opening and apply its three effects: when the latest user message's prompt key
 * differs from the state's opening key, take the new key into the path state, empty the round's
 * recalled ids and cancel the summary in flight. The same key leaves the summary and the list alone.
 */
export function openRound(
	input: { promptKey: string },
	deps: { conversation: ConversationStateHolder; summary: ConversationSummaryState },
): void {
	if (deps.conversation.current().openingKey === input.promptKey) return;
	deps.conversation.update((state) => openRoundIn(state, input.promptKey));
	deps.summary.cancel();
}
