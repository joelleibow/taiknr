import type { ArchivedItem, ArchivedToolOutput } from "../domain/archived-output.js";
import type { CacheWarmingMode, WarmingPhase } from "../domain/cache-liveness.js";
import type { ConversationState } from "../domain/conversation-state.js";
import type { Rates } from "../domain/money-terms.js";
import type { PathEntry } from "../domain/path-entry.js";
import type { RelevanceScore } from "../domain/recall.js";
import type { RequestFacts, ScoringEnd, UnreportedCall } from "../domain/request-facts.js";
import type { ThinkingLevel } from "../domain/thinking-level.js";
import type { Usage } from "../domain/usage.js";

export interface ArchiveStore {
	get(id: string): ArchivedItem | undefined;
	getAll(): ArchivedItem[];
	addBatch(items: readonly ArchivedItem[]): void;
	replaceAll(items: readonly ArchivedItem[]): void;
}

/** One archived item as the classifier receives it: its id, its stub and the first 600 units of its raw text. */
export interface ScoringItem {
	id: string;
	stub: string;
	excerpt: string;
}

/** One scoring's plain-data request: the prompt, the matching summary when there is one, and the items. */
export interface ScoringRequest {
	promptText: string;
	summary?: string;
	items: readonly ScoringItem[];
}

export interface RelevanceScorer {
	score(request: ScoringRequest, signal?: AbortSignal): Promise<RelevanceScore[] | undefined>;
}

export interface FailureNotifier {
	notifyOnce(message: string): void;
}

/** The five outcomes a summary write resolves to. */
export type SummaryWriteOutcome = "stored" | "cancelled" | "superseded" | "shutdown" | "failed";

export interface SummaryPreparation {
	readonly outcome: SummaryWriteOutcome;
	readonly text: string | undefined;
	canCommit(): boolean;
	complete(committed: boolean): void;
}

/**
 * A session summary keyed on its assistant entry. `write` prepares a generation-bound result; only
 * successful completion exposes its text. `cancel` ends the request in flight, `restore` replaces or
 * clears the text, and `shutdown` ends the session's summary for good.
 */
export interface ConversationSummaryState {
	current(): { key: string; text: string } | undefined;
	write(
		key: string,
		produce: (signal: AbortSignal) => Promise<string | undefined>,
		authorized: () => boolean,
	): Promise<SummaryPreparation>;
	cancel(): void;
	restore(key: string, text: string): void;
	restore(): void;
	shutdown(): void;
}

/** A model as the ports pass it: an opaque brand, so only an adapter can produce one. */
declare const modelHandle: unique symbol;
export type ModelHandle = { readonly [modelHandle]: true };

/** A model's resolution: its handle and base rates, or nothing the catalog lists. */
export type PricingLookup =
	| { kind: "unresolved" }
	| { kind: "resolved"; model: ModelHandle; rates: Rates; priced: boolean };

/**
 * The context count and window: `tokens` is the last valid response's settled count, or pi's estimate at
 * the latest compaction when no valid response follows it, or the host's own count, and `null` only when
 * none of the three exists; `window` is what the host reported, unnormalized, and `null` when it
 * reported none.
 */
export interface ContextReading {
	tokens: number | null;
	window: number | null;
}

/** pi's own totals for the session: the five counts' sum and the cost it reported. */
export interface PiTotal {
	tokens: number;
	costDollars: number;
}

/** The figure set's seventeen pushed members; the decision indicator carries the other two. */
export interface FigureSet {
	contextTokens: number;
	contextPercent: number;
	tokensHeldBackTurn: number;
	tokensHeldBack: number;
	pendingArchive: number;
	sizesMeasured: number;
	sizesEstimated: number;
	stubActiveTurns: number;
	stubSavingDollars: number;
	rewriteDollars: number;
	recallDollars: number;
	savingDollars: number;
	spendDollars: number;
	trueTotalDollars: number;
	taiknrLessTotalDollars: number;
	unreportedCalls: number;
	unpricedCalls: number;
}

/** Everything a publishing registrar reads for one push, handed over unevaluated. */
export interface FigureReadings {
	eligibleIds: ReadonlySet<string>;
	pathToolResultIds: ReadonlySet<string>;
	context: ContextReading;
	stubbedInCount: ReadonlySet<string>;
	piTotal: PiTotal;
}

/** The figures `/taiknr session` reports, and the two counts its footnote names. */
export interface SessionReport {
	figures: FigureSet;
	piTotalDollars: number;
	estimatedCalls: number;
	notPricedCalls: number;
}

/** One text's size in pi's units: the stub, the raw output, or the text a call was sent. */
export interface SizeEstimator {
	estimate(text: string): number;
}

/** The metrics port's three members: a scoring's start, its structured end and a request's facts. */
export interface Metrics {
	started(totalIds: number): void;
	ended(payload: ScoringEnd): void;
	requestFacts(facts: RequestFacts): void;
}

/** A display's two pushes: the whole figure set, and the decision indicator. */
export interface Display {
	pushFigures(figures: FigureSet): void;
	pushIndicator(indicator: { running: boolean; ids: number }): void;
}

/** A price and the catalog's answer for a named model. */
export interface Pricing {
	find(kind: UnreportedCall["kind"], provider: string, model: string): PricingLookup;
	price(usage: Usage, model: ModelHandle): number;
}

/** The branch as plain entries, plus the two facts a summary and a restore are keyed on. */
export interface SessionReader {
	path(): PathEntry[];
	newestAssistantEntryId(): string | undefined;
	latestPromptKey(): string | undefined;
	sideStoreBatches(): ArchivedToolOutput[][];
}

/** A custom entry's write and two reads. Nothing else in the change throws. */
export interface RecordStore {
	append(customType: string, data: unknown): void;
	readFile(customType: string): unknown[];
	readPath(customType: string): { entryId: string; data: unknown }[];
}

/** The host's cache-warming facts: its mode, its lifetimes, its decision and its replayability. */
export interface CacheWarming {
	mode(): CacheWarmingMode;
	replayable(model: ModelHandle, level: ThinkingLevel): boolean;
	ttlMs(model: ModelHandle): number | undefined;
	/** The larger of the cache lifetimes the model declares, or nothing when it declares neither tier. */
	longestDeclaredTierMs(model: ModelHandle): number | undefined;
	delayMs(ttl: number): number | undefined;
	maxIdleAgeMs: number;
	maxAgeMs: number;
	decide(model: ModelHandle, promptSize: number, phase: WarmingPhase): { action: "warm" | "stop"; warmCost: number };
}

/** The one state per session: read it, and replace it synchronously. */
export interface ConversationStateHolder {
	current(): ConversationState;
	update(fn: (state: ConversationState) => ConversationState): void;
}

/** The displays installed this session, in install order. */
export interface DisplayHolder {
	install(display: Display): void;
	hasDisplay(): boolean;
	pushFigures(figures: FigureSet): void;
	pushIndicator(indicator: { running: boolean; ids: number }): void;
}
