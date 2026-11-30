import { expect, test } from "vitest";
import {
	catR,
	catS,
	missCategory,
	netOf,
	type PriceFn,
	type Rates,
	scaleOf,
	xTerm,
	yTerm,
	zTerm,
} from "../../src/domain/money-terms.js";
import type { Usage } from "../../src/domain/usage.js";

/** The model's base four rates per million tokens a case prices with. */
const RATES: Rates = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

/** A usage whose counts a case overrides only where it cares. */
function usage(overrides: Partial<Usage> = {}): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costTotal: 0, ...overrides };
}

/** A usage whose request reported a cache write. */
const WROTE = { cacheWrite: 1_000 };

/** pi's own price for a usage at the fixed rates, per million tokens. */
const price: PriceFn = (value) =>
	(value.input * RATES.input +
		value.output * RATES.output +
		value.cacheRead * RATES.cacheRead +
		value.cacheWrite * RATES.cacheWrite) /
	1_000_000;

test("D1 the scale is the reported cost over the price, and 1 when the price is 0", () => {
	const priced = usage({ input: 1_000_000, costTotal: 3 });

	expect(scaleOf(priced, price)).toBe(1);
	expect(scaleOf(usage({ input: 1_000_000, costTotal: 1.41 }), price)).toBeCloseTo(0.47, 10);
	expect(scaleOf(usage(), price)).toBe(1);
});

test("D2 a token the request reported writing bills as a cache write", () => {
	expect(missCategory(usage(WROTE))).toBe("cacheWrite");
});

test("D2 a token the request reported no write for bills as input, whatever the catalog lists", () => {
	expect(missCategory(usage({ input: 12_387, cacheRead: 15_434 }))).toBe("input");
});

test("D2 a withheld token takes the read rate when the counterfactual cache was alive", () => {
	expect(catS(true, usage(WROTE))).toBe("cacheRead");
});

test("D2 a cold cache's withheld token takes the category the request reported", () => {
	expect(catS(false, usage(WROTE))).toBe("cacheWrite");
	expect(catS(false, usage({ input: 12_387 }))).toBe("input");
});

test("D3 X is the usage with the withheld tokens in their category, less the usage's own price", () => {
	const value = usage({ cacheRead: 1_000_000, costTotal: 0.3 });
	const x = xTerm({ usage: value, heldBack: 1_000_000, category: "cacheRead", price, scale: 1 });

	expect(x).toBeCloseTo(0.3, 10);
});

test("D3 X is signed negative when the withheld tokens are priced below the usage's own", () => {
	const value = usage({ cacheRead: 1_000_000, costTotal: 0.3 });
	const x = xTerm({ usage: value, heldBack: -1_000_000, category: "cacheRead", price, scale: 1 });

	expect(x).toBeCloseTo(-0.3, 10);
});

test("D4 a cached block that is the same block the last request carried, warm, takes the read rate", () => {
	expect(
		catR({
			block: "cached",
			previousBlock: "cached",
			xRecalledIds: ["a1b2c3d4"],
			pRecalledIds: ["a1b2c3d4"],
			userMessageBetween: false,
			readAlive: true,
			usage: usage(WROTE),
		}),
	).toBe("cacheRead");
});

test("D4 a cached block new to the last request takes the write rate", () => {
	expect(
		catR({
			block: "cached",
			previousBlock: "cached",
			xRecalledIds: ["a1b2c3d4"],
			pRecalledIds: [],
			userMessageBetween: false,
			readAlive: true,
			usage: usage(WROTE),
		}),
	).toBe("cacheWrite");
});

test("D4 a cached block changed in place takes the write rate", () => {
	expect(
		catR({
			block: "cached",
			previousBlock: "cached",
			xRecalledIds: ["a1b2c3d4"],
			pRecalledIds: ["a1b2c3d4", "e5f6a7b8"],
			userMessageBetween: false,
			readAlive: true,
			usage: usage(WROTE),
		}),
	).toBe("cacheWrite");
});

test("D4 a cached block on a cold request takes the write rate", () => {
	expect(
		catR({
			block: "cached",
			previousBlock: "cached",
			xRecalledIds: ["a1b2c3d4"],
			pRecalledIds: ["a1b2c3d4"],
			userMessageBetween: false,
			readAlive: false,
			usage: usage(WROTE),
		}),
	).toBe("cacheWrite");
});

test("D4 a cached block after a user message takes the write rate", () => {
	expect(
		catR({
			block: "cached",
			previousBlock: "cached",
			xRecalledIds: ["a1b2c3d4"],
			pRecalledIds: ["a1b2c3d4"],
			userMessageBetween: true,
			readAlive: true,
			usage: usage(WROTE),
		}),
	).toBe("cacheWrite");
});

