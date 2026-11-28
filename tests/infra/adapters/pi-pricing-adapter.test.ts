import { calculateCost } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import type { Usage } from "../../../src/domain/usage.js";
import { createPiPricingAdapter } from "../../../src/infra/adapters/pi-pricing-adapter.js";

const PROVIDER = "anthropic";
const MODEL = "claude-opus-5-5";
const UNLISTED = "unlisted-model";

/** The fields every catalog entry carries, so a case states only the rates it prices. */
const catalogFields = {
	api: "anthropic-messages",
	provider: PROVIDER,
	baseUrl: "https://example.invalid",
	input: ["text"] as ("text" | "image")[],
	reasoning: false,
	contextWindow: 200_000,
	maxTokens: 8_192,
};

/** A chat model with four base rates and a tier that would change them above 200k prompt tokens. */
const priced = {
	...catalogFields,
	id: MODEL,
	name: MODEL,
	cost: {
		input: 3,
		output: 15,
		cacheRead: 0.3,
		cacheWrite: 3.75,
		tiers: [{ input: 6, output: 30, cacheRead: 0.6, cacheWrite: 7.5, inputTokensAbove: 200_000 }],
	},
};

/** A chat model whose four base rates are all zero: resolved, with no listed price. */
const unlisted = {
	...catalogFields,
	id: UNLISTED,
	name: UNLISTED,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

const lookups: string[] = [];

const registry = {
	find: (provider: string, model: string) => {
		lookups.push(`chat|${provider}|${model}`);
		if (provider !== PROVIDER) return undefined;
		if (model === MODEL) return priced;
		if (model === UNLISTED) return unlisted;
		return undefined;
	},
	findOfType: (type: string, provider: string, model: string) => {
		lookups.push(`${type}|${provider}|${model}`);
		return provider === PROVIDER && model === MODEL ? priced : undefined;
	},
};

const adapter = createPiPricingAdapter({ modelRegistry: registry } as unknown as ExtensionContext);

/** The usage a response carries: four counts and the cost pi persisted for it. */
const usage: Usage = { input: 1000, output: 500, cacheRead: 2000, cacheWrite: 100, costTotal: 0.011475 };

/** The copy `calculateCost` prices: the four counts, pi's own totalTokens sum and a zeroed cost. */
function copyOf(source: Usage, totalTokens: number) {
	return {
		input: source.input,
		output: source.output,
		cacheRead: source.cacheRead,
		cacheWrite: source.cacheWrite,
		cacheWrite1h: source.cacheWrite1h,
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** A resolved lookup's handle, or a failure naming what the case expected. */
function handleOf(model: string) {
	const lookup = adapter.find("chat", PROVIDER, model);
	if (lookup.kind !== "resolved") throw new Error(`expected ${model} to resolve`);
	return lookup.model;
}

test("a model the catalog does not list comes back unresolved", () => {
	expect(adapter.find("chat", PROVIDER, "no-such-model")).toEqual({ kind: "unresolved" });
});

test("a model the catalog lists with no price comes back resolved and unpriced", () => {
	const lookup = adapter.find("chat", PROVIDER, UNLISTED);
	expect(lookup.kind).toBe("resolved");
	if (lookup.kind !== "resolved") return;
	expect(lookup.priced).toBe(false);
	expect(lookup.rates).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});

test("a listed model's rates are its base four, not a tier's", () => {
	const lookup = adapter.find("chat", PROVIDER, MODEL);
	expect(lookup.kind).toBe("resolved");
	if (lookup.kind !== "resolved") return;
	expect(lookup.priced).toBe(true);
	expect(lookup.rates).toEqual({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
	expect(adapter.rates(lookup.model)).toEqual({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
});

test("a classifier call's model is looked up as a classifier", () => {
	lookups.length = 0;
	expect(adapter.find("classifier", PROVIDER, MODEL).kind).toBe("resolved");
	expect(lookups).toEqual([`classifier|${PROVIDER}|${MODEL}`]);
});

test("pricing a usage leaves the usage it was handed unchanged", () => {
	const before = { ...usage };
	adapter.price(usage, handleOf(MODEL));
	expect(usage).toEqual(before);
});

test("the price is the four counts' cost at the base rates, whatever totalTokens the copy carries", () => {
	const model = handleOf(MODEL);
	expect(adapter.price(usage, model)).toBe(calculateCost(priced, copyOf(usage, 0)).total);
	expect(adapter.price(usage, model)).toBe(calculateCost(priced, copyOf(usage, 999_999)).total);
	expect(adapter.price(usage, model)).toBe(0.011475);
});

test("a usage carrying cacheWrite1h is priced as pi prices it", () => {
	const longWrite: Usage = { ...usage, cacheWrite1h: 40 };
	expect(adapter.price(longWrite, handleOf(MODEL))).toBe(calculateCost(priced, copyOf(longWrite, 3600)).total);
});
