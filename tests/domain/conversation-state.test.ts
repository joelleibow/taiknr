import { expect, expectTypeOf, test } from "vitest";
import type { ArchivedItem } from "../../src/domain/archived-output.js";
import type { Mark } from "../../src/domain/conversation-record.js";
import {
	addSigma,
	addStubSaving,
	applyCallAccounting,
	applyResponse,
	type ConversationState,
	emptyState,
	openRound,
	type RestoredParts,
	recordOf,
	removePending,
	replaceItemSize,
	replacePreviousRequest,
	resetTransientRequest,
	restored,
	settled,
	stagePending,
	summaryStored,
	summaryToAccrual,
} from "../../src/domain/conversation-state.js";
import type { PreviousRequest, UnreportedCall } from "../../src/domain/request-facts.js";
import type { Usage } from "../../src/domain/usage.js";

/** A usage whose counts a case overrides only where it cares. */
function usage(overrides: Partial<Usage> = {}): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costTotal: 0, ...overrides };
}

/** An archived item whose fields a case overrides only where it cares. */
function item(overrides: Partial<ArchivedItem> = {}): ArchivedItem {
	return {
		id: "a1",
		toolName: "read",
		argsSummary: "src/app.ts",
		isError: false,
		stub: "[stub a1]",
		rawText: "…",
		stubSize: 20,
		outputSize: 1_500,
		measured: false,
		...overrides,
	};
}

/** The previous request as the state keeps it. */
function previous(overrides: Partial<PreviousRequest> = {}): PreviousRequest {
	return {
		entryId: "a1",
		provider: "anthropic",
		model: "opus-5",
		timestampMs: 1_000,
		usage: usage({ cacheRead: 1_000, input: 1_000 }),
		valid: true,
		heldBack: 1_480,
		blockState: "cached",
		recalledIds: [],
		origin: "observed",
		thinkingLevel: "off",
		sigma: 1_500,
		...overrides,
	};
}

/** An unreported call. */
function call(sentSize = 2_000, kind: UnreportedCall["kind"] = "classifier"): UnreportedCall {
	return { sentSize, provider: "openrouter", model: "jev-1", kind };
}

/** A state whose fields a case overrides only where it cares. */
function state(overrides: Partial<ConversationState> = {}): ConversationState {
	return { ...emptyState(), ...overrides };
}

test("revocation clears request-local facts without losing accrued round history", () => {
	const before = state({
		requestRecalledIds: ["a1"],
		requestThinkingLevel: "high",
		estimatedTokens: 123,
		estimateMiss: 7,
		roundRecalledIds: ["a1"],
		round: { ...emptyState().round, heldBack: 25 },
	});
	const after = resetTransientRequest(before);

	expect(after.requestRecalledIds).toEqual([]);
	expect(after.requestThinkingLevel).toBe("off");
	expect(after.estimatedTokens).toBeUndefined();
	expect(after.estimateMiss).toBeUndefined();
	expect(after.roundRecalledIds).toEqual(["a1"]);
	expect(after.round.heldBack).toBe(25);
});

test("a session starts with no turn, no key, no item and no previous request", () => {
	const empty = emptyState();

	expect(empty.turnOrdinal).toBe(0);
	expect(empty.openingKey).toBeUndefined();
	expect(empty.pendingItems).toEqual([]);
	expect(empty.previousRequest).toBeUndefined();
	expect(empty.recalledTurns).toEqual({});
});

test("K1 a response bumps the ordinal, adds its held back and its three terms", () => {
	const next = applyResponse(state(), {
		heldBack: 1_480,
		terms: { x: 0.0123, y: -0.004, z: 0.002 },
		recalledIds: [],
		miss: 40,
	});

	expect(next.turnOrdinal).toBe(1);
	expect(next.round.heldBack).toBe(1_480);
	expect(next.round.stubSavingDollars).toBeCloseTo(0.0123, 12);
	expect(next.round.rewriteDollars).toBeCloseTo(-0.004, 12);
	expect(next.round.recallDollars).toBeCloseTo(0.002, 12);
	expect(next.estimateMiss).toBe(40);
});

