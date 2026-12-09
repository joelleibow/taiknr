import { isMessageEntry, type PathEntry } from "./path-entry.js";
import type { PreviousRequest } from "./request-facts.js";
import { isValidResponse, prompt, type Usage } from "./usage.js";

/**
 * Whether a cache was alive, from design §4.4a's one rule and the survival window that narrows it. It
 * reads the path's plain entries, the previous request and the warming port's answers as plain values,
 * and it names no host type.
 */

/**
 * The survival window a route that declares no cache tier falls back to, in milliseconds.
 *
 * shortcut: pi's own `CACHE_TTL_MS` (`dist/core/cache-stats.js`, `5 * 60 * 1000`) sits outside the
 * package's export map, so its value is copied here. Re-check it when pi's cache defaults move.
 */
export const SURVIVAL_WINDOW_FALLBACK_MS = 300_000;

/** The warming mode pi's own settings resolve to, translated into the domain's names. */
export type CacheWarmingMode = "off" | "streaming" | "idle";

/** The phase a warming decision is asked about. */
export type WarmingPhase = "idle" | "streaming";

/** One cache refresh's entry, as the position test reads it. */
export type CacheWarmEntry = Extract<PathEntry, { kind: "cacheWarm" }>;

/** The warming port's answers, passed as plain values. */
export interface WarmingAnswers {
	mode: CacheWarmingMode;
	ttlMs: number | undefined;
	delayMs: number | undefined;
	maxIdleAgeMs: number;
	maxAgeMs: number;
	replayable: boolean;
	decision: { action: "warm" | "stop"; warmCost: number };
}

/** One request's liveness, as design §4.4a works it out. */
export interface LivenessInput {
	x: { usage: Usage; provider: string; model: string; timestampMs: number };
	previous: PreviousRequest | undefined;
	between: readonly PathEntry[];
	/** The path's entries before *x*: the whole context *x*'s projection carries, which condition 2 tests. */
	context: readonly PathEntry[];
	sigma: number | undefined;
	carriedAny: boolean;
	shaping: boolean;
	/** Whether an item was committed since the asking response, which cuts behind *p*'s own block. */
	committedSince: boolean;
	/** Whether a user message sits between *p* and *x*, the message recall attaches a new block to. */
	userMessageBetween: boolean;
	/** The larger cache lifetime the model declares, or nothing when it declares neither tier. */
	longestDeclaredTierMs: number | undefined;
	warming: WarmingAnswers;
}

/** The answer §4.4a's rule gives, and the facts §4.3 and §4.4 price from. */
export interface Liveness {
	readAlive: boolean;
	cfAlive: boolean;
	warmerRan: boolean;
	k: number;
	/** *p*'s entry to the trigger's, which the warmer's terms read; `0` when either is missing. */
	triggerGapMs: number;
	/** *p*'s entry to *x*'s, which the survival window reads; not a number when there is no *p*. */
	responseGapMs: number;
	withinWindow: boolean;
	reportedCache: boolean;
	rescue: boolean;
	phase: WarmingPhase;
}

/** σ's key for a model: its provider and its name, so two providers' models with one name never share. */
export function modelKey(provider: string, model: string): string {
	return `${provider}\u0000${model}`;
}

/** σ's midpoint: what the epoch's first valid response found cached, plus half of what it sent. */
export function sigmaFor(q0: Usage): number {
	return q0.cacheRead + 0.5 * (prompt(q0) - q0.cacheRead);
}

/** The latest compaction epoch's earliest valid response per model, as its σ. */
export function epochSigmas(path: readonly PathEntry[]): ReadonlyMap<string, number> {
	const lastCompaction = path.findLastIndex((entry) => entry.kind === "compaction");
	const sigmas = new Map<string, number>();
	for (const entry of path.slice(lastCompaction + 1)) {
		if (entry.kind !== "assistant" || entry.omitted) continue;
		if (!isValidResponse({ stopReason: entry.stopReason, usage: entry.usage })) continue;
		const key = modelKey(entry.provider, entry.model);
		if (!sigmas.has(key)) sigmas.set(key, sigmaFor(entry.usage));
	}
	return sigmas;
}

/** Whether a request's read exceeded its epoch's σ, which is *read_alive*'s one home. */
export function readAlive(usage: Usage, sigma: number | undefined): boolean {
	return sigma !== undefined && usage.cacheRead > sigma;
}

/**
 * Whether the recall block moved: the previous request carried a non-empty block, a user message opened
 * a round since, and the same ordered ids rode that message, so the block sits somewhere new.
 */
