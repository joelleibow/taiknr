import { expect, test } from "vitest";
import {
	addDeltas,
	addSummaryFacts,
	type FileTotals,
	foldTotals,
	isValidPreviousRequestEntry,
	isValidRoundRecord,
	isValidSummaryEntry,
	previousRequestEntryOf,
	type RoundDeltas,
	type RoundRecord,
	type SummaryEntry,
	TAIKNR_PREVIOUS_REQUEST_TYPE,
	TAIKNR_ROUND_RECORD_TYPE,
	TAIKNR_SUMMARY_ENTRY_TYPE,
} from "../../src/domain/conversation-record.js";
import type { PreviousRequest, UnreportedCall } from "../../src/domain/request-facts.js";
import type { Usage } from "../../src/domain/usage.js";

/** §3.3's literal example, whose JSON fixes the round record's shape. */
const RECORD_JSON = {
	deltas: {
		heldBack: 1480,
		stubSavingDollars: 0.0123,
		rewriteDollars: -0.004,
		recallDollars: 0,
		spendDollars: 0.0006,
		cancelledSummaries: 0,
		unreportedCalls: [{ sentSize: 2000, provider: "openrouter", model: "typesafe/jev-1.14", kind: "classifier" }],
		unpricedCalls: 0,
	},
	path: { turnOrdinal: 12, recalledTurns: { a1b2c3d4: 2 } },
};

/** A round's deltas whose fields a case overrides only where it cares. */
function deltas(overrides: Partial<RoundDeltas> = {}): RoundDeltas {
	return {
		heldBack: 0,
		stubSavingDollars: 0,
		rewriteDollars: 0,
		recallDollars: 0,
		spendDollars: 0,
		cancelledSummaries: 0,
		unreportedCalls: [],
		unpricedCalls: 0,
		...overrides,
	};
}

/** A round record whose deltas and path state a case overrides only where it cares. */
function record(
	overrides: Partial<RoundDeltas> = {},
	turnOrdinal = 1,
	recalledTurns: Record<string, number> = {},
): RoundRecord {
	return { deltas: deltas(overrides), path: { turnOrdinal, recalledTurns } };
}

/** An unreported call. */
function call(sentSize = 2_000, kind: UnreportedCall["kind"] = "classifier"): UnreportedCall {
	return { sentSize, provider: "openrouter", model: "typesafe/jev-1.14", kind };
}

/** A usage whose counts a case overrides only where it cares. */
function usage(overrides: Partial<Usage> = {}): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costTotal: 0, ...overrides };
}

/** The previous request as the state keeps it. */
function previous(overrides: Partial<Omit<PreviousRequest, "origin">> = {}): PreviousRequest {
	return {
		entryId: "r2",
		provider: "anthropic",
		model: "claude-opus-5-5",
		timestampMs: 1_000,
		usage: usage({ cacheRead: 1_000 }),
		valid: true,
		heldBack: 1_480,
		blockState: "cached",
		recalledIds: ["a1"],
		origin: "observed",
		thinkingLevel: "off",
		sigma: 1_500,
		...overrides,
	};
}

/** A summary entry carrying a reported cost. */
function summaryEntry(overrides: Partial<SummaryEntry> = {}): SummaryEntry {
	return { assistantEntryId: "e1", text: "Goal: ship the record", spendDollars: 0.0021, ...overrides };
}

test("G1 §3.3's literal example is a valid round record", () => {
	expect(isValidRoundRecord(RECORD_JSON)).toBe(true);
});

test("G1 a dollar delta that is not finite is refused", () => {
	for (const name of ["heldBack", "stubSavingDollars", "rewriteDollars", "recallDollars", "spendDollars"]) {
		const broken = { ...RECORD_JSON, deltas: { ...RECORD_JSON.deltas, [name]: Number.NaN } };

		expect(isValidRoundRecord(broken)).toBe(false);
	}
});

test("G1 a count that is negative or fractional is refused", () => {
	for (const name of ["cancelledSummaries", "unpricedCalls"]) {
		const broken = { ...RECORD_JSON, deltas: { ...RECORD_JSON.deltas, [name]: -1 } };

		expect(isValidRoundRecord(broken)).toBe(false);
	}
	expect(isValidRoundRecord({ ...RECORD_JSON, deltas: { ...RECORD_JSON.deltas, unpricedCalls: 1.5 } })).toBe(false);
	expect(isValidRoundRecord({ ...RECORD_JSON, path: { ...RECORD_JSON.path, turnOrdinal: -1 } })).toBe(false);
});

test("G1 a tally value that is not a positive integer is refused", () => {
	for (const count of [0, -1, 1.5]) {
		const broken = { ...RECORD_JSON, path: { turnOrdinal: 12, recalledTurns: { a1b2c3d4: count } } };

		expect(isValidRoundRecord(broken)).toBe(false);
	}
});

