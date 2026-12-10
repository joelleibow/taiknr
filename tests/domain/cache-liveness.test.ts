import { expect, test } from "vitest";
import {
	attributeRefreshes,
	type CacheWarmingMode,
	epochSigmas,
	type LivenessInput,
	liveness,
	modelKey,
	readAlive,
	recallBlockMoved,
	SURVIVAL_WINDOW_FALLBACK_MS,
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
		committedSince: false,
		userMessageBetween: true,
		longestDeclaredTierMs: undefined,
		warming: warming(),
		...overrides,
	};
	return { ...merged, context: overrides.context ?? [assistant(), ...merged.between] };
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

test("A37 a tool run past the lifetime is streaming: no warmer, so no credit and no rescue", () => {
	// The tool result opens no run, so the phase is streaming and no refresh is credited. Its 350,000 ms
	// is past the 300,000 ms lifetime and inside five 60,000 ms refreshes plus that lifetime (600,000 ms),
	// where an idle phase would have rescued the gap.
	const result = liveness(
		input({
			x: { usage: usage({ cacheRead: 0, input: 2_000 }), provider: "anthropic", model: "opus-5", timestampMs: 351_000 },
			previous: previous({ timestampMs: 1_000 }),
			between: [toolResult(351_000)],
			warming: warming({ mode: "streaming" }),
		}),
	);

	expect(result.phase).toBe("streaming");
	expect(result.warmerRan).toBe(false);
	expect(result.rescue).toBe(false);
});

