import { expect, test } from "vitest";
import { registerFiguresSettledHandler } from "../../../src/infra/pi-event-handlers/figures-settled.js";
import { branchWithResponse, figuresHarness } from "../../support/figures-harness.js";

test("with no display installed the reading is never evaluated and nothing is pushed", () => {
	const { pushed, fire } = figuresHarness(registerFiguresSettledHandler, { hostReadsThrow: true });

	expect(fire).not.toThrow();
	expect(pushed).toEqual([]);
});

test("with a display installed one figure set carries the host's readings", () => {
	const { pushed, contextReads, fire } = figuresHarness(registerFiguresSettledHandler, {
		installed: true,
		branch: branchWithResponse(1_050, 0.25),
		contextWindow: 200_000,
	});

	fire();

	expect(contextReads).toHaveBeenCalledTimes(1);
	expect(pushed).toHaveLength(1);
	expect(pushed[0]?.contextTokens).toBe(1_050);
	expect(pushed[0]?.contextPercent).toBeCloseTo(0.525, 9);
	expect(pushed[0]?.trueTotalDollars).toBeCloseTo(0.25, 9);
});

test("a reading that throws reaches the caller, because nothing catches it here", () => {
	const { fire } = figuresHarness(registerFiguresSettledHandler, { installed: true, hostReadsThrow: true });

	expect(fire).toThrow("an instrument read the host while it was off");
});