test("G1 a tally that is not an object, or pairs an empty id, is refused", () => {
	expect(isValidRoundRecord({ ...RECORD_JSON, path: { turnOrdinal: 12, recalledTurns: ["a1b2c3d4"] } })).toBe(false);
	expect(isValidRoundRecord({ ...RECORD_JSON, path: { turnOrdinal: 12, recalledTurns: 2 } })).toBe(false);
	expect(isValidRoundRecord({ ...RECORD_JSON, path: { turnOrdinal: 12, recalledTurns: { "": 2 } } })).toBe(false);
});

test("G1 deltas or a path that is not an object is refused", () => {
	expect(isValidRoundRecord({ ...RECORD_JSON, deltas: 1 })).toBe(false);
	expect(isValidRoundRecord({ ...RECORD_JSON, path: "12" })).toBe(false);
	expect(isValidRoundRecord(null)).toBe(false);
});

test("G2 an unreported call needs a positive size, a named provider and model, and a known kind", () => {
	expect(isValidRoundRecord({ ...RECORD_JSON, deltas: { ...RECORD_JSON.deltas, unreportedCalls: [call()] } })).toBe(
		true,
	);
	for (const size of [0, -1, Number.NaN]) {
		const broken = { ...RECORD_JSON, deltas: { ...RECORD_JSON.deltas, unreportedCalls: [call(size)] } };

		expect(isValidRoundRecord(broken)).toBe(false);
	}
});

test("G2 an unreported call with an empty provider or model, or an unknown kind, is refused", () => {
	for (const broken of [
		{ sentSize: 2_000, provider: "", model: "typesafe/jev-1.14", kind: "classifier" },
		{ sentSize: 2_000, provider: "openrouter", model: "", kind: "classifier" },
		{ sentSize: 2_000, provider: "openrouter", model: "typesafe/jev-1.14", kind: "other" },
	]) {
		expect(isValidRoundRecord({ ...RECORD_JSON, deltas: { ...RECORD_JSON.deltas, unreportedCalls: [broken] } })).toBe(
			false,
		);
	}
});

test("G3 each of the three accounting shapes is valid", () => {
	expect(isValidSummaryEntry(summaryEntry())).toBe(true);
	expect(isValidSummaryEntry({ assistantEntryId: "e1", text: "Goal: ship", unreportedCall: call(3, "chat") })).toBe(
		true,
	);
	expect(isValidSummaryEntry({ assistantEntryId: "e1", text: "Goal: ship", unpriced: true })).toBe(true);
});

test("G3 two shapes present is refused", () => {
	expect(isValidSummaryEntry({ ...summaryEntry(), unpriced: true })).toBe(false);
	expect(isValidSummaryEntry({ ...summaryEntry(), unreportedCall: call(3, "chat") })).toBe(false);
	expect(
		isValidSummaryEntry({
			assistantEntryId: "e1",
			text: "Goal: ship",
			unreportedCall: call(3, "chat"),
			unpriced: true,
		}),
	).toBe(false);
});

test("G3 no shape present is refused", () => {
	expect(isValidSummaryEntry({ assistantEntryId: "e1", text: "Goal: ship" })).toBe(false);
});

test("G3 a cost that is negative or not finite, or an unpriced flag that is not true, is refused", () => {
	for (const spend of [-0.1, Number.NaN]) {
		expect(isValidSummaryEntry({ ...summaryEntry(), spendDollars: spend })).toBe(false);
	}
	expect(isValidSummaryEntry({ assistantEntryId: "e1", text: "Goal: ship", unpriced: false })).toBe(false);
});

test("G3 an empty key or text is refused", () => {
	expect(isValidSummaryEntry({ ...summaryEntry(), assistantEntryId: "" })).toBe(false);
	expect(isValidSummaryEntry({ ...summaryEntry(), text: "" })).toBe(false);
});

test("G3 a summary's unreported call names the chat kind", () => {
	expect(
		isValidSummaryEntry({ assistantEntryId: "e1", text: "Goal: ship", unreportedCall: call(3, "classifier") }),
	).toBe(false);
});

test("G4 the fold sums the deltas and joins the calls in read order", () => {
	const first = record({ heldBack: 240, spendDollars: 0.001, unreportedCalls: [call(1_000)] });
	const second = record({ heldBack: 60, spendDollars: 0.002, unreportedCalls: [call(2_000)] }, 2, { a1: 1 });
	const totals = foldTotals(
		[first, second],
		[summaryEntry(), { assistantEntryId: "e2", text: "Goal: ship", unpriced: true }],
	);

	expect(totals.heldBack).toBe(300);
	expect(totals.spendDollars).toBeCloseTo(0.0051, 12);
	expect(totals.unreportedCalls.map((entry) => entry.sentSize)).toEqual([1_000, 2_000]);
	expect(totals.unpricedCalls).toBe(1);
	expect("cancelledSummaries" in totals).toBe(false);
});

