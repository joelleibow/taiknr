import type { ArchivedToolOutput } from "../domain/archived-output.js";
import { epochSigmas } from "../domain/cache-liveness.js";
import { derive } from "../domain/compaction-derivation.js";
import {
	type FileTotals,
	foldTotals,
	isValidRoundRecord,
	isValidSummaryEntry,
	type RoundRecord,
	type SummaryEntry,
	TAIKNR_ROUND_RECORD_TYPE,
	TAIKNR_SUMMARY_ENTRY_TYPE,
} from "../domain/conversation-record.js";
import { type RestoredParts, restored } from "../domain/conversation-state.js";
import { hydrateArchiveStore } from "./hydrate-archive-store.js";
import type {
	ArchiveStore,
	ConversationStateHolder,
	ConversationSummaryState,
	RecordStore,
	SessionReader,
	SizeEstimator,
} from "./ports.js";

/** The three events that restore, the two that carry a summary naming themselves. */
export type RestoreEvent =
	| { kind: "start"; summary: ConversationSummaryState }
	| { kind: "tree"; summary: ConversationSummaryState }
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
 * store is replaced whole, the summary restored when one matches, and the state replaced by one update.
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

	hydrateArchiveStore(kept, deps.store, deps.estimator);
	if (summary !== undefined) event.summary.restore(summary.key, summary.text);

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
						previousRequest: undefined,
					}
				: { kind: "tree", marks, heldIds, pruned, sigma, openingKey, path: latest, previousRequest: undefined };
		return restored(state, parts);
	});
}
