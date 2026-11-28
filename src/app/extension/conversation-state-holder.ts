import { type ConversationState, emptyState } from "../../domain/conversation-state.js";
import type { ConversationStateHolder } from "../../use-cases/ports.js";

/**
 * The one state per session, held as a value and replaced whole by one synchronous updater, as
 * design §2.3 and §3.10(a) state the contract. There is no `replace`: a writer that read the value
 * and wrote it back would silently drop a writer that ran beside it, so every write goes through
 * `update`, whose updater is a pure transition and cannot reach the holder. It takes no seed
 * parameter — a test seeds it with `update(() => seeded)` — and a throwing updater leaves the value
 * as it was, with the throw reaching the caller.
 */
export function createConversationStateHolder(): ConversationStateHolder {
	let state: ConversationState = emptyState();
	return {
		current: () => state,
		update: (fn) => {
			state = fn(state);
		},
	};
}
