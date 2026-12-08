import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type ArchivedItem, stampCommitted } from "../../domain/archived-output.js";
import { removePending } from "../../domain/conversation-state.js";
import { commitArchivedBatch } from "../../use-cases/commit-archived-batch.js";
import type { ArchiveStore, ConversationStateHolder } from "../../use-cases/ports.js";
import { readToolResultIds, toSettlementDrafts } from "../adapters/pi-archive-adapter.js";

export function registerAgentBeforeSettleHandler(
	pi: ExtensionAPI,
	deps: {
		store: ArchiveStore;
		conversation: ConversationStateHolder;
		originalContentByEntryId: Map<string, unknown[]>;
	},
): void {
	pi.on("agent_before_settle", (event, ctx) => {
		const state = deps.conversation.current();
		// 1. Read both sources once and partition without mutating anything.
		const branch = ctx.sessionManager.getBranch();
		const branchToolResultIds = readToolResultIds(branch);
		const editedTargetIds = new Set(
			[...branch, ...event.entries].flatMap((entry) => (entry.type === "context_edit" ? [entry.targetId] : [])),
		);
		const isCommittable = (item: ArchivedItem) => branchToolResultIds.has(item.id) && !editedTargetIds.has(item.id);
		const committable = state.pendingItems.filter(isCommittable);
		const dropped = state.pendingItems.filter((item) => !isCommittable(item));

		// 2. The batch is stamped and its drafts built before anything is written.
		const batch = stampCommitted(committable, state.turnOrdinal);
		const drafts = toSettlementDrafts(batch, deps.originalContentByEntryId);

		// 3. Write the batch and remove the ids the settlement settles, the dropped ones included.
		const settledIds = new Set([...committable, ...dropped].map((item) => item.id));
		if (batch.length > 0) commitArchivedBatch(batch, deps.store);
		deps.conversation.update((current) => removePending(current, settledIds));
		// A settlement settles or drops every pending item, so the whole map goes: an id a restore pruned
		// is released here too, and settlement stays the map's one release point.
		deps.originalContentByEntryId.clear();

		// 4. Nothing to commit proposes nothing; another extension's drafts keep their place.
		if (batch.length === 0) return;
		return { entries: [...event.entries, ...drafts] };
	});
}
