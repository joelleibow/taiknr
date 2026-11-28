import type { PriceFn } from "./money-terms.js";
import { isMessageEntry, type PathEntry } from "./path-entry.js";
import type { PreviousRequest } from "./request-facts.js";
import { isValidResponse, prompt, type Usage } from "./usage.js";

/**
 * The measurement gate's predicates, its size formula and its separate write predicate, as design §4.7
 * and `tokens-held-back` state them, over two responses' plain usage numbers and the path between them.
 */

/** The answering response's facts the gate reads. */
export interface GateResponse {
	usage: Usage;
	provider: string;
	model: string;
	stopReason: string;
	recalledIds: readonly string[];
}

/** The gate's three members: the asking response, the answering response and the path between them. */
export interface GateInput {
	r1: PreviousRequest | undefined;
	r2: GateResponse;
	between: readonly PathEntry[];
}

/** Whether an entry is a persisted tool result: a tool result no null edit omitted. */
function isPersistedToolResult(entry: PathEntry): entry is Extract<PathEntry, { kind: "toolResult" }> {
	return entry.kind === "toolResult" && !entry.omitted;
}

/** Whether an entry enters context, so the prompt grew by more than the tool result's text. */
function entersContext(entry: PathEntry): boolean {
	if (isMessageEntry(entry)) return true;
	return entry.kind === "compaction" || entry.kind === "branchSummary" || entry.kind === "modelChange";
}

/**
 * The single persisted tool result between the requests, or undefined when the stretch holds another
 * context-entering entry or no single unomitted result.
 */
function loneToolResult(between: readonly PathEntry[]): Extract<PathEntry, { kind: "toolResult" }> | undefined {
	const results = between.filter(isPersistedToolResult);
	if (results.length !== 1) return undefined;
	const result = results[0];
	if (between.some((entry) => entry !== result && entersContext(entry))) return undefined;
	return result;
}

/** The two requests' ordered recalled ids are the same block. */
function sameRecallBlock(r1: PreviousRequest, r2: GateResponse): boolean {
	if (r1.recalledIds.length !== r2.recalledIds.length) return false;
	return r1.recalledIds.every((id, index) => id === r2.recalledIds[index]);
}

/** The size prompt growth leaves after the asking response's own output is taken out. */
export function measuredSize(input: GateInput): number {
	if (input.r1 === undefined) return 0;
	return prompt(input.r2.usage) - prompt(input.r1.usage) - input.r1.usage.output;
}

/** Every predicate the gate states, including the positive size. */
export function gatePasses(input: GateInput): boolean {
	const { r1, r2 } = input;
	if (r1 === undefined) return false;
	if (!r1.valid) return false;
	if (r1.usage.reasoning !== undefined && r1.usage.reasoning !== 0) return false;
	if (!isValidResponse({ stopReason: r2.stopReason, usage: r2.usage })) return false;
	if (r1.provider !== r2.provider || r1.model !== r2.model) return false;
	if (!sameRecallBlock(r1, r2)) return false;
	const result = loneToolResult(input.between);
	if (result === undefined || result.hasNonTextBlock) return false;
	return measuredSize(input) > 0;
}

/**
 * The measured cache-write cost, when the read continues the asking response's read and write and the
 * write covers the whole size. The one-hour write comes out in the size's proportion of the write.
 */
export function measuredWrite(input: GateInput & { price: PriceFn; scale: number }): number | undefined {
	if (!gatePasses(input)) return undefined;
	const { r1, r2 } = input;
	if (r1 === undefined) return undefined;
	const size = measuredSize(input);
	if (r2.usage.cacheRead !== r1.usage.cacheRead + r1.usage.cacheWrite) return undefined;
	if (r2.usage.cacheWrite < size) return undefined;
	const remainder = r2.usage.cacheWrite - size;
	const oneHour = r2.usage.cacheWrite1h;
	const without: Usage = {
		...r2.usage,
		cacheWrite: remainder,
		...(oneHour === undefined ? {} : { cacheWrite1h: oneHour * (remainder / r2.usage.cacheWrite) }),
	};
	return (input.price(r2.usage) - input.price(without)) * input.scale;
}
