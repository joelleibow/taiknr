import type { ArchivedItem } from "./archived-output.js";
import {
	addDeltas,
	addSummaryFacts,
	type FileTotals,
	foldTotals,
	type Mark,
	type RoundDeltas,
	type RoundRecord,
	type SummaryCallFacts,
} from "./conversation-record.js";
import type { PreviousRequest, RequestFacts, ScoringEnd } from "./request-facts.js";
import type { ThinkingLevel } from "./thinking-level.js";

/**
 * The one state per session and its pure transitions, as design §3.1, §3.10(b) and §3.10(c) state them.
 * Every transition returns a new state and mutates nothing; a fact arrives already validated, because a
 * fact's refusal has its one home in the intake use case it enters through. This module names no host type.
 */

/** The deltas a round's response adds to its accrual: the three money terms and its held back. */
export interface ResponseApplication {
	heldBack: number;
	terms: { x: number; y: number; z: number };
	recalledIds: readonly string[];
	miss: number | undefined;
}

/** The two facts a call's accounting reports: a scoring request's end, or a request's own facts. */
export type CallAccountingFact = { kind: "end"; end: ScoringEnd } | { kind: "request"; facts: RequestFacts };

/** The item a measurement replaces: its measured size and, when the write was recorded, its cost. */
export interface ItemMeasurement {
	id: string;
	outputSize: number;
	cacheWriteCost: number | undefined;
}

/** The parts a restore hands the state, one variant per event, each naming its own event. */
export type RestoredParts =
	| {
			kind: "start";
			marks: ReadonlyMap<string, Mark>;
			heldIds: ReadonlySet<string>;
			sigma: ReadonlyMap<string, number>;
			path: RoundRecord["path"] | undefined;
			openingKey: string | undefined;
			fileTotals: FileTotals;
			previousRequest: PreviousRequest | undefined;
	  }
	| {
			kind: "tree";
			marks: ReadonlyMap<string, Mark>;
			heldIds: ReadonlySet<string>;
			pruned: ReadonlySet<string>;
			sigma: ReadonlyMap<string, number>;
			path: RoundRecord["path"] | undefined;
			openingKey: string | undefined;
			previousRequest: PreviousRequest | undefined;
	  }
	| {
			kind: "resume";
			continued: boolean;
			marks: ReadonlyMap<string, Mark>;
			heldIds: ReadonlySet<string>;
			pruned: ReadonlySet<string>;
			sigma: ReadonlyMap<string, number>;
			path: RoundRecord["path"] | undefined;
			openingKey: string | undefined;
			previousRequest: PreviousRequest | undefined;
	  }
	| {
			kind: "compact";
			marks: ReadonlyMap<string, Mark>;
			heldIds: ReadonlySet<string>;
			pruned: ReadonlySet<string>;
	  };

/** The one state per session, its fields grouped as §3.1 lists them. */
export interface ConversationState {
	turnOrdinal: number;
	openingKey: string | undefined;
	recalledTurns: Readonly<Record<string, number>>;
	fileTotals: FileTotals;
	round: RoundDeltas;
	requestRecalledIds: readonly string[];
	requestThinkingLevel: ThinkingLevel;
	roundRecalledIds: readonly string[];
	pendingItems: ArchivedItem[];
	previousRequest: PreviousRequest | undefined;
	estimatedTokens: number | undefined;
	estimateMiss: number | undefined;
	sigma: ReadonlyMap<string, number>;
	marks: ReadonlyMap<string, Mark>;
}

/** The state a session starts with: no turn, no key, no item and no previous request. */
export function emptyState(): ConversationState {
	return {
		turnOrdinal: 0,
		openingKey: undefined,
		recalledTurns: {},
		fileTotals: foldTotals([], []),
		round: {
			heldBack: 0,
			stubSavingDollars: 0,
			rewriteDollars: 0,
			recallDollars: 0,
			spendDollars: 0,
			cancelledSummaries: 0,
			unreportedCalls: [],
			unpricedCalls: 0,
		},
		requestRecalledIds: [],
		requestThinkingLevel: "off",
		roundRecalledIds: [],
		pendingItems: [],
		previousRequest: undefined,
		estimatedTokens: undefined,
		estimateMiss: undefined,
		sigma: new Map(),
		marks: new Map(),
	};
}

