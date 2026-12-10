import { expect, test } from "vitest";
import {
	callAccounting,
	carriesUsage,
	isPreviousCandidate,
	isValidResponse,
	prompt,
	refusedUsageField,
	type Usage,
} from "../../src/domain/usage.js";

/** A usage whose counts a case overrides only where it cares. */
function usage(overrides: Partial<Usage> = {}): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costTotal: 0, ...overrides };
}

test("A1 the prompt is the three prompt-side counts and never the output or the reasoning", () => {
	const counted = usage({ input: 100, cacheRead: 200, cacheWrite: 300, output: 40, reasoning: 7 });

	expect(prompt(counted)).toBe(600);
});

test("A2 a response carries usage on the four-count sum, so an all-zero response carries none", () => {
	expect(carriesUsage(usage({ input: 1 }))).toBe(true);
	expect(carriesUsage(usage({ output: 1 }))).toBe(true);
	expect(carriesUsage(usage({ cacheRead: 1 }))).toBe(true);
	expect(carriesUsage(usage({ cacheWrite: 1 }))).toBe(true);
	expect(carriesUsage(usage())).toBe(false);
});

test("A2 an all-zero response carries no usage whatever its stop reason", () => {
	for (const stopReason of ["stop", "toolUse", "aborted", "error", "length"]) {
		expect(carriesUsage(usage())).toBe(false);
		expect(isValidResponse({ stopReason, usage: usage() })).toBe(false);
	}
});

test("A3 a valid response is neither aborted nor errored, with a finite non-negative count and a prompt above 0", () => {
	const valid = usage({ input: 10, output: 20, cacheRead: 30, cacheWrite: 40, costTotal: 0.01 });

	expect(isValidResponse({ stopReason: "stop", usage: valid })).toBe(true);
	expect(isValidResponse({ stopReason: "toolUse", usage: valid })).toBe(true);
	expect(isValidResponse({ stopReason: "aborted", usage: valid })).toBe(false);
	expect(isValidResponse({ stopReason: "error", usage: valid })).toBe(false);
});

test("A3 a negative or non-finite count in each named count is not valid", () => {
	const names = ["input", "output", "cacheRead", "cacheWrite"] as const;
	for (const name of names) {
		expect(isValidResponse({ stopReason: "stop", usage: usage({ input: 1, [name]: -1 }) })).toBe(false);
		expect(isValidResponse({ stopReason: "stop", usage: usage({ input: 1, [name]: Number.NaN }) })).toBe(false);
		expect(isValidResponse({ stopReason: "stop", usage: usage({ input: 1, [name]: Number.POSITIVE_INFINITY }) })).toBe(
			false,
		);
	}
});

test("A3 a negative or non-finite optional count is not valid when present", () => {
	expect(isValidResponse({ stopReason: "stop", usage: usage({ input: 1, cacheWrite1h: -1 }) })).toBe(false);
	expect(isValidResponse({ stopReason: "stop", usage: usage({ input: 1, cacheWrite1h: Number.NaN }) })).toBe(false);
	expect(isValidResponse({ stopReason: "stop", usage: usage({ input: 1, reasoning: -1 }) })).toBe(false);
	expect(isValidResponse({ stopReason: "stop", usage: usage({ input: 1, reasoning: Number.NaN }) })).toBe(false);
});

test("A3 cacheWrite1h and reasoning absent are not checked and the response stays valid", () => {
	const valid = usage({ input: 1, costTotal: 0.001 });

	expect(valid.cacheWrite1h).toBeUndefined();
	expect(valid.reasoning).toBeUndefined();
	expect(isValidResponse({ stopReason: "stop", usage: valid })).toBe(true);
});

test("A4 a prompt of 0 with a positive output is not valid", () => {
	expect(isValidResponse({ stopReason: "stop", usage: usage({ output: 900 }) })).toBe(false);
});

test("R1 a negative output count is not valid, where the base's prompt-side rule accepted it", () => {
	// The base's validUsage checked input, cacheRead and cacheWrite alone, so this response passed it.
	const negativeOutput = usage({ input: 900, cacheRead: 100, cacheWrite: 100, output: -1, costTotal: 0.01 });

	expect(isValidResponse({ stopReason: "stop", usage: negativeOutput })).toBe(false);
});

test("R2 a negative reasoning count is not valid, where the base's prompt-side rule accepted it", () => {
	const negativeReasoning = usage({ input: 900, cacheRead: 100, cacheWrite: 100, reasoning: -1, costTotal: 0.01 });

	expect(isValidResponse({ stopReason: "stop", usage: negativeReasoning })).toBe(false);
});

test("A35 a refused usage names the first count or cost that is not finite and non-negative", () => {
	expect(refusedUsageField(usage({ cacheRead: -1 }))).toBe("cacheRead");
	expect(refusedUsageField(usage({ input: Number.NaN }))).toBe("input");
	expect(refusedUsageField(usage({ costTotal: Number.POSITIVE_INFINITY }))).toBe("costTotal");
	expect(refusedUsageField(usage({ reasoning: -2 }))).toBe("reasoning");
	expect(refusedUsageField(usage({ cacheWrite1h: Number.NaN }))).toBe("cacheWrite1h");
	expect(
		refusedUsageField(usage({ input: 1_000, output: 20, cacheRead: 500, cacheWrite: 100, costTotal: 0.02 })),
	).toBeUndefined();
});

test("A35 a previous-request candidate carries usage and refuses no field, whatever its stop reason", () => {
	expect(isPreviousCandidate(usage({ input: 200 }))).toBe(true);
	expect(isPreviousCandidate(usage({ cacheWrite: 1 }))).toBe(true);
	expect(isPreviousCandidate(usage())).toBe(false);
	expect(isPreviousCandidate(usage({ cacheRead: -1 }))).toBe(false);
});

test("callAccounting: no usage is unreported", () => {
	expect(callAccounting(undefined)).toEqual({ kind: "unreported" });
});

test("callAccounting: an all-zero usage is unreported", () => {
	expect(callAccounting(usage())).toEqual({ kind: "unreported" });
});

test("callAccounting: tokens at no cost are unpriced", () => {
	expect(callAccounting(usage({ input: 900 }))).toEqual({ kind: "unpriced" });
});

test("callAccounting: tokens at a reported cost are reported at that cost", () => {
	expect(callAccounting(usage({ input: 900, costTotal: 0.0027 }))).toEqual({
		kind: "reported",
		costDollars: 0.0027,
	});
});

test("callAccounting: a cost with no token counts is reported at that cost", () => {
	expect(callAccounting(usage({ costTotal: 0.0021 }))).toEqual({ kind: "reported", costDollars: 0.0021 });
});

test("callAccounting: a cost that is not finite or is negative is reported as it stands", () => {
	expect(callAccounting(usage({ input: 1, costTotal: -0.5 }))).toEqual({ kind: "reported", costDollars: -0.5 });
	expect(callAccounting(usage({ input: 1, costTotal: Number.NaN }))).toEqual({
		kind: "reported",
		costDollars: Number.NaN,
	});
});
