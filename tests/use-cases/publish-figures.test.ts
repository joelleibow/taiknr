import { expect, test } from "vitest";
import { createConversationStateHolder } from "../../src/app/extension/conversation-state-holder.js";
import { createDisplayHolder } from "../../src/app/extension/display-holder.js";
import { type ArchivedItem, census, itemViews } from "../../src/domain/archived-output.js";
import { type ConversationState, emptyState } from "../../src/domain/conversation-state.js";
import { netOf } from "../../src/domain/money-terms.js";
import { InMemoryArchiveStore } from "../../src/infra/adapters/pi-archive-adapter.js";
import type { Display, FigureReadings, FigureSet } from "../../src/use-cases/ports.js";
import { composeFigures, indicatorPush, publishFigures } from "../../src/use-cases/publish-figures.js";

/** An archived item with the sizes this file's figures read. */
function item(id: string, outputSize: number, stubSize: number, measured = false): ArchivedItem {
	return {
		id,
		toolName: "bash",
		argsSummary: "",
		isError: false,
		stub: `[archived ${id}]`,
		rawText: "x",
		stubSize,
		outputSize,
		measured,
	};
}

/** A display that records every push it receives. */
function recordingDisplay() {
	const figures: FigureSet[] = [];
	const indicators: { running: boolean; ids: number }[] = [];
	const display: Display = {
		pushFigures: (pushed) => {
			figures.push(pushed);
		},
		pushIndicator: (pushed) => {
			indicators.push(pushed);
		},
	};
	return { display, figures, indicators };
}

/**
 * The readings a publishing registrar hands over: pi's two totals, the path's eligible ids and the ids
 * of the tool results on the path.
 */
function readingsOf(eligibleIds: string[], costDollars = 0, tokens = 0): FigureReadings {
	return {
		eligibleIds: new Set(eligibleIds),
		pathToolResultIds: new Set(eligibleIds),
		context: { tokens: null, window: null },
		stubbedInCount: new Set(),
		piTotal: { tokens, costDollars },
	};
}

/** A state carrying the given fields over the empty one. */
function stateWith(overrides: Partial<ConversationState>): ConversationState {
	return { ...emptyState(), ...overrides };
}

test("the pushed census is the census over the views, not a running total", () => {
	const items = [item("a1", 1_500, 20, true), item("a2", 900, 20)];
	const pushed = composeFigures(readingsOf(["a1", "a2"]), emptyState(), items);

	expect({ measured: pushed.sizesMeasured, estimated: pushed.sizesEstimated }).toEqual(
		census(itemViews(items, new Set(["a1", "a2"]), new Map())),
	);
	expect(pushed.sizesMeasured).toBe(1);
	expect(pushed.sizesEstimated).toBe(1);
});

test("the saving is the netOf sum of the three terms split across the file and the round", () => {
	const state = stateWith({
		fileTotals: { ...emptyState().fileTotals, stubSavingDollars: 1.5, rewriteDollars: -0.25, recallDollars: -0.5 },
		round: { ...emptyState().round, stubSavingDollars: 0.75, rewriteDollars: -0.1, recallDollars: -0.2 },
	});

	const pushed = composeFigures(readingsOf([]), state, []);

	expect(pushed.savingDollars).toBe(netOf({ x: 2.25, y: -0.35, z: -0.7 }));
	expect(pushed.savingDollars).toBeCloseTo(1.2, 10);
});

test("a push sends the composition's own figures to the display", () => {
	const { display, figures } = recordingDisplay();
	const displays = createDisplayHolder();
	displays.install(display);
	const conversation = createConversationStateHolder();
	const store = new InMemoryArchiveStore();
	store.addBatch([item("a1", 1_500, 20, true)]);
	// A non-zero reading, so a push that composed its own set reads differently from the composition.
	const readings: FigureReadings = {
		eligibleIds: new Set(["a1"]),
		pathToolResultIds: new Set(["a1"]),
		context: { tokens: 1_200, window: 10_000 },
		stubbedInCount: new Set(),
		piTotal: { tokens: 1_200, costDollars: 3.5 },
	};

	publishFigures(() => readings, { displays, conversation, store });

	expect(figures).toEqual([composeFigures(readings, conversation.current(), store.getAll())]);
	expect(figures[0].contextTokens).toBe(1_200);
	expect(figures[0].trueTotalDollars).toBeCloseTo(3.5, 10);
});

