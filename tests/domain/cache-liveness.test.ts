import { expect, test } from "vitest";
import type { ArchivedItem, ItemView } from "../../src/domain/archived-output.js";
import {
	attributeRefreshes,
	type CacheWarmingMode,
	epochSigmas,
	type LivenessInput,
	liveness,
	modelKey,
	readAlive,
	shaping,
	sigmaFor,
	type WarmingAnswers,
	type WarmingPhase,
} from "../../src/domain/cache-liveness.js";
import type { PathEntry } from "../../src/domain/path-entry.js";
import type { PreviousRequest } from "../../src/domain/request-facts.js";
import type { Usage } from "../../src/domain/usage.js";

/** A usage whose counts a case overrides only where it cares. */
function usage(overrides: Partial<Usage> = {}): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costTotal: 0, ...overrides };
}

/** A user message entry. */
function user(timestampMs: number, id = "u1"): PathEntry {
	return { kind: "user", id, timestampMs, omitted: false };
}

/** An assistant message entry, valid unless a case says otherwise. */
function assistant(overrides: Partial<Extract<PathEntry, { kind: "assistant" }>> = {}): PathEntry {
	return {
		kind: "assistant",
		id: "a1",
		timestampMs: 1_000,
		omitted: false,
		provider: "anthropic",
		model: "opus-5",
		stopReason: "end_turn",
		contextTokens: 1_000,
		usage: usage({ cacheRead: 1_000, input: 1_000 }),
		...overrides,
	};
}

/** A custom message entry. */
function customMessage(timestampMs: number, id = "c1"): PathEntry {
	return { kind: "customMessage", id, timestampMs, omitted: false };
}

/** A message entry of another role, such as a bash execution. */
function otherMessage(timestampMs: number, id = "o1"): PathEntry {
	return { kind: "otherMessage", id, timestampMs, omitted: false };
}

/** A tool result's entry. */
function toolResult(timestampMs: number, id = "t1"): PathEntry {
	return { kind: "toolResult", id, timestampMs, omitted: false, hasNonTextBlock: false };
}

/** A cache refresh's entry. */
function cacheWarm(id = "w1"): PathEntry {
	return { kind: "cacheWarm", id, usage: usage({ cacheRead: 1_000 }) };
}

/** A compaction entry whose kept boundary names an entry. */
function compaction(firstKeptEntryId: string, id = "k1"): PathEntry {
	return { kind: "compaction", id, firstKeptEntryId };
}

/** The previous request as the state keeps it. */
function previous(overrides: Partial<Omit<PreviousRequest, "origin">> = {}): PreviousRequest {
	return {
		entryId: "a1",
		provider: "anthropic",
		model: "opus-5",
		timestampMs: 1_000,
		usage: usage({ cacheRead: 1_000, input: 1_000 }),
		valid: true,
		heldBack: 1_480,
		blockState: "cached",
		recalledIds: [],
		origin: "observed",
		thinkingLevel: "off",
		sigma: 1_500,
		...overrides,
	};
}

/** The warming port's answers, each defaulted so a case overrides only what it turns. */
function warming(overrides: Partial<WarmingAnswers> = {}): WarmingAnswers {
	return {
		mode: "idle",
		ttlMs: 300_000,
		delayMs: 60_000,
		maxIdleAgeMs: 300_000,
		maxAgeMs: 300_000,
		replayable: true,
		decision: { action: "warm", warmCost: 0.002 },
		...overrides,
	};
}

/**
 * One liveness input whose parts a case overrides only where it cares. `context` is the path's entries
 * before *x*, so it defaults to *p*'s own entry beside whatever sits between *p* and *x*.
 */
function input(overrides: Partial<LivenessInput> = {}): LivenessInput {
	const merged: LivenessInput = {
		x: { usage: usage({ cacheRead: 2_000, input: 500 }), provider: "anthropic", model: "opus-5", timestampMs: 2_000 },
		previous: previous(),
		between: [user(1_500)],
		context: [],
		sigma: 1_500,
		carriedAny: true,
		shaping: false,
		warming: warming(),
		...overrides,
	};
	return { ...merged, context: overrides.context ?? [assistant(), ...merged.between] };
}

