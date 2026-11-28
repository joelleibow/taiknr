import type { Usage as PiUsage } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { toDomainUsage } from "../../../src/infra/adapters/pi-usage.js";

/** The usage a response carries, with the 1h split and the persisted cost `/session` reads. */
const reported: PiUsage = {
	input: 1000,
	output: 500,
	cacheRead: 2000,
	cacheWrite: 100,
	cacheWrite1h: 40,
	reasoning: 120,
	totalTokens: 3600,
	cost: { input: 0.003, output: 0.0075, cacheRead: 0.0006, cacheWrite: 0.000375, total: 0.0214 },
};

test("the six counts come through as pi reports them", () => {
	const usage = toDomainUsage(reported);
	expect(usage.input).toBe(1000);
	expect(usage.output).toBe(500);
	expect(usage.cacheRead).toBe(2000);
	expect(usage.cacheWrite).toBe(100);
	expect(usage.cacheWrite1h).toBe(40);
	expect(usage.reasoning).toBe(120);
});

test("the cost is pi's persisted total and there is no totalTokens", () => {
	const usage = toDomainUsage(reported);
	expect(usage.costTotal).toBe(0.0214);
	expect("totalTokens" in usage).toBe(false);
});

test("a usage without the optional splits leaves them absent", () => {
	const usage = toDomainUsage({
		input: 1,
		output: 2,
		cacheRead: 3,
		cacheWrite: 4,
		totalTokens: 10,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	});
	expect(usage.cacheWrite1h).toBeUndefined();
	expect(usage.reasoning).toBeUndefined();
	expect(usage.costTotal).toBe(0);
});