export function recallBlockMoved(input: {
	pRecalledIds: readonly string[];
	xRecalledIds: readonly string[];
	userMessageBetween: boolean;
}): boolean {
	if (input.pRecalledIds.length === 0 || !input.userMessageBetween) return false;
	return (
		input.xRecalledIds.length === input.pRecalledIds.length &&
		input.xRecalledIds.every((id, index) => id === input.pRecalledIds[index])
	);
}

/**
 * Whether a request is a prompt-shaping boundary: an item committed since the asking response, a recall
 * block whose ordered ids differ from the previous request's, or a block that moved onto a new user
 * message. Its caller works `committedSince` out before the turn ordinal's bump.
 */
export function shaping(input: {
	committedSince: boolean;
	xRecalledIds: readonly string[];
	pRecalledIds: readonly string[];
	userMessageBetween: boolean;
}): boolean {
	if (input.committedSince) return true;
	const moved = recallBlockMoved({
		pRecalledIds: input.pRecalledIds,
		xRecalledIds: input.xRecalledIds,
		userMessageBetween: input.userMessageBetween,
	});
	if (moved) return true;
	if (input.xRecalledIds.length !== input.pRecalledIds.length) return true;
	return input.xRecalledIds.some((id, index) => id !== input.pRecalledIds[index]);
}

/**
 * Which request each refresh between *p* and *x* replays: the entries after the last message entry
 * replay *x*, and the rest replay *p*. With no message entry in the stretch, each replays *x*.
 */
export function attributeRefreshes(between: readonly PathEntry[]): {
	replaysP: readonly CacheWarmEntry[];
	replaysX: readonly CacheWarmEntry[];
} {
	const lastMessage = between.findLastIndex(isMessageEntry);
	const replaysP: CacheWarmEntry[] = [];
	const replaysX: CacheWarmEntry[] = [];
	for (const [index, entry] of between.entries()) {
		if (entry.kind !== "cacheWarm") continue;
		if (lastMessage === -1 || index > lastMessage) replaysX.push(entry);
		else replaysP.push(entry);
	}
	return { replaysP, replaysX };
}

/** The anchor *a(x)*: the latest assistant message entry between *p* and *x* that no null edit omitted. */
function anchorOf(between: readonly PathEntry[]): PathEntry | undefined {
	return between.findLast((entry) => entry.kind === "assistant" && !entry.omitted);
}

/** The trigger and the phase: the first user or custom message after the anchor, else the last message. */
function triggerOf(between: readonly PathEntry[], anchor: PathEntry | undefined): PathEntry | undefined {
	const start = anchor === undefined ? 0 : between.indexOf(anchor) + 1;
	const after = between.slice(start);
	const opens = after.find((entry) => entry.kind === "user" || entry.kind === "customMessage");
	if (opens !== undefined) return opens;
	return after.findLast(isMessageEntry);
}

/** The phase's maximum age, which is the idle constant or the streaming one. */
function phaseMaxAge(phase: WarmingPhase, warming: WarmingAnswers): number {
	return phase === "idle" ? warming.maxIdleAgeMs : warming.maxAgeMs;
}

/** Whether the mode allows the phase: idle needs idle, and streaming needs streaming or idle. */
function modeAllows(mode: CacheWarmingMode, phase: WarmingPhase): boolean {
	return phase === "idle" ? mode === "idle" : mode === "streaming" || mode === "idle";
}

/**
 * Whether *x*'s projection re-creates a message on every request: a compaction summary anywhere on the
 * path, a branch summary, or a custom message no null edit omitted. It tests the whole context, because
 * a compaction before *p* puts its summary in every later projection.
 */
function contextIsRecreated(context: readonly PathEntry[]): boolean {
	return context.some(
		(entry) =>
			entry.kind === "compaction" ||
			entry.kind === "branchSummary" ||
			(entry.kind === "customMessage" && !entry.omitted),
	);
}

/**
 * The phase *x*'s warming runs in: idle when a user or custom message opens the run after *a(x)*,
 * streaming when nothing does. The port's decision is asked at this phase, so its one home is here.
 */
export function warmingPhase(between: readonly PathEntry[]): WarmingPhase {
	const trigger = triggerOf(between, anchorOf(between));
	return trigger !== undefined && (trigger.kind === "user" || trigger.kind === "customMessage") ? "idle" : "streaming";
}

/** Whether a usage reported cache activity, which is what the survival window's guard reads. */
function reportedActivity(usage: Usage): boolean {
	return usage.cacheRead > 0 || usage.cacheWrite > 0;
}

/**
 * Whether *x*'s route has ever reported cache activity: *x* itself, or an earlier valid response of the
 * same provider and model in its context. A response a null edit omitted still counts, because omission
 * changes what later requests carry, not what the provider reported.
 */
