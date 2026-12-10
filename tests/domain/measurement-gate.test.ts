import { expect, test } from "vitest";
import {
	type GateInput,
	type GateResponse,
	gatePasses,
	measuredSize,
	measuredWrite,
} from "../../src/domain/measurement-gate.js";
import type { PriceFn } from "../../src/domain/money-terms.js";
import type { PathEntry } from "../../src/domain/path-entry.js";
import type { PreviousRequest } from "../../src/domain/request-facts.js";
import type { Usage } from "../../src/domain/usage.js";

/** The model's base four rates per million tokens, plus its one-hour write rate. */
const RATES = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 6 };

/** A usage whose counts a case overrides only where it cares. */
function usage(overrides: Partial<Usage> = {}): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costTotal: 0, ...overrides };
}

/** pi's own price for a usage at the fixed rates, the one-hour write priced above the plain write. */
const price: PriceFn = (value) => {
	const oneHour = value.cacheWrite1h ?? 0;
	return (
		(value.input * RATES.input +
			value.output * RATES.output +
			value.cacheRead * RATES.cacheRead +
			(value.cacheWrite - oneHour) * RATES.cacheWrite +
			oneHour * RATES.cacheWrite1h) /
		1_000_000
	);
};

/** The asking response: a prompt of 13,000 and 500 output tokens. */
function previous(overrides: Partial<PreviousRequest> = {}): PreviousRequest {
	return {
		entryId: "a1",
		provider: "anthropic",
		model: "opus-5",
		timestampMs: 1_000,
		usage: usage({ input: 1_000, cacheRead: 10_000, cacheWrite: 2_000, output: 500, costTotal: 0.01 }),
		valid: true,
		heldBack: 1_480,
		blockState: "cached",
		recalledIds: [],
		origin: "observed",
		thinkingLevel: "off",
		sigma: 11_000,
		...overrides,
	};
}

/** The answering response: a prompt of 15,000, continuing the asking response's read and write. */
function answering(overrides: Partial<GateResponse> = {}): GateResponse {
	return {
		usage: usage({ input: 1_000, cacheRead: 12_000, cacheWrite: 2_000, output: 300 }),
		provider: "anthropic",
		model: "opus-5",
		stopReason: "end_turn",
		recalledIds: [],
		...overrides,
	};
}

/** A tool result's entry. */
function toolResult(overrides: Partial<Extract<PathEntry, { kind: "toolResult" }>> = {}): PathEntry {
	return { kind: "toolResult", id: "t1", timestampMs: 1_200, omitted: false, hasNonTextBlock: false, ...overrides };
}

/** A message entry of another role. */
function otherMessage(id = "o1"): PathEntry {
	return { kind: "otherMessage", id, timestampMs: 1_200, omitted: false };
}

/** A custom message entry. */
function customMessage(id = "c1"): PathEntry {
	return { kind: "customMessage", id, timestampMs: 1_200, omitted: false };
}

/** A compaction entry. */
function compaction(id = "k1"): PathEntry {
	return { kind: "compaction", id, firstKeptEntryId: "t1" };
}

/** A cache refresh's entry. */
function cacheWarm(id = "w1"): PathEntry {
	return { kind: "cacheWarm", id, usage: usage({ cacheRead: 11_000 }) };
}

/** One gate input whose parts a case overrides only where it cares. */
function input(overrides: Partial<GateInput> = {}): GateInput {
	return { r1: previous(), r2: answering(), between: [toolResult()], ...overrides };
}

test("B1 the gate passes on one tool result between two valid responses on one model", () => {
	expect(gatePasses(input())).toBe(true);
});

test("A16 a rebuilt predecessor passes the gate and measures the size an observed one does", () => {
	const rebuilt = input({ r1: previous({ origin: "rebuilt" }) });

	expect(gatePasses(rebuilt)).toBe(true);
	expect(measuredSize(rebuilt)).toBe(measuredSize(input()));
});

test("B1 a cache refresh between the requests does not enter context, so the gate still passes", () => {
	expect(gatePasses(input({ between: [cacheWarm(), toolResult()] }))).toBe(true);
});

test("B2 the size is prompt(R2) minus prompt(R1) minus R1's output", () => {
	expect(measuredSize(input())).toBe(1_500);
});

test("B2 the asking response's own output is subtracted, and the answering response's is not", () => {
	const longer = input({
		r1: previous({ usage: usage({ input: 1_000, cacheRead: 10_000, cacheWrite: 2_000, output: 900 }) }),
	});
	const talkative = input({
		r2: answering({ usage: usage({ input: 1_000, cacheRead: 12_000, cacheWrite: 2_000, output: 9_000 }) }),
	});

	expect(measuredSize(longer)).toBe(1_100);
	expect(measuredSize(talkative)).toBe(1_500);
});

test("B3 a size of 0 is refused, and reads as 0 rather than as absent", () => {
	const zero = input({ r2: answering({ usage: usage({ input: 1_000, cacheRead: 12_000, cacheWrite: 500 }) }) });

	expect(measuredSize(zero)).toBe(0);
	expect(gatePasses(zero)).toBe(false);
});

test("B3 a negative size is refused, and reads as the negative number", () => {
	const negative = input({ r2: answering({ usage: usage({ input: 1_000, cacheRead: 11_000, cacheWrite: 1_000 }) }) });

	expect(measuredSize(negative)).toBe(-500);
	expect(gatePasses(negative)).toBe(false);
});

