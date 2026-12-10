import type { PreviousRequest, RecallBlockState, UnreportedCall } from "./request-facts.js";

/**
 * The three custom types' shapes, their keys, their validity rules and the two addition rules, as design
 * §3.3 and §3.10(c) state them. `Mark` lives here too, because `archived-output.ts` and the record's own
 * types share one home. This module names no host type.
 */

/** One archived item's compaction mark: the turn it took effect and how many turns it was recalled over. */
export interface Mark {
	turn: number;
	recalledTurns: number;
}

/** What one settled run adds to the conversation's totals, and what the accrual carries. */
export type RoundDeltas = {
	heldBack: number;
	stubSavingDollars: number;
	rewriteDollars: number;
	recallDollars: number;
	spendDollars: number;
	cancelledSummaries: number;
	unreportedCalls: readonly UnreportedCall[];
	unpricedCalls: number;
};

/** The file's totals: the deltas less the cancelled-summary count, which no total carries. */
export type FileTotals = Omit<RoundDeltas, "cancelledSummaries">;

/** The deltas and the path state a round record carries. */
export type RoundRecord = {
	deltas: RoundDeltas;
	path: { turnOrdinal: number; recalledTurns: Readonly<Record<string, number>> };
};

/** What a summary call cost: a reported dollar figure, an unreported call, or tokens at no cost. */
export type SummaryCallFacts =
	| { spendDollars: number }
	| { unreportedCall: UnreportedCall & { kind: "chat" } }
	| { unpriced: true };

/** A summary entry: the assistant entry it is keyed to, its text and exactly one accounting shape. */
export type SummaryEntry = { assistantEntryId: string; text: string } & SummaryCallFacts;

/**
 * The previous request's facts that the path cannot re-derive, keyed to its assistant entry. No version
 * field (ADR 0013), and nothing a restore reads from the path instead: no usage, provider, model,
 * timestamp, threshold or thinking level.
 */
export interface PreviousRequestEntry {
	assistantEntryId: string;
	recalledIds: readonly string[];
	blockState: RecallBlockState;
	heldBack: number;
}

/** The round record's custom type, its one home. */
export const TAIKNR_ROUND_RECORD_TYPE = "taiknr-round-record";

/** The summary entry's custom type, its one home. */
export const TAIKNR_SUMMARY_ENTRY_TYPE = "taiknr-summary-entry";

/** The previous-request entry's custom type, its one home for the write and the read alike. */
export const TAIKNR_PREVIOUS_REQUEST_TYPE = "taiknr-previous-request";

/** The totals a file with no valid entry holds. */
const EMPTY_TOTALS: FileTotals = {
	heldBack: 0,
	stubSavingDollars: 0,
	rewriteDollars: 0,
	recallDollars: 0,
	spendDollars: 0,
	unreportedCalls: [],
	unpricedCalls: 0,
};

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isNonNegativeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An unreported call's one validity rule: a positive size, a named provider and model, a known kind. */
function isValidUnreportedCall(value: unknown): value is UnreportedCall {
	if (!isPlainObject(value)) return false;
	if (!isFiniteNumber(value.sentSize) || value.sentSize <= 0) return false;
	if (!isNonEmptyString(value.provider) || !isNonEmptyString(value.model)) return false;
	return value.kind === "classifier" || value.kind === "chat";
}

/** The round record's one validity rule: finite dollars, non-negative counts and a positive tally. */
export function isValidRoundRecord(value: unknown): value is RoundRecord {
	if (!isPlainObject(value)) return false;
	const { deltas, path } = value;
	if (!isPlainObject(deltas) || !isPlainObject(path)) return false;
	const dollars = ["heldBack", "stubSavingDollars", "rewriteDollars", "recallDollars", "spendDollars"];
	if (!dollars.every((name) => isFiniteNumber(deltas[name]))) return false;
	const counts = ["cancelledSummaries", "unpricedCalls"];
	if (!counts.every((name) => isNonNegativeInteger(deltas[name]))) return false;
	if (!Array.isArray(deltas.unreportedCalls) || !deltas.unreportedCalls.every(isValidUnreportedCall)) return false;
	if (!isNonNegativeInteger(path.turnOrdinal)) return false;
	if (!isPlainObject(path.recalledTurns)) return false;
	return Object.entries(path.recalledTurns).every(([id, count]) => isNonEmptyString(id) && isPositiveInteger(count));
}