function routeReportedCache(x: LivenessInput["x"], context: readonly PathEntry[]): boolean {
	if (reportedActivity(x.usage)) return true;
	return context.some(
		(entry) =>
			entry.kind === "assistant" &&
			entry.provider === x.provider &&
			entry.model === x.model &&
			isValidResponse({ stopReason: entry.stopReason, usage: entry.usage }) &&
			reportedActivity(entry.usage),
	);
}

/**
 * Whether the only change between *p* and *x* that reaches *p*'s own prompt is the recall block at its
 * tail: either *p* recalled nothing and a user message opened the round, so *x*'s block rides a message
 * *p* never sent, or the latest message entry before *p*'s own entry is a user message, so *p*'s prompt
 * ended with the message recall attached its block to. An entry a null edit omitted is out of *p*'s
 * prompt and is skipped, and a non-message entry never entered it. With no message entry before *p*,
 * nothing shows what *p*'s prompt ended with, so the charge stands.
 */
function recallEditAtTail(
	context: readonly PathEntry[],
	previous: PreviousRequest | undefined,
	userMessageBetween: boolean,
): boolean {
	if (previous === undefined) return false;
	if (previous.recalledIds.length === 0 && userMessageBetween) return true;
	// *p*'s own entry is found by its id alone: a later omission changes what *x* carries, not what *p* sent.
	const index = context.findIndex((entry) => entry.id === previous.entryId);
	if (index === -1) return false;
	return context.slice(0, index).findLast(isMessageEntry)?.kind === "user";
}

/**
 * Design §4.4a's one rule: the six warmer conditions, *k*, the lifetime, the rescue, and the two
 * livenesses, with the survival window standing in for the requested tier's inside a shaping boundary.
 */
export function liveness(input: LivenessInput): Liveness {
	const anchor = anchorOf(input.between);
	const trigger = triggerOf(input.between, anchor);
	const opensRun = trigger !== undefined && (trigger.kind === "user" || trigger.kind === "customMessage");
	const phase = warmingPhase(input.between);
	const triggerGapMs =
		trigger !== undefined && "timestampMs" in trigger && input.previous !== undefined
			? trigger.timestampMs - input.previous.timestampMs
			: 0;
	const responseGapMs = input.previous === undefined ? Number.NaN : input.x.timestampMs - input.previous.timestampMs;
	const readAliveNow = readAlive(input.x.usage, input.sigma);
	const reportedCacheNow = routeReportedCache(input.x, input.context);
	const survivalWindowMs = input.longestDeclaredTierMs ?? SURVIVAL_WINDOW_FALLBACK_MS;
	// A clock-skewed negative gap and an unparseable timestamp both close the window rather than open it.
	const withinWindow =
		input.previous !== undefined &&
		reportedCacheNow &&
		Number.isFinite(responseGapMs) &&
		responseGapMs >= 0 &&
		responseGapMs <= survivalWindowMs;

	const warmerRan =
		opensRun &&
		input.carriedAny &&
		!contextIsRecreated(input.context) &&
		modeAllows(input.warming.mode, phase) &&
		input.warming.ttlMs !== undefined &&
		input.warming.delayMs !== undefined &&
		input.warming.replayable &&
		anchor === undefined &&
		input.warming.decision.action === "warm";

	const k =
		input.warming.delayMs === undefined
			? 0
			: Math.floor(Math.min(triggerGapMs, phaseMaxAge(phase, input.warming)) / input.warming.delayMs);

	const rescue =
		warmerRan &&
		input.warming.ttlMs !== undefined &&
		input.warming.delayMs !== undefined &&
		triggerGapMs <= k * input.warming.delayMs + input.warming.ttlMs;

	const compactionBetween = input.between.some((entry) => entry.kind === "compaction");
	const previous = input.previous;
	const sameModel =
		previous !== undefined && previous.provider === input.x.provider && previous.model === input.x.model;
	// A read of nothing proves the taiknr-less request missed only when a change behind *p*'s own block
	// could explain it: a stub committed since *p*, or an edit that reached behind the block's message.
	const tailZeroRead =
		input.x.usage.cacheRead === 0 &&
		!input.committedSince &&
		recallEditAtTail(input.context, previous, input.userMessageBetween);
	const cfAlive =
		previous === undefined || compactionBetween || !sameModel
			? readAliveNow
			: readAliveNow || rescue || (input.shaping && withinWindow && !tailZeroRead);

	return {
		readAlive: readAliveNow,
		cfAlive,
		warmerRan,
		k,
		triggerGapMs,
		responseGapMs,
		withinWindow,
		reportedCache: reportedCacheNow,
		rescue,
		phase,
	};
}
