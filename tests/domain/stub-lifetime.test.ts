import { expect, test } from "vitest";
import type { ArchivedItem, ItemView } from "../../src/domain/archived-output.js";
import { activeTurns, meanActiveTurns } from "../../src/domain/stub-lifetime.js";

/** An archived item whose fields a case overrides only where it cares. */
function item(overrides: Partial<ArchivedItem> = {}): ArchivedItem {
	return {
		id: "a1b2c3d4",
		toolName: "read",
		argsSummary: "src/domain/usage.ts",
		isError: false,
		stub: "[…]",
		rawText: "the full output",
		stubSize: 20,
		outputSize: 1_500,
		measured: false,
		...overrides,
	};
}

/** One item as one request sees it. */
function view(overrides: Partial<ItemView> = {}): ItemView {
	return { item: item(), eligible: true, mark: undefined, ...overrides };
}

test("I1 an item's active turns are its end less its stubbed-at turn less the turns it was recalled in", () => {
	expect(activeTurns(view({ item: item({ stubbedAtTurn: 3 }) }), 10, { a1b2c3d4: 2 })).toBe(5);
});

test("I1 an item's active turns are never negative, however often it was recalled", () => {
	expect(activeTurns(view({ item: item({ stubbedAtTurn: 3 }) }), 10, { a1b2c3d4: 40 })).toBe(0);
});

test("I2 a marked item's end is the mark's turn and its recalled count is the mark's record's", () => {
	const marked = view({ item: item({ stubbedAtTurn: 3 }), mark: { turn: 8, recalledTurns: 2 } });

	expect(activeTurns(marked, 20, { a1b2c3d4: 9 })).toBe(3);
});

test("I2 an unmarked item's recalled count is its count in the live tally", () => {
	const carried = view({ item: item({ stubbedAtTurn: 3 }) });

	expect(activeTurns(carried, 10, { a1b2c3d4: 4 })).toBe(3);
});

test("I3 an old item has no active turns to count", () => {
	expect(activeTurns(view(), 10, {})).toBeUndefined();
});

test("I3 an item another extension yielded has no active turns to count", () => {
	expect(activeTurns(view({ eligible: false, item: item({ stubbedAtTurn: 3 }) }), 10, {})).toBeUndefined();
});

test("I4 the mean is over the carried items whose end is not below their stubbed-at turn", () => {
	const items = [
		view({ item: item({ id: "a1", stubbedAtTurn: 2 }) }),
		view({ item: item({ id: "a2", stubbedAtTurn: 4 }) }),
		view({ item: item({ id: "a3" }) }),
	];

	expect(meanActiveTurns(items, 10, {})).toBe(7);
});

test("I5 an item whose end is older than its commit is outside the mean", () => {
	const items = [
		view({ item: item({ id: "a1", stubbedAtTurn: 2 }) }),
		view({ item: item({ id: "a2", stubbedAtTurn: 12 }) }),
	];

	expect(meanActiveTurns(items, 10, {})).toBe(8);
});

test("I7 a mark older than the item's commit leaves it out of the mean", () => {
	const markedBeforeCommit = view({ item: item({ id: "a1", stubbedAtTurn: 4 }), mark: { turn: 2, recalledTurns: 0 } });
	const markedAtCommit = view({ item: item({ id: "a2", stubbedAtTurn: 2 }), mark: { turn: 2, recalledTurns: 0 } });
	const unmarked = view({ item: item({ id: "a3", stubbedAtTurn: 2 }) });

	expect(activeTurns(markedBeforeCommit, 10, {})).toBeUndefined();
	expect(activeTurns(markedAtCommit, 10, {})).toBe(0);
	// The one before its commit is outside the population: (0 + 8) / 2, not (0 + 0 + 8) / 3.
	expect(meanActiveTurns([markedBeforeCommit, markedAtCommit, unmarked], 10, {})).toBe(4);
});

test("I6 no item in the population reads 0 as a number", () => {
	expect(meanActiveTurns([], 10, {})).toBe(0);
});

test("an item whose end equals its stubbed-at turn has no active turns", () => {
	expect(activeTurns(view({ item: item({ stubbedAtTurn: 4 }) }), 4, {})).toBe(0);
});
