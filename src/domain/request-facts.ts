import type { ThinkingLevel } from "./thinking-level.js";
import type { Usage } from "./usage.js";

/**
 * The request types' one home: the facts a response, a scoring call and a previous request hand
 * across the boundary. `ports.ts` imports them from here, and this module imports no port and no host
 * type.
 */

/** Where a request's recall block landed: cached, uncached, or nowhere a placement recorded. */
export type RecallBlockState = "cached" | "uncached" | null;

/** A scorer or summarizer call whose usage reported nothing, with the size of what it was sent. */
export interface UnreportedCall {
	sentSize: number;
	provider: string;
	model: string;
	kind: "classifier" | "chat";
}

/** One scoring request's structured end: its spend, its unreported calls and its zero-cost calls. */
export interface ScoringEnd {
	costDollars: number;
	unreportedCalls: UnreportedCall[];
	unpricedCalls: number;
}

/** The facts one request reports about itself: the ids it recalled, its size estimate and its level. */
export interface RequestFacts {
	recalledIds: string[];
	estimatedTokens: number | undefined;
	thinkingLevel: ThinkingLevel;
}

/** The response the previous request answered, as the state keeps it. No cost field: nothing reads one. */
interface PreviousRequestFields {
	entryId: string;
	provider: string;
	model: string;
	timestampMs: number;
	usage: Usage;
	valid: boolean;
	heldBack: number;
	blockState: RecallBlockState;
	recalledIds: readonly string[];
	sigma: number | undefined;
}

/**
 * The previous request, by how this process came to know it: one it applied itself, which ran at a
 * thinking level pi's warmer may replay at, or one a restore rebuilt from the path and taiknr's entry,
 * which records no level at all rather than a guessed one.
 */
export type PreviousRequest =
	| ({ origin: "observed"; thinkingLevel: ThinkingLevel } & PreviousRequestFields)
	| ({ origin: "rebuilt" } & PreviousRequestFields);