test("A8 E5 the refresh count is the trigger gap over the refresh delay, capped by the phase's maximum age", () => {
	const result = liveness(input({ previous: previous({ timestampMs: 1_000 }), between: [user(1_000_000)] }));

	expect(result.triggerGapMs).toBe(999_000);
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

/**
 * One request's liveness at a response-to-response gap on a route whose longest declared tier is the
 * given one: a user message opened the run and *x* reads nothing. A stub committed since *p*
 * (`committedSince`) keeps the zero-read guard out and `carriedAny: false` keeps pi's warmer out, so the
 * counterfactual is alive only through the survival window's shaping term. Liveness reads the two
 * independently; in a session a committed stub is also carried, the path `A39` drives.
 */
function windowCase(gapMs: number, longestDeclaredTierMs: number | undefined) {
	return liveness(
		input({
			x: { usage: usage({ input: 500 }), provider: "anthropic", model: "opus-5", timestampMs: 1_000 + gapMs },
			previous: previous({ timestampMs: 1_000 }),
			between: [user(1_500)],
			shaping: true,
			committedSince: true,
			carriedAny: false,
			longestDeclaredTierMs,
		}),
	);
}

test("A1 the survival window is 300,000 ms when pi declares no tier, and both ends of it are inside", () => {
	expect(SURVIVAL_WINDOW_FALLBACK_MS).toBe(300_000);
	expect(windowCase(299_000, undefined).withinWindow).toBe(true);
	expect(windowCase(299_000, undefined).cfAlive).toBe(true);
	expect(windowCase(300_000, undefined).withinWindow).toBe(true);
	expect(windowCase(300_000, undefined).cfAlive).toBe(true);
	expect(windowCase(301_000, undefined).withinWindow).toBe(false);
	expect(windowCase(301_000, undefined).cfAlive).toBe(false);
});

test("A2 a route declaring a one-hour tier stays inside the window up to that hour", () => {
	expect(windowCase(3_599_000, 3_600_000).withinWindow).toBe(true);
	expect(windowCase(3_599_000, 3_600_000).cfAlive).toBe(true);
	expect(windowCase(3_600_000, 3_600_000).withinWindow).toBe(true);
	expect(windowCase(3_600_000, 3_600_000).cfAlive).toBe(true);
	expect(windowCase(3_601_000, 3_600_000).withinWindow).toBe(false);
	expect(windowCase(3_601_000, 3_600_000).cfAlive).toBe(false);
});

test("A3 a read above σ outranks the window, however long the gap", () => {
	const result = liveness(
		input({
			x: { usage: usage({ cacheRead: 2_000 }), provider: "anthropic", model: "opus-5", timestampMs: 4_001_000 },
			previous: previous({ timestampMs: 1_000 }),
			between: [user(1_500)],
			shaping: true,
		}),
	);

	expect(result.withinWindow).toBe(false);
	expect(result.readAlive).toBe(true);
	expect(result.cfAlive).toBe(true);
});

test("A4 the window rejects a gap that is negative or not a number", () => {
	expect(windowCase(0, undefined).responseGapMs).toBe(0);
	expect(windowCase(0, undefined).withinWindow).toBe(true);
	expect(windowCase(-500, undefined).withinWindow).toBe(false);
	expect(windowCase(-500, undefined).cfAlive).toBe(false);

	const skewed = liveness(
		input({
			x: { usage: usage({ input: 500 }), provider: "anthropic", model: "opus-5", timestampMs: Number.NaN },
			previous: previous({ timestampMs: 1_000 }),
			shaping: true,
			carriedAny: false,
		}),
	);

	expect(Number.isNaN(skewed.responseGapMs)).toBe(true);
	expect(skewed.withinWindow).toBe(false);
	expect(skewed.cfAlive).toBe(false);
});

test("A5 no previous request closes the window", () => {
	const none = liveness(input({ previous: undefined, x: { ...input().x, usage: usage({ cacheRead: 0 }) } }));

	expect(none.withinWindow).toBe(false);
	expect(none.cfAlive).toBe(false);
});

test("A6 a custom message that did not open the run leaves the window on the response-to-response gap", () => {
	// *p* sits at 0 s, a non-omitted subagent notice at 60 s is the trigger, Joel's message opens the run
	// at 3,659 s and *x* arrives at 3,660 s reading at or below σ: the warmer terms read the 60 s trigger
	// gap, the window reads the 3,660 s response gap, and it has lapsed.
	const run = (userAt: number, xAt: number) =>
		liveness(
			input({
				x: { usage: usage({ input: 500 }), provider: "anthropic", model: "opus-5", timestampMs: xAt },
				previous: previous({ timestampMs: 0 }),
				between: [customMessage(60_000, "n1"), user(userAt)],
				shaping: true,
				committedSince: true,
				carriedAny: true,
				longestDeclaredTierMs: 3_600_000,
			}),
		);
	const result = run(3_659_000, 3_660_000);

	expect(result.triggerGapMs).toBe(60_000);
	expect(result.responseGapMs).toBe(3_660_000);
	expect(result.k).toBe(1);
	expect(result.phase).toBe("idle");
	expect(result.warmerRan).toBe(false);
	expect(result.rescue).toBe(false);
	expect(result.withinWindow).toBe(false);
	expect(result.cfAlive).toBe(false);

	// The same run 1,200 s after *p* is inside the hour, so the counterfactual is alive there.
	const insideTheHour = run(1_199_000, 1_200_000);
	expect(insideTheHour.withinWindow).toBe(true);
	expect(insideTheHour.cfAlive).toBe(true);
});

test("A7 the survival window applies only on a route that has reported cache activity", () => {
	// One fixture for every case: *x* reads nothing against σ 1,500, *p* reported no cache activity, and
	// a user message at 1,500 ms opens the run, so only the survival window could keep *x* alive.
	const reported = (overrides: { xCacheWrite?: number; context?: readonly PathEntry[] } = {}) =>
		liveness(
			input({
				x: {
					usage: usage({ input: 500, cacheWrite: overrides.xCacheWrite ?? 0 }),
					provider: "anthropic",
					model: "opus-5",
					timestampMs: 2_000,
				},
				previous: previous({ timestampMs: 1_000, usage: usage({ input: 1_000 }) }),
				between: [user(1_500)],
				context: overrides.context ?? [assistant({ usage: usage({ input: 1_000 }) }), user(1_500)],
				shaping: true,
				committedSince: true,
				carriedAny: false,
			}),
		);
	const earlierRead = [
		assistant({ id: "a0", timestampMs: 500, usage: usage({ input: 100, cacheRead: 1_000 }) }),
		assistant({ usage: usage({ input: 1_000 }) }),
		user(1_500),
	];
	const earlierReadOmitted = [
		assistant({ id: "a0", timestampMs: 500, omitted: true, usage: usage({ input: 100, cacheRead: 1_000 }) }),
		assistant({ usage: usage({ input: 1_000 }) }),
		user(1_500),
	];

	// Nothing on the route has ever reported a cache read or write, so the request's own read decides.
	const silent = reported();
	expect(silent.reportedCache).toBe(false);
	expect(silent.withinWindow).toBe(false);
	expect(silent.cfAlive).toBe(false);

	// An earlier response of the same provider and model read 1,000 cached tokens, so the route caches.
	const reportedBefore = reported({ context: earlierRead });
	expect(reportedBefore.reportedCache).toBe(true);
	expect(reportedBefore.withinWindow).toBe(true);
	expect(reportedBefore.cfAlive).toBe(true);

	// Omission changes what later requests carry, not what the provider reported.
	const omittedBefore = reported({ context: earlierReadOmitted });
	expect(omittedBefore.reportedCache).toBe(true);
	expect(omittedBefore.withinWindow).toBe(true);
	expect(omittedBefore.cfAlive).toBe(true);

	// *x*'s own cache write is enough, with nothing earlier reporting one.
	const wrote = reported({ xCacheWrite: 1 });
	expect(wrote.reportedCache).toBe(true);
	expect(wrote.withinWindow).toBe(true);
	expect(wrote.cfAlive).toBe(true);

	// Only this provider and model's responses count, so another model's read says nothing about this
	// route: a session that switched away from a caching model stays judged by its own reads.
	const otherModel = reported({
		context: [
			assistant({ id: "a0", timestampMs: 500, model: "other-model", usage: usage({ input: 100, cacheRead: 1_000 }) }),
			assistant({ usage: usage({ input: 1_000 }) }),
			user(1_500),
		],
	});
	expect(otherModel.reportedCache).toBe(false);
	expect(otherModel.withinWindow).toBe(false);
	expect(otherModel.cfAlive).toBe(false);

	// Another provider's response does not count either.
	const otherProvider = reported({
		context: [
			assistant({
				id: "a0",
				timestampMs: 500,
				provider: "openrouter",
				usage: usage({ input: 100, cacheRead: 1_000 }),
			}),
			assistant({ usage: usage({ input: 1_000 }) }),
			user(1_500),
		],
	});
	expect(otherProvider.reportedCache).toBe(false);

	// An earlier response that is not valid reported nothing this route's cache can be inferred from.
	const abortedBefore = reported({
		context: [
			assistant({
				id: "a0",
				timestampMs: 500,
				stopReason: "aborted",
				usage: usage({ input: 100, cacheRead: 1_000 }),
			}),
			assistant({ usage: usage({ input: 1_000 }) }),
			user(1_500),
		],
	});
	expect(abortedBefore.reportedCache).toBe(false);
	expect(abortedBefore.withinWindow).toBe(false);
	expect(abortedBefore.cfAlive).toBe(false);
});

/**
 * A38's one fixture: *p* (`a1`) recalled `["r1"]`, a user message at 1,500 ms sits between *p* and *x*,
 * *x* at 2,000 ms reads nothing against σ 1,500 and carries nothing, and the warmer is off. Only a
 * recall-only change to the tail of *p*'s own prompt lets that read of nothing pass, so a case states the
 * entries before *p* that decide whether the change could reach back past *p*'s block.
 */
function tailCase(
	overrides: {
		read?: number;
		committedSince?: boolean;
		between?: readonly PathEntry[];
		context?: readonly PathEntry[];
		pRecalledIds?: readonly string[];
		userMessageBetween?: boolean;
	} = {},
) {
	const between = overrides.between ?? [user(1_500)];
	return liveness(
		input({
			x: {
				usage: usage({ input: 500, cacheRead: overrides.read ?? 0 }),
				provider: "anthropic",
				model: "opus-5",
				timestampMs: 2_000,
			},
			previous: previous({ timestampMs: 1_000, recalledIds: overrides.pRecalledIds ?? ["r1"] }),
			between,
			context: overrides.context ?? [user(500, "u0"), assistant({ id: "a1", timestampMs: 1_000 }), ...between],
			sigma: 1_500,
			carriedAny: false,
			shaping: true,
			committedSince: overrides.committedSince ?? false,
			userMessageBetween: overrides.userMessageBetween ?? true,
		}),
	);
}

test("A38 a read of nothing at a recall-only change to the tail of the previous prompt is cold inside the window", () => {
	// *p* answered the message recall attached its block to, so the block sits at the tail of its prompt
	// and a change there can cut behind nothing: a read of nothing means the taiknr-less request missed.
	const cold = tailCase();
	expect(cold.withinWindow).toBe(true);
	expect(cold.cfAlive).toBe(false);

	// A read of anything at all is not a miss, so the window keeps the counterfactual alive.
	expect(tailCase({ read: 1 }).cfAlive).toBe(true);

	// A stub committed since *p* cut behind the block, so a read of nothing proves nothing.
	expect(tailCase({ committedSince: true }).cfAlive).toBe(true);

	// A response after that user message sits behind *p*'s block, and a read of nothing reaches it.
	const withResponse = [
		user(500, "u0"),
		assistant({ id: "a0", timestampMs: 700 }),
		assistant({ id: "a1", timestampMs: 1_000 }),
		user(1_500),
	];
	expect(tailCase({ context: withResponse }).cfAlive).toBe(true);

	// A custom message there sits behind the block too.
	const withCustom = [
		user(500, "u0"),
		customMessage(700, "c1"),
		assistant({ id: "a1", timestampMs: 1_000 }),
		user(1_500),
	];
	expect(tailCase({ context: withCustom }).cfAlive).toBe(true);

	// A response a null edit omitted is not in *p*'s prompt at all, so the block is still at its tail.
	const withOmittedResponse = [
		user(500, "u0"),
		assistant({ id: "a0", timestampMs: 700, omitted: true }),
		assistant({ id: "a1", timestampMs: 1_000 }),
		user(1_500),
	];
	expect(tailCase({ context: withOmittedResponse }).cfAlive).toBe(false);

	// An entry that is not a message never entered *p*'s prompt.
	const withOther: PathEntry[] = [
		user(500, "u0"),
		{ kind: "other", id: "o1" },
		assistant({ id: "a1", timestampMs: 1_000 }),
		user(1_500),
	];
	expect(tailCase({ context: withOther }).withinWindow).toBe(true);
	expect(tailCase({ context: withOther }).cfAlive).toBe(false);

	// *p*'s own entry found by its id whether or not a null edit omitted it.
	const pOmitted = [user(500, "u0"), assistant({ id: "a1", timestampMs: 1_000, omitted: true }), user(1_500)];
	expect(tailCase({ context: pOmitted }).withinWindow).toBe(true);
	expect(tailCase({ context: pOmitted }).cfAlive).toBe(false);

	// *p* not on the path: nothing shows what *p*'s prompt ended with, so the charge stands.
	const pAbsent = [
		assistant({ id: "a0", timestampMs: 300, usage: usage({ input: 100, cacheRead: 1_000 }) }),
		user(500, "u0"),
		user(1_500),
	];
	expect(tailCase({ context: pAbsent }).cfAlive).toBe(true);

	// *p* recalled nothing, so *x*'s new block rides a message *p* never sent.
	const noneWithResponse = [
		user(500, "u0"),
		assistant({ id: "a0", timestampMs: 700 }),
		assistant({ id: "a1", timestampMs: 1_000 }),
		user(1_500),
	];
	expect(tailCase({ context: noneWithResponse, pRecalledIds: [] }).cfAlive).toBe(false);

	// *p* recalled nothing and no user message opened the round, so nothing moved *x*'s block.
	const noneBehindTool = [
		user(500, "u0"),
		assistant({ id: "a0", timestampMs: 700 }),
		assistant({ id: "a1", timestampMs: 1_000 }),
		toolResult(1_500),
	];
	expect(
		tailCase({
			context: noneBehindTool,
			between: [toolResult(1_500)],
			pRecalledIds: [],
			userMessageBetween: false,
		}).cfAlive,
	).toBe(true);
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

test("E8 the counterfactual is alive on a shaped prompt inside the survival window", () => {
	const result = liveness(
		input({
			x: { ...input().x, usage: usage({ cacheRead: 0, input: 2_000 }) },
			shaping: true,
			committedSince: true,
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

test("shaping is true when an item was committed since the previous request", () => {
	expect(shaping({ committedSince: true, xRecalledIds: [], pRecalledIds: [], userMessageBetween: false })).toBe(true);
});

test("A9 the recall block moved only when a non-empty unchanged list crosses a user message", () => {
	const pRecalledIds = ["a1", "a2"];

	expect(recallBlockMoved({ pRecalledIds, xRecalledIds: ["a1", "a2"], userMessageBetween: false })).toBe(false);
	expect(recallBlockMoved({ pRecalledIds, xRecalledIds: ["a2", "a1"], userMessageBetween: true })).toBe(false);
	expect(recallBlockMoved({ pRecalledIds: [], xRecalledIds: [], userMessageBetween: true })).toBe(false);
	expect(recallBlockMoved({ pRecalledIds, xRecalledIds: ["a1", "a2"], userMessageBetween: true })).toBe(true);
	expect(shaping({ committedSince: false, xRecalledIds: ["a1", "a2"], pRecalledIds, userMessageBetween: true })).toBe(
		true,
	);
});

test("A10 a user message between two requests that recalled nothing is not a shaping boundary", () => {
	expect(shaping({ committedSince: false, xRecalledIds: [], pRecalledIds: [], userMessageBetween: true })).toBe(false);
});

test("shaping is true when the two ordered recalled lists differ", () => {
	expect(shaping({ committedSince: false, xRecalledIds: ["a1"], pRecalledIds: [], userMessageBetween: false })).toBe(
		true,
	);
});

test("shaping is false when nothing was stubbed this turn and the lists match", () => {
	expect(
		shaping({ committedSince: false, xRecalledIds: ["a1"], pRecalledIds: ["a1"], userMessageBetween: false }),
	).toBe(false);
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

test("A8 no previous request leaves the trigger gap at 0 and the response gap not a number", () => {
	const result = liveness(input({ previous: undefined }));

	expect(result.triggerGapMs).toBe(0);
	expect(Number.isNaN(result.responseGapMs)).toBe(true);
});

test("a WarmingPhase type names the two phases", () => {
	const phases: WarmingPhase[] = ["idle", "streaming"];

	expect(phases).toEqual(["idle", "streaming"]);
});
