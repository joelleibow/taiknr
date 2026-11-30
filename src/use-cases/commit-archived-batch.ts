import type { ArchivedItem } from "../domain/archived-output.js";
import type { ArchiveStore } from "./ports.js";

/**
 * Write the batch the settlement stamped into the store, and nothing else: it stamps nothing and
 * drains no list, because the pending items are the state's own and the commit's stamp is
 * `stampCommitted`'s. An empty batch writes nothing.
 */
export function commitArchivedBatch(batch: readonly ArchivedItem[], store: ArchiveStore): void {
	if (batch.length === 0) return;
	store.addBatch(batch);
}
