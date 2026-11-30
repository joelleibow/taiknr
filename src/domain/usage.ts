/**
 * One model response's usage as pi reports it, and the rules that read it: the prompt sum, whether a
 * response is valid, whether it carries usage at all, and how a call's result sorts.
 */

/** One response's counts as pi reports them, plus the cost pi persisted for the call. */
export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite1h?: number;
	reasoning?: number;
	costTotal: number;
}

/** The four counts every response carries, the ones `/session`'s token total adds. */
const ALWAYS_COUNTS = ["input", "output", "cacheRead", "cacheWrite"] as const;

/** A response's prompt-side tokens: everything the request sent, cached or not. */
export function prompt(usage: Usage): number {
	return usage.input + usage.cacheRead + usage.cacheWrite;
}

function isCount(value: number): boolean {
	return Number.isFinite(value) && value >= 0;
}

/** Every count this module names: the four always, and the two optional ones only when present. */
function countsAreValid(usage: Usage): boolean {
	const always = ALWAYS_COUNTS.every((name) => isCount(usage[name]));
	const optional = [usage.cacheWrite1h, usage.reasoning].every((value) => value === undefined || isCount(value));
	return always && optional;
}

/** A response pi counts: neither aborted nor errored, every named count well-formed, a prompt above 0. */
export function isValidResponse(response: { stopReason: string; usage: Usage }): boolean {
	if (response.stopReason === "aborted" || response.stopReason === "error") return false;
	return countsAreValid(response.usage) && prompt(response.usage) > 0;
}

/** A response carries usage when the four-count sum `/session`'s token total uses is above 0. */
export function carriesUsage(usage: Usage): boolean {
	return ALWAYS_COUNTS.reduce((sum, name) => sum + usage[name], 0) > 0;
}

/** What a call's usage says about its cost: a reported dollar figure, tokens at no cost, or nothing. */
export type CallAccounting = { kind: "reported"; costDollars: number } | { kind: "unpriced" } | { kind: "unreported" };

/**
 * Sort a call's result. Reported at its cost when the usage carries a cost; unpriced when it carries
 * tokens at no cost; unreported when there is no usage or every count and the cost are 0. A cost that
 * is not finite or is negative is reported as it stands, so the intake refuses it and this module
 * never does.
 */
export function callAccounting(usage: Usage | undefined): CallAccounting {
	if (usage === undefined) return { kind: "unreported" };
	if (usage.costTotal !== 0) return { kind: "reported", costDollars: usage.costTotal };
	if (carriesUsage(usage)) return { kind: "unpriced" };
	return { kind: "unreported" };
}