/** One archived item whose fields a case overrides only where it cares. */
function item(overrides: Partial<ArchivedItem> = {}): ArchivedItem {
	return {
		id: "a1b2c3d4",
		toolName: "bash",
		argsSummary: "{}",
		isError: false,
		stub: "[archived a1b2c3d4]",
		rawText: "x".repeat(6000),
		stubSize: 20,
		outputSize: 1_500,
		measured: false,
		...overrides,
	};
}

/** One item as one request sees it. */
function view(overrides: Partial<ItemView> = {}): ItemView {
	return { item: item(), eligible: true, mark: undefined, ...overrides };
}

test("E1 σ is the midpoint between what the epoch's first valid response found cached and everything it sent", () => {
	expect(sigmaFor(usage({ cacheRead: 1_000, input: 2_000 }))).toBe(2_000);
});

test("E1 epochSigmas takes the earliest valid response per model after the latest compaction", () => {
	const early = assistant({ id: "a1", usage: usage({ cacheRead: 1_000, input: 1_000 }) });
	const later = assistant({ id: "a2", usage: usage({ cacheRead: 9_000, input: 1_000 }) });
	const path: PathEntry[] = [compaction("a1"), early, later];

	expect(epochSigmas(path).get(modelKey("anthropic", "opus-5"))).toBe(1_500);
});

test("E1 epochSigmas ignores a response before the latest compaction", () => {
	const early = assistant({ id: "a1", usage: usage({ cacheRead: 1_000, input: 1_000 }) });
	const path: PathEntry[] = [early, compaction("a2"), assistant({ id: "a2", usage: usage({ cacheRead: 4_000 }) })];

	expect(epochSigmas(path).get(modelKey("anthropic", "opus-5"))).toBe(4_000);
});

test("E2 a request's own liveness is a cache read above σ", () => {
	expect(readAlive(usage({ cacheRead: 30_000 }), 20_000)).toBe(true);
});

test("E2 a cache read at σ is not alive", () => {
	expect(readAlive(usage({ cacheRead: 20_000 }), 20_000)).toBe(false);
});

test("E2 a request with no σ in its epoch is not alive", () => {
	expect(readAlive(usage({ cacheRead: 30_000 }), undefined)).toBe(false);
});

test("E3 the warmer ran when all six conditions hold", () => {
	const result = liveness(input());

	expect(result.warmerRan).toBe(true);
});

test("E3 a custom message between the requests means the warmer did not run", () => {
	const result = liveness(input({ between: [customMessage(1_500)] }));

	expect(result.warmerRan).toBe(false);
});

test("E3 a compaction summary between the requests means the warmer did not run", () => {
	const result = liveness(input({ between: [user(1_200), { kind: "branchSummary", id: "b1" }] }));

	expect(result.warmerRan).toBe(false);
});

test("E3 a compaction before p in the context means the warmer did not run", () => {
	const between = [user(1_500)];
	const result = liveness(input({ between, context: [compaction("a1"), assistant(), ...between] }));

	expect(result.phase).toBe("idle");
	expect(result.warmerRan).toBe(false);
});

test("E3 a custom message a null edit omitted does not stop the warmer", () => {
	const omitted: PathEntry = { kind: "customMessage", id: "c1", timestampMs: 1_300, omitted: true };
	const between = [omitted];
	const result = liveness(input({ between, context: [assistant(), ...between] }));

	expect(result.phase).toBe("idle");
	expect(result.warmerRan).toBe(true);
});

test("E3 no carried item means the warmer did not run", () => {
	const result = liveness(input({ carriedAny: false }));

	expect(result.warmerRan).toBe(false);
});

test("E3 a mode that does not allow the phase means the warmer did not run", () => {
	const modes: CacheWarmingMode[] = ["off", "streaming"];

	for (const mode of modes) {
		expect(liveness(input({ warming: warming({ mode }) })).warmerRan).toBe(false);
	}
});

test("E3 a lifetime or a delay that is undefined means the warmer did not run", () => {
	expect(liveness(input({ warming: warming({ ttlMs: undefined }) })).warmerRan).toBe(false);
	expect(liveness(input({ warming: warming({ delayMs: undefined }) })).warmerRan).toBe(false);
});

test("E3 a level the model cannot replay means the warmer did not run", () => {
	expect(liveness(input({ warming: warming({ replayable: false }) })).warmerRan).toBe(false);
});

test("E3 a warming decision that says stop means the warmer did not run", () => {
	expect(liveness(input({ warming: warming({ decision: { action: "stop", warmCost: 0 } }) })).warmerRan).toBe(false);
});