test("K1 a recalled id is counted once however often the request names it", () => {
	const next = applyResponse(state({ recalledTurns: { a1: 2 } }), {
		heldBack: 0,
		terms: { x: 0, y: 0, z: 0 },
		recalledIds: ["a1", "a2", "a1"],
		miss: undefined,
	});

	expect(next.recalledTurns).toEqual({ a1: 3, a2: 1 });
});

test("K1 the state a response is applied to is left as it was", () => {
	const before = state();
	const next = applyResponse(before, {
		heldBack: 1_480,
		terms: { x: 0, y: 0, z: 0 },
		recalledIds: ["a1"],
		miss: undefined,
	});

	expect(before.turnOrdinal).toBe(0);
	expect(before.round.heldBack).toBe(0);
	expect(before.recalledTurns).toEqual({});
	expect(next).not.toBe(before);
});

test("K4 a new prompt key opens a round and empties the round's recalled list", () => {
	const next = openRound(state({ openingKey: "p1", roundRecalledIds: ["a1", "a2"] }), "p2");

	expect(next.openingKey).toBe("p2");
	expect(next.roundRecalledIds).toEqual([]);
});

test("K5 the same prompt key opens nothing", () => {
	const before = state({ openingKey: "p1", roundRecalledIds: ["a1", "a2"] });

	expect(openRound(before, "p1")).toBe(before);
});

test("stagePending appends and removePending drops the ids a settlement settled", () => {
	const staged = stagePending(state(), [item({ id: "a1" }), item({ id: "a2" })]);
	const removed = removePending(staged, new Set(["a1"]));

	expect(staged.pendingItems.map((entry) => entry.id)).toEqual(["a1", "a2"]);
	expect(removed.pendingItems.map((entry) => entry.id)).toEqual(["a2"]);
});

test("settled adds the record's deltas to the file totals and zeroes the accrual", () => {
	const before = state({
		turnOrdinal: 7,
		recalledTurns: { a1: 2 },
		pendingItems: [item({ id: "a1" })],
		fileTotals: { ...emptyState().fileTotals, heldBack: 240, unreportedCalls: [call(1_000)] },
		round: { ...emptyState().round, heldBack: 60, unreportedCalls: [call(2_000)] },
	});
	const after = settled(before, recordOf(before).deltas);

	expect(after.fileTotals.heldBack).toBe(300);
	expect(after.fileTotals.unreportedCalls.map((entry) => entry.sentSize)).toEqual([1_000, 2_000]);
	expect(after.round).toEqual(emptyState().round);
	expect(after.pendingItems.map((entry) => entry.id)).toEqual(["a1"]);
	expect(after.turnOrdinal).toBe(7);
	expect(after.recalledTurns).toEqual({ a1: 2 });
});

test("summaryToAccrual adds a summary's spend and counts its cancellation", () => {
	const cancelled = summaryToAccrual(state(), { spendDollars: 0.002 }, true);
	const kept = summaryToAccrual(state(), { spendDollars: 0.002 }, false);

	expect(cancelled.round.spendDollars).toBeCloseTo(0.002, 12);
	expect(cancelled.round.cancelledSummaries).toBe(1);
	expect(kept.round.spendDollars).toBeCloseTo(0.002, 12);
	expect(kept.round.cancelledSummaries).toBe(0);
});

test("summaryToAccrual counts a cancellation that reported no facts", () => {
	const next = summaryToAccrual(state(), undefined, true);

	expect(next.round.cancelledSummaries).toBe(1);
	expect(next.round.spendDollars).toBe(0);
});

test("summaryStored adds a summary's facts to the file totals and leaves the accrual alone", () => {
	const before = state({ round: { ...emptyState().round, heldBack: 60 } });
	const after = summaryStored(before, { unpriced: true });

	expect(after.fileTotals.unpricedCalls).toBe(1);
	expect(after.round).toEqual(before.round);
});