test("D4 an uncached block takes the input rate", () => {
	expect(
		catR({
			block: "uncached",
			previousBlock: "cached",
			xRecalledIds: [],
			pRecalledIds: [],
			userMessageBetween: false,
			readAlive: true,
			usage: usage(WROTE),
		}),
	).toBe("input");
});

test("D4 a block new to the last request bills as input on a route that reports no write", () => {
	expect(
		catR({
			block: null,
			previousBlock: null,
			xRecalledIds: ["a1b2c3d4"],
			pRecalledIds: [],
			userMessageBetween: true,
			readAlive: true,
			usage: usage({ input: 6_827, cacheRead: 32_566 }),
		}),
	).toBe("input");
});

test("D5 a null placement is priced as a cached block", () => {
	expect(
		catR({
			block: null,
			previousBlock: "cached",
			xRecalledIds: ["a1b2c3d4"],
			pRecalledIds: ["a1b2c3d4"],
			userMessageBetween: false,
			readAlive: true,
			usage: usage(WROTE),
		}),
	).toBe("cacheRead");
});

test("D5 a null placement whose last priced request carried the same block, warm, takes the read rate", () => {
	expect(
		catR({
			block: null,
			previousBlock: null,
			xRecalledIds: ["a1b2c3d4"],
			pRecalledIds: ["a1b2c3d4"],
			userMessageBetween: false,
			readAlive: true,
			usage: usage(WROTE),
		}),
	).toBe("cacheRead");
});

test("D5 a null placement with no observed previous block takes the write rate", () => {
	expect(
		catR({
			block: null,
			previousBlock: undefined,
			xRecalledIds: ["a1b2c3d4"],
			pRecalledIds: [],
			userMessageBetween: false,
			readAlive: true,
			usage: usage(WROTE),
		}),
	).toBe("cacheWrite");
});

test("D6 Z is the usage without the recalled output, less the usage's own price", () => {
	const value = usage({ cacheRead: 2_000_000, costTotal: 0.6 });
	const z = zTerm({
		usage: value,
		recalled: [{ outputSize: 1_000_000 }],
		category: "cacheRead",
		price,
		scale: 1,
	});

	expect(z).toBeCloseTo(-0.3, 10);
});

test("D6 Z is at most 0", () => {
	const value = usage({ input: 2_000_000, costTotal: 6 });
	const z = zTerm({ usage: value, recalled: [{ outputSize: 1_000_000 }], category: "input", price, scale: 1 });

	expect(z).toBeLessThanOrEqual(0);
});

test("D7 a rewrite's tokens are the prefix the counterfactual had cached, less what the shaped request read", () => {
	const value = usage({ cacheRead: 4_000_000, cacheWrite: 1_000_000, costTotal: 0 });
	const result = yTerm({
		previousPrompt: 10_000_000,
		previousHeldBack: 0,
		usage: value,
		heldBack: 0,
		cfAlive: true,
		readAlive: false,
		shaping: true,
		warmerRan: false,
		k: 0,
		warmCost: 0,
		unreadBlock: 0,
		price,
		scale: 1,
	});

	expect(result.charge).toBeCloseTo(3.45, 10);
});

test("D7 a shaped request with a live cache carries no charge", () => {
	const value = usage({ cacheRead: 4_000_000, cacheWrite: 1_000_000, costTotal: 0 });
	const result = yTerm({
		previousPrompt: 10_000_000,
		previousHeldBack: 0,
		usage: value,
		heldBack: 0,
		cfAlive: true,
		readAlive: true,
		shaping: false,
		warmerRan: false,
		k: 0,
		warmCost: 0,
		unreadBlock: 0,
		price,
		scale: 1,
	});

	expect(result.charge).toBe(0);
});

test("D8 the rewrite moves from where the request billed its misses: its write, or plain input", () => {
	const wrote = usage({ cacheRead: 4_000_000, cacheWrite: 1_000_000, costTotal: 0 });
	const billed = usage({ cacheRead: 4_000_000, input: 1_000_000, costTotal: 0 });
	const written = yTerm({
		previousPrompt: 10_000_000,
		previousHeldBack: 0,
		usage: wrote,
		heldBack: 0,
		cfAlive: true,
		readAlive: false,
		shaping: true,
		warmerRan: false,
		k: 0,
		warmCost: 0,
		unreadBlock: 0,
		price,
		scale: 1,
	});
	const plain = yTerm({
		previousPrompt: 10_000_000,
		previousHeldBack: 0,
		usage: billed,
		heldBack: 0,
		cfAlive: true,
		readAlive: false,
		shaping: true,
		warmerRan: false,
		k: 0,
		warmCost: 0,
		unreadBlock: 0,
		price,
		scale: 1,
	});

	expect(written.charge).toBeCloseTo(3.45, 10);
	expect(plain.charge).toBeCloseTo(2.7, 10);
});

