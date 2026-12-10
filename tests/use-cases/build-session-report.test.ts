import { expect, test } from "vitest";
import { createConversationStateHolder } from "../../src/app/extension/conversation-state-holder.js";
import { type ArchivedItem, census, itemViews } from "../../src/domain/archived-output.js";
import { addDeltas, addSummaryFacts, type FileTotals, type RoundDeltas } from "../../src/domain/conversation-record.js";
import { type ConversationState, emptyState } from "../../src/domain/conversation-state.js";
import type { Rates } from "../../src/domain/money-terms.js";
import type { PreviousRequest, UnreportedCall } from "../../src/domain/request-facts.js";
import { InMemoryArchiveStore } from "../../src/infra/adapters/pi-archive-adapter.js";
import { buildSessionReport } from "../../src/use-cases/build-session-report.js";
import type { FigureReadings, ModelHandle, Pricing } from "../../src/use-cases/ports.js";
import { composeFigures } from "../../src/use-cases/publish-figures.js";

/** The base four rates the scripted catalog lists, per million tokens. */
const RATES: Rates = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

/** The handle the scripted catalog mints for every model it lists. */
const MODEL = {} as ModelHandle;

/** A scripted pricing port: the named models resolve at the base rates, and nothing else resolves. */
function scriptedPricing(listed: readonly string[] = ["anthropic\u0000claude"]): Pricing {
	const known = new Set(listed);
	return {
		find: (_kind, provider, model) =>
			known.has(`${provider}\u0000${model}`)
				? { kind: "resolved", model: MODEL, rates: RATES, priced: true }
				: { kind: "unresolved" },
		price: (usage) =>
			(usage.input * RATES.input +
				usage.output * RATES.output +
				usage.cacheRead * RATES.cacheRead +
				usage.cacheWrite * RATES.cacheWrite) /
			1_000_000,
	};
}

/** An archived item with the sizes a case's figures read. */
function item(id: string, outputSize: number, stubSize: number, measured = false): ArchivedItem {
	return {
		id,
		toolName: "bash",
		argsSummary: "",
		isError: false,
		stub: `[stub ${id}]`,
		rawText: "x",
		stubSize,
		outputSize,
		measured,
	};
}

/** The readings a case hands the report. */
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

/** An unreported call at the one model the scripted catalog lists. */
function unreportedCall(sentSize: number, model = "claude"): UnreportedCall {
	return { kind: "chat", sentSize, provider: "anthropic", model };
}

/** The previous-request group a case seeds. */
function previousOf(overrides: Partial<PreviousRequest>): PreviousRequest {
	return {
		entryId: "r1",
		provider: "anthropic",
		model: "claude",
		timestampMs: 1_000,
		usage: { input: 1_000, output: 50, cacheRead: 0, cacheWrite: 0, costTotal: 0 },
		valid: true,
		heldBack: 0,
		blockState: null,
		recalledIds: [],
		origin: "observed",
		thinkingLevel: "off",
		sigma: undefined,
		...overrides,
	};
}

/** The totals a file's valid records and summary entries fold to. */
function totalsOf(deltas: Partial<RoundDeltas>): FileTotals {
	return addDeltas(emptyState().fileTotals, { ...emptyState().round, ...deltas });
}

test("an earlier round's unreported call is priced into the report's spend and counted", () => {
	const state = stateWith({
		fileTotals: totalsOf({ unreportedCalls: [unreportedCall(2_000)] }),
	});
	const store = new InMemoryArchiveStore();

	const report = buildSessionReport(readingsOf([], 0.5), {
		conversation: holderOf(state),
		store,
		pricing: scriptedPricing(),
	});

	const composed = composeFigures(readingsOf([], 0.5), state, []);
	expect(report.figures.spendDollars).toBeCloseTo(composed.spendDollars + 0.006, 12);
	expect(report.figures.trueTotalDollars).toBeCloseTo(composed.trueTotalDollars + 0.006, 12);
	expect(report.piTotalDollars).toBe(0.5);
	expect(report.estimatedCalls).toBe(1);
	expect(report.notPricedCalls).toBe(0);
});

test("the report's figures are the composition's, with only the two dollar figures raised", () => {
	const items = [item("a1", 1_500, 20, true)];
	const state = stateWith({
		previousRequest: previousOf({ heldBack: -20 }),
		fileTotals: totalsOf({
			stubSavingDollars: 1.5,
			rewriteDollars: -0.25,
			recallDollars: -0.1,
			unreportedCalls: [unreportedCall(2_000)],
		}),
	});
	const store = new InMemoryArchiveStore();
	store.addBatch(items);
	const readings = readingsOf(["a1"], 0.25, 1_000);

	const report = buildSessionReport(readings, { conversation: holderOf(state), store, pricing: scriptedPricing() });

	const composed = composeFigures(readings, state, items);
	expect(report.figures.tokensHeldBackTurn).toBe(-20);
	expect(composed.tokensHeldBackTurn).toBe(-20);
	expect(report.figures.savingDollars).toBeCloseTo(composed.savingDollars, 12);
	expect(report.figures.taiknrLessTotalDollars).toBeCloseTo(composed.taiknrLessTotalDollars, 12);
	expect(report.figures.spendDollars).toBeCloseTo(composed.spendDollars + 0.006, 12);
	expect(report.figures.trueTotalDollars).toBeCloseTo(composed.trueTotalDollars + 0.006, 12);
	const { spendDollars: _spend, trueTotalDollars: _true, ...rest } = report.figures;
	const { spendDollars: _cSpend, trueTotalDollars: _cTrue, ...composedRest } = composed;
	expect(rest).toEqual(composedRest);
});