/** The summary entry's one validity rule: a key and text, and exactly one accounting shape. */
export function isValidSummaryEntry(value: unknown): value is SummaryEntry {
	if (!isPlainObject(value)) return false;
	if (!isNonEmptyString(value.assistantEntryId) || !isNonEmptyString(value.text)) return false;
	const present = ["spendDollars", "unreportedCall", "unpriced"].filter((name) => name in value);
	if (present.length !== 1) return false;
	if (present[0] === "spendDollars") return isFiniteNumber(value.spendDollars) && value.spendDollars >= 0;
	if (present[0] === "unpriced") return value.unpriced === true;
	return isValidUnreportedCall(value.unreportedCall) && value.unreportedCall.kind === "chat";
}

/** The predecessor entry's one validity rule: a key, ordered ids, a placed block and a signed count. */
export function isValidPreviousRequestEntry(value: unknown): value is PreviousRequestEntry {
	if (!isPlainObject(value)) return false;
	if (!isNonEmptyString(value.assistantEntryId)) return false;
	if (!Array.isArray(value.recalledIds) || !value.recalledIds.every(isNonEmptyString)) return false;
	const placed = value.blockState === "cached" || value.blockState === "uncached" || value.blockState === null;
	return placed && isFiniteNumber(value.heldBack);
}

/** The entry a previous request writes, or nothing when the state holds no previous request. */
export function previousRequestEntryOf(previous: PreviousRequest | undefined): PreviousRequestEntry | undefined {
	if (previous === undefined) return undefined;
	return {
		assistantEntryId: previous.entryId,
		recalledIds: previous.recalledIds,
		blockState: previous.blockState,
		heldBack: previous.heldBack,
	};
}

/** A summary entry's facts, read as the one accounting shape it carries. */
function factsOf(entry: SummaryEntry): SummaryCallFacts {
	if ("spendDollars" in entry) return { spendDollars: entry.spendDollars };
	if ("unreportedCall" in entry) return { unreportedCall: entry.unreportedCall };
	return { unpriced: true };
}

/** The totals a record's deltas add to: numbers summed, calls joined, the cancelled count left out. */
export function addDeltas(totals: FileTotals, deltas: RoundDeltas): FileTotals {
	return {
		heldBack: totals.heldBack + deltas.heldBack,
		stubSavingDollars: totals.stubSavingDollars + deltas.stubSavingDollars,
		rewriteDollars: totals.rewriteDollars + deltas.rewriteDollars,
		recallDollars: totals.recallDollars + deltas.recallDollars,
		spendDollars: totals.spendDollars + deltas.spendDollars,
		unreportedCalls: [...totals.unreportedCalls, ...deltas.unreportedCalls],
		unpricedCalls: totals.unpricedCalls + deltas.unpricedCalls,
	};
}

/** The totals a summary call's facts add to, keeping every other field the totals carry. */
export function addSummaryFacts<T extends FileTotals>(totals: T, facts: SummaryCallFacts): T {
	if ("spendDollars" in facts) {
		return { ...totals, spendDollars: totals.spendDollars + facts.spendDollars };
	}
	if ("unreportedCall" in facts) {
		return { ...totals, unreportedCalls: [...totals.unreportedCalls, facts.unreportedCall] };
	}
	return { ...totals, unpricedCalls: totals.unpricedCalls + 1 };
}

/** The file's totals: every valid record's deltas, then every valid summary's facts, in read order. */
export function foldTotals(records: readonly RoundRecord[], entries: readonly SummaryEntry[]): FileTotals {
	let totals: FileTotals = { ...EMPTY_TOTALS };
	for (const record of records) {
		if (isValidRoundRecord(record)) totals = addDeltas(totals, record.deltas);
	}
	for (const entry of entries) {
		if (isValidSummaryEntry(entry)) totals = addSummaryFacts(totals, factsOf(entry));
	}
	return totals;
}