test("a measurement replaces the pending item's size and marks it measured", () => {
	const before = state({ pendingItems: [item({ id: "a1", outputSize: 1_500 })] });
	const after = replaceItemSize(before, { id: "a1", outputSize: 2_300, cacheWriteCost: 0.004 });

	expect(after.pendingItems[0]).toMatchObject({ outputSize: 2_300, measured: true, cacheWriteCost: 0.004 });
	expect(before.pendingItems[0]).toMatchObject({ outputSize: 1_500, measured: false });
	expect(before.pendingItems[0]).not.toBe(after.pendingItems[0]);
});

test("a measurement that names no pending item leaves the items as they were", () => {
	const before = state({ pendingItems: [item({ id: "a1" })] });

	expect(replaceItemSize(before, { id: "a9", outputSize: 2_300, cacheWriteCost: undefined }).pendingItems).toEqual(
		before.pendingItems,
	);
});

test("addSigma replaces the model's σ for the epoch", () => {
	const next = addSigma(state(), "anthropic\u0000opus-5", 1_500);

	expect(next.sigma.get("anthropic\u0000opus-5")).toBe(1_500);
});

test("addStubSaving adds the step-(g) X and changes nothing else", () => {
	const before = state({
		turnOrdinal: 7,
		recalledTurns: { a1: 2 },
		pendingItems: [item({ id: "a1" })],
		round: { ...emptyState().round, stubSavingDollars: 0.0123, heldBack: 60 },
	});
	const after = addStubSaving(before, 0.004);

	expect(after.round.stubSavingDollars).toBeCloseTo(0.0163, 12);
	expect(after.turnOrdinal).toBe(7);
	expect(after.recalledTurns).toEqual({ a1: 2 });
	expect(after.pendingItems).toEqual(before.pendingItems);
	expect(after.round.heldBack).toBe(60);
});

test("replacePreviousRequest writes the group and nothing else", () => {
	const before = state({ turnOrdinal: 3, round: { ...emptyState().round, heldBack: 60 } });
	const after = replacePreviousRequest(before, previous());

	expect(after.previousRequest).toEqual(previous());
	expect(after.turnOrdinal).toBe(3);
	expect(after.round).toEqual(before.round);
	expect(after.fileTotals).toEqual(before.fileTotals);
});

test("the previous-request group's type carries no cost field", () => {
	expectTypeOf<PreviousRequest>().not.toHaveProperty("costTotal");
});

test("a request's facts replace the request's list and grow the round's", () => {
	const first = applyCallAccounting(state(), {
		kind: "request",
		facts: { recalledIds: ["a1"], estimatedTokens: 7, thinkingLevel: "high" },
	});
	const second = applyCallAccounting(first, {
		kind: "request",
		facts: { recalledIds: ["a2", "a1"], estimatedTokens: 9, thinkingLevel: "high" },
	});
	const third = applyCallAccounting(second, {
		kind: "request",
		facts: { recalledIds: [], estimatedTokens: 11, thinkingLevel: "high" },
	});

	expect(second.roundRecalledIds).toEqual(["a1", "a2"]);
	expect(second.requestRecalledIds).toEqual(["a2", "a1"]);
	expect(second.estimatedTokens).toBe(9);
	expect(second.requestThinkingLevel).toBe("high");
	expect(third.roundRecalledIds).toEqual(["a1", "a2"]);
	expect(third.requestRecalledIds).toEqual([]);
});

test("a scoring request's end raises the spend and counts its calls", () => {
	const next = applyCallAccounting(state(), {
		kind: "end",
		end: { costDollars: 0.002, unreportedCalls: [call()], unpricedCalls: 1 },
	});

	expect(next.round.spendDollars).toBeCloseTo(0.002, 12);
	expect(next.round.unreportedCalls).toEqual([call()]);
	expect(next.round.unpricedCalls).toBe(1);
});

