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

/**
 * Replace the in-memory ArchiveStore contents from the branch's side-store batches. A complete item
 * is carried as it stands; an old or incomplete one is sized in memory, measured false and with no
 * committed turn, and nothing is written back.
 */
export function hydrateArchiveStore(
	batches: readonly (readonly ArchivedToolOutput[])[],
	store: ArchiveStore,
	estimator: SizeEstimator,
): void {
	store.replaceAll(batches.flat().map((output) => asArchivedItem(output) ?? sizedFromText(output, estimator)));
}