test("B4 the gate refuses when the path between the requests holds more than one tool result", () => {
	const two = input({ between: [toolResult(), toolResult({ id: "t2" })] });

	expect(gatePasses(two)).toBe(false);
});

test("B4 the gate refuses when no tool result sits between the requests", () => {
	expect(gatePasses(input({ between: [] }))).toBe(false);
});

test("B5 the gate refuses when the asking response carried reasoning", () => {
	const reasoned = input({
		r1: previous({ usage: usage({ input: 1_000, cacheRead: 10_000, cacheWrite: 2_000, output: 500, reasoning: 120 }) }),
	});

	expect(gatePasses(reasoned)).toBe(false);
});

test("B5 the gate passes when the asking response's reasoning is 0", () => {
	const zero = input({
		r1: previous({ usage: usage({ input: 1_000, cacheRead: 10_000, cacheWrite: 2_000, output: 500, reasoning: 0 }) }),
	});

	expect(gatePasses(zero)).toBe(true);
});

test("B6 the gate refuses when the asking response was not observed", () => {
	expect(gatePasses(input({ r1: undefined }))).toBe(false);
});

test("B6 the gate refuses when the model or the provider changed between the requests", () => {
	expect(gatePasses(input({ r2: answering({ model: "sonnet-4" }) }))).toBe(false);
	expect(gatePasses(input({ r2: answering({ provider: "openrouter" }) }))).toBe(false);
});

test("B6 the gate refuses when the recall block changed", () => {
	const changed = input({ r1: previous({ recalledIds: ["a1", "a2"] }), r2: answering({ recalledIds: ["a2", "a1"] }) });

	expect(gatePasses(changed)).toBe(false);
});

test("B6 the gate passes when both requests carried the same recall block", () => {
	const same = input({ r1: previous({ recalledIds: ["a2", "a1"] }), r2: answering({ recalledIds: ["a2", "a1"] }) });

	expect(gatePasses(same)).toBe(true);
});

test("B6 the gate refuses when something else that enters context sits between the requests", () => {
	for (const entry of [otherMessage(), customMessage(), compaction()]) {
		expect(gatePasses(input({ between: [entry, toolResult()] }))).toBe(false);
	}
});

test("B7 the gate refuses an asking response whose prompt is 0", () => {
	const empty = input({ r1: previous({ usage: usage({ output: 500 }), valid: false }) });

	expect(gatePasses(empty)).toBe(false);
});

test("B7 the gate refuses an answering response that aborted", () => {
	const aborted = input({ r2: answering({ stopReason: "aborted" }) });

	expect(gatePasses(aborted)).toBe(false);
});

test("B7 a cold cache still measures the size, and records no write", () => {
	const cold = input({
		r2: answering({ usage: usage({ input: 3_000, cacheRead: 10_000, cacheWrite: 2_000, output: 300 }) }),
	});

	expect(gatePasses(cold)).toBe(true);
	expect(measuredSize(cold)).toBe(1_500);
	expect(measuredWrite({ ...cold, price, scale: 1 })).toBeUndefined();
});

test("B8 a route that reports no cache write measures the size and records no write", () => {
	const noWrite = input({
		r1: previous({ usage: usage({ input: 1_000, cacheRead: 12_000, output: 500 }) }),
		r2: answering({ usage: usage({ input: 2_000, cacheRead: 12_000, output: 300 }) }),
	});

	expect(gatePasses(noWrite)).toBe(true);
	expect(measuredSize(noWrite)).toBe(500);
	expect(measuredWrite({ ...noWrite, price, scale: 1 })).toBeUndefined();
});

test("B8 the write is recorded when the read continues the asking response's read and write", () => {
	expect(measuredWrite({ ...input(), price, scale: 1 })).toBeCloseTo(0.005625, 12);
});

test("B8 the write is scaled by the conversation's ratio", () => {
	expect(measuredWrite({ ...input(), price, scale: 2 })).toBeCloseTo(0.01125, 12);
});

test("B8 no write is recorded when the read does not continue the asking response's read and write", () => {
	const reread = input({
		r2: answering({ usage: usage({ input: 1_000, cacheRead: 13_000, cacheWrite: 2_000, output: 300 }) }),
	});

	expect(gatePasses(reread)).toBe(true);
	expect(measuredWrite({ ...reread, price, scale: 1 })).toBeUndefined();
});

test("B8 no write is recorded when the write does not cover the size", () => {
	const partial = input({
		r2: answering({ usage: usage({ input: 2_000, cacheRead: 12_000, cacheWrite: 1_000, output: 300 }) }),
	});

	expect(gatePasses(partial)).toBe(true);
	expect(measuredWrite({ ...partial, price, scale: 1 })).toBeUndefined();
});

test("B9 the measured write removes the size from the write, and from the one-hour write in proportion", () => {
	const oneHour = input({
		r2: answering({
			usage: usage({ input: 1_000, cacheRead: 12_000, cacheWrite: 2_000, cacheWrite1h: 1_000, output: 300 }),
		}),
	});

	expect(measuredWrite({ ...oneHour, price, scale: 1 })).toBeCloseTo(0.0073125, 12);
});

test("B9 a turn whose result carries a non-text block is refused", () => {
	const image = input({ between: [toolResult({ hasNonTextBlock: true })] });

	expect(gatePasses(image)).toBe(false);
	expect(measuredWrite({ ...image, price, scale: 1 })).toBeUndefined();
});