test("G4 the fold skips an invalid record or entry whole", () => {
	const broken = {
		...RECORD_JSON,
		deltas: { ...RECORD_JSON.deltas, heldBack: Number.NaN, unreportedCalls: [call()] },
	};
	const twoShapes = { ...summaryEntry(), unpriced: true as const };
	const totals = foldTotals([record({ heldBack: 240 }), broken], [summaryEntry(), twoShapes]);

	expect(totals.heldBack).toBe(240);
	expect(totals.spendDollars).toBeCloseTo(0.0021, 12);
	expect(totals.unpricedCalls).toBe(0);
});

test("G4 an empty file gives zeros, not absent", () => {
	const totals = foldTotals([], []);

	expect(totals).toEqual({
		heldBack: 0,
		stubSavingDollars: 0,
		rewriteDollars: 0,
		recallDollars: 0,
		spendDollars: 0,
		unreportedCalls: [],
		unpricedCalls: 0,
	});
});

test("G4 addDeltas leaves the cancelled count out and addSummaryFacts keeps it", () => {
	const accrual: RoundDeltas = deltas({ heldBack: 60, cancelledSummaries: 3 });
	const summed: FileTotals = addDeltas(accrual, deltas({ heldBack: 240 }));

	expect(summed.heldBack).toBe(300);
	expect("cancelledSummaries" in summed).toBe(false);
	expect(addSummaryFacts(accrual, { spendDollars: 0.002 }).cancelledSummaries).toBe(3);
});

test("G4 the two keys are the two custom types", () => {
	expect(TAIKNR_ROUND_RECORD_TYPE).toBe("taiknr-round-record");
	expect(TAIKNR_SUMMARY_ENTRY_TYPE).toBe("taiknr-summary-entry");
});

test("A17 the predecessor entry is the previous request's four frozen keys, and nothing else", () => {
	expect(TAIKNR_PREVIOUS_REQUEST_TYPE).toBe("taiknr-previous-request");
	expect(previousRequestEntryOf(previous())).toStrictEqual({
		assistantEntryId: "r2",
		recalledIds: ["a1"],
		blockState: "cached",
		heldBack: 1_480,
	});
	expect("version" in (previousRequestEntryOf(previous()) ?? {})).toBe(false);
	expect(previousRequestEntryOf(undefined)).toBeUndefined();
});

test("A18 a predecessor entry is valid on its four fields, whatever else it carries", () => {
	const entry = { assistantEntryId: "r2", recalledIds: ["a1"], blockState: "cached", heldBack: 1_480 };

	expect(isValidPreviousRequestEntry(entry)).toBe(true);
	expect(isValidPreviousRequestEntry({ ...entry, blockState: "uncached" })).toBe(true);
	expect(isValidPreviousRequestEntry({ ...entry, blockState: null })).toBe(true);
	expect(isValidPreviousRequestEntry({ ...entry, heldBack: -20 })).toBe(true);
	expect(isValidPreviousRequestEntry({ ...entry, heldBack: 1_480.5 })).toBe(true);
	expect(isValidPreviousRequestEntry({ ...entry, recalledIds: [] })).toBe(true);
	// ADR 0004/0013: an entry is read, never rewritten, so a property this version does not know is one
	// it tolerates.
	expect(isValidPreviousRequestEntry({ ...entry, version: 2 })).toBe(true);
});

test("A18 a predecessor entry with a missing, mistyped or unplaceable field is refused whole", () => {
	const entry = { assistantEntryId: "r2", recalledIds: ["a1"], blockState: "cached", heldBack: 1_480 };
	const { blockState: _placed, ...unplaced } = entry;

	expect(isValidPreviousRequestEntry(unplaced)).toBe(false);
	expect(isValidPreviousRequestEntry({ ...entry, blockState: undefined })).toBe(false);
	expect(isValidPreviousRequestEntry({ ...entry, blockState: "elsewhere" })).toBe(false);
	expect(isValidPreviousRequestEntry({ ...entry, assistantEntryId: "" })).toBe(false);
	expect(isValidPreviousRequestEntry({ ...entry, assistantEntryId: 7 })).toBe(false);
	expect(isValidPreviousRequestEntry({ ...entry, recalledIds: "a1" })).toBe(false);
	expect(isValidPreviousRequestEntry({ ...entry, recalledIds: ["a1", ""] })).toBe(false);
	expect(isValidPreviousRequestEntry({ ...entry, recalledIds: [7] })).toBe(false);
	expect(isValidPreviousRequestEntry({ ...entry, heldBack: Number.NaN })).toBe(false);
	expect(isValidPreviousRequestEntry({ ...entry, heldBack: Number.POSITIVE_INFINITY })).toBe(false);
	expect(isValidPreviousRequestEntry({ ...entry, heldBack: "1480" })).toBe(false);
});
