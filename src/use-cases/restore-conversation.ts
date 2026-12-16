import type { ArchivedToolOutput } from "../domain/archived-output.js";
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
import { type RestoredParts, restored } from "../domain/conversation-state.js";
import type { PathEntry } from "../domain/path-entry.js";
import type { PreviousRequest } from "../domain/request-facts.js";
import { isPreviousCandidate, isValidResponse } from "../domain/usage.js";
import { hydrateArchiveStore } from "./hydrate-archive-store.js";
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
	| { kind: "start"; summary: ConversationSummaryState; clearUnmatchedSummary?: boolean }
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
function pathRecords(records: RecordStore): { entryId: string; record: RoundRecord }[] {
	return records
		.readPath(TAIKNR_ROUND_RECORD_TYPE)
		.flatMap(({ entryId, data }) => (isValidRoundRecord(data) ? [{ entryId, record: data }] : []));
}

/** The file's totals: every valid round record's deltas, then every valid summary's facts. */
function fileTotalsOf(records: RecordStore, summaries: readonly SummaryEntry[]): FileTotals {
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
function rebuiltPrevious(path: readonly PathEntry[], records: RecordStore, index: number): PreviousRequest | undefined {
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
		sigma: epochSigmas(path.slice(0, index + 1)).get(modelKey(candidate.provider, candidate.model)),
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

/**
 * Restore what one event restores, as design §3.6 lists it. Every read — the branch's batches, the
 * path's entries and records, the file's records and summary entries, and the sizing of old items —
 * happens before anything mutates, so a throw leaves the store and the state as they were. Then the
 * store is replaced whole, the summary restored when one matches (or cleared on resume), and the state updated.
 */
export function restoreConversation(event: RestoreEvent, deps: RestoreConversationDeps): void {
	const path = deps.sessionReader.path();
	const batches = deps.sessionReader.sideStoreBatches();
	const onPath = pathRecords(deps.records);
	const itemIds = batches.flatMap((batch) => batch.map((item) => item.id));
	// The run's pending items are derived over too, so a compaction marks or prunes what it summarized.
	const pendingIds = deps.conversation.current().pendingItems.map((item) => item.id);
	const { pruned, marks } = derive({ path, itemIds: [...itemIds, ...pendingIds], records: onPath });
	const heldIds: ReadonlySet<string> = new Set(itemIds.filter((id) => !pruned.has(id)));
	const kept = keptBatches(batches, pruned);

	if (event.kind === "compact") {
		hydrateArchiveStore(kept, deps.store, deps.estimator);
		const parts: RestoredParts = { kind: "compact", marks, heldIds, pruned };
		deps.conversation.update((state) => restored(state, parts));
		return;
	}

	const summaries = deps.records.readFile(TAIKNR_SUMMARY_ENTRY_TYPE).filter(isValidSummaryEntry);
	const fileTotals = event.kind === "start" ? fileTotalsOf(deps.records, summaries) : undefined;
	const summary = summaryFor(summaries, deps.sessionReader.newestAssistantEntryId());
	const openingKey = deps.sessionReader.latestPromptKey();
	const sigma = epochSigmas(path);
	const latest = onPath[onPath.length - 1]?.record.path;
	// The predecessor's read runs with the others, before the store or the state changes.
	const lastCandidateIndex = path.findLastIndex(
		(entry) => entry.kind === "assistant" && isPreviousCandidate(entry.usage),
	);
	const rebuilt = rebuiltPrevious(path, deps.records, lastCandidateIndex);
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
	else if (event.kind === "resume" || (event.kind === "start" && event.clearUnmatchedSummary === true))
		event.summary.restore();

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
						fileTotals: fileTotals ?? foldTotals([], []),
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
