import type { Usage } from "./usage.js";

/**
 * The path as the domain reads it: one plain union over every host entry kind the rules use, in
 * branch order. `pi-session-totals-adapter.ts` fills it and no rule reads a host entry. Its kinds and
 * field rules are design §3.10(a)'s; every kind carries `id`, so a compaction's `firstKeptEntryId`
 * resolves to a position. A message entry is one of the five message kinds with `omitted` false.
 */
export type PathEntry =
	| { kind: "user"; id: string; timestampMs: number; omitted: boolean }
	| {
			kind: "assistant";
			id: string;
			timestampMs: number;
			omitted: boolean;
			provider: string;
			model: string;
			stopReason: string;
			contextTokens: number;
			usage: Usage;
	  }
	| { kind: "toolResult"; id: string; timestampMs: number; omitted: boolean; hasNonTextBlock: boolean }
	| { kind: "customMessage"; id: string; timestampMs: number; omitted: boolean }
	| { kind: "otherMessage"; id: string; timestampMs: number; omitted: boolean }
	| { kind: "compaction"; id: string; firstKeptEntryId: string }
	| { kind: "branchSummary"; id: string }
	| { kind: "modelChange"; id: string }
	| { kind: "cacheWarm"; id: string; usage: Usage }
	| { kind: "other"; id: string };

/** The five kinds that enter context, and so the only ones a message-entry rule reads. */
const MESSAGE_KINDS: ReadonlySet<PathEntry["kind"]> = new Set([
	"user",
	"assistant",
	"toolResult",
	"customMessage",
	"otherMessage",
]);

/** Whether an entry is a message entry: one of the five message kinds that no null edit omitted. */
export function isMessageEntry(entry: PathEntry): boolean {
	return MESSAGE_KINDS.has(entry.kind) && "omitted" in entry && !entry.omitted;
}
