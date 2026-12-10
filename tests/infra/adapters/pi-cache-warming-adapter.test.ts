import type { ExtensionAPI, CacheWarmingMode as PiCacheWarmingMode } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, expectTypeOf, test, vi } from "vitest";
import type { CacheWarmingMode } from "../../../src/domain/cache-liveness.js";
import type { ThinkingLevel } from "../../../src/domain/thinking-level.js";
import { createPiCacheWarmingAdapter } from "../../../src/infra/adapters/pi-cache-warming-adapter.js";
import type { ModelHandle } from "../../../src/use-cases/ports.js";
import { createFakePi } from "../../support/fake-pi.js";

/** The fields every catalog model carries, so a case states only what it varies. */
const catalogFields = {
	api: "anthropic-messages" as const,
	provider: "anthropic",
	id: "claude-opus-5-5",
	name: "Claude Opus 5.5",
	baseUrl: "https://example.invalid",
	reasoning: false,
	contextWindow: 200_000,
	maxTokens: 8_192,
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
};

/** A model whose cache lifetime is 300 seconds, priced at the catalog's four rates. */
const priced = { ...catalogFields, promptCache: { short: 300 } };

/** A model with no cache lifetime. */
const lifetimeLess = { ...catalogFields, promptCache: {} };

/** A handle for a model, as the pricing adapter's own `find` would mint one. */
function handleOf(model: unknown): ModelHandle {
	return model as ModelHandle;
}

/**
 * An adapter over a fake host whose settings carry the given cache-warming value, as a config file's
 * raw string, so an unknown one can be handed over as pi's loader would hand it.
 */
function adapterWith(cacheWarming: string | undefined) {
	const settings = { cacheWarming } as ReturnType<ExtensionAPI["getSettings"]>;
	const fake = createFakePi({ settings });
	return createPiCacheWarmingAdapter(fake.pi);
}

// pi reads the retention from the shell when the lifetime is asked without options, so a developer's
// own PI_CACHE_RETENTION would move the lifetime these cases assert.
beforeEach(() => {
	vi.stubEnv("PI_CACHE_RETENTION", "short");
});

afterEach(() => {
	vi.unstubAllEnvs();
});

test("an absent setting resolves to idle", () => {
	expect(adapterWith(undefined).mode()).toBe("idle");
});

test("the streaming setting resolves to streaming", () => {
	expect(adapterWith("streaming").mode()).toBe("streaming");
});

test("the off setting resolves to off", () => {
	expect(adapterWith("off").mode()).toBe("off");
});

test("an unknown setting resolves to idle", () => {
	expect(adapterWith("sometimes").mode()).toBe("idle");
});

test("the domain's mode and thinking level are pi's own types", () => {
	expectTypeOf<CacheWarmingMode>().toEqualTypeOf<PiCacheWarmingMode>();
	expectTypeOf<ThinkingLevel>().toEqualTypeOf<ReturnType<ExtensionAPI["getThinkingLevel"]>>();
});

test("off maps to no reasoning and a level passes through", () => {
	const adapter = adapterWith("idle");
	const model = handleOf(priced);
	expect(adapter.replayable(model, "off")).toBe(true);
	expect(adapter.replayable(model, "high")).toBe(false);
});

test("a model's cache lifetime is its prompt cache's short lifetime in milliseconds", () => {
	const adapter = adapterWith("idle");
	expect(adapter.ttlMs(handleOf(priced))).toBe(300_000);
});

test("a model with no cache lifetime has none", () => {
	const adapter = adapterWith("idle");
	expect(adapter.ttlMs(handleOf(lifetimeLess))).toBeUndefined();
});

test("a lifetime of eight seconds has no refresh delay", () => {
	const adapter = adapterWith("idle");
	expect(adapter.delayMs(8_000)).toBeUndefined();
});

test("a lifetime of five minutes has a refresh delay", () => {
	const adapter = adapterWith("idle");
	expect(adapter.delayMs(300_000)).toBe(270_000);
});

test("the two horizons are pi's own constants", () => {
	const adapter = adapterWith("idle");
	expect(adapter.maxIdleAgeMs).toBe(1_800_000);
	expect(adapter.maxAgeMs).toBe(3_600_000);
});

test("a zero-size prompt earns no warm", () => {
	const adapter = adapterWith("idle");
	expect(adapter.decide(handleOf(priced), 0, "idle").action).toBe("stop");
});

test("a large prompt earns a warm with pi's refresh cost", () => {
	const adapter = adapterWith("idle");
	const decision = adapter.decide(handleOf(priced), 1_000_000, "streaming");
	expect(decision.action).toBe("warm");
	// A cache read of the prompt at 0.3 per million, plus one output token at 15 per million.
	expect(decision.warmCost).toBeCloseTo(0.300015, 6);
});

test("A13 the longest declared tier is the larger of the short and long tiers, whatever the mode", () => {
	const tiered = { ...catalogFields, promptCache: { short: 300, long: 3_600 } };
	const longOnly = { ...catalogFields, promptCache: { long: 3_600 } };
	const modes: CacheWarmingMode[] = ["off", "streaming", "idle"];

	for (const mode of modes) {
		const adapter = adapterWith(mode);
		expect(adapter.longestDeclaredTierMs(handleOf(tiered))).toBe(3_600_000);
		expect(adapter.longestDeclaredTierMs(handleOf(priced))).toBe(300_000);
		expect(adapter.longestDeclaredTierMs(handleOf(longOnly))).toBe(3_600_000);
		expect(adapter.longestDeclaredTierMs(handleOf(lifetimeLess))).toBeUndefined();
		// The lifetime the warmer reads keeps the active requested tier, unchanged by the longest one.
		expect(adapter.ttlMs(handleOf(priced))).toBe(300_000);
	}

	// The shell's retention moves the tier a bare ask resolves, so the longest declared tier is asked
	// for each tier explicitly rather than read from the environment.
	vi.stubEnv("PI_CACHE_RETENTION", "long");
	const adapter = adapterWith("idle");
	expect(adapter.longestDeclaredTierMs(handleOf(priced))).toBe(300_000);
	expect(adapter.longestDeclaredTierMs(handleOf(lifetimeLess))).toBeUndefined();
});
