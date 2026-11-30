import type { ItemView } from "./archived-output.js";

/**
 * How long a stub stayed in use, as design §2's row states it: an item's active turns from the turn it
 * was stubbed at, the turns it was recalled in and the turn a mark took effect, and the one published
 * mean over the path's committed, eligible items. This module names no host type.
 */

/**
 * The item's active turns: its end less its stubbed-at turn less the turns it was recalled in. Absent
 * for an item that is not eligible, was never stubbed, or ends before its commit; never negative.
 */
export function activeTurns(
	view: ItemView,
	turnOrdinal: number,
	recalledTurns: Readonly<Record<string, number>>,
): number | undefined {
	if (!view.eligible) return undefined;
	const stubbedAtTurn = view.item.stubbedAtTurn;
	if (stubbedAtTurn === undefined) return undefined;
	const end = view.mark?.turn ?? turnOrdinal;
	if (end < stubbedAtTurn) return undefined;
	const recalled = view.mark?.recalledTurns ?? recalledTurns[view.item.id] ?? 0;
	return Math.max(0, end - stubbedAtTurn - recalled);
}

/** The mean active turns over the items that have active turns to count, and 0 when none has. */
export function meanActiveTurns(
	items: readonly ItemView[],
	turnOrdinal: number,
	recalledTurns: Readonly<Record<string, number>>,
): number {
	const counted = items
		.map((view) => activeTurns(view, turnOrdinal, recalledTurns))
		.filter((turns): turns is number => turns !== undefined);
	if (counted.length === 0) return 0;
	return counted.reduce((sum, turns) => sum + turns, 0) / counted.length;
}
