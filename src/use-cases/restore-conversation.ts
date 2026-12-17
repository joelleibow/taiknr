import type { ArchivedItem, ArchivedToolOutput } from "../domain/archived-output.js";
import { epochSigmas, modelKey } from "../domain/cache-liveness.js";
import { derive } from "../domain/compaction-derivation.js";
import {
	type FileTotals,
	foldTotals,
	isValidPreviousRequestEntry,
	isValidRoundRecord,
	isValidSummaryEntry,
	type RoundRecord,
	type SummaryEntry,
	TAIKNR_PREVIOUS_REQUEST_TYPE,
	TAIKNR_ROUND_RECORD_TYPE,
	TAIKNR_SUMMARY_ENTRY_TYPE,
} from "../domain/conversation-record.js";
import { type ConversationState, emptyState, type RestoredParts, restored } from "../domain/conversation-state.js";
import type { PathEntry } from "../domain/path-entry.js";
import type { PreviousRequest } from "../domain/request-facts.js";
import { isPreviousCandidate, isValidResponse } from "../domain/usage.js";
import { hydrateArchiveStore, resolveArchivedItems } from "./hydrate-archive-store.js";
import type {
	ArchiveStore,
	ConversationStateHolder,
	ConversationSummaryState,
	RecordStore,
	SessionReader,
	SizeEstimator,
} from "./ports.js";

/** The events that restore; all but compaction carry the summary holder. */
export type RestoreEvent =
	| { kind: "start"; summary: ConversationSummaryState }
	| { kind: "tree"; summary: ConversationSummaryState }
	| { kind: "resume"; anchorLeafId: string | undefined; summary: ConversationSummaryState }
	| { kind: "compact" };

export interface RestoreConversationDeps {
	conversation: ConversationStateHolder;
	store: ArchiveStore;
	records: RecordStore;
	sessionReader: SessionReader;
	estimator: SizeEstimator;
}

/** The path's valid round records, in path order. */
function pathRecords(records: Pick<RecordStore, "readPath">): { entryId: string; record: RoundRecord }[] {
	return records
		.readPath(TAIKNR_ROUND_RECORD_TYPE)
		.flatMap(({ entryId, data }) => (isValidRoundRecord(data) ? [{ entryId, record: data }] : []));
}

/** The file's totals: every valid round record's deltas, then every valid summary's facts. */
function fileTotalsOf(records: Pick<RecordStore, "readFile">, summaries: readonly SummaryEntry[]): FileTotals {
	return foldTotals(records.readFile(TAIKNR_ROUND_RECORD_TYPE).filter(isValidRoundRecord), summaries);
}

/** The summary the file holds for the newest assistant entry on the path, or nothing when none matches. */
function summaryFor(
	summaries: readonly SummaryEntry[],
	newestAssistantEntryId: string | undefined,
): { key: string; text: string } | undefined {
	if (newestAssistantEntryId === undefined) return undefined;
	const match = summaries.findLast((entry) => entry.assistantEntryId === newestAssistantEntryId);
	return match === undefined ? undefined : { key: match.assistantEntryId, text: match.text };
}

/**
 * The predecessor a restored path rebuilds: its last assistant entry carrying usage, matched to the
 * newest well-formed entry keyed to that same id on that same path. Every field has one source — the
 * entry for the recalled ids, the block's placement and the signed held-back count; the assistant entry
 * for its usage, provider, model and timestamp; that entry's validity; and σ over the path up to it in
 * its own compaction epoch. A rebuilt predecessor records no thinking level. No match leaves no
 * predecessor, and an older response is never scanned back to.
 */
function rebuiltPrevious(
	path: readonly PathEntry[],
	records: Pick<RecordStore, "readPath">,
	index: number,
	withSigma: boolean,
): PreviousRequest | undefined {
	const candidate = path[index];
	if (candidate === undefined || candidate.kind !== "assistant") return undefined;
	const match = records
		.readPath(TAIKNR_PREVIOUS_REQUEST_TYPE)
		.flatMap(({ data }) => (isValidPreviousRequestEntry(data) ? [data] : []))
		.findLast((entry) => entry.assistantEntryId === candidate.id);
	if (match === undefined) return undefined;
	return {
		entryId: candidate.id,
		provider: candidate.provider,
		model: candidate.model,
		timestampMs: candidate.timestampMs,
		usage: candidate.usage,
		valid: isValidResponse({ stopReason: candidate.stopReason, usage: candidate.usage }),
		heldBack: match.heldBack,
		blockState: match.blockState,
		recalledIds: match.recalledIds,
		sigma: withSigma
			? epochSigmas(path.slice(0, index + 1)).get(modelKey(candidate.provider, candidate.model))
			: undefined,
		origin: "rebuilt",
	};
}

/** The items the branch carries, less the ones the derivation prunes. */
function keptBatches(
	batches: readonly (readonly ArchivedToolOutput[])[],
	pruned: ReadonlySet<string>,
): ArchivedToolOutput[][] {
	return batches.map((batch) => batch.filter((item) => !pruned.has(item.id)));
}

