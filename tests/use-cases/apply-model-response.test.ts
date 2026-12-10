import { expect, test } from "vitest";
import { createConversationStateHolder } from "../../src/app/extension/conversation-state-holder.js";
import type { ArchivedItem } from "../../src/domain/archived-output.js";
import { modelKey, type WarmingPhase } from "../../src/domain/cache-liveness.js";
import { type ConversationState, emptyState } from "../../src/domain/conversation-state.js";
import type { PathEntry } from "../../src/domain/path-entry.js";
import type { PreviousRequest } from "../../src/domain/request-facts.js";
import type { ThinkingLevel } from "../../src/domain/thinking-level.js";
import type { Usage } from "../../src/domain/usage.js";
import { applyModelResponse } from "../../src/use-cases/apply-model-response.js";
import type {
	CacheWarming,
	FailureNotifier,
	ModelHandle,
	Pricing,
	PricingLookup,
	SessionReader,
} from "../../src/use-cases/ports.js";

type AssistantEntry = Extract<PathEntry, { kind: "assistant" }>;

/** The base four rates the scripted catalog lists, per million tokens. */
const RATES = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

/** The handle the scripted catalog mints for the one model every case serves. */
const MODEL = {} as ModelHandle;

/** The provider and model every case's entries carry. */
const PROVIDER = "anthropic";
const MODEL_ID = "claude-opus-5-5";

/** pi's own price for a usage at the scripted rates, which is what `costTotal` is set to below. */
function priceOf(usage: Usage): number {
	return (
		(usage.input * RATES.input +
			usage.output * RATES.output +
			usage.cacheRead * RATES.cacheRead +
			usage.cacheWrite * RATES.cacheWrite) /
		1_000_000
	);
}

/** A usage whose persisted cost is exactly its price, so every term's scale is 1. */
function usageOf(counts: Omit<Usage, "costTotal">): Usage {
	const usage: Usage = { ...counts, costTotal: 0 };
	return { ...usage, costTotal: priceOf(usage) };
}

/** One assistant entry on the path, at the one provider and model every case serves. */
function assistant(
	id: string,
	usage: Usage,
	overrides: { stopReason?: string; timestampMs?: number; contextTokens?: number } = {},
): AssistantEntry {
	return {
		kind: "assistant",
		id,
		timestampMs: overrides.timestampMs ?? 1_000,
		omitted: false,
		provider: PROVIDER,
		model: MODEL_ID,
		stopReason: overrides.stopReason ?? "stop",
		contextTokens: overrides.contextTokens ?? 0,
		usage,
	};
}

/** A persisted tool result between two responses. */
function toolResult(id: string, timestampMs = 1_500): PathEntry {
	return { kind: "toolResult", id, timestampMs, omitted: false, hasNonTextBlock: false };
}

/** A cache refresh's entry, carrying the usage pi reported for it. */
function cacheWarm(id: string, usage: Usage): PathEntry {
	return { kind: "cacheWarm", id, usage };
}

/** A user message between two responses, which opens a round and moves the recall block. */
function userMessage(id = "u2", timestampMs = 2_000): PathEntry {
	return { kind: "user", id, timestampMs, omitted: false };
}

/** A custom message such as a subagent's notification, which opens no round of its own. */
function customMessage(id = "c1", timestampMs = 2_000): PathEntry {
	return { kind: "customMessage", id, timestampMs, omitted: false };
}

/** An archived item with the metrics a case reads. */
function item(id: string, overrides: Partial<ArchivedItem> = {}): ArchivedItem {
	return {
		id,
		toolName: "big_out",
		argsSummary: "{}",
		isError: false,
		stub: `[stub ${id}]`,
		rawText: "x".repeat(100),
		stubSize: 20,
		outputSize: 1_500,
		measured: false,
		...overrides,
	};
}

