import { type ArchivedItem, buildStub, shouldArchive, type ToolOutputCandidate } from "../domain/archived-output.js";
import type { SizeEstimator } from "./ports.js";

export interface StageToolOutputsInput {
	candidates: ToolOutputCandidate[];
	minCharsToArchive: number;
	estimator: SizeEstimator;
}

/**
 * Filter candidates by size threshold and stage them as archived items: the deterministic stub and
 * the raw text, each with its size from the estimator port, and `measured` false until the gate
 * measures it. The commit stamps the turn; nothing here judges metrics.
 */
export function stageToolOutputs(input: StageToolOutputsInput): ArchivedItem[] {
	return input.candidates
		.filter(
			(candidate) => candidate.rawText.length > 0 && shouldArchive(candidate.rawText.length, input.minCharsToArchive),
		)
		.map((candidate) => {
			const stub = buildStub(candidate);
			return {
				id: candidate.entryId,
				toolName: candidate.toolName,
				argsSummary: candidate.argsSummary,
				isError: candidate.isError,
				stub,
				rawText: candidate.rawText,
				stubSize: input.estimator.estimate(stub),
				outputSize: input.estimator.estimate(candidate.rawText),
				measured: false,
			};
		});
}
