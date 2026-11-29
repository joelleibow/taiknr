import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ArchivedItem } from "../../src/domain/archived-output.js";

/** An archived item carrying just the id a case asserts on, and complete metrics. */
function item(id: string): ArchivedItem {
	return {
		id,
		toolName: "bash",
		argsSummary: "",
		isError: false,
		stub: `[archived ${id}]`,
		rawText: "x",
		stubSize: 0,
		outputSize: 0,
		measured: false,
	};
}

/** A tool result carrying one text block, appended and its entry id returned. */
function toolResult(manager: SessionManager, toolCallId: string): string {
	return manager.appendMessage({
		role: "toolResult",
		toolCallId,
		toolName: "bash",
		content: [{ type: "text", text: "out" }],
		isError: false,
		timestamp: 0,
	});
}

/**
 * A branch with two compactions, for the three restore handlers' prune case: the first batch's item
 * sits before the first compaction's kept entry, so the derivation prunes it, and the second batch's
 * item sits after it, so it stays. An item's id is its tool-result entry's id, so the path is built
 * before the batches name it. `archive` persists a batch and returns its entry id.
 */
export function twoCompactionPath(
	manager: SessionManager,
	archive: (batch: ArchivedItem[]) => string,
): { prunedId: string; keptId: string } {
	const prunedId = toolResult(manager, "call-1");
	archive([item(prunedId)]);
	const firstKept = manager.appendMessage({ role: "user", content: "go", timestamp: 0 });
	manager.appendCompaction("first", firstKept, 100);
	const keptId = toolResult(manager, "call-2");
	archive([item(keptId)]);
	const secondKept = manager.appendMessage({ role: "user", content: "again", timestamp: 0 });
	manager.appendCompaction("second", secondKept, 200);
	return { prunedId, keptId };
}