/** The previous-request group an applied response leaves behind, built from its assistant entry. */
function previousOf(entry: AssistantEntry, overrides: Partial<PreviousRequest> = {}): PreviousRequest {
	return {
		entryId: entry.id,
		provider: entry.provider,
		model: entry.model,
		timestampMs: entry.timestampMs,
		usage: entry.usage,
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

/** A state with the fields a case sets and `emptyState()`'s for the rest. */
function seeded(overrides: Partial<ConversationState>): ConversationState {
	return { ...emptyState(), ...overrides };
}

/** A session reader over a fixed path. */
function readerOf(path: readonly PathEntry[]): SessionReader {
	return {
		path: () => [...path],
		newestAssistantEntryId: () => undefined,
		latestPromptKey: () => undefined,
		sideStoreBatches: () => [],
	};
}

/** A scripted pricing port: one model's four rates, or a model the catalog does not list. */
function scriptedPricing(resolved: boolean) {
	const priced: Usage[] = [];
	const finds: string[] = [];
	const port: Pricing = {
		find: (kind, provider, model): PricingLookup => {
			finds.push(`${kind}:${provider}:${model}`);
			return resolved ? { kind: "resolved", model: MODEL, rates: RATES, priced: true } : { kind: "unresolved" };
		},
		price: (usage): number => {
			priced.push(usage);
			return priceOf(usage);
		},
	};
	return { port, priced, finds };
}

/** A cache-warming port with warming off: no lifetime, no delay, no decision to warm. */
function noWarming(): CacheWarming {
	return {
		mode: () => "off",
		replayable: () => false,
		ttlMs: () => undefined,
		longestDeclaredTierMs: () => undefined,
		delayMs: () => undefined,
		maxIdleAgeMs: 0,
		maxAgeMs: 0,
		decide: () => ({ action: "stop", warmCost: 0 }),
	};
}

/** A cache-warming port whose idle warmer keeps refreshing, deciding warm at one cent a refresh. */
function idleWarming(): CacheWarming {
	return {
		mode: () => "idle",
		replayable: () => true,
		ttlMs: () => 300_000,
		longestDeclaredTierMs: () => 300_000,
		delayMs: () => 60_000,
		maxIdleAgeMs: 300_000,
		maxAgeMs: 300_000,
		decide: () => ({ action: "warm", warmCost: 0.01 }),
	};
}

/** A notifier that warns once per session, as the host's does: the first notice spends it. */
function warningNotifier() {
	const warnings: string[] = [];
	const notifier: FailureNotifier = {
		notifyOnce: (message) => {
			if (warnings.length === 0) warnings.push(message);
		},
	};
	return { notifier, warnings };
}

/** The state holder, the dependency object and the recording fakes one case drives. */
function harness(
	state: ConversationState,
	options: { path?: readonly PathEntry[]; resolved?: boolean; warming?: CacheWarming } = {},
) {
	const conversation = createConversationStateHolder();
	conversation.update(() => state);
	const pricing = scriptedPricing(options.resolved ?? true);
	const invalid = warningNotifier();
	const unresolved = warningNotifier();
	const deps = {
		conversation,
		sessionReader: readerOf(options.path ?? []),
		cacheWarming: options.warming ?? noWarming(),
		pricing: pricing.port,
		invalidFact: invalid.notifier,
		unresolvedModel: unresolved.notifier,
	};
	return { conversation, deps, pricing, invalid, unresolved };
}

test("a response carrying no usage is applied to nothing", () => {
	const asking = assistant("r1", usageOf({ input: 1_000, output: 50, cacheRead: 0, cacheWrite: 0 }));
	const answered = assistant("r2", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costTotal: 0 });
	const pending = item("a1", { outputSize: 2_300 });
	const state = seeded({
		turnOrdinal: 4,
		previousRequest: previousOf(asking),
		pendingItems: [pending],
		requestRecalledIds: ["a1"],
		estimatedTokens: 9_000,
	});
	const { conversation, deps, pricing } = harness(state, {
		path: [
			asking,
			toolResult("a1"),
			cacheWarm("w1", usageOf({ input: 0, output: 0, cacheRead: 2_000, cacheWrite: 0 })),
			answered,
		],
	});

	applyModelResponse({ entryId: "r2", items: [pending], eligibleIds: new Set(["a1"]), placement: null }, deps);

	expect(conversation.current()).toEqual(state);
	expect(pricing.priced).toEqual([]);
	expect(pricing.finds).toEqual([]);
});

test("a refresh replaying the first valid response is priced against the σ that response gives", () => {
	const asking = assistant("r1", usageOf({ input: 1_000, output: 50, cacheRead: 0, cacheWrite: 0 }));
	const answered = assistant("r2", usageOf({ input: 0, output: 20, cacheRead: 3_000, cacheWrite: 1_550 }));
	const pending = item("a1", { outputSize: 1_500, stubSize: 20 });
	const state = seeded({ previousRequest: previousOf(asking) });
	const { conversation, deps } = harness(state, {
		path: [asking, cacheWarm("w1", usageOf({ input: 0, output: 0, cacheRead: 3_900, cacheWrite: 0 })), answered],
	});

	applyModelResponse({ entryId: "r2", items: [pending], eligibleIds: new Set(["a1"]), placement: null }, deps);

	const next = conversation.current();
	// σ for *x* is 3,000 + ½ × (4,550 − 3,000) = 3,775, below the refresh's 3,900 cache read, so the
	// refresh bills in cacheRead: 1,480 withheld tokens at 0.3 per million. X bills in cacheWrite at
	// 3.75 per million, and the refresh's own price is subtracted from its own term.
	expect(next.sigma.get(modelKey(PROVIDER, MODEL_ID))).toBe(3_775);
	expect(next.round.stubSavingDollars).toBeCloseTo(0.000444 + 0.00555, 9);
});

test("a refresh replaying the previous request is priced at its model with its held back tokens", () => {
	const asking = assistant("r1", usageOf({ input: 1_000, output: 50, cacheRead: 0, cacheWrite: 0 }));
	const answered = assistant("r2", usageOf({ input: 0, output: 20, cacheRead: 3_000, cacheWrite: 1_550 }));
	// The σ map holds the same value *p* carries, so only the held back figure differs between the two.
	const state = seeded({
		previousRequest: previousOf(asking, { heldBack: 1_480, sigma: 3_000 }),
		sigma: new Map([[modelKey(PROVIDER, MODEL_ID), 3_000]]),
	});
	const { conversation, deps } = harness(state, {
		path: [
			asking,
			cacheWarm("w1", usageOf({ input: 0, output: 0, cacheRead: 3_900, cacheWrite: 0 })),
			toolResult("t1"),
			answered,
		],
	});

	applyModelResponse({ entryId: "r2", items: [], eligibleIds: new Set(), placement: null }, deps);

	// No carried item, so *H(x)* is 0 and X's term is 0. The refresh sits before the stretch's only
	// message, so it replays *p*: 1,480 tokens at 0.3 per million, its own price subtracted.
	expect(conversation.current().round.stubSavingDollars).toBeCloseTo(0.000444, 9);
});

test("A15 a rebuilt predecessor's persisted refresh still prices at its own model with its held back", () => {
	const asking = assistant("r1", usageOf({ input: 1_000, output: 50, cacheRead: 0, cacheWrite: 0 }));
	const answered = assistant("r2", usageOf({ input: 0, output: 20, cacheRead: 3_000, cacheWrite: 1_550 }));
	const state = seeded({
		previousRequest: previousOf(asking, { heldBack: 1_480, sigma: 3_000, origin: "rebuilt" }),
	});
	const { conversation, deps } = harness(state, {
		path: [
			asking,
			cacheWarm("w1", usageOf({ input: 0, output: 0, cacheRead: 3_900, cacheWrite: 0 })),
			toolResult("t1"),
			answered,
		],
	});

	applyModelResponse({ entryId: "r2", items: [], eligibleIds: new Set(), placement: null }, deps);

	// The refresh replayed a prefix the provider was still holding: 1,480 held-back tokens at the 0.3
	// read rate per million, its own price subtracted from its own term.
	expect(conversation.current().round.stubSavingDollars).toBeCloseTo((1_480 * 0.3) / 1e6, 9);
});

test("a refresh recorded before a compaction is priced against the previous request's σ", () => {
	const asking = assistant("r1", usageOf({ input: 1_000, output: 50, cacheRead: 0, cacheWrite: 0 }));
	const answered = assistant("r2", usageOf({ input: 0, output: 20, cacheRead: 3_000, cacheWrite: 1_550 }));
	const state = seeded({
		previousRequest: previousOf(asking, { heldBack: 1_480, sigma: 3_000 }),
	});
	const { conversation, deps } = harness(state, {
		path: [
			asking,
			cacheWarm("w1", usageOf({ input: 0, output: 0, cacheRead: 3_900, cacheWrite: 0 })),
			toolResult("t1"),
			answered,
		],
	});

	applyModelResponse({ entryId: "r2", items: [], eligibleIds: new Set(), placement: null }, deps);

	// The state's σ map is empty, so a refresh read against it would bill in cacheWrite at 3.75 per
	// million; read against *p*'s σ of 3,000 it bills in cacheRead at 0.3 per million.
	expect(conversation.current().round.stubSavingDollars).toBeCloseTo(0.000444, 9);
});

test("the previous request group carries the thinking level the request's facts set", () => {
	const asking = assistant("r1", usageOf({ input: 1_000, output: 50, cacheRead: 0, cacheWrite: 0 }));
	const answered = assistant("r2", usageOf({ input: 0, output: 20, cacheRead: 3_000, cacheWrite: 1_550 }));
	const state = seeded({
		previousRequest: previousOf(asking, { thinkingLevel: "off" }),
		requestThinkingLevel: "high",
	});
	const { conversation, deps } = harness(state, { path: [asking, answered] });

	applyModelResponse({ entryId: "r2", items: [], eligibleIds: new Set(), placement: null }, deps);

	// What this process applied is an observed predecessor, and only that variant records a level.
	const previous = conversation.current().previousRequest;
	expect(previous?.origin).toBe("observed");
	expect(previous?.origin === "observed" ? previous.thinkingLevel : undefined).toBe("high");
});

/** The two responses cases 1–3 pair: an asking one and its answering one. */
function gatePath() {
	const asking = assistant("r1", usageOf({ input: 0, output: 50, cacheRead: 0, cacheWrite: 3_000 }));
	const answered = assistant("r2", usageOf({ input: 0, output: 20, cacheRead: 3_000, cacheWrite: 1_550 }));
	return { asking, answered };
}

test("the gate's size and write replace the pending item, constructed anew", () => {
	const { asking, answered } = gatePath();
	const pending = item("a1", { outputSize: 100, measured: false });
	const state = seeded({ previousRequest: previousOf(asking), pendingItems: [pending] });
	const { conversation, deps } = harness(state, { path: [asking, toolResult("a1"), answered] });

	applyModelResponse({ entryId: "r2", items: [pending], eligibleIds: new Set(["a1"]), placement: null }, deps);

	const measured = conversation.current().pendingItems[0];
	expect(measured.outputSize).toBe(1_500);
	expect(measured.measured).toBe(true);
	expect(measured.cacheWriteCost).toBeCloseTo(0.005625, 9);
});

test("a pending item measured well above its estimate is still measured", () => {
	const { asking, answered } = gatePath();
	const pending = item("a1", { outputSize: 30_000, measured: false });
	const state = seeded({ previousRequest: previousOf(asking), pendingItems: [pending] });
	const { conversation, deps } = harness(state, { path: [asking, toolResult("a1"), answered] });

	applyModelResponse({ entryId: "r2", items: [pending], eligibleIds: new Set(["a1"]), placement: null }, deps);

	expect(conversation.current().pendingItems[0].outputSize).toBe(1_500);
});

test("two tool results between the responses leave the pending item unmeasured", () => {
	const { asking, answered } = gatePath();
	const pending = item("a1", { outputSize: 100, measured: false });
	const state = seeded({ previousRequest: previousOf(asking), pendingItems: [pending] });
	const { conversation, deps } = harness(state, {
		path: [asking, toolResult("a1"), toolResult("a2"), answered],
	});

	applyModelResponse({ entryId: "r2", items: [pending], eligibleIds: new Set(["a1"]), placement: null }, deps);

	const unchanged = conversation.current().pendingItems[0];
	expect(unchanged.outputSize).toBe(100);
	expect(unchanged.measured).toBe(false);
	expect(unchanged.cacheWriteCost).toBeUndefined();
});

test("a lone tool result no pending item carries leaves every pending item as it stands", () => {
	const { asking, answered } = gatePath();
	const pending = item("a1", { outputSize: 100, measured: false });
	const state = seeded({ previousRequest: previousOf(asking), pendingItems: [pending] });
	const { conversation, deps } = harness(state, { path: [asking, toolResult("zz"), answered] });

	applyModelResponse({ entryId: "r2", items: [pending], eligibleIds: new Set(["a1"]), placement: null }, deps);

	expect(conversation.current().pendingItems[0]).toEqual(pending);
});

test("the response's facts come off the path by its id, not from the intake", () => {
	const asking = assistant("r1", usageOf({ input: 0, output: 50, cacheRead: 0, cacheWrite: 3_000 }));
	const answered = assistant("r2", usageOf({ input: 0, output: 20, cacheRead: 3_000, cacheWrite: 1_550 }));
	const state = seeded({ previousRequest: previousOf(asking) });
	const { conversation, deps } = harness(state, { path: [asking, answered] });

	applyModelResponse({ entryId: "r2", items: [], eligibleIds: new Set(), placement: null }, deps);

	const previous = conversation.current().previousRequest;
	expect(previous?.entryId).toBe("r2");
	expect(previous?.usage).toEqual(answered.usage);
});

test("A36 a later request of a round that recalled on its opening carries none, so its held-back figure subtracts nothing", () => {
	const asking = assistant("r1", usageOf({ input: 1_000, output: 50, cacheRead: 0, cacheWrite: 0 }));
	const answered = assistant("r2", usageOf({ input: 0, output: 20, cacheRead: 3_000, cacheWrite: 1_550 }));
	const carried = item("a1", { outputSize: 1_500, stubSize: 20 });
	const state = seeded({
		previousRequest: previousOf(asking),
		roundRecalledIds: ["a1"],
		requestRecalledIds: [],
	});
	const { conversation, deps } = harness(state, { path: [asking, answered] });

	applyModelResponse({ entryId: "r2", items: [carried], eligibleIds: new Set(["a1"]), placement: null }, deps);

	// The round recalled a1 on its opening request, not on this one, so this request's held-back figure
	// is the item's output less its stub and nothing is given back.
	expect(conversation.current().previousRequest?.heldBack).toBe(1_480);
});

test("a tool-calling response and the one after it are both applied", () => {
	const asking = assistant("r1", usageOf({ input: 1_000, output: 50, cacheRead: 0, cacheWrite: 0 }));
	const calling = assistant("r2", usageOf({ input: 0, output: 20, cacheRead: 1_000, cacheWrite: 0 }), {
		stopReason: "toolUse",
	});
	const answering = assistant("r3", usageOf({ input: 0, output: 20, cacheRead: 1_020, cacheWrite: 0 }));
	const carried = item("a1", { outputSize: 1_500, stubSize: 20 });
	const state = seeded({ previousRequest: previousOf(asking) });
	const { conversation, deps } = harness(state, { path: [asking, calling, toolResult("t1"), answering] });

	applyModelResponse({ entryId: "r2", items: [carried], eligibleIds: new Set(["a1"]), placement: null }, deps);
	applyModelResponse({ entryId: "r3", items: [carried], eligibleIds: new Set(["a1"]), placement: null }, deps);

	const next = conversation.current();
	expect(next.turnOrdinal).toBe(2);
	expect(next.previousRequest?.entryId).toBe("r3");
	// The carried item's 1,500 output less its 20 stub is held back once per applied response.
	expect(next.round.heldBack).toBe(2_960);
});

test("an error response carrying usage is applied in full", () => {
	const asking = assistant("r1", usageOf({ input: 1_000, output: 50, cacheRead: 0, cacheWrite: 0 }));
	const errored = assistant(
		"r2",
		{ input: 500, output: 0, cacheRead: 0, cacheWrite: 0, costTotal: 0.001 },
		{
			stopReason: "error",
		},
	);
	const pending = item("a1", { outputSize: 1_500, stubSize: 20 });
	const state = seeded({ previousRequest: previousOf(asking) });
	const { conversation, deps } = harness(state, { path: [asking, toolResult("a1"), errored] });

	applyModelResponse({ entryId: "r2", items: [pending], eligibleIds: new Set(["a1"]), placement: null }, deps);

	const next = conversation.current();
	expect(next.turnOrdinal).toBe(1);
	expect(next.round.heldBack).toBe(1_480);
	expect(next.round.stubSavingDollars).toBeGreaterThan(0);
	expect(next.previousRequest?.entryId).toBe("r2");
	expect(next.previousRequest?.valid).toBe(false);
});

test("an unresolved model is reported once and its figures stay at zero", () => {
	const asking = assistant("r1", usageOf({ input: 1_000, output: 50, cacheRead: 0, cacheWrite: 0 }));
	const answered = assistant("r2", usageOf({ input: 0, output: 20, cacheRead: 3_000, cacheWrite: 1_550 }));
	const pending = item("a1", { outputSize: 100, measured: false });
	const state = seeded({ previousRequest: previousOf(asking), pendingItems: [pending] });
	const { conversation, deps, unresolved } = harness(state, {
		path: [asking, toolResult("a1"), answered],
		resolved: false,
	});

	applyModelResponse({ entryId: "r2", items: [pending], eligibleIds: new Set(["a1"]), placement: null }, deps);

	const next = conversation.current();
	expect(next.round.stubSavingDollars).toBe(0);
	expect(next.round.rewriteDollars).toBe(0);
	expect(next.round.recallDollars).toBe(0);
	expect(next.round.heldBack).toBe(80);
	// The gate still measures: 4,550 − 1,000 − 50, priced at nothing because the model is unresolved.
	expect(next.pendingItems[0].outputSize).toBe(3_500);
	expect(next.pendingItems[0].cacheWriteCost).toBeUndefined();
	expect(unresolved.warnings).toHaveLength(1);
	expect(unresolved.warnings[0]).toContain(PROVIDER);
	expect(unresolved.warnings[0]).toContain(MODEL_ID);

	// A second unresolved response in the same session reports nothing further.
	applyModelResponse({ entryId: "r2", items: next.pendingItems, eligibleIds: new Set(["a1"]), placement: null }, deps);
	expect(unresolved.warnings).toHaveLength(1);
});

test("a usage count that is not a fact is refused and nothing is applied", () => {
	const asking = assistant("r1", usageOf({ input: 1_000, output: 50, cacheRead: 0, cacheWrite: 0 }));
	const answered = assistant("r2", { input: 0, output: 20, cacheRead: -1, cacheWrite: 0, costTotal: 0 });
	const state = seeded({ previousRequest: previousOf(asking) });
	const { conversation, deps, invalid } = harness(state, { path: [asking, answered] });

	expect(() =>
		applyModelResponse({ entryId: "r2", items: [], eligibleIds: new Set(), placement: null }, deps),
	).not.toThrow();
	expect(conversation.current()).toEqual(state);
	expect(invalid.warnings).toHaveLength(1);
	expect(invalid.warnings[0]).toContain("cacheRead");
});

test("a response whose entry is not on the path is applied to nothing", () => {
	const asking = assistant("r1", usageOf({ input: 1_000, output: 50, cacheRead: 0, cacheWrite: 0 }));
	const state = seeded({ previousRequest: previousOf(asking) });
	const { conversation, deps } = harness(state, { path: [asking] });

	applyModelResponse({ entryId: "gone", items: [], eligibleIds: new Set(), placement: null }, deps);

	expect(conversation.current()).toEqual(state);
});

test("the miss is the request's estimate less the response's context tokens", () => {
	const asking = assistant("r1", usageOf({ input: 1_000, output: 50, cacheRead: 0, cacheWrite: 0 }));
	const answered = assistant("r2", usageOf({ input: 0, output: 20, cacheRead: 3_000, cacheWrite: 1_550 }), {
		contextTokens: 4_200,
	});
	const state = seeded({ previousRequest: previousOf(asking), estimatedTokens: 5_000 });
	const { conversation, deps } = harness(state, { path: [asking, answered] });

	applyModelResponse({ entryId: "r2", items: [], eligibleIds: new Set(), placement: null }, deps);

	expect(conversation.current().estimateMiss).toBe(800);
});

test("a request with no estimate records no miss", () => {
	const asking = assistant("r1", usageOf({ input: 1_000, output: 50, cacheRead: 0, cacheWrite: 0 }));
	const answered = assistant("r2", usageOf({ input: 0, output: 20, cacheRead: 3_000, cacheWrite: 1_550 }), {
		contextTokens: 4_200,
	});
	const state = seeded({ previousRequest: previousOf(asking) });
	const { conversation, deps } = harness(state, { path: [asking, answered] });

	applyModelResponse({ entryId: "r2", items: [], eligibleIds: new Set(), placement: null }, deps);

	expect(conversation.current().estimateMiss).toBeUndefined();
});

/**
 * The two warming cases' one state: *p* asked with 10,000 tokens cached and nothing withheld, a user
 * message opened the run 299,000 ms after *p* — four idle refreshes at $0.01 — and *x* read 9,000
 * tokens with one carried item. The entries the path holds before *p* decide whether the warmer ran.
 * The probe records every thinking level the warmer's replayability was asked at.
 */
function warmingCase(before: readonly PathEntry[], origin: PreviousRequest["origin"] = "observed") {
	const asking = assistant("r1", usageOf({ input: 0, output: 20, cacheRead: 10_000, cacheWrite: 0 }));
	const opened: PathEntry = { kind: "user", id: "u2", timestampMs: 300_000, omitted: false };
	const answered = assistant("r2", usageOf({ input: 100, output: 20, cacheRead: 9_000, cacheWrite: 0 }), {
		timestampMs: 400_000,
	});
	const carried = item("a1", { outputSize: 1_500, stubSize: 20 });
	const levels: ThinkingLevel[] = [];
	const warming: CacheWarming = {
		...idleWarming(),
		replayable: (_model, level) => {
			levels.push(level);
			return true;
		},
	};
	const state = seeded({ previousRequest: previousOf(asking, { origin }) });
	const { conversation, deps } = harness(state, { path: [...before, asking, opened, answered], warming });

	applyModelResponse({ entryId: "r2", items: [carried], eligibleIds: new Set(["a1"]), placement: null }, deps);

	return { rewriteDollars: conversation.current().round.rewriteDollars, levels };
}

test("a compaction before the previous request stops the warmer's credit", () => {
	// A compaction sits before *p*, so pi's projection re-creates its summary on every later request
	// and the taiknr-less warmer stopped at each settle: no refresh was spared, so no credit is taken.
	const compactionEntry: PathEntry = { kind: "compaction", id: "k1", firstKeptEntryId: "r1" };

	expect(warmingCase([compactionEntry]).rewriteDollars).toBe(0);
});

test("the same run with no compaction takes the warmer's credit", () => {
	// Four idle refreshes at $0.01, and *x* wrote nothing to charge for: the credit is the whole term.
	expect(warmingCase([]).rewriteDollars).toBeCloseTo(0.04, 9);
});

test("A14 a rebuilt predecessor takes no avoided-refresh credit and is never asked to replay", () => {
	const rebuilt = warmingCase([], "rebuilt");
	const observed = warmingCase([], "observed");

	expect(observed.rewriteDollars).toBeCloseTo(0.04, 9);
	expect(rebuilt.rewriteDollars).toBe(0);
	// A rebuilt predecessor records no thinking level, so the warmer has nothing to replay at.
	expect(rebuilt.levels).toEqual([]);
	expect(observed.levels).toEqual(["off"]);
});

/**
 * The three recall cases' one state: *p* carried the block for `a1`, *x* recalls the same item, *x*
 * read 12,000 tokens against σ 5,000, and the item's output is 1,000 tokens. *x* wrote 1,100 tokens
 * unless a case says its route reported none.
 */
function recallCase(between: readonly PathEntry[], wrote = 1_100): number {
	const asking = assistant("r1", usageOf({ input: 100, output: 50, cacheRead: 10_000, cacheWrite: 0 }));
	const answered = assistant("r2", usageOf({ input: 100, output: 20, cacheRead: 12_000, cacheWrite: wrote }));
	const recalled = item("a1", { outputSize: 1_000 });
	const state = seeded({
		previousRequest: previousOf(asking, { blockState: "cached", recalledIds: ["a1"] }),
		requestRecalledIds: ["a1"],
		sigma: new Map([[modelKey(PROVIDER, MODEL_ID), 5_000]]),
	});
	const { conversation, deps } = harness(state, { path: [asking, ...between, answered] });

	applyModelResponse(
		{
			entryId: "r2",
			items: [recalled],
			eligibleIds: new Set(["a1"]),
			placement: { carrierRead: null, block: "cached" },
		},
		deps,
	);
	return conversation.current().round.recallDollars;
}

test("a recall the previous request also carried, with nothing between, costs the read rate", () => {
	// The same block, warm: 1,000 recalled tokens at the read rate of 0.3 per million.
	expect(recallCase([])).toBeCloseTo(-0.0003, 9);
});

test("a recall after a user message is a new block and costs the write rate", () => {
	expect(recallCase([userMessage()])).toBeCloseTo(-0.00375, 9);
});

test("a custom message between the responses does not move the block", () => {
	// Recall attaches its block to the latest `role: "user"` message, and a custom message opens no
	// round, so the block is still the same one *p* carried and bills in cacheRead.
	expect(recallCase([customMessage()])).toBeCloseTo(-0.0003, 9);
});

test("a new block on a route that reports no write costs the input rate", () => {
	// The route bills its misses as plain input, so the block's 1,000 tokens cost 3, not the catalog's
	// 3.75 a write is listed at.
	expect(recallCase([userMessage()], 0)).toBeCloseTo(-0.003, 9);
});

test("A10 a user message between two requests that recalled nothing is charged no rewrite", () => {
	const asking = assistant("r1", usageOf({ input: 100, output: 50, cacheRead: 10_000, cacheWrite: 0 }));
	const answered = assistant("r2", usageOf({ input: 10, output: 20, cacheRead: 1_000, cacheWrite: 5_000 }), {
		timestampMs: 100_000,
	});
	const state = seeded({
		previousRequest: previousOf(asking, { blockState: "cached", recalledIds: [] }),
		sigma: new Map([[modelKey(PROVIDER, MODEL_ID), 3_000]]),
	});
	const { conversation, deps } = harness(state, { path: [asking, userMessage("u2", 50_000), answered] });

	applyModelResponse(
		{ entryId: "r2", items: [], eligibleIds: new Set(), placement: { carrierRead: null, block: "cached" } },
		deps,
	);

	// A user message opened the round but neither request recalled anything, so *x* shapes nothing and,
	// reading at or below σ, the taiknr-less cache counts as cold.
	expect(conversation.current().round.rewriteDollars).toBe(0);
});

test("A12 a recall block moved onto a new user message is charged for the rewrite it caused", () => {
	const asking = assistant("r1", usageOf({ input: 100, output: 50, cacheRead: 10_000, cacheWrite: 0 }));
	const answered = assistant("r2", usageOf({ input: 10, output: 20, cacheRead: 4_000, cacheWrite: 6_100 }), {
		timestampMs: 305_000,
	});
	// Two items whose stubs stand at 10 tokens each: *x* gives back 1,000 recalled tokens and withheld
	// 980, so its held-back figure is −20.
	const first = item("a", { outputSize: 500, stubSize: 10, stubbedAtTurn: 1 });
	const second = item("b", { outputSize: 500, stubSize: 10, stubbedAtTurn: 1 });
	const state = seeded({
		turnOrdinal: 5,
		previousRequest: previousOf(asking, { blockState: "cached", recalledIds: ["a", "b"] }),
		requestRecalledIds: ["a", "b"],
		sigma: new Map([[modelKey(PROVIDER, MODEL_ID), 3_000]]),
	});
	const { conversation, deps } = harness(state, { path: [asking, userMessage("u2", 300_000), answered] });

	applyModelResponse(
		{
			entryId: "r2",
			items: [first, second],
			eligibleIds: new Set(["a", "b"]),
			placement: { carrierRead: null, block: "cached" },
		},
		deps,
	);

	// The block moved, so the boundary is shaping and *x* is read alive: rewriteTokens is
	// 10,100 − (4,000 − 20) − 1,000 = 5,120, moved from the 3.75 write rate to the 0.3 read rate.
	expect(conversation.current().round.rewriteDollars).toBeCloseTo((5_120 * (3.75 - 0.3)) / -1e6, 12);
});

/**
 * The state a survival-window case prices: *p* asked with 10,000 tokens cached, a user message opened the
 * run 1,800 s later, and *x* read 1,000 tokens against σ 3,000, carrying the item this turn committed.
 * The warmer is off, so only the survival window can keep the taiknr-less cache alive.
 */
function windowCase(tier: number | undefined): number {
	const asking = assistant("r1", usageOf({ input: 100, output: 50, cacheRead: 10_000, cacheWrite: 0 }));
	const answered = assistant("r2", usageOf({ input: 10, output: 20, cacheRead: 1_000, cacheWrite: 9_000 }), {
		timestampMs: 1_801_000,
	});
	const carried = item("a1", { outputSize: 1_500, stubSize: 20, stubbedAtTurn: 5 });
	const state = seeded({
		turnOrdinal: 5,
		previousRequest: previousOf(asking),
		sigma: new Map([[modelKey(PROVIDER, MODEL_ID), 3_000]]),
	});
	const { conversation, deps } = harness(state, {
		path: [asking, userMessage("u2", 1_800_000), answered],
		warming: { ...noWarming(), longestDeclaredTierMs: () => tier },
	});

	applyModelResponse({ entryId: "r2", items: [carried], eligibleIds: new Set(["a1"]), placement: null }, deps);

	return conversation.current().round.rewriteDollars;
}

test("A2 the use case reads the survival window from the model's longest declared tier", () => {
	// The item committed this turn, so *x* is a shaping boundary, and its 1,000-token read sits at or
	// below σ 3,000. rewriteTokens = 10,100 − (1,000 + 1,480) = 7,620, moved from the 3.75 write rate
	// to the 0.3 read rate, which a one-hour window admits at a 1,800,000 ms response gap.
	expect(windowCase(3_600_000)).toBeCloseTo((7_620 * (3.75 - 0.3)) / -1e6, 12);
	// With no tier declared the window falls back to 300,000 ms, the gap is outside it, and nothing is
	// charged: the regression that would silently restore the five-minute window.
	expect(windowCase(undefined)).toBe(0);
});

/**
 * A39's one fixture: *p* `r1` asked with 10,000 tokens cached, a user message opened the run 59 s later,
 * and *x* `r2` at 61,000 ms reads nothing of its 10,100-token prompt against σ 3,000. `'behind'` and
 * `'newBlock'` put a response and a tool result before *p*, so *p*'s prompt held a message after the one
 * recall attached its block to. A case states whether *p* recalled the carried item and whether this turn
 * committed its stub.
 */
function zeroReadCase(kind: "tail" | "newBlock" | "behind" | "stub") {
	const stubbed = kind === "stub";
	const earlier = kind === "behind" || kind === "newBlock";
	const r1 = assistant("r1", usageOf({ input: 100, output: 50, cacheRead: 10_000, cacheWrite: 0 }));
	const path = [
		userMessage("u1", 500),
		...(earlier
			? [
					assistant("r0", usageOf({ input: 100, output: 50, cacheRead: 9_000, cacheWrite: 0 }), {
						timestampMs: 700,
					}),
					toolResult("t0", 800),
				]
			: []),
		r1,
		userMessage("u2", 60_000),
		assistant("r2", usageOf({ input: 10_100, output: 20, cacheRead: 0, cacheWrite: 0 }), {
			timestampMs: 61_000,
		}),
	];
	// What *p*'s request held back: in 'tail' and 'behind' it recalled the carried item beside its own
	// 20-token stub, 1,480 − 1,500 = −20; in 'newBlock' the stub stood in for it; in 'stub' it was whole.
	const recalled = kind === "tail" || kind === "behind" ? ["a1"] : [];
	const heldBack = kind === "newBlock" ? 1_480 : stubbed ? 0 : -20;
	const carried = item("a1", { outputSize: 1_500, stubSize: 20, stubbedAtTurn: stubbed ? 5 : 1 });
	const state = seeded({
		turnOrdinal: 5,
		previousRequest: previousOf(r1, { recalledIds: recalled, heldBack }),
		requestRecalledIds: kind === "newBlock" ? ["a1"] : [],
		sigma: new Map([[modelKey(PROVIDER, MODEL_ID), 3_000]]),
	});
	const { conversation, deps } = harness(state, { path });

	applyModelResponse({ entryId: "r2", items: [carried], eligibleIds: new Set(["a1"]), placement: null }, deps);

	return conversation.current().round;
}

test("A39 a read of nothing inside the window is charged unless only the tail of the previous prompt changed", () => {
	// *p*'s block sat at the tail of its prompt and *x* read none of it, so the taiknr-less request
	// missed: no rewrite is charged and the withheld tokens bill at the input rate the request paid.
	const tail = zeroReadCase("tail");
	expect(tail.rewriteDollars).toBe(0);
	expect(tail.stubSavingDollars).toBeCloseTo((1_480 * 3) / 1e6, 12);

	// *p* recalled nothing and *x*'s own block arrived on a message *p* never sent: the same.
	const newBlock = zeroReadCase("newBlock");
	expect(newBlock.rewriteDollars).toBe(0);
	expect(newBlock.stubSavingDollars).toBeCloseTo((1_480 * 3) / 1e6, 12);

	// A response and a tool result sat after *p*'s user message, so a read of nothing still reached that
	// response: the rewrite is charged, 10,100 − 20 − (0 + 1,480) = 8,600 tokens from the 3.0 input rate
	// to the 0.3 read rate, and the withheld tokens are priced at the read rate.
	const behind = zeroReadCase("behind");
	expect(behind.rewriteDollars).toBeCloseTo((8_600 * (3 - 0.3)) / -1e6, 12);
	expect(behind.stubSavingDollars).toBeCloseTo((1_480 * 0.3) / 1e6, 12);

	// This turn committed the stub, so a read of nothing proves nothing: 10,100 + 0 − (0 + 1,480) = 8,620.
	const stub = zeroReadCase("stub");
	expect(stub.rewriteDollars).toBeCloseTo((8_620 * (3 - 0.3)) / -1e6, 12);
	expect(stub.stubSavingDollars).toBeCloseTo((1_480 * 0.3) / 1e6, 12);
});

test("a rewrite on a route that bills its misses as input is charged at the input rate", () => {
	const asking = assistant("r1", usageOf({ input: 2_998, output: 2_589, cacheRead: 108_381, cacheWrite: 0 }));
	const answered = assistant("r2", usageOf({ input: 12_387, output: 245, cacheRead: 15_434, cacheWrite: 0 }), {
		timestampMs: 305_000,
	});
	const committed = item("c1", { outputSize: 74_000, stubSize: 78, stubbedAtTurn: 13 });
	const state = seeded({
		turnOrdinal: 13,
		previousRequest: previousOf(asking),
		sigma: new Map([[modelKey(PROVIDER, MODEL_ID), 8_741]]),
	});
	const { conversation, deps } = harness(state, {
		path: [asking, userMessage("u2", 300_000), answered],
	});

	applyModelResponse({ entryId: "r2", items: [committed], eligibleIds: new Set(["c1"]), placement: null }, deps);

	// The request reported no cache write, so its 12,387 missed tokens moved at the input rate it paid.
	expect(conversation.current().round.rewriteDollars).toBeCloseTo(-(12_387 * 2.7) / 1e6, 9);
});

test("withheld tokens on a cold cache bill as input on a route that reports no write", () => {
	const answered = assistant("r1", usageOf({ input: 20_000, output: 20, cacheRead: 0, cacheWrite: 0 }));
	const carried = item("c1", { outputSize: 1_500, stubSize: 20 });
	const state = seeded({ sigma: new Map([[modelKey(PROVIDER, MODEL_ID), 5_000]]) });
	const { conversation, deps } = harness(state, { path: [answered] });

	applyModelResponse({ entryId: "r1", items: [carried], eligibleIds: new Set(["c1"]), placement: null }, deps);

	// The dead cache's 1,480 withheld tokens are priced at the input rate the request paid.
	expect(conversation.current().round.stubSavingDollars).toBeCloseTo((1_480 * 3) / 1e6, 9);
});

test("a round-start recall on a live cache is priced once: the terms are the counterfactual's price less the request's", () => {
	const asking = assistant("r1", usageOf({ input: 100, output: 50, cacheRead: 10_000, cacheWrite: 0 }));
	const answered = assistant("r2", usageOf({ input: 10, output: 20, cacheRead: 10_100, cacheWrite: 1_070 }), {
		timestampMs: 305_000,
	});
	const carried = item("c1", { outputSize: 1_500, stubSize: 20, stubbedAtTurn: 1 });
	const recalled = item("a1", { outputSize: 1_000, stubSize: 20, stubbedAtTurn: 1 });
	const state = seeded({
		turnOrdinal: 5,
		previousRequest: previousOf(asking, { heldBack: 2_460 }),
		requestRecalledIds: ["a1"],
		sigma: new Map([[modelKey(PROVIDER, MODEL_ID), 5_000]]),
	});
	const { conversation, deps } = harness(state, {
		path: [asking, userMessage("u2", 300_000), answered],
	});

	applyModelResponse(
		{
			entryId: "r2",
			items: [carried, recalled],
			eligibleIds: new Set(["c1", "a1"]),
			placement: { carrierRead: null, block: "cached" },
		},
		deps,
	);

	const round = conversation.current().round;
	// X is over S(x) alone, so the block's 980 tokens are not priced twice; Z prices the block once, and
	// the rewrite leaves the block's 1,000 tokens out.
	expect(round.stubSavingDollars).toBeCloseTo((2_460 * 0.3) / 1e6, 9);
	expect(round.rewriteDollars).toBeCloseTo(0, 9);
	expect(round.recallDollars).toBeCloseTo(-(1_000 * 3.75) / 1e6, 9);
	expect(round.stubSavingDollars + round.rewriteDollars + round.recallDollars).toBeCloseTo(
		priceOf(usageOf({ input: 10, output: 20, cacheRead: 12_560, cacheWrite: 70 })) - priceOf(answered.usage),
		9,
	);
});

test("a recall block the request read from the cache stays in the rewrite", () => {
	// A run a subagent's notification started after a settlement stubbed s1: the recall block is the same
	// one p carried, and x read it warm, so it is no unread block and the rewrite keeps its tokens.
	const asking = assistant("r1", usageOf({ input: 100, output: 50, cacheRead: 10_000, cacheWrite: 0 }));
	const answered = assistant("r2", usageOf({ input: 10, output: 20, cacheRead: 8_000, cacheWrite: 2_000 }));
	const stubbed = item("s1", { outputSize: 1_500, stubSize: 20, stubbedAtTurn: 5 });
	const recalled = item("a1", { outputSize: 1_000, stubSize: 20, stubbedAtTurn: 1 });
	const state = seeded({
		turnOrdinal: 5,
		previousRequest: previousOf(asking, { heldBack: -20, blockState: "cached", recalledIds: ["a1"] }),
		requestRecalledIds: ["a1"],
		sigma: new Map([[modelKey(PROVIDER, MODEL_ID), 5_000]]),
	});
	const { conversation, deps } = harness(state, { path: [asking, customMessage("n1"), answered] });

	applyModelResponse(
		{
			entryId: "r2",
			items: [stubbed, recalled],
			eligibleIds: new Set(["s1", "a1"]),
			placement: { carrierRead: null, block: "cached" },
		},
		deps,
	);

	// rewriteTokens = (10,100 − 20) − (8,000 + H(x) 1,460) = 620, moved from the write to the read rate.
	expect(conversation.current().round.rewriteDollars).toBeCloseTo(-(620 * (3.75 - 0.3)) / 1_000_000, 12);
});

test("an unresolved model measures the size and records no write", () => {
	const { asking, answered } = gatePath();
	const pending = item("a1", { outputSize: 100, measured: false });
	const state = seeded({ previousRequest: previousOf(asking), pendingItems: [pending] });
	const { conversation, deps } = harness(state, {
		path: [asking, toolResult("a1"), answered],
		resolved: false,
	});

	applyModelResponse({ entryId: "r2", items: [pending], eligibleIds: new Set(["a1"]), placement: null }, deps);

	// The write predicate holds, but a model with no price cannot price its write, and design §5
	// records no w_i for it: 0 would be a measured write worth nothing for the item's whole life.
	const measured = conversation.current().pendingItems[0];
	expect(measured.outputSize).toBe(1_500);
	expect(measured.cacheWriteCost).toBeUndefined();
});

test("a request that stubbed an item is charged for the rewrite taiknr caused", () => {
	const asking = assistant("r1", usageOf({ input: 0, output: 50, cacheRead: 10_000, cacheWrite: 0 }));
	const answered = assistant("r2", usageOf({ input: 100, output: 20, cacheRead: 6_000, cacheWrite: 4_000 }));
	const committed = item("c1", { outputSize: 1_500, stubSize: 20, stubbedAtTurn: 3 });
	const state = seeded({
		turnOrdinal: 3,
		previousRequest: previousOf(asking, { heldBack: 0 }),
		sigma: new Map([[modelKey(PROVIDER, MODEL_ID), 5_000]]),
	});
	const { conversation, deps } = harness(state, { path: [asking, answered] });

	applyModelResponse({ entryId: "r2", items: [committed], eligibleIds: new Set(["c1"]), placement: null }, deps);

	// The item committed after *p*, so the boundary is shaping and the block is alive: *p*'s prefix of
	// 10,000 tokens less the 6,000 *x* read and the 1,480 its stub withheld moves 2,520 tokens from
	// cacheWrite to cacheRead. No warmer ran, so nothing is credited.
	expect(conversation.current().round.rewriteDollars).toBeCloseTo(-(2_520 * (3.75 - 0.3)) / 1e6, 9);
});

test("the warming decision is asked at p's prompt and the replayability at p's thinking level", () => {
	const asking = assistant("r1", usageOf({ input: 0, output: 20, cacheRead: 10_000, cacheWrite: 0 }), {
		timestampMs: 1_000,
	});
	const answered = assistant("r2", usageOf({ input: 100, output: 20, cacheRead: 9_000, cacheWrite: 0 }), {
		timestampMs: 400_000,
	});
	const carried = item("a1", { outputSize: 1_500, stubSize: 20 });
	const state = seeded({ previousRequest: previousOf(asking, { heldBack: 1_480, thinkingLevel: "high" }) });
	const decisions: { promptSize: number; phase: WarmingPhase }[] = [];
	const levels: ThinkingLevel[] = [];
	const warming: CacheWarming = {
		...idleWarming(),
		decide: (_model, promptSize, phase) => {
			decisions.push({ promptSize, phase });
			return { action: "warm", warmCost: 0.01 };
		},
		replayable: (_model, level) => {
			levels.push(level);
			return true;
		},
	};
	const { deps } = harness(state, { path: [asking, userMessage("u2", 300_000), answered], warming });

	applyModelResponse({ entryId: "r2", items: [carried], eligibleIds: new Set(["a1"]), placement: null }, deps);

	// pi's own lastPromptTokens is *p*'s prompt with its withheld tokens put back, and the level passed
	// through pi's mapping is the one in force at *p*.
	expect(decisions).toEqual([{ promptSize: 11_480, phase: "idle" }]);
	expect(levels).toEqual(["high"]);
});
