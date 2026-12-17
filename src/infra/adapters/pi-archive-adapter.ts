import type {
	ContextEditEntry,
	ProjectedSessionEntry,
	SessionBoundaryDraft,
	SessionEntry,
	TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import type { ArchivedItem, ArchivedToolOutput, ToolOutputCandidate } from "../../domain/archived-output.js";
import type { ArchiveStore } from "../../use-cases/ports.js";

/** Read for good and never written: an entry this build only ever reads (ADR 0015). */
export const TAIKNR_SIDE_STORE_TYPE = "taiknr-side-store";

/** One settlement's committed items, with the id standing in for the text (ADR 0015). */
export const TAIKNR_ARCHIVE_BATCH_TYPE = "taiknr-archive-batch";

export class InMemoryArchiveStore implements ArchiveStore {
	private readonly items = new Map<string, ArchivedItem>();

	get(id: string): ArchivedItem | undefined {
		return this.items.get(id);
	}

	getAll(): ArchivedItem[] {
		return [...this.items.values()];
	}

	addBatch(items: readonly ArchivedItem[]): void {
		for (const item of items) this.items.set(item.id, item);
	}

	replaceAll(items: readonly ArchivedItem[]): void {
		this.items.clear();
		this.addBatch(items);
	}
}

// The message and block types Pi's own event carries, since the host does not re-export them (D8).
type ContentBlock = TurnEndEvent["toolResults"][number]["content"][number];

/**
 * Whether `block` is a text block carrying a string. One definition of "text block" over Pi's own
 * event's content and over persisted content, where a null or malformed member is possible.
 */
export function isTextBlock(block: unknown): block is { type: "text"; text: string } {
	if (typeof block !== "object" || block === null) return false;
	const candidate = block as { type?: unknown; text?: unknown };
	return candidate.type === "text" && typeof candidate.text === "string";
}

/** A tool result's raw text: every text block joined by one newline, or nothing when none carries text (M8). */
function rawTextOf(content: readonly unknown[]): string {
	const textBlocks = content.filter(isTextBlock);
	return textBlocks.some(({ text }) => text.length > 0) ? textBlocks.map(({ text }) => text).join("\n") : "";
}

/** The id of the projected entry that persisted this tool result, by its call id (M7). */
function projectedEntryId(contextEntries: readonly ProjectedSessionEntry[], toolCallId: string): string {
	const match = contextEntries.findLast(
		({ sourceEntry }) =>
			sourceEntry.type === "message" &&
			sourceEntry.message.role === "toolResult" &&
			sourceEntry.message.toolCallId === toolCallId,
	);
	return match?.sourceEntry.id ?? "";
}

/** The persisted entry id of `event.toolResults[index]`, or "" when nothing trustworthy pairs it. */
function entryIdAt(event: TurnEndEvent, index: number): string {
	const contextEntries = event.context?.contextEntries;
	if (contextEntries !== undefined) return projectedEntryId(contextEntries, event.toolResults[index].toolCallId);
	// Position is a pairing key only when Pi resolved every id, which its `flatMap` does not guarantee.
	const positionsAgree = event.toolResultEntryIds.length === event.toolResults.length;
	return positionsAgree ? event.toolResultEntryIds[index] : "";
}

/** Translate Pi TurnEndEvent tool results into domain ToolOutputCandidates. */
export function toToolOutputCandidates(
	event: TurnEndEvent,
	argsByCallId: ReadonlyMap<string, string>,
): ToolOutputCandidate[] {
	return event.toolResults.flatMap((result, index) => {
		const entryId = entryIdAt(event, index);
		if (entryId.length === 0) return [];

		const rawText = rawTextOf(result.content);

		return [
			{
				entryId,
				toolCallId: result.toolCallId,
				toolName: result.toolName,
				argsSummary: argsByCallId.get(result.toolCallId) ?? "",
				rawText,
				isError: result.isError,
			},
		];
	});
}

/** Every field a committed item persists: all of them but the text, which the item's id stands in for (D1). */
const ARCHIVE_BATCH_ITEM_KEYS = [
	"id",
	"toolName",
	"argsSummary",
	"isError",
	"stub",
	"stubSize",
	"outputSize",
	"measured",
	"cacheWriteCost",
	"stubbedAtTurn",
] as const satisfies readonly Exclude<keyof ArchivedItem, "rawText">[];

/** One item as the record carries it: every listed field it has a value for, and never its text. */
function persistedItem(item: ArchivedItem): Omit<ArchivedItem, "rawText"> {
	const record: Record<string, unknown> = {};
	for (const key of ARCHIVE_BATCH_ITEM_KEYS) if (item[key] !== undefined) record[key] = item[key];
	return record as Omit<ArchivedItem, "rawText">;
}

/**
 * Translate a committed batch into Pi context_edit drafts (replacing text while preserving any non-text
 * content blocks) plus a taiknr-archive-batch custom entry, which carries every item field but the text.
 */
export function toSettlementDrafts(
	batch: readonly ArchivedItem[],
	originalToolResultsByEntryId: ReadonlyMap<string, unknown[]>,
): SessionBoundaryDraft[] {
	if (batch.length === 0) return [];
	return [
		{ type: "custom", customType: TAIKNR_ARCHIVE_BATCH_TYPE, data: batch.map(persistedItem) },
		...batch.map((item) => ({
			type: "context_edit" as const,
			targetId: item.id,
			replacement: {
				content: [
					{ type: "text" as const, text: item.stub },
					...(originalToolResultsByEntryId.get(item.id) ?? []).filter(
						(block): block is ContentBlock => (block as { type?: unknown }).type !== "text",
					),
				],
			},
		})),
	];
}

/** What a side-store entry carries, kept apart by type so each type's own shape stays its own. */
type ArchiveBatch =
	| { customType: typeof TAIKNR_SIDE_STORE_TYPE; items: ArchivedToolOutput[] }
	| { customType: typeof TAIKNR_ARCHIVE_BATCH_TYPE; items: Omit<ArchivedToolOutput, "rawText">[] };

/** The batch a custom entry carries, or nothing when the entry is foreign or malformed (M1). */
function batchOf(entry: SessionEntry): ArchiveBatch | undefined {
	if (entry.type !== "custom") return undefined;
	const data: unknown = entry.data;
	if (!Array.isArray(data) || data.length === 0 || !data.every(isWellFormedItem)) return undefined;
	if (entry.customType === TAIKNR_SIDE_STORE_TYPE) {
		// A legacy item carries its own text, so one without it is malformed and the entry is skipped whole.
		const everyItemCarriesText = data.every((item) => typeof (item as { rawText?: unknown }).rawText === "string");
		return everyItemCarriesText
			? { customType: TAIKNR_SIDE_STORE_TYPE, items: data as ArchivedToolOutput[] }
			: undefined;
	}
	if (entry.customType === TAIKNR_ARCHIVE_BATCH_TYPE) {
		return { customType: TAIKNR_ARCHIVE_BATCH_TYPE, items: data as Omit<ArchivedToolOutput, "rawText">[] };
	}
	return undefined;
}

/** The item shape a persisted batch must carry: read-back's one definition, extra properties tolerated. */
function isWellFormedItem(value: unknown): boolean {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const item = value as Record<string, unknown>;
	return (
		typeof item.id === "string" &&
		item.id.length > 0 &&
		typeof item.toolName === "string" &&
		typeof item.argsSummary === "string" &&
		typeof item.stub === "string" &&
		typeof item.isError === "boolean"
	);
}

/**
 * Extract archived batches from Pi's active branch entries, in branch order. A legacy item carries its
 * own text; a new-type item's text is rebuilt from the branch's tool result for its id, and an item
 * this branch cannot resolve is dropped alone, before archive resolution's nearest-leaf fold.
 */
export function readArchiveBatchesFromBranch(entries: SessionEntry[]): ArchivedToolOutput[][] {
	// One pass over the branch, so no item costs a host read of its own (T6).
	const contentById = new Map<string, unknown>();
	for (const entry of entries) {
		if (entry.type === "message" && entry.message.role === "toolResult") {
			contentById.set(entry.id, entry.message.content);
		}
	}
	return entries.flatMap((entry) => {
		const batch = batchOf(entry);
		if (batch === undefined) return [];
		if (batch.customType === TAIKNR_SIDE_STORE_TYPE) return [batch.items];
		const resolved = batch.items.flatMap((item) => {
			const content = contentById.get(item.id);
			const rawText = Array.isArray(content) ? rawTextOf(content) : "";
			// The branch's text wins over any stray inline one, and an unresolved item stands in for nothing.
			return rawText === "" ? [] : [{ ...item, rawText }];
		});
		return resolved.length === 0 ? [] : [resolved];
	});
}

/** Whether `edit` is the replacement taiknr's own settlement wrote for `stub` (ADR 0005, ruling 10). */
function carriesStub(edit: ContextEditEntry | undefined, stub: string): boolean {
	const content = edit?.replacement?.content;
	if (!Array.isArray(content)) return false;
	// Only the first block is compared: a settlement writes the stub, then the original non-text blocks.
	const [first] = content;
	return first?.type === "text" && first.text === stub;
}

/** The ids of the tool results on `entries`, which is where an archived item's tool result can sit. */
export function readToolResultIds(entries: readonly SessionEntry[]): ReadonlySet<string> {
	return new Set(
		entries.flatMap((entry) => (entry.type === "message" && entry.message.role === "toolResult" ? [entry.id] : [])),
	);
}

/**
 * The ids of the items the context count's own anchor already carries a stub for, which is what the
 * pending archive subtracts: the nearest leaf's batch owns each item's stub, and the latest
 * `context_edit` strictly below `anchorPosition` decides whether pi's projection at that anchor still
 * carries it (design decision 3). One pass, and no tool result's content is read.
 */
export function readStubbedInCountIds(entries: SessionEntry[], anchorPosition: number): ReadonlySet<string> {
	const stubById = new Map<string, string>();
	const latestEditBeforeAnchor = new Map<string, ContextEditEntry>();
	entries.forEach((entry, position) => {
		for (const item of batchOf(entry)?.items ?? []) stubById.set(item.id, item.stub);
		if (entry.type === "context_edit" && position < anchorPosition) latestEditBeforeAnchor.set(entry.targetId, entry);
	});
	return new Set(
		[...stubById].flatMap(([id, stub]) => (carriesStub(latestEditBeforeAnchor.get(id), stub) ? [id] : [])),
	);
}

/**
 * The ids of the items that may be recalled: a tool-result entry with the item's id is on `entries`,
 * and the latest `context_edit` targeting it there carries taiknr's stub (design decision 5).
 */
export function readEligibleArchivedIds(entries: SessionEntry[]): ReadonlySet<string> {
	const toolResultIds = readToolResultIds(entries);
	const latestEditByTarget = new Map<string, ContextEditEntry>();
	for (const entry of entries) {
		if (entry.type === "context_edit") latestEditByTarget.set(entry.targetId, entry);
	}

	// Both entry types, read from the record alone: eligibility never needs an item's text (T4).
	const eligible = new Set<string>();
	for (const { id, stub } of entries.flatMap((entry) => batchOf(entry)?.items ?? [])) {
		if (toolResultIds.has(id) && carriesStub(latestEditByTarget.get(id), stub)) eligible.add(id);
	}
	return eligible;
}