/** The tally's entries whose item the store still holds. */
function heldTally(tally: Readonly<Record<string, number>>, heldIds: ReadonlySet<string>): Record<string, number> {
	return Object.fromEntries(Object.entries(tally).filter(([id]) => heldIds.has(id)));
}

/** The pending items a compaction's derivation left standing, in the order they were staged. */
function keptPending(items: ArchivedItem[], pruned: ReadonlySet<string>): ArchivedItem[] {
	return items.filter((item) => !pruned.has(item.id));
}

export function resetTransientRequest(state: ConversationState): ConversationState {
	return {
		...state,
		requestRecalledIds: [],
		requestThinkingLevel: emptyState().requestThinkingLevel,
		estimatedTokens: undefined,
		estimateMiss: undefined,
	};
}

/** A round's opening key opens a round when it differs from the key already held. */
export function openRound(state: ConversationState, openingKey: string): ConversationState {
	if (state.openingKey === openingKey) return state;
	return { ...state, openingKey, roundRecalledIds: [] };
}

/** Steps (d) and (e): the terms, the held back, the ordinal, the tally and the miss. */
export function applyResponse(state: ConversationState, application: ResponseApplication): ConversationState {
	const recalledTurns = { ...state.recalledTurns };
	for (const id of new Set(application.recalledIds)) {
		recalledTurns[id] = (recalledTurns[id] ?? 0) + 1;
	}
	return {
		...state,
		turnOrdinal: state.turnOrdinal + 1,
		recalledTurns,
		round: {
			...state.round,
			heldBack: state.round.heldBack + application.heldBack,
			stubSavingDollars: state.round.stubSavingDollars + application.terms.x,
			rewriteDollars: state.round.rewriteDollars + application.terms.y,
			recallDollars: state.round.recallDollars + application.terms.z,
		},
		estimateMiss: application.miss,
	};
}

/** A call's accounting: a scoring request's end, or a request's own three facts. */
export function applyCallAccounting(state: ConversationState, fact: CallAccountingFact): ConversationState {
	if (fact.kind === "end") {
		return {
			...state,
			round: {
				...state.round,
				spendDollars: state.round.spendDollars + fact.end.costDollars,
				unreportedCalls: [...state.round.unreportedCalls, ...fact.end.unreportedCalls],
				unpricedCalls: state.round.unpricedCalls + fact.end.unpricedCalls,
			},
		};
	}
	const recalled = new Set(state.roundRecalledIds);
	for (const id of fact.facts.recalledIds) recalled.add(id);
	return {
		...state,
		requestRecalledIds: fact.facts.recalledIds,
		requestThinkingLevel: fact.facts.thinkingLevel,
		roundRecalledIds: [...recalled],
		estimatedTokens: fact.facts.estimatedTokens,
	};
}

/** A measurement's two values, on the pending item that carries the id. */
export function replaceItemSize(state: ConversationState, measurement: ItemMeasurement): ConversationState {
	const pendingItems = state.pendingItems.map((item) =>
		item.id === measurement.id
			? { ...item, outputSize: measurement.outputSize, measured: true, cacheWriteCost: measurement.cacheWriteCost }
			: item,
	);
	return { ...state, pendingItems };
}

/** A model's σ for the current epoch. */
export function addSigma(state: ConversationState, key: string, sigma: number): ConversationState {
	return { ...state, sigma: new Map(state.sigma).set(key, sigma) };
}

/** Step (g)'s one write: the X a refresh's replay earns. */
export function addStubSaving(state: ConversationState, dollars: number): ConversationState {
	return { ...state, round: { ...state.round, stubSavingDollars: state.round.stubSavingDollars + dollars } };
}

