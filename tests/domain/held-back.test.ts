import { expect, test } from "vitest";
import type { ArchivedItem, ItemView } from "../../src/domain/archived-output.js";
import { conversationHeldBack, pendingArchive, turnHeldBack } from "../../src/domain/held-back.js";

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

/** The pending-archive figure over an input a case varies only where it cares. */
function pendingArchiveOf(input: {
	pending?: ArchivedItem[];
	pathToolResultIds?: string[];
	marks?: string[];
	views?: ItemView[];
	stubbedInCount?: string[];
}): number {
	return pendingArchive({
		pending: input.pending ?? [],
		pathToolResultIds: new Set(input.pathToolResultIds ?? []),
		marks: new Map((input.marks ?? []).map((id) => [id, { turn: 0, recalledTurns: 0 }])),
		views: input.views ?? [],
		stubbedInCount: new Set(input.stubbedInCount ?? []),
	});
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

test("P1 a round's pending outputs count their own output size less their own stub size", () => {
	// p1 is measured, so its sizes are the provider's counts rather than pi's estimate: the figure reads
	// the sizes the item already carries and calls no estimator.
	const p1 = item({ id: "p1", outputSize: 1_500, stubSize: 20, measured: true });
	const p2 = item({ id: "p2", outputSize: 900, stubSize: 30 });

	expect(pendingArchiveOf({ pending: [p1, p2], pathToolResultIds: ["p1", "p2"] })).toBe(2_350);
});

test("P2 a pending output whose tool result is off the path counts nothing", () => {
	const off = item({ id: "p1", outputSize: 1_500, stubSize: 20 });
	const on = item({ id: "p2", outputSize: 900, stubSize: 30 });

	expect(pendingArchiveOf({ pending: [off, on], pathToolResultIds: ["p2"] })).toBe(870);
});

test("P3 a committed item the count does not carry the stub for still counts", () => {
	// The turn ordinal says nothing here: a stopped reply that carried usage advanced it on the base, and
	// the item was dropped from the figure before the context count had moved. Position alone decides.
	const carried = view({ item: item({ id: "c1", outputSize: 1_500, stubSize: 20, stubbedAtTurn: 7 }) });
	const earlier = view({ item: item({ id: "c2", outputSize: 900, stubSize: 20, stubbedAtTurn: 6 }) });

	expect(pendingArchiveOf({ views: [carried, earlier] })).toBe(1_480 + 880);
});

test("P4 an item the count already carries the stub for contributes nothing", () => {
	const carried = view({ item: item({ id: "c1", outputSize: 900, stubSize: 20, stubbedAtTurn: 7 }) });

	expect(pendingArchiveOf({ views: [carried], stubbedInCount: ["c1"] })).toBe(0);
	expect(pendingArchiveOf({ views: [carried] })).toBe(880);
});

test("P6 a pending item a compaction marked contributes nothing", () => {
	const summarized = item({ id: "p1", outputSize: 1_500, stubSize: 20 });
	const kept = item({ id: "p2", outputSize: 900, stubSize: 30 });

	expect(pendingArchiveOf({ pending: [summarized, kept], pathToolResultIds: ["p1", "p2"], marks: ["p1"] })).toBe(870);
});

test("P7 a marked or ineligible committed item contributes nothing, whatever the count carries", () => {
	// Both are stamped at turn 0, which the base's ordinal rule counted; a mark and an ineligibility are
	// what stop them here, and neither of them asks the count for anything.
	const marked = view({
		item: item({ id: "m1", outputSize: 1_500, stubSize: 20, stubbedAtTurn: 0 }),
		mark: { turn: 6, recalledTurns: 0 },
	});
	const ineligible = view({
		item: item({ id: "i1", outputSize: 900, stubSize: 20, stubbedAtTurn: 0 }),
		eligible: false,
	});

	expect(pendingArchiveOf({ views: [marked, ineligible] })).toBe(0);
	expect(pendingArchiveOf({ views: [marked, ineligible], stubbedInCount: ["m1", "i1"] })).toBe(0);
});

test("P5 nothing pending and every carried item already counted as stubbed is 0, as a number", () => {
	const carried = view({ item: item({ id: "c1", stubbedAtTurn: 7 }) });
	const total = pendingArchiveOf({ views: [carried], stubbedInCount: ["c1"] });

	expect(total).toBe(0);
	expect(typeof total).toBe("number");
});