test("E3 a zero-usage response that ended a settled run before x with a user message after it means the warmer did not run", () => {
	const zero = assistant({ id: "a2", usage: usage(), timestampMs: 1_400 });
	const result = liveness(input({ between: [zero, user(1_500)] }));

	expect(result.warmerRan).toBe(false);
	expect(result.phase).toBe("idle");
});

test("E3 a retried zero-usage attempt a null edit targets leaves the anchor at p", () => {
	const retried = assistant({ id: "a2", usage: usage(), omitted: true, timestampMs: 1_400 });
	const result = liveness(input({ between: [retried, user(1_500)] }));

	expect(result.warmerRan).toBe(true);
});

test("E3 an otherMessage on the path with every other condition met leaves the warmer running", () => {
	const result = liveness(input({ between: [user(1_200), otherMessage(1_300)] }));

	expect(result.warmerRan).toBe(true);
});

test("E3 a lifetime of 8,000 ms leaves the delay undefined, so no credit is taken", () => {
	const result = liveness(input({ warming: warming({ ttlMs: 8_000, delayMs: undefined }) }));

	expect(result.warmerRan).toBe(false);
	expect(result.k).toBe(0);
});

test("E4 the streaming phase earns no credit, so the warmer never ran there", () => {
	const result = liveness(input({ between: [toolResult(1_300)] }));

	expect(result.phase).toBe("streaming");
	expect(result.warmerRan).toBe(false);
});

test("E5 the refresh count is the gap over the refresh delay, capped by the phase's maximum age", () => {
	const result = liveness(input({ previous: previous({ timestampMs: 1_000 }), between: [user(1_000_000)] }));

	expect(result.gapMs).toBe(999_000);
	expect(result.k).toBe(5);
});

test("E5 a streaming phase's cap is the streaming maximum age", () => {
	const result = liveness(
		input({
			previous: previous({ timestampMs: 1_000 }),
			between: [toolResult(1_000_000)],
			warming: warming({ maxAgeMs: 120_000 }),
		}),
	);

	expect(result.phase).toBe("streaming");
	expect(result.k).toBe(2);
});

test("E6 within the lifetime is the gap no longer than the provider's cache lifetime", () => {
	expect(liveness(input({ previous: previous({ timestampMs: 1_000 }), between: [user(1_000)] })).withinTtl).toBe(true);
});

test("E6 a gap longer than the lifetime is not within it", () => {
	const result = liveness(
		input({
			previous: previous({ timestampMs: 1_000 }),
			between: [user(1_000_000)],
			warming: warming({ ttlMs: 1_000 }),
		}),
	);

	expect(result.withinTtl).toBe(false);
});

test("E6 a route with no cache lifetime has no lifetime term", () => {
	const result = liveness(input({ warming: warming({ ttlMs: undefined }) }));

	expect(result.withinTtl).toBe(false);
});

test("E7 a rescue is a warmer that ran with the gap inside its refreshes plus the lifetime", () => {
	const result = liveness(input({ previous: previous({ timestampMs: 1_000 }), between: [user(1_001)] }));

	expect(result.warmerRan).toBe(true);
	expect(result.rescue).toBe(true);
});

test("E7 a gap beyond the refreshes plus the lifetime is no rescue", () => {
	const result = liveness(
		input({
			previous: previous({ timestampMs: 1_000 }),
			between: [user(1_000_000)],
			warming: warming({ ttlMs: 1_000, delayMs: 10_000 }),
		}),
	);

	expect(result.rescue).toBe(false);
});

test("E8 the counterfactual is alive on the request's own read", () => {
	const result = liveness(input({ x: { ...input().x, usage: usage({ cacheRead: 2_000 }) } }));

	expect(result.readAlive).toBe(true);
	expect(result.cfAlive).toBe(true);
});

test("E8 the counterfactual is alive on a rescue when the request's own read is not", () => {
	const result = liveness(
		input({
			x: { ...input().x, usage: usage({ cacheRead: 0, input: 2_000 }) },
			previous: previous({ timestampMs: 1_000 }),
			between: [user(1_001)],
		}),
	);

	expect(result.readAlive).toBe(false);
	expect(result.cfAlive).toBe(true);
});

