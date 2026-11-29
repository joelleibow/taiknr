import type { ItemView } from "./archived-output.js";
import { isMessageEntry, type PathEntry } from "./path-entry.js";
import type { PreviousRequest } from "./request-facts.js";
import { isValidResponse, prompt, type Usage } from "./usage.js";

/**
 * Whether a cache was alive, from design §4.4a's one rule. It reads the path's plain entries, the
 * previous request and the warming port's answers as plain values, and it names no host type.
 */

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
	warming: WarmingAnswers;
}

/** The answer §4.4a's rule gives, and the facts §4.3 and §4.4 price from. */
export interface Liveness {
	readAlive: boolean;
	cfAlive: boolean;
	warmerRan: boolean;
	k: number;
	withinTtl: boolean;
	rescue: boolean;
	phase: WarmingPhase;
	gapMs: number;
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
 * Whether a request is a prompt-shaping boundary: an item committed since the asking response, or a
 * recall block whose ordered ids differ from the previous request's. Read before the turn ordinal's bump.
 */
export function shaping(input: {
	views: readonly ItemView[];
	turnOrdinal: number;
	xRecalledIds: readonly string[];
	pRecalledIds: readonly string[];
}): boolean {
	const committedSince = input.views.some(
		(view) => view.eligible && view.mark === undefined && view.item.stubbedAtTurn === input.turnOrdinal,
	);
	if (committedSince) return true;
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

/** Design §4.4a's one rule: the six conditions, *k*, the lifetime, the rescue and the two livenesses. */
export function liveness(input: LivenessInput): Liveness {
	const anchor = anchorOf(input.between);
	const trigger = triggerOf(input.between, anchor);
	const opensRun = trigger !== undefined && (trigger.kind === "user" || trigger.kind === "customMessage");
	const phase = warmingPhase(input.between);
	const gapMs =
		trigger !== undefined && "timestampMs" in trigger && input.previous !== undefined
			? trigger.timestampMs - input.previous.timestampMs
			: 0;
	const readAliveNow = readAlive(input.x.usage, input.sigma);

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
			: Math.floor(Math.min(gapMs, phaseMaxAge(phase, input.warming)) / input.warming.delayMs);

	const withinTtl = input.warming.ttlMs !== undefined && gapMs <= input.warming.ttlMs;
	const rescue =
		warmerRan &&
		input.warming.ttlMs !== undefined &&
		input.warming.delayMs !== undefined &&
		gapMs <= k * input.warming.delayMs + input.warming.ttlMs;

	const compactionBetween = input.between.some((entry) => entry.kind === "compaction");
	const previous = input.previous;
	const sameModel =
		previous !== undefined && previous.provider === input.x.provider && previous.model === input.x.model;
	const cfAlive =
		previous === undefined || compactionBetween || !sameModel
			? readAliveNow
			: readAliveNow || rescue || (input.shaping && withinTtl);

	return { readAlive: readAliveNow, cfAlive, warmerRan, k, withinTtl, rescue, phase, gapMs };
}
