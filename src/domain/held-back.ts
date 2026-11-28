import type { ItemView } from "./archived-output.js";

/**
 * One request's held-back figure: the sizes of the items it carries a stub for, less the full outputs
 * of the items its recall block carried. A marked item is not carried, so its stub contributes
 * nothing; a recalled one contributes its output's size either way, so a recalled marked item reads
 * negative. Nothing here is clamped: the figure is signed by construction.
 */
export function turnHeldBack(items: readonly ItemView[], recalledIds: readonly string[]): number {
	const recalled = new Set(recalledIds);
	let total = 0;
	for (const view of items) {
		const carried = view.eligible && view.mark === undefined;
		if (carried) total += view.item.outputSize - view.item.stubSize;
		if (recalled.has(view.item.id)) total -= view.item.outputSize;
	}
	return total;
}

/** The conversation's held-back figure: the file's summed deltas plus the round's not yet written. */
export function conversationHeldBack(fileDeltas: number, accrual: number): number {
	return fileDeltas + accrual;
}