test("E8 the counterfactual is alive on a shaped prompt inside the lifetime", () => {
	const result = liveness(
		input({
			x: { ...input().x, usage: usage({ cacheRead: 0, input: 2_000 }) },
			shaping: true,
			carriedAny: false,
		}),
	);

	expect(result.readAlive).toBe(false);
	expect(result.cfAlive).toBe(true);
});

test("E9 outside the observed-predecessor domain the counterfactual takes the request's own read alone", () => {
	const result = liveness(input({ previous: undefined, x: { ...input().x, usage: usage({ cacheRead: 0 }) } }));

	expect(result.cfAlive).toBe(false);
});

test("E9 a compaction between the requests takes the request's own read alone", () => {
	const result = liveness(
		input({
			x: { ...input().x, usage: usage({ cacheRead: 0 }) },
			between: [compaction("a2"), user(1_500)],
		}),
	);

	expect(result.cfAlive).toBe(false);
});

test("E9 a model change takes the request's own read alone", () => {
	const result = liveness(input({ x: { ...input().x, model: "sonnet-5", usage: usage({ cacheRead: 0 }) } }));

	expect(result.cfAlive).toBe(false);
});

test("a custom_message before x puts the refresh in attributeRefreshes's replaysP", () => {
	const refresh = cacheWarm();
	const { replaysP, replaysX } = attributeRefreshes([refresh, customMessage(1_500)]);

	expect(replaysP).toEqual([refresh]);
	expect(replaysX).toEqual([]);
});

test("a cache_warm entry after the last message entry before x is in replaysX", () => {
	const refresh = cacheWarm();
	const { replaysP, replaysX } = attributeRefreshes([user(1_200), refresh]);

	expect(replaysX).toEqual([refresh]);
	expect(replaysP).toEqual([]);
});

test("a stretch holding no message entry puts every refresh in replaysX", () => {
	const first = cacheWarm("w1");
	const second = cacheWarm("w2");
	const { replaysP, replaysX } = attributeRefreshes([first, second]);

	expect(replaysX).toEqual([first, second]);
	expect(replaysP).toEqual([]);
});

test("a cacheWarm entry followed by an otherMessage is in replaysP", () => {
	const refresh = cacheWarm();
	const { replaysP, replaysX } = attributeRefreshes([refresh, otherMessage(1_300)]);

	expect(replaysP).toEqual([refresh]);
	expect(replaysX).toEqual([]);
});

test("shaping is true when a carried view was stubbed at this turn", () => {
	const views = [view({ item: item({ stubbedAtTurn: 7 }) })];

	expect(shaping({ views, turnOrdinal: 7, xRecalledIds: [], pRecalledIds: [] })).toBe(true);
});

test("shaping is true when the two ordered recalled lists differ", () => {
	expect(shaping({ views: [], turnOrdinal: 7, xRecalledIds: ["a1"], pRecalledIds: [] })).toBe(true);
});

test("shaping is false when nothing was stubbed this turn and the lists match", () => {
	const views = [view({ item: item({ stubbedAtTurn: 6 }) })];

	expect(shaping({ views, turnOrdinal: 7, xRecalledIds: ["a1"], pRecalledIds: ["a1"] })).toBe(false);
});

test("shaping ignores a view that is not carried", () => {
	const views = [view({ item: item({ stubbedAtTurn: 7 }), eligible: false })];

	expect(shaping({ views, turnOrdinal: 7, xRecalledIds: [], pRecalledIds: [] })).toBe(false);
});

test("the modelKey separates the provider from the model", () => {
	expect(modelKey("anthropic", "opus-5")).toBe("anthropic\u0000opus-5");
});

test("the phase is streaming when no user or custom message opens the run", () => {
	const result = liveness(input({ between: [toolResult(1_300)] }));

	expect(result.phase).toBe("streaming");
});

test("the phase is idle when a user message opens the run", () => {
	const result = liveness(input({ between: [user(1_200)] }));

	expect(result.phase).toBe("idle");
});

test("a custom message opens the run, so the phase is idle and the warmer did not run", () => {
	const result = liveness(input({ between: [customMessage(1_200)] }));

	expect(result.phase).toBe("idle");
	expect(result.warmerRan).toBe(false);
});

test("no previous request leaves the gap at 0", () => {
	const result = liveness(input({ previous: undefined }));

	expect(result.gapMs).toBe(0);
});

test("a WarmingPhase type names the two phases", () => {
	const phases: WarmingPhase[] = ["idle", "streaming"];

	expect(phases).toEqual(["idle", "streaming"]);
});
