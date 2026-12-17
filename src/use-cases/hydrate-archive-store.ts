import { type ArchivedItem, type ArchivedToolOutput, asArchivedItem } from "../domain/archived-output.js";
import type { ArchiveStore, SizeEstimator } from "./ports.js";

/**
 * An old or incomplete item, built from its base fields alone so the metrics properties that were
 * refused are dropped rather than carried, sized in memory from the text it carries and measured false.
 */
function sizedFromText(output: ArchivedToolOutput, estimator: SizeEstimator): ArchivedItem {
	return {
		id: output.id,
		toolName: output.toolName,
		argsSummary: output.argsSummary,
		isError: output.isError,
		stub: output.stub,
		rawText: output.rawText,
		stubSize: estimator.estimate(output.stub),
		outputSize: estimator.estimate(output.rawText),
		measured: false,
	};
}

/** Resolve the newest item per id in first-occurrence order, sizing incomplete metadata in memory. */
export function resolveArchivedItems(
	batches: readonly (readonly ArchivedToolOutput[])[],
	estimator: SizeEstimator,
): ArchivedItem[] {
	const items = new Map<string, ArchivedItem>();
	for (const output of batches.flat()) {
		items.set(output.id, asArchivedItem(output) ?? sizedFromText(output, estimator));
	}
	return [...items.values()];
}

/** Replace the in-memory archive from the branch's resolved side-store batches. */
export function hydrateArchiveStore(
	batches: readonly (readonly ArchivedToolOutput[])[],
	store: ArchiveStore,
	estimator: SizeEstimator,
): void {
	store.replaceAll(resolveArchivedItems(batches, estimator));
}
