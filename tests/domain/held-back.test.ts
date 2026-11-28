import { expect, test } from "vitest";
import type { ArchivedItem, ItemView } from "../../src/domain/archived-output.js";
import { conversationHeldBack, turnHeldBack } from "../../src/domain/held-back.js";

/** An archived item whose fields a case overrides only where it cares. */
function item(overrides: Partial<ArchivedItem> = {}): ArchivedItem {
	return {
		id: "a1b2c3d4",
		toolName: "bash",
		argsSummary: "{}",
		isError: false,
		stub: "[archived a1b2c3d4] bash({}) status=ok",
		rawText: "x".repeat(6000),
		stubSize: 20,
		outputSize: 1500,
		measured: false,
		...overrides,
	};
}

/** One item as one request sees it, with its eligibility and mark a case's own. */
function view(overrides: Partial<ItemView> = {}): ItemView {
	return { item: item(), eligible: true, mark: undefined, ...overrides };
}

test("C1 a carried unmarked item contributes its output's size less its stub's", () => {
	expect(turnHeldBack([view()], [])).toBe(1480);
});

test("C2 a recalled item's stub is all that stands, so its output comes back out", () => {
	expect(turnHeldBack([view()], ["a1b2c3d4"])).toBe(-20);
});

test("C3 a marked item is not carried, and a marked recalled item reads negative", () => {
	const marked = view({ mark: { turn: 3, recalledTurns: 0 } });

	expect(turnHeldBack([marked], [])).toBe(0);
	expect(turnHeldBack([marked], ["a1b2c3d4"])).toBe(-1500);
});

test("C4 an ineligible item contributes nothing", () => {
	expect(turnHeldBack([view({ eligible: false })], [])).toBe(0);
});

test("C5 nothing archived is 0 as a number", () => {
	const total = turnHeldBack([], []);

	expect(total).toBe(0);
	expect(typeof total).toBe("number");
});

test("C6 the conversation's figure is the file's deltas plus the round's accrual", () => {
	expect(conversationHeldBack(240, 60)).toBe(300);
});

test("a view of items all marked contributes nothing", () => {
	const marked = [
		view({ mark: { turn: 1, recalledTurns: 1 } }),
		view({ item: item({ id: "e5f6a7b8" }), mark: { turn: 2, recalledTurns: 0 } }),
	];

	expect(turnHeldBack(marked, [])).toBe(0);
});

test("two carried items add their own figures", () => {
	const views = [view(), view({ item: item({ id: "e5f6a7b8", outputSize: 900, stubSize: 20 }) })];

	expect(turnHeldBack(views, [])).toBe(1480 + 880);
});