test("a start's restore empties the pending items and the accrual", () => {
	const before = state({
		turnOrdinal: 4,
		openingKey: "p1",
		pendingItems: [item({ id: "a1" })],
		round: { ...emptyState().round, heldBack: 60 },
		previousRequest: previous(),
	});
	const marks: ReadonlyMap<string, Mark> = new Map([["a1", { turn: 3, recalledTurns: 1 }]]);
	const parts: RestoredParts = {
		kind: "start",
		marks,
		heldIds: new Set(["a1"]),
		sigma: new Map([["anthropic\u0000opus-5", 1_500]]),
		path: { turnOrdinal: 6, recalledTurns: { a1: 2, a2: 1 } },
		openingKey: "p2",
		fileTotals: { ...emptyState().fileTotals, heldBack: 240 },
		previousRequest: undefined,
	};
	const after = restored(before, parts);

	expect(after.pendingItems).toEqual([]);
	expect(after.round).toEqual(emptyState().round);
	expect(after.previousRequest).toBeUndefined();
	expect(after.turnOrdinal).toBe(6);
	expect(after.openingKey).toBe("p2");
	expect(after.fileTotals.heldBack).toBe(240);
	expect(after.marks).toEqual(marks);
	expect(after.sigma.get("anthropic\u0000opus-5")).toBe(1_500);
});

test("a start's restore drops the tally's pruned ids", () => {
	const after = restored(state(), {
		kind: "start",
		marks: new Map(),
		heldIds: new Set(["a1"]),
		sigma: new Map(),
		path: { turnOrdinal: 6, recalledTurns: { a1: 2, a2: 1 } },
		openingKey: undefined,
		fileTotals: emptyState().fileTotals,
		previousRequest: undefined,
	});

	expect(after.recalledTurns).toEqual({ a1: 2 });
});

test("a tree's restore with no rebuilt predecessor keeps the file totals and the accrual and empties the previous request", () => {
	const before = state({
		turnOrdinal: 4,
		openingKey: "p1",
		pendingItems: [item({ id: "a1" })],
		fileTotals: { ...emptyState().fileTotals, heldBack: 240 },
		round: { ...emptyState().round, heldBack: 60 },
		previousRequest: previous(),
	});
	const after = restored(before, {
		kind: "tree",
		marks: new Map([["a1", { turn: 2, recalledTurns: 1 }]]),
		heldIds: new Set(["a1"]),
		pruned: new Set(),
		sigma: new Map([["anthropic\u0000opus-5", 1_500]]),
		path: { turnOrdinal: 9, recalledTurns: { a1: 1 } },
		openingKey: "p9",
		previousRequest: undefined,
	});

	expect(after.fileTotals).toEqual(before.fileTotals);
	expect(after.round).toEqual(before.round);
	expect(after.pendingItems).toEqual(before.pendingItems);
	expect(after.previousRequest).toBeUndefined();
	expect(after.turnOrdinal).toBe(9);
	expect(after.openingKey).toBe("p9");
});

test("A31 a start's and a tree's restore carry the rebuilt predecessor, and a compact's leaves it standing", () => {
	const rebuilt = previous({ origin: "rebuilt", entryId: "r2", heldBack: -20, blockState: null, recalledIds: ["a1"] });
	const start: RestoredParts = {
		kind: "start",
		marks: new Map(),
		heldIds: new Set(),
		sigma: new Map(),
		path: undefined,
		openingKey: undefined,
		fileTotals: emptyState().fileTotals,
		previousRequest: rebuilt,
	};
	const tree: RestoredParts = {
		kind: "tree",
		marks: new Map(),
		heldIds: new Set(),
		pruned: new Set(),
		sigma: new Map(),
		path: undefined,
		openingKey: undefined,
		previousRequest: rebuilt,
	};

	expect(restored(state(), start).previousRequest).toEqual(rebuilt);
	expect(restored(state({ previousRequest: previous() }), tree).previousRequest).toEqual(rebuilt);
	// A start or a tree that matched nothing clears what the live state held.
	expect(
		restored(state({ previousRequest: previous() }), { ...tree, previousRequest: undefined }).previousRequest,
	).toBeUndefined();

	const compact: RestoredParts = { kind: "compact", marks: new Map(), heldIds: new Set(), pruned: new Set() };
	expect(restored(state({ previousRequest: previous() }), compact).previousRequest).toEqual(previous());
});