function readDerivation(
	records: Pick<RecordStore, "readPath">,
	sessionReader: Pick<SessionReader, "path" | "sideStoreBatches">,
	pendingIds: readonly string[],
) {
	const path = sessionReader.path();
	const batches = sessionReader.sideStoreBatches();
	const onPath = pathRecords(records);
	const itemIds = batches.flatMap((batch) => batch.map((item) => item.id));
	const { pruned, marks } = derive({ path, itemIds: [...itemIds, ...pendingIds], records: onPath });
	const heldIds: ReadonlySet<string> = new Set(itemIds.filter((id) => !pruned.has(id)));
	return { path, onPath, pruned, marks, heldIds, kept: keptBatches(batches, pruned) };
}

function startCalculation(records: Pick<RecordStore, "readFile">, onPath: ReturnType<typeof pathRecords>) {
	const summaries = records.readFile(TAIKNR_SUMMARY_ENTRY_TYPE).filter(isValidSummaryEntry);
	return { summaries, fileTotals: fileTotalsOf(records, summaries), path: onPath[onPath.length - 1]?.record.path };
}

/** Derive a fresh start without mutating the operational holders or archive. */
export function deriveStart(deps: {
	records: Pick<RecordStore, "readPath" | "readFile">;
	sessionReader: Pick<SessionReader, "path" | "sideStoreBatches">;
	estimator: SizeEstimator;
}): { state: ConversationState; items: ArchivedItem[] } {
	const derived = readDerivation(deps.records, deps.sessionReader, []);
	const start = startCalculation(deps.records, derived.onPath);
	const index = derived.path.findLastIndex((entry) => entry.kind === "assistant" && isPreviousCandidate(entry.usage));
	const previousRequest = rebuiltPrevious(derived.path, deps.records, index, false);
	const parts: RestoredParts = {
		kind: "start",
		marks: derived.marks,
		heldIds: derived.heldIds,
		sigma: new Map(),
		openingKey: undefined,
		path: start.path,
		fileTotals: start.fileTotals,
		previousRequest,
	};
	return { state: restored(emptyState(), parts), items: resolveArchivedItems(derived.kept, deps.estimator) };
}

/**
 * Restore what one event restores, as design §3.6 lists it. Every read — the branch's batches, the
 * path's entries and records, the file's records and summary entries, and the sizing of old items —
 * happens before anything mutates, so a throw leaves the store and the state as they were. Then the
 * store is replaced whole, the summary restored when one matches (or cleared on resume), and the state updated.
 */
export function restoreConversation(event: RestoreEvent, deps: RestoreConversationDeps): void {
	// Pending items participate in compaction derivation but not in the held-id tally.
	const pendingIds = deps.conversation.current().pendingItems.map((item) => item.id);
	const { path, onPath, pruned, marks, heldIds, kept } = readDerivation(deps.records, deps.sessionReader, pendingIds);

	if (event.kind === "compact") {
		hydrateArchiveStore(kept, deps.store, deps.estimator);
		const parts: RestoredParts = { kind: "compact", marks, heldIds, pruned };
		deps.conversation.update((state) => restored(state, parts));
		return;
	}

	const start = event.kind === "start" ? startCalculation(deps.records, onPath) : undefined;
	const summaries = start?.summaries ?? deps.records.readFile(TAIKNR_SUMMARY_ENTRY_TYPE).filter(isValidSummaryEntry);
	const summary = summaryFor(summaries, deps.sessionReader.newestAssistantEntryId());
	const openingKey = deps.sessionReader.latestPromptKey();
	const sigma = epochSigmas(path);
	const latest = start?.path ?? onPath[onPath.length - 1]?.record.path;
	// The predecessor's read runs with the others, before the store or the state changes.
	const lastCandidateIndex = path.findLastIndex(
		(entry) => entry.kind === "assistant" && isPreviousCandidate(entry.usage),
	);
	const rebuilt = rebuiltPrevious(path, deps.records, lastCandidateIndex, true);
	const continued =
		event.kind === "resume" &&
		event.anchorLeafId !== undefined &&
		path.some((entry) => entry.id === event.anchorLeafId);
	const livePrevious = deps.conversation.current().previousRequest;
	const lastCandidate = path[lastCandidateIndex];
	const previousRequest =
		continued && livePrevious?.origin === "observed" && livePrevious.entryId === lastCandidate?.id
			? livePrevious
			: rebuilt;

	hydrateArchiveStore(kept, deps.store, deps.estimator);
	if (summary !== undefined) event.summary.restore(summary.key, summary.text);
	else if (event.kind === "resume") event.summary.restore();

	deps.conversation.update((state) => {
		const parts: RestoredParts =
			event.kind === "start"
				? {
						kind: "start",
						marks,
						heldIds,
						sigma,
						openingKey,
						path: latest,
						fileTotals: start?.fileTotals ?? foldTotals([], []),
						previousRequest,
					}
				: event.kind === "resume"
					? {
							kind: "resume",
							continued,
							marks,
							heldIds,
							pruned,
							sigma,
							openingKey,
							path: latest,
							previousRequest,
						}
					: { kind: "tree", marks, heldIds, pruned, sigma, openingKey, path: latest, previousRequest };
		return restored(state, parts);
	});
}
