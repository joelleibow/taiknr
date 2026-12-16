import type { ConversationSummaryState, SummaryPreparation } from "../../use-cases/ports.js";

/**
 * One session's summary: `{ key, text }` where the key is the entry id the summary was written for.
 * A write clears the summary when it fires; a newer write ends the older one as superseded; a cancel
 * ends the newest one as cancelled; a shutdown ends whatever is in flight as shutdown; and a producer
 * that answers with no text leaves the write failed. `restore` replaces or clears the text and
 * leaves a write in flight alone; its prepared result remains private until committed. The state is
 * per factory call, so nothing is persisted.
 */
export function createConversationSummaryState(): ConversationSummaryState {
	let stored: { key: string; text: string } | undefined;
	let inFlight: AbortController | undefined;
	let closed = false;
	// Every write takes a ticket; only the newest ticket's completion may store, and a cancel names the
	// ticket it ended.
	let newest = 0;
	let cancelled = 0;

	return {
		current: () => stored,

		async write(key, produce, authorized): Promise<SummaryPreparation> {
			inFlight?.abort();
			const controller = new AbortController();
			inFlight = controller;
			const ticket = ++newest;
			// The summary from an earlier write is not this one's, so it goes when this write fires.
			stored = undefined;
			let text: string | undefined;
			try {
				text = await produce(controller.signal);
			} catch {
				// A rejecting producer leaves no summary and never rejects this write.
				text = undefined;
			}
			const outcome = closed
				? "shutdown"
				: cancelled === ticket
					? "cancelled"
					: ticket !== newest
						? "superseded"
						: text === undefined
							? "failed"
							: "stored";
			let completed = false;
			const preparedText = text;
			const canCommit = () => !completed && !closed && cancelled !== ticket && newest === ticket && authorized();
			return {
				outcome,
				text: preparedText,
				canCommit,
				complete(committed) {
					if (committed && outcome === "stored" && preparedText !== undefined && canCommit())
						stored = { key, text: preparedText };
					completed = true;
				},
			};
		},

		cancel() {
			cancelled = newest;
			inFlight?.abort();
		},

		restore(key?: string, text?: string) {
			stored = key === undefined || text === undefined ? undefined : { key, text };
		},

		shutdown() {
			closed = true;
			inFlight?.abort();
		},
	};
}