test("the turn figure is the carried items' held-back sum with no previous request", () => {
	const items = [item("a1", 1_500, 20), item("a2", 900, 20)];

	const pushed = composeFigures(readingsOf(["a1", "a2"]), emptyState(), items);

	expect(pushed.tokensHeldBackTurn).toBe(2_360);
});

test("A32 the turn figure is the previous request's held-back figure, never the accrual's recalled ids", () => {
	const items = [item("a1", 1_500, 20), item("a2", 900, 20)];
	const state = stateWith({
		requestRecalledIds: ["a1"],
		previousRequest: {
			entryId: "r1",
			provider: "anthropic",
			model: "claude-opus-5-5",
			timestampMs: 0,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costTotal: 0 },
			valid: true,
			heldBack: -20,
			blockState: null,
			recalledIds: ["a1"],
			origin: "rebuilt",
			sigma: undefined,
		},
	});

	const pushed = composeFigures(readingsOf(["a1", "a2"]), state, items);

	expect(pushed.tokensHeldBackTurn).toBe(-20);
});

test("the pending archive is the path's unmarked pending items and the committed items the count does not carry", () => {
	// p2 is marked by a compaction and c1's stub the count already carries, so p1 and c2 alone count.
	const items = [item("c1", 1_500, 20), item("c2", 2_000, 20)].map((archived, index) => ({
		...archived,
		stubbedAtTurn: index === 0 ? 7 : 6,
	}));
	const state = stateWith({
		turnOrdinal: 7,
		pendingItems: [item("p1", 900, 30), item("p2", 4_000, 30)],
		marks: new Map([["p2", { turn: 0, recalledTurns: 0 }]]),
	});
	const readings: FigureReadings = {
		...readingsOf(["c1", "c2"]),
		pathToolResultIds: new Set(["p1", "p2"]),
		stubbedInCount: new Set(["c1"]),
	};

	const pushed = composeFigures(readings, state, items);

	expect(pushed.pendingArchive).toBe(2_850);
	expect(composeFigures({ ...readings, stubbedInCount: new Set(["c2"]) }, state, items).pendingArchive).toBe(2_350);
	// The turn figure is the carried items' held-back sum, untouched by either of them.
	expect(pushed.tokensHeldBackTurn).toBe(1_480 + 1_980);
});

test("no display installed evaluates no reading", () => {
	const displays = createDisplayHolder();
	const conversation = createConversationStateHolder();
	const store = new InMemoryArchiveStore();
	let reads = 0;

	publishFigures(
		() => {
			reads += 1;
			return readingsOf([]);
		},
		{ displays, conversation, store },
	);

	expect(reads).toBe(0);
});

test("a reading that throws leaves the last pushed figures standing", () => {
	const { display, figures } = recordingDisplay();
	const displays = createDisplayHolder();
	displays.install(display);
	const conversation = createConversationStateHolder();
	const store = new InMemoryArchiveStore();
	publishFigures(() => readingsOf([]), { displays, conversation, store });
	const first = figures[0];

	expect(() =>
		publishFigures(
			() => {
				throw new Error("refused");
			},
			{ displays, conversation, store },
		),
	).toThrow("refused");
	expect(figures).toEqual([first]);
});

test("a pi total that is not a finite number is refused before anything is pushed, naming the reading", () => {
	const { display, figures } = recordingDisplay();
	const displays = createDisplayHolder();
	displays.install(display);
	const conversation = createConversationStateHolder();
	const store = new InMemoryArchiveStore();
	publishFigures(() => readingsOf([]), { displays, conversation, store });
	const first = figures[0];

	expect(() => publishFigures(() => readingsOf([], Number.NaN), { displays, conversation, store })).toThrow(
		"piTotal.costDollars is NaN",
	);
	expect(figures).toEqual([first]);
});

