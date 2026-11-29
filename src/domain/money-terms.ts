import type { RecallBlockState } from "./request-facts.js";
import { prompt, type Usage } from "./usage.js";

/**
 * The three money terms and the net, as design §4.3–§4.5 state them, over plain usage numbers and a
 * price function the caller binds to a model. Nothing here reads a host type or a store.
 */

/** A model's base catalog rates per million tokens: the four `cat_S` reads. */
export interface Rates {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

/** The category a count is billed in. */
export type UsageCategory = "input" | "cacheRead" | "cacheWrite";

/** pi's own price for a usage at a bound model; a copy is priced, so the argument is never mutated. */
export type PriceFn = (usage: Usage) => number;

/** The category a withheld token would have billed in: the read rate when the cache was alive. */
export function catS(cfAlive: boolean, rates: Rates): UsageCategory {
	if (cfAlive) return "cacheRead";
	if (rates.cacheWrite > 0) return "cacheWrite";
	return "input";
}

/** The category a recall block bills in, from where it landed and what the last priced request carried. */
export function catR(input: {
	block: RecallBlockState;
	previousBlock: RecallBlockState | undefined;
	xRecalledIds: readonly string[];
	pRecalledIds: readonly string[];
	userMessageBetween: boolean;
	readAlive: boolean;
}): UsageCategory {
	if (input.block === "uncached") return "input";
	// A null block state was not located in a recorded placement, and design §4.5 takes it as cached.
	const previousCached = input.previousBlock === "cached" || input.previousBlock === null;
	const sameBlock =
		previousCached &&
		!input.userMessageBetween &&
		input.xRecalledIds.length === input.pRecalledIds.length &&
		input.xRecalledIds.every((id, index) => id === input.pRecalledIds[index]);
	if (sameBlock && input.readAlive) return "cacheRead";
	return "cacheWrite";
}

/** The scale a billed cost is divided by: the reported cost over the price, or 1 when the price is 0. */
export function scaleOf(usage: Usage, price: PriceFn): number {
	const priced = price(usage);
	return priced > 0 ? usage.costTotal / priced : 1;
}

/** X: the withheld tokens priced in their category, less the usage's own price, at the billed scale. */
export function xTerm(input: {
	usage: Usage;
	heldBack: number;
	category: UsageCategory;
	price: PriceFn;
	scale: number;
}): number {
	const withheld = { ...input.usage, [input.category]: input.usage[input.category] + input.heldBack };
	return (input.price(withheld) - input.price(input.usage)) * input.scale;
}

/** Y: the refreshes the stubs spared, less the rewrite the shaped prompt caused. */
export function yTerm(input: {
	previousPrompt: number;
	previousHeldBack: number;
	usage: Usage;
	heldBack: number;
	cfAlive: boolean;
	readAlive: boolean;
	shaping: boolean;
	warmerRan: boolean;
	k: number;
	warmCost: number;
	writeCategory: UsageCategory;
	price: PriceFn;
	scale: number;
}): { credit: number; charge: number; y: number } {
	const rewriteTokens = Math.max(
		0,
		input.previousPrompt + input.previousHeldBack - (input.usage.cacheRead + input.heldBack),
	);
	const credit = input.warmerRan ? input.k * input.warmCost : 0;
	const moved = Math.min(rewriteTokens, input.usage[input.writeCategory]);
	const movedUsage: Usage = {
		...input.usage,
		cacheRead: input.usage.cacheRead + moved,
		[input.writeCategory]: input.usage[input.writeCategory] - moved,
	};
	if (input.writeCategory === "cacheWrite" && input.usage.cacheWrite > 0 && input.usage.cacheWrite1h !== undefined) {
		movedUsage.cacheWrite1h = input.usage.cacheWrite1h - moved * (input.usage.cacheWrite1h / input.usage.cacheWrite);
	}
	const charge =
		input.cfAlive && (input.shaping || !input.readAlive)
			? (input.price(input.usage) - input.price(movedUsage)) * input.scale
			: 0;
	return { credit, charge, y: credit - charge };
}

/** Z: the recalled output priced in the block's category, less its own price, less a stored write. */
export function zTerm(input: {
	usage: Usage;
	recalled: readonly { outputSize: number; cacheWriteCost?: number }[];
	category: UsageCategory;
	price: PriceFn;
	scale: number;
}): number {
	const written =
		input.category === "cacheWrite" ? input.recalled.filter((item) => item.cacheWriteCost !== undefined) : [];
	const total = input.recalled.reduce((sum, item) => sum + item.outputSize, 0);
	const measured = written.reduce((sum, item) => sum + item.outputSize, 0);
	const stored = written.reduce((sum, item) => sum + (item.cacheWriteCost ?? 0), 0);
	const without = { ...input.usage, [input.category]: input.usage[input.category] - (total - measured) };
	return (input.price(without) - input.price(input.usage)) * input.scale - stored;
}

/** The saving: the three terms' sum, each already signed. */
export function netOf(input: { x: number; y: number; z: number }): number {
	return input.x + input.y + input.z;
}

/** The prompt sum the term reads, re-exported so a caller need not import `usage.ts` beside this module. */
export { prompt };
