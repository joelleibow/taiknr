import type { ContextEditEntry, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { calculateContextTokens } from "@earendil-works/pi-coding-agent";
import type { PathEntry } from "../../domain/path-entry.js";
import type { PiTotal, SessionReader } from "../../use-cases/ports.js";
import { isTextBlock, readArchiveBatchesFromBranch } from "./pi-archive-adapter.js";
import { extractLatestUserPrompt, newestAssistantEntryId } from "./pi-context-adapter.js";
import { toDomainUsage } from "./pi-usage.js";

/** The latest `context_edit` targeting each entry, the one pi's projection applies. */
function latestEdits(entries: readonly SessionEntry[]): ReadonlyMap<string, ContextEditEntry> {
	const edits = new Map<string, ContextEditEntry>();
	for (const entry of entries) if (entry.type === "context_edit") edits.set(entry.targetId, entry);
	return edits;
}

/** A message entry's own fields, before its role decides the kind. */
function messageFields(entry: SessionEntry & { type: "message" }, omitted: boolean) {
	return { id: entry.id, timestampMs: Date.parse(entry.timestamp), omitted };
}

/** One branch entry as the domain's `PathEntry`, its role or type deciding the kind. */
function toPathEntry(entry: SessionEntry, omitted: boolean): PathEntry {
	if (entry.type === "message") {
		const message = entry.message;
		if (message.role === "user") return { kind: "user", ...messageFields(entry, omitted) };
		if (message.role === "assistant") {
			return {
				kind: "assistant",
				...messageFields(entry, omitted),
				provider: message.provider,
				model: message.model,
				stopReason: message.stopReason,
				contextTokens: calculateContextTokens(message.usage),
				usage: toDomainUsage(message.usage),
			};
		}
		if (message.role === "toolResult") {
			return {
				kind: "toolResult",
				...messageFields(entry, omitted),
				hasNonTextBlock: Array.isArray(message.content) && message.content.some((block) => !isTextBlock(block)),
			};
		}
		return { kind: "otherMessage", ...messageFields(entry, omitted) };
	}
	if (entry.type === "custom_message") {
		return { kind: "customMessage", id: entry.id, timestampMs: Date.parse(entry.timestamp), omitted };
	}
	if (entry.type === "usage") {
		return entry.kind === "cache_warm"
			? { kind: "cacheWarm", id: entry.id, usage: toDomainUsage(entry.usage) }
			: { kind: "other", id: entry.id };
	}
	if (entry.type === "compaction")
		return { kind: "compaction", id: entry.id, firstKeptEntryId: entry.firstKeptEntryId };
	if (entry.type === "branch_summary") return { kind: "branchSummary", id: entry.id };
	if (entry.type === "model_change") return { kind: "modelChange", id: entry.id };
	return { kind: "other", id: entry.id };
}

/** The branch as `PathEntry[]`, in branch order, with each entry's omission edit applied. */
function toPathEntries(entries: readonly SessionEntry[]): PathEntry[] {
	const edits = latestEdits(entries);
	return entries.map((entry) => toPathEntry(entry, edits.get(entry.id)?.replacement === null));
}

/** The usage `/session` counts for one entry, or nothing when the entry carries none. */
function usageOf(entry: SessionEntry) {
	if (entry.type === "usage") return entry.usage;
	if (entry.type === "branch_summary" || entry.type === "compaction") return entry.usage;
	if (entry.type !== "message") return undefined;
	if (entry.message.role === "assistant") return entry.message.usage;
	if (entry.message.role === "toolResult") return entry.message.usage;
	return undefined;
}

/**
 * pi's own totals for the session, summed the way `/session` sums them: every usage entry, a
 * compaction's or a branch summary's usage, and every assistant's and tool result's usage, over the
 * file's entries. Tokens are the four counts' sum and the cost is what each usage reported.
 */
// shortcut: getSessionStats is not exported to extensions, so its five record kinds are mirrored here.
export function readPiTotal(entries: readonly SessionEntry[]): PiTotal {
	let tokens = 0;
	let costDollars = 0;
	for (const entry of entries) {
		const usage = usageOf(entry);
		if (usage === undefined) continue;
		tokens += usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
		costDollars += usage.cost.total;
	}
	return { tokens, costDollars };
}

export function createPiBranchReader(branch: () => SessionEntry[]): Pick<SessionReader, "path" | "sideStoreBatches"> {
	return {
		path: () => toPathEntries(branch()),
		sideStoreBatches: () => readArchiveBatchesFromBranch(branch()),
	};
}

/**
 * The branch as the session reader's port: the path's plain entries, the two keys a summary and a
 * round are keyed on, and the branch's side-store batches. Each read goes to the branch, so a
 * `/tree` jump's abandoned branches never enter.
 */
export function createSessionReader(ctx: ExtensionContext): SessionReader {
	const branch = () => ctx.sessionManager.getBranch();
	return {
		...createPiBranchReader(branch),
		newestAssistantEntryId: () => newestAssistantEntryId(branch()),
		latestPromptKey: () => {
			const messages = branch().flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
			return extractLatestUserPrompt(messages)?.promptKey;
		},
	};
}
