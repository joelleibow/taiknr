import { type ArchivedItem, type ItemView, isCarried } from "./archived-output.js";
import type { Mark } from "./conversation-record.js";

/** What a request stops sending once it carries the item's stub: its output's size less its stub's. */
export function heldBackBy(item: ArchivedItem): number {
	return item.outputSize - item.stubSize;
}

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
		if (isCarried(view)) total += heldBackBy(view.item);
		if (recalled.has(view.item.id)) total -= view.item.outputSize;
	}
	return total;
}

/**
 * The tokens pending archive: what the next round's first request stops sending once this round's tool
 * results are stubbed, held from the first staged output until the push where the context count drops.
 * It sums output size less stub size over the pending items whose tool result is on the path and which
 * no compaction marked, and over the carried committed items whose latest `context_edit` before the
 * context count's anchor does not carry taiknr's stub. Every pending item passed `minCharsToArchive` at
 * staging, so it sizes nothing and tests no threshold, and none of it is in a held-back figure.
 */
export function pendingArchive(input: {
	pending: readonly ArchivedItem[];
	pathToolResultIds: ReadonlySet<string>;
	marks: ReadonlyMap<string, Mark>;
	views: readonly ItemView[];
	stubbedInCount: ReadonlySet<string>;
}): number {
	let total = 0;
	for (const item of input.pending) {
		if (input.pathToolResultIds.has(item.id) && !input.marks.has(item.id)) total += heldBackBy(item);
	}
	for (const view of input.views) {
		if (isCarried(view) && !input.stubbedInCount.has(view.item.id)) total += heldBackBy(view.item);
	}
	return total;
}

/** The conversation's held-back figure: the file's summed deltas plus the round's not yet written. */
export function conversationHeldBack(fileDeltas: number, accrual: number): number {
	return fileDeltas + accrual;
}