test("a continuing activation keeps live ordinal and held tally rather than the persisted snapshot", () => {
	const before = state({ turnOrdinal: 9, recalledTurns: { a1: 5, a2: 6 } });
	const after = restored(before, {
		kind: "resume",
		continued: true,
		marks: new Map(),
		heldIds: new Set(["a1"]),
		pruned: new Set(),
		sigma: new Map([["p/m", 200]]),
		path: { turnOrdinal: 4, recalledTurns: { a1: 1 } },
		openingKey: "prompt",
		previousRequest: undefined,
	});

	expect(after.turnOrdinal).toBe(9);
	expect(after.recalledTurns).toEqual({ a1: 5 });
	expect(after.sigma.get("p/m")).toBe(200);
	expect(after.openingKey).toBe("prompt");
});

test("a navigated activation uses target-path ordinal and tally, not the abandoned live snapshot", () => {
	const before = state({ turnOrdinal: 9, recalledTurns: { a1: 5, a2: 6 } });
	const after = restored(before, {
		kind: "resume",
		continued: false,
		marks: new Map(),
		heldIds: new Set(["a1"]),
		pruned: new Set(),
		sigma: new Map([["p/m", 200]]),
		path: { turnOrdinal: 4, recalledTurns: { a1: 1, a2: 2 } },
		openingKey: "prompt",
		previousRequest: undefined,
	});

	expect(after.turnOrdinal).toBe(4);
	expect(after.recalledTurns).toEqual({ a1: 1 });
	expect(after.sigma.get("p/m")).toBe(200);
});

test("resume clears transient request facts and keeps round recall only for the same defined prompt", () => {
	const before = state({
		openingKey: "prompt",
		requestRecalledIds: ["a1"],
		requestThinkingLevel: "high",
		roundRecalledIds: ["a1"],
		estimatedTokens: 42,
		estimateMiss: 7,
	});
	const parts: RestoredParts = {
		kind: "resume",
		continued: true,
		marks: new Map(),
		heldIds: new Set(["a1"]),
		pruned: new Set(),
		sigma: new Map(),
		path: undefined,
		openingKey: "prompt",
		previousRequest: undefined,
	};
	const after = restored(before, parts);

	expect(after.requestRecalledIds).toEqual([]);
	expect(after.requestThinkingLevel).toBe("off");
	expect(after.estimatedTokens).toBeUndefined();
	expect(after.estimateMiss).toBeUndefined();
	expect(after.roundRecalledIds).toEqual(["a1"]);
	expect(restored(before, { ...parts, openingKey: "different" }).roundRecalledIds).toEqual([]);
	expect(restored(before, { ...parts, openingKey: undefined }).roundRecalledIds).toEqual([]);
	expect(restored({ ...before, openingKey: undefined }, { ...parts, openingKey: undefined }).roundRecalledIds).toEqual(
		[],
	);
	expect(restored(before, { ...parts, continued: false }).roundRecalledIds).toEqual([]);
});

test("resume preserves financial accrual and only unpruned staged items on either lineage", () => {
	const before = state({
		fileTotals: { ...emptyState().fileTotals, heldBack: 400 },
		round: { ...emptyState().round, spendDollars: 0.25 },
		pendingItems: [item({ id: "pruned" }), item({ id: "kept" })],
	});
	for (const continued of [true, false]) {
		const after = restored(before, {
			kind: "resume",
			continued,
			marks: new Map(),
			heldIds: new Set(),
			pruned: new Set(["pruned"]),
			sigma: new Map(),
			path: undefined,
			openingKey: undefined,
			previousRequest: undefined,
		});
		expect(after.fileTotals.heldBack).toBe(400);
		expect(after.round.spendDollars).toBe(0.25);
		expect(after.pendingItems.map((entry) => entry.id)).toEqual(["kept"]);
	}
});