/** Step (h): the previous-request group, replaced last. */
export function replacePreviousRequest(state: ConversationState, previous: PreviousRequest): ConversationState {
	return { ...state, previousRequest: previous };
}

/** A settlement's items, appended to the pending ones. */
export function stagePending(state: ConversationState, items: readonly ArchivedItem[]): ConversationState {
	return { ...state, pendingItems: [...state.pendingItems, ...items] };
}

/** The ids a settlement settles, removed from the pending ones. */
export function removePending(state: ConversationState, ids: ReadonlySet<string>): ConversationState {
	return { ...state, pendingItems: state.pendingItems.filter((item) => !ids.has(item.id)) };
}

/** The record the state would write. */
export function recordOf(state: ConversationState): RoundRecord {
	return { deltas: state.round, path: { turnOrdinal: state.turnOrdinal, recalledTurns: state.recalledTurns } };
}

/** A written record's deltas added to the file totals, with the accrual reset. */
export function settled(state: ConversationState, deltas: RoundDeltas): ConversationState {
	return {
		...state,
		fileTotals: addDeltas(state.fileTotals, deltas),
		round: emptyState().round,
	};
}

/** A summary call's facts added to the file totals. */
export function summaryStored(state: ConversationState, facts: SummaryCallFacts): ConversationState {
	return { ...state, fileTotals: addSummaryFacts(state.fileTotals, facts) };
}

/** A summary call's facts added to the accrual, and its cancellation counted when it was cancelled. */
export function summaryToAccrual(
	state: ConversationState,
	facts: SummaryCallFacts | undefined,
	cancelled: boolean,
): ConversationState {
	const round = facts === undefined ? state.round : addSummaryFacts(state.round, facts);
	if (!cancelled) return { ...state, round };
	return { ...state, round: { ...round, cancelledSummaries: round.cancelledSummaries + 1 } };
}

/** §3.6's per-event rule: what a restore replaces and what it leaves standing. */
export function restored(state: ConversationState, parts: RestoredParts): ConversationState {
	if (parts.kind === "start") {
		return {
			...emptyState(),
			marks: parts.marks,
			sigma: parts.sigma,
			openingKey: parts.openingKey,
			fileTotals: parts.fileTotals,
			turnOrdinal: parts.path?.turnOrdinal ?? 0,
			recalledTurns: heldTally(parts.path?.recalledTurns ?? {}, parts.heldIds),
			previousRequest: parts.previousRequest,
		};
	}
	if (parts.kind === "resume") {
		return {
			...resetTransientRequest(state),
			marks: parts.marks,
			pendingItems: keptPending(state.pendingItems, parts.pruned),
			sigma: parts.sigma,
			openingKey: parts.openingKey,
			turnOrdinal: parts.continued ? state.turnOrdinal : (parts.path?.turnOrdinal ?? 0),
			recalledTurns: heldTally(
				parts.continued ? state.recalledTurns : (parts.path?.recalledTurns ?? {}),
				parts.heldIds,
			),
			roundRecalledIds:
				parts.continued && parts.openingKey !== undefined && parts.openingKey === state.openingKey
					? state.roundRecalledIds
					: [],
			previousRequest: parts.previousRequest,
		};
	}
	if (parts.kind === "tree") {
		return {
			...state,
			marks: parts.marks,
			pendingItems: keptPending(state.pendingItems, parts.pruned),
			sigma: parts.sigma,
			openingKey: parts.openingKey,
			turnOrdinal: parts.path?.turnOrdinal ?? 0,
			recalledTurns: heldTally(parts.path?.recalledTurns ?? {}, parts.heldIds),
			previousRequest: parts.previousRequest,
		};
	}
	return {
		...state,
		marks: parts.marks,
		pendingItems: keptPending(state.pendingItems, parts.pruned),
		recalledTurns: heldTally(state.recalledTurns, parts.heldIds),
		sigma: new Map(),
	};
}