test("a context count that is not a finite number is refused, and an unknown one is not", () => {
	expect(() =>
		composeFigures(
			{ ...readingsOf([]), context: { tokens: Number.POSITIVE_INFINITY, window: 200_000 } },
			emptyState(),
			[],
		),
	).toThrow("context.tokens is Infinity");

	expect(composeFigures(readingsOf([]), emptyState(), []).contextTokens).toBe(0);
});

test("a negative reading is refused, and pi's token total is refused before its cost", () => {
	expect(() => composeFigures(readingsOf([], -1, -1), emptyState(), [])).toThrow("piTotal.tokens is -1");
});

test("the indicator push carries the decision's own two figures and no figure set", () => {
	const { display, figures, indicators } = recordingDisplay();
	const displays = createDisplayHolder();
	displays.install(display);

	indicatorPush(displays)(true, 7);

	expect(indicators).toEqual([{ running: true, ids: 7 }]);
	expect(figures).toEqual([]);
});

test("the indicator push reaches every installed display", () => {
	const first = recordingDisplay();
	const second = recordingDisplay();
	const displays = createDisplayHolder();
	displays.install(first.display);
	displays.install(second.display);

	indicatorPush(displays)(false, 0);

	expect(first.indicators).toEqual([{ running: false, ids: 0 }]);
	expect(second.indicators).toEqual([{ running: false, ids: 0 }]);
});

test("an empty view's census is zero and zero", () => {
	const pushed = composeFigures(readingsOf([]), emptyState(), []);

	expect(pushed.sizesMeasured).toBe(0);
	expect(pushed.sizesEstimated).toBe(0);
	expect(pushed.stubActiveTurns).toBe(0);
});

test("every figure is a number when nothing has happened yet", () => {
	const pushed = composeFigures(readingsOf([]), emptyState(), []);

	for (const [name, value] of Object.entries(pushed)) {
		expect(typeof value, name).toBe("number");
		expect(Number.isFinite(value), name).toBe(true);
	}
});

test("the context figure is the reading's count and percent over the window", () => {
	const readings: FigureReadings = {
		eligibleIds: new Set(),
		pathToolResultIds: new Set(),
		context: { tokens: 1_200, window: 10_000 },
		stubbedInCount: new Set(),
		piTotal: { tokens: 0, costDollars: 0 },
	};

	const pushed = composeFigures(readings, emptyState(), []);

	expect(pushed.contextTokens).toBe(1_200);
	expect(pushed.contextPercent).toBeCloseTo(12, 10);
});

test("the totals are pi's cost plus the spend and plus the saving", () => {
	const state = stateWith({
		fileTotals: { ...emptyState().fileTotals, spendDollars: 0.25, stubSavingDollars: 2 },
	});

	const pushed = composeFigures(readingsOf([], 10, 0), state, []);

	expect(pushed.spendDollars).toBe(0.25);
	expect(pushed.trueTotalDollars).toBeCloseTo(10.25, 10);
	expect(pushed.taiknrLessTotalDollars).toBeCloseTo(12, 10);
});

test("the two call counts are the file's and the round's together", () => {
	const state = stateWith({
		fileTotals: {
			...emptyState().fileTotals,
			unreportedCalls: [{ sentSize: 2_000, provider: "anthropic", model: "claude-opus-5-5", kind: "chat" }],
			unpricedCalls: 1,
		},
		round: {
			...emptyState().round,
			unreportedCalls: [{ sentSize: 1_000, provider: "anthropic", model: "claude-opus-5-5", kind: "chat" }],
			unpricedCalls: 2,
		},
	});

	const pushed = composeFigures(readingsOf([]), state, []);

	expect(pushed.unreportedCalls).toBe(2);
	expect(pushed.unpricedCalls).toBe(3);
});