test("the census the report carries is the census over the same views", () => {
	const items = [item("a1", 1_500, 20, true), item("a2", 900, 20)];
	const store = new InMemoryArchiveStore();
	store.addBatch(items);

	const report = buildSessionReport(readingsOf(["a1", "a2"]), {
		conversation: holderOf(emptyState()),
		store,
		pricing: scriptedPricing(),
	});

	expect(report.figures.sizesMeasured).toBe(1);
	expect(report.figures.sizesEstimated).toBe(1);
});

test("a conversation where taiknr did nothing reads the taiknr-less total as pi's own", () => {
	const report = buildSessionReport(readingsOf([], 0.75, 1_000), {
		conversation: holderOf(emptyState()),
		store: new InMemoryArchiveStore(),
		pricing: scriptedPricing(),
	});

	expect(report.figures.taiknrLessTotalDollars).toBe(0.75);
	expect(report.figures.savingDollars).toBe(0);
	expect(report.estimatedCalls).toBe(0);
	expect(report.notPricedCalls).toBe(0);
});

test("a negative saving is returned unclamped", () => {
	const state = stateWith({
		fileTotals: totalsOf({ stubSavingDollars: -0.5, rewriteDollars: -0.25 }),
	});

	const report = buildSessionReport(readingsOf([]), {
		conversation: holderOf(state),
		store: new InMemoryArchiveStore(),
		pricing: scriptedPricing(),
	});

	expect(report.figures.savingDollars).toBeLessThan(0);
});

test("an unreported call whose model cannot be resolved lands in the footnote's second count", () => {
	const state = stateWith({
		fileTotals: totalsOf({ unreportedCalls: [unreportedCall(2_000, "unlisted")], unpricedCalls: 2 }),
	});

	const report = buildSessionReport(readingsOf([]), {
		conversation: holderOf(state),
		store: new InMemoryArchiveStore(),
		pricing: scriptedPricing(),
	});

	expect(report.estimatedCalls).toBe(0);
	expect(report.notPricedCalls).toBe(3);
});

test("a run still streaming contributes its accrual's unreported calls", () => {
	const state = stateWith({
		round: { ...emptyState().round, unreportedCalls: [unreportedCall(1_000)] },
	});

	const report = buildSessionReport(readingsOf([]), {
		conversation: holderOf(state),
		store: new InMemoryArchiveStore(),
		pricing: scriptedPricing(),
	});

	expect(report.estimatedCalls).toBe(1);
	expect(report.figures.spendDollars).toBeCloseTo(0.003, 12);
});

test("each summary variant's facts are counted once in the report's figures", () => {
	const reported = addSummaryFacts(emptyState().fileTotals, { spendDollars: 0.4 });
	const unreported = addSummaryFacts(reported, { unreportedCall: { ...unreportedCall(2_000), kind: "chat" } });
	const unpriced = addSummaryFacts(unreported, { unpriced: true });
	const state = stateWith({ fileTotals: unpriced });

	const report = buildSessionReport(readingsOf([]), {
		conversation: holderOf(state),
		store: new InMemoryArchiveStore(),
		pricing: scriptedPricing(),
	});

	expect(report.figures.spendDollars).toBeCloseTo(0.4 + 0.006, 12);
	expect(report.figures.unreportedCalls).toBe(1);
	expect(report.figures.unpricedCalls).toBe(1);
});

test("an empty eligible set carries no item and reads a mean of zero", () => {
	const store = new InMemoryArchiveStore();
	store.addBatch([item("a1", 1_500, 20, true)]);

	const report = buildSessionReport(readingsOf([]), {
		conversation: holderOf(emptyState()),
		store,
		pricing: scriptedPricing(),
	});

	// The census counts every view the store holds, eligible or not; the mean counts only carried items.
	expect(report.figures.sizesMeasured).toBe(
		census(itemViews([item("a1", 1_500, 20, true)], new Set(), new Map())).measured,
	);
	expect(report.figures.stubActiveTurns).toBe(0);
});

test("the report carries numbers only, with no line and no string anywhere in it", () => {
	const report = buildSessionReport(readingsOf(["a1"], 0.5, 1_000), {
		conversation: holderOf(stateWith({ previousRequest: previousOf({ heldBack: 40 }) })),
		store: new InMemoryArchiveStore(),
		pricing: scriptedPricing(),
	});

	for (const [name, value] of Object.entries(report)) {
		if (name === "figures") {
			for (const [figure, figureValue] of Object.entries(value)) {
				expect(typeof figureValue, `${figure} is a number`).toBe("number");
			}
			continue;
		}
		expect(typeof value, `${name} is a number`).toBe("number");
	}
});

/** A holder seeded with a state: the real holder takes no seed. */
function holderOf(state: ConversationState) {
	const holder = createConversationStateHolder();
	holder.update(() => state);
	return holder;
}