test("D8 a rewrite moved from the write takes the one-hour share in proportion", () => {
	// The one-hour write is a share of the write, billed at 6 per million where the rest is 3.75.
	const withOneHour: PriceFn = (value) => price(value) + ((value.cacheWrite1h ?? 0) * (6 - 3.75)) / 1_000_000;
	const result = yTerm({
		previousPrompt: 4_400_000,
		previousHeldBack: 0,
		usage: usage({ cacheRead: 4_000_000, cacheWrite: 1_000_000, cacheWrite1h: 500_000 }),
		heldBack: 0,
		cfAlive: true,
		readAlive: true,
		shaping: true,
		warmerRan: false,
		k: 0,
		warmCost: 0,
		unreadBlock: 0,
		price: withOneHour,
		scale: 1,
	});

	// 400,000 tokens move to the read rate, and half of them, 200,000, from the one-hour share.
	expect(result.charge).toBeCloseTo((400_000 * (3.75 - 0.3) + 200_000 * (6 - 3.75)) / 1_000_000, 10);
});

test("D9 Y credits the refreshes the stubs spared and charges the rewrite the shaped prompt caused", () => {
	const value = usage({ cacheRead: 4_000_000, cacheWrite: 1_000_000, costTotal: 0 });
	const result = yTerm({
		previousPrompt: 10_000_000,
		previousHeldBack: 0,
		usage: value,
		heldBack: 0,
		cfAlive: true,
		readAlive: false,
		shaping: true,
		warmerRan: true,
		k: 2,
		warmCost: 0.002,
		unreadBlock: 0,
		price,
		scale: 1,
	});

	expect(result.credit).toBeCloseTo(0.004, 10);
	expect(result.charge).toBeGreaterThan(0);
	expect(result.y).toBeCloseTo(result.credit - result.charge, 10);
});

test("D10 a request that was cold anyway carries neither a credit nor a charge", () => {
	const value = usage({ cacheRead: 4_000_000, cacheWrite: 1_000_000, costTotal: 0 });
	const result = yTerm({
		previousPrompt: 10_000_000,
		previousHeldBack: 0,
		usage: value,
		heldBack: 0,
		cfAlive: false,
		readAlive: false,
		shaping: false,
		warmerRan: false,
		k: 0,
		warmCost: 0,
		unreadBlock: 0,
		price,
		scale: 1,
	});

	expect(result.credit).toBe(0);
	expect(result.charge).toBe(0);
	expect(result.y).toBe(0);
});

test("a recall block the request did not read is Z's, not a rewrite", () => {
	const value = usage({ input: 10, cacheRead: 10_100, cacheWrite: 1_070, costTotal: 0 });
	const term = (unreadBlock: number) =>
		yTerm({
			previousPrompt: 10_100,
			previousHeldBack: 2_460,
			usage: value,
			heldBack: 1_460,
			cfAlive: true,
			readAlive: true,
			shaping: true,
			warmerRan: false,
			k: 0,
			warmCost: 0,
			unreadBlock,
			price,
			scale: 1,
		});

	// The block's tokens x did not read are Z's: taken out of the rewrite, the charge is 0.
	expect(term(1_000).charge).toBe(0);
	expect(term(0).charge).toBeCloseTo(0.00345, 10);
});

test("D11 the net is the three terms' sum and a negative reading is not clamped", () => {
	expect(netOf({ x: 0.01, y: -0.02, z: -0.001 })).toBeCloseTo(-0.011, 10);
});

test("D12 a stored write is priced only when the block is written, and its tokens come back out there", () => {
	const value = usage({ cacheWrite: 2_000_000, costTotal: 7.5 });
	const written = zTerm({
		usage: value,
		recalled: [{ outputSize: 1_000_000, cacheWriteCost: 0.004 }],
		category: "cacheWrite",
		price,
		scale: 1,
	});
	const read = zTerm({
		usage: value,
		recalled: [{ outputSize: 1_000_000, cacheWriteCost: 0.004 }],
		category: "cacheRead",
		price,
		scale: 1,
	});

	expect(written).toBeCloseTo(-0.004, 10);
	expect(read).toBeCloseTo(-0.3, 10);
});

test("an unpriced usage scales to 1, so a route with no listed price is not scaled", () => {
	const value = usage({ cacheRead: 1_000_000, costTotal: 0.5 });

	expect(scaleOf(value, price)).toBeCloseTo(0.5 / 0.3, 10);
});