test("a compact's restore keeps the previous request and empties the σ map", () => {
	const before = state({
		turnOrdinal: 4,
		openingKey: "p1",
		recalledTurns: { a1: 2, a2: 1 },
		previousRequest: previous(),
		sigma: new Map([["anthropic\u0000opus-5", 1_500]]),
	});
	const marks: ReadonlyMap<string, Mark> = new Map([["a1", { turn: 4, recalledTurns: 2 }]]);
	const after = restored(before, {
		kind: "compact",
		marks,
		heldIds: new Set(["a1"]),
		pruned: new Set(),
	});

	expect(after.previousRequest).toEqual(previous());
	expect(after.sigma.size).toBe(0);
	expect(after.marks).toEqual(marks);
	expect(after.recalledTurns).toEqual({ a1: 2 });
	expect(after.turnOrdinal).toBe(4);
	expect(after.openingKey).toBe("p1");
});

test("a record's restore applied twice leaves the state identical", () => {
	const parts: RestoredParts = {
		kind: "start",
		marks: new Map([["a1", { turn: 3, recalledTurns: 1 }]]),
		heldIds: new Set(["a1"]),
		sigma: new Map([["anthropic\u0000opus-5", 1_500]]),
		path: { turnOrdinal: 6, recalledTurns: { a1: 2 } },
		openingKey: "p2",
		fileTotals: { ...emptyState().fileTotals, heldBack: 240 },
		previousRequest: undefined,
	};
	const once = restored(state(), parts);

	expect(restored(once, parts)).toEqual(once);
});

test("a tree's restore applied twice leaves the state identical", () => {
	const before = state({
		round: { ...emptyState().round, heldBack: 60 },
		previousRequest: previous(),
	});
	const parts: RestoredParts = {
		kind: "tree",
		marks: new Map(),
		heldIds: new Set(["a1"]),
		pruned: new Set(),
		sigma: new Map(),
		path: { turnOrdinal: 9, recalledTurns: { a1: 1 } },
		openingKey: "p9",
		previousRequest: undefined,
	};
	const once = restored(before, parts);

	expect(restored(once, parts)).toEqual(once);
	expect(once.round.heldBack).toBe(60);
});

test("a compact's restore drops the pending items the derivation prunes and keeps the rest", () => {
	const before = state({
		turnOrdinal: 4,
		openingKey: "p1",
		pendingItems: [item({ id: "p1" }), item({ id: "p3" })],
		previousRequest: previous(),
	});
	const marks: ReadonlyMap<string, Mark> = new Map([["p1", { turn: 4, recalledTurns: 0 }]]);

	const after = restored(before, {
		kind: "compact",
		marks,
		heldIds: new Set(["p1"]),
		pruned: new Set(["p1", "never-staged"]),
	});

	expect(after.pendingItems.map(({ id }) => id)).toEqual(["p3"]);
	expect(after.marks).toEqual(marks);
	expect(after.turnOrdinal).toBe(4);
	expect(after.openingKey).toBe("p1");
	expect(after.previousRequest).toEqual(previous());
});

test("a tree's restore drops the pending items the new path prunes and restores its own path state", () => {
	const before = state({
		turnOrdinal: 4,
		pendingItems: [item({ id: "p1" }), item({ id: "p3" })],
		previousRequest: previous(),
	});
	const marks: ReadonlyMap<string, Mark> = new Map([["p3", { turn: 2, recalledTurns: 0 }]]);

	const after = restored(before, {
		kind: "tree",
		marks,
		heldIds: new Set(),
		pruned: new Set(["p1"]),
		sigma: new Map(),
		path: { turnOrdinal: 9, recalledTurns: {} },
		openingKey: "p9",
		previousRequest: undefined,
	});

	expect(after.pendingItems.map(({ id }) => id)).toEqual(["p3"]);
	expect(after.marks).toEqual(marks);
	expect(after.previousRequest).toBeUndefined();
	expect(after.turnOrdinal).toBe(9);
	expect(after.openingKey).toBe("p9");
});
