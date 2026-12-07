import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ContextEditEntry,
	type ProjectedSessionEntry,
	type SessionEntry,
	SessionManager,
	type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import type { ArchivedItem } from "../../../src/domain/archived-output.js";
import {
	InMemoryArchiveStore,
	readArchiveBatchesFromBranch,
	readEligibleArchivedIds,
	readStubbedInCountIds,
	TAIKNR_ARCHIVE_BATCH_TYPE,
	TAIKNR_SIDE_STORE_TYPE,
	toSettlementDrafts,
	toToolOutputCandidates,
} from "../../../src/infra/adapters/pi-archive-adapter.js";
import { createPiSizeEstimatorAdapter } from "../../../src/infra/adapters/pi-size-estimator-adapter.js";
import { hydrateArchiveStore } from "../../../src/use-cases/hydrate-archive-store.js";

type ToolResult = TurnEndEvent["toolResults"][number];

/** A tool result carrying one text block unless a case says otherwise. */
function toolResult(overrides: Partial<ToolResult> = {}): ToolResult {
	return {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [{ type: "text", text: "out" }],
		isError: false,
		timestamp: 0,
		...overrides,
	};
}

/** A projected entry whose source is a persisted tool-result message with `toolCallId`. */
function projected(entryId: string, toolCallId: string): ProjectedSessionEntry {
	const message = toolResult({ toolCallId });
	return {
		sourceEntry: { type: "message", id: entryId, parentId: null, timestamp: "", message },
		messages: [message],
	};
}

/**
 * A `turn_end` event carrying only what the adapter reads. Omitting `contextEntries` leaves
 * `context` without the member, which is the shape Pi gives a boundary with no projection.
 */
function turnEnd(options: {
	toolResults: ToolResult[];
	toolResultEntryIds?: string[];
	contextEntries?: ProjectedSessionEntry[];
}): TurnEndEvent {
	const context = options.contextEntries === undefined ? {} : { contextEntries: options.contextEntries };
	return {
		type: "turn_end",
		toolResults: options.toolResults,
		toolResultEntryIds: options.toolResultEntryIds ?? options.toolResults.map(() => ""),
		context,
	} as unknown as TurnEndEvent;
}

/** An archived item carrying just the fields this file asserts on, and complete metrics. */
function item(id: string, rawText = "x"): ArchivedItem {
	return {
		id,
		toolName: "bash",
		argsSummary: "",
		isError: false,
		stub: `[archived ${id}]`,
		rawText,
		stubSize: 0,
		outputSize: 0,
		measured: false,
	};
}

/** An item as a `taiknr-archive-batch` record carries it: every field but the text. */
function persisted(id: string): Omit<ArchivedItem, "rawText"> {
	const { rawText: _text, ...rest } = item(id);
	return rest;
}

/** The text of every text block in a draft's replacement content, in order. */
function replacementContent(draft: unknown): unknown[] {
	const { replacement } = draft as { replacement: { content: unknown[] } };
	return replacement.content;
}

test("results pair with the projected entries carrying their call id", () => {
	const event = turnEnd({
		toolResults: [toolResult({ toolCallId: "call-1" }), toolResult({ toolCallId: "call-2" })],
		contextEntries: [projected("aaaa1111", "call-1"), projected("bbbb2222", "call-2")],
	});

	const candidates = toToolOutputCandidates(event, new Map());

	expect(candidates.map(({ entryId }) => entryId)).toEqual(["aaaa1111", "bbbb2222"]);
	expect(candidates.map(({ toolCallId }) => toolCallId)).toEqual(["call-1", "call-2"]);
});

test("a repeated call id in one turn pairs with the last projected match", () => {
	const event = turnEnd({
		toolResults: [toolResult({ toolCallId: "call-1" })],
		contextEntries: [projected("aaaa1111", "call-1"), projected("bbbb2222", "call-1")],
	});

	const candidates = toToolOutputCandidates(event, new Map());

	expect(candidates.map(({ entryId }) => entryId)).toEqual(["bbbb2222"]);
});

test("an absent projection falls back to position when the lengths agree", () => {
	const event = turnEnd({
		toolResults: [toolResult({ toolCallId: "call-1" }), toolResult({ toolCallId: "call-2" })],
		toolResultEntryIds: ["aaaa1111", "bbbb2222"],
	});

	const candidates = toToolOutputCandidates(event, new Map());

	expect(candidates.map(({ entryId }) => entryId)).toEqual(["aaaa1111", "bbbb2222"]);
});

test("an absent projection with unequal lengths skips every result instead of throwing", () => {
	const event = turnEnd({
		toolResults: [toolResult({ toolCallId: "call-1" }), toolResult({ toolCallId: "call-2" })],
		toolResultEntryIds: ["aaaa1111"],
	});

	expect(toToolOutputCandidates(event, new Map())).toEqual([]);
});

test("a result with no projected match and no usable fallback is skipped", () => {
	const event = turnEnd({
		toolResults: [toolResult({ toolCallId: "call-9" })],
		toolResultEntryIds: ["aaaa1111"],
		contextEntries: [projected("bbbb2222", "call-2")],
	});

	expect(toToolOutputCandidates(event, new Map())).toEqual([]);
});

test("a call whose arguments were recorded carries its summary, and a miss carries none", () => {
	const event = turnEnd({
		toolResults: [toolResult({ toolCallId: "call-1" }), toolResult({ toolCallId: "call-2" })],
		contextEntries: [projected("aaaa1111", "call-1"), projected("bbbb2222", "call-2")],
	});

	const candidates = toToolOutputCandidates(event, new Map([["call-2", '{"command":"ls"}']]));

	expect(candidates.map(({ argsSummary }) => argsSummary)).toEqual(["", '{"command":"ls"}']);
});

test("one text block is the raw text verbatim", () => {
	const event = turnEnd({
		toolResults: [toolResult({ content: [{ type: "text", text: "a\nb" }] })],
		contextEntries: [projected("aaaa1111", "call-1")],
	});

	expect(toToolOutputCandidates(event, new Map())[0].rawText).toBe("a\nb");
});

test("two text blocks join with one newline", () => {
	const event = turnEnd({
		toolResults: [
			toolResult({
				content: [
					{ type: "text", text: "a" },
					{ type: "text", text: "b" },
				],
			}),
		],
		contextEntries: [projected("aaaa1111", "call-1")],
	});

	expect(toToolOutputCandidates(event, new Map())[0].rawText).toBe("a\nb");
});

test("three text blocks, the middle one empty, join as a\n\nb", () => {
	const event = turnEnd({
		toolResults: [
			toolResult({
				content: [
					{ type: "text", text: "a" },
					{ type: "text", text: "" },
					{ type: "text", text: "b" },
				],
			}),
		],
		contextEntries: [projected("aaaa1111", "call-1")],
	});

	expect(toToolOutputCandidates(event, new Map())[0].rawText).toBe("a\n\nb");
});

test("an image-only result carries no raw text", () => {
	const event = turnEnd({
		toolResults: [toolResult({ content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] })],
		contextEntries: [projected("aaaa1111", "call-1")],
	});

	expect(toToolOutputCandidates(event, new Map())[0].rawText).toBe("");
});

test("one empty text block carries no raw text", () => {
	const event = turnEnd({
		toolResults: [toolResult({ content: [{ type: "text", text: "" }] })],
		contextEntries: [projected("aaaa1111", "call-1")],
	});

	expect(toToolOutputCandidates(event, new Map())[0].rawText).toBe("");
});

test("two empty text blocks carry no raw text rather than a lone newline", () => {
	const event = turnEnd({
		toolResults: [
			toolResult({
				content: [
					{ type: "text", text: "" },
					{ type: "text", text: "" },
				],
			}),
		],
		contextEntries: [projected("aaaa1111", "call-1")],
	});

	expect(toToolOutputCandidates(event, new Map())[0].rawText).toBe("");
});

test("whitespace-only text is kept as text", () => {
	const event = turnEnd({
		toolResults: [toolResult({ content: [{ type: "text", text: "   " }] })],
		contextEntries: [projected("aaaa1111", "call-1")],
	});

	expect(toToolOutputCandidates(event, new Map())[0].rawText).toBe("   ");
});

test("the tool name and error state carry through", () => {
	const event = turnEnd({
		toolResults: [toolResult({ toolName: "grep", isError: true })],
		contextEntries: [projected("aaaa1111", "call-1")],
	});

	const [candidate] = toToolOutputCandidates(event, new Map());

	expect(candidate.toolName).toBe("grep");
	expect(candidate.isError).toBe(true);
});

test("a 36-character entry id comes back whole", () => {
	const id = "01234567-89ab-cdef-0123-456789abcdef";
	const event = turnEnd({
		toolResults: [toolResult()],
		contextEntries: [projected(id, "call-1")],
	});

	expect(toToolOutputCandidates(event, new Map())[0].entryId).toBe(id);
});

test("the results' order is preserved", () => {
	const event = turnEnd({
		toolResults: [
			toolResult({ toolCallId: "call-2", toolName: "second" }),
			toolResult({ toolCallId: "call-1", toolName: "first" }),
		],
		contextEntries: [projected("aaaa1111", "call-1"), projected("bbbb2222", "call-2")],
	});

	const candidates = toToolOutputCandidates(event, new Map());

	expect(candidates.map(({ toolName }) => toolName)).toEqual(["second", "first"]);
	expect(candidates.map(({ entryId }) => entryId)).toEqual(["bbbb2222", "aaaa1111"]);
});

test("one item settles as a side-store record followed by its replacement", () => {
	const batch = [item("aaaa1111")];

	const drafts = toSettlementDrafts(batch, new Map());

	expect(drafts).toEqual([
		{ type: "custom", customType: TAIKNR_ARCHIVE_BATCH_TYPE, data: [persisted("aaaa1111")] },
		{
			type: "context_edit",
			targetId: "aaaa1111",
			replacement: { content: [{ type: "text", text: "[archived aaaa1111]" }] },
		},
	]);
});

test("the record carries every item field but the text, in item order", () => {
	const batch = [item("aaaa1111"), item("bbbb2222")];

	const drafts = toSettlementDrafts(batch, new Map());
	const record = drafts[0] as { data: Omit<ArchivedItem, "rawText">[] };

	expect(record.data).toEqual([persisted("aaaa1111"), persisted("bbbb2222")]);
});

test("a text block and an image block become the stub followed by the image", () => {
	const image = { type: "image", data: "AAAA", mimeType: "image/png" };

	const drafts = toSettlementDrafts(
		[item("aaaa1111")],
		new Map([["aaaa1111", [{ type: "text", text: "raw" }, image]]]),
	);

	expect(replacementContent(drafts[1])).toEqual([{ type: "text", text: "[archived aaaa1111]" }, image]);
});

test("text blocks around an image are all dropped, leaving the stub and the image", () => {
	const image = { type: "image", data: "AAAA", mimeType: "image/png" };

	const drafts = toSettlementDrafts(
		[item("aaaa1111")],
		new Map([["aaaa1111", [{ type: "text", text: "before" }, image, { type: "text", text: "after" }]]]),
	);

	expect(replacementContent(drafts[1])).toEqual([{ type: "text", text: "[archived aaaa1111]" }, image]);
});

test("the preserved blocks keep their original relative order", () => {
	const first = { type: "image", data: "AAAA", mimeType: "image/png" };
	const second = { type: "image", data: "BBBB", mimeType: "image/png" };

	const drafts = toSettlementDrafts(
		[item("aaaa1111")],
		new Map([["aaaa1111", [first, { type: "text", text: "between" }, second]]]),
	);

	expect(replacementContent(drafts[1])).toEqual([{ type: "text", text: "[archived aaaa1111]" }, first, second]);
});

test("an item with no recorded content settles as the stub alone", () => {
	const drafts = toSettlementDrafts([item("aaaa1111")], new Map());

	expect(replacementContent(drafts[1])).toEqual([{ type: "text", text: "[archived aaaa1111]" }]);
});

test("three items produce one record and three replacements in item order", () => {
	const batch = [item("aaaa1111"), item("bbbb2222"), item("cccc3333")];

	const drafts = toSettlementDrafts(batch, new Map());

	expect(drafts).toHaveLength(4);
	expect(drafts[0]).toMatchObject({ type: "custom", customType: TAIKNR_ARCHIVE_BATCH_TYPE });
	expect(drafts.slice(1).map((draft) => (draft as { targetId: string }).targetId)).toEqual([
		"aaaa1111",
		"bbbb2222",
		"cccc3333",
	]);
});

test("a settlement writes one taiknr-archive-batch entry whose items carry no rawText", () => {
	const drafts = toSettlementDrafts([item("aaaa1111")], new Map());
	const record = drafts[0] as { type: "custom"; customType: string; data: Record<string, unknown>[] };

	// The literal, so a rename of the constant cannot make this pass.
	expect(record.customType).toBe("taiknr-archive-batch");
	expect(Object.keys(record.data[0])).toEqual([
		"id",
		"toolName",
		"argsSummary",
		"isError",
		"stub",
		"stubSize",
		"outputSize",
		"measured",
	]);
	expect(Object.hasOwn(record.data[0], "rawText")).toBe(false);
});

test("a measured cache write and a stubbed turn are written, and an absent one stays absent", () => {
	const measured = { ...item("aaaa1111"), cacheWriteCost: 0.25, stubbedAtTurn: 4 };

	const drafts = toSettlementDrafts([measured, item("bbbb2222")], new Map());
	const record = drafts[0] as { data: Record<string, unknown>[] };

	expect(Object.keys(record.data[0])).toEqual([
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
	]);
	expect(Object.hasOwn(record.data[1], "cacheWriteCost")).toBe(false);
	expect(Object.hasOwn(record.data[1], "stubbedAtTurn")).toBe(false);
});

test("a settlement's text-less record reaches the file, and the reopened item rebuilds the staged text", () => {
	withSessionDirectory((directory) => {
		const manager = SessionManager.create(directory, directory);
		manager.appendMessage({ role: "user", content: "run it", timestamp: 0 });
		const content: ToolResult["content"] = [
			{ type: "text", text: "a" },
			{ type: "text", text: "" },
			{ type: "text", text: "b\ud800c" },
			{ type: "image", data: "AAAA", mimeType: "image/png" },
		];
		const result = toolResult({ content });
		const id = manager.appendMessage(result);
		const [candidate] = toToolOutputCandidates(
			turnEnd({ toolResults: [result], contextEntries: [projected(id, result.toolCallId)] }),
			new Map(),
		);

		const drafts = toSettlementDrafts([item(candidate.entryId)], new Map());
		const record = drafts[0] as { type: "custom"; customType: string; data: Omit<ArchivedItem, "rawText">[] };
		manager.appendCustomEntry(record.customType, record.data);
		const sessionFile = requiredPath(manager.getSessionFile(), "the session file");

		const line = readFileSync(sessionFile, "utf8")
			.split("\n")
			.find((text) => text.includes('"taiknr-archive-batch"'));
		if (line === undefined) throw new Error("expected a taiknr-archive-batch line in the file");
		const written = (JSON.parse(line) as { data: Record<string, unknown>[] }).data[0];
		expect(Object.keys(written)).toEqual(Object.keys(persisted("aaaa1111")));
		expect(Object.hasOwn(written, "rawText")).toBe(false);

		const reopened = SessionManager.open(sessionFile);
		const [[rebuilt]] = readArchiveBatchesFromBranch(reopened.getBranch());
		expect(rebuilt.rawText).toBe("a\n\nb\ud800c");
		expect(rebuilt.rawText).toBe(candidate.rawText);
	});
});

test("an empty batch produces no drafts", () => {
	expect(toSettlementDrafts([], new Map())).toEqual([]);
});

test("two side-store entries on a branch yield two batches in branch order", () => {
	const manager = SessionManager.inMemory();
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [item("aaaa1111")]);
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [item("bbbb2222"), item("cccc3333")]);

	const batches = readArchiveBatchesFromBranch(manager.getBranch());

	expect(batches.map((batch) => batch.map(({ id }) => id))).toEqual([["aaaa1111"], ["bbbb2222", "cccc3333"]]);
});

test("a branch with no side-store entry yields no batches", () => {
	const manager = SessionManager.inMemory();

	expect(readArchiveBatchesFromBranch(manager.getBranch())).toEqual([]);
});

test("entries of another type contribute nothing", () => {
	const manager = SessionManager.inMemory();
	const messageId = manager.appendMessage(toolResult());
	manager.appendContextEdit(messageId, { content: [{ type: "text", text: "redacted" }] });
	manager.appendCustomEntry("some-other-extension", [item("aaaa1111")]);
	manager.appendCompaction("summary", null, 100);

	expect(readArchiveBatchesFromBranch(manager.getBranch())).toEqual([]);
});

test("data that is a string is skipped whole", () => {
	const manager = SessionManager.inMemory();
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, "not a batch");

	expect(readArchiveBatchesFromBranch(manager.getBranch())).toEqual([]);
});

test("empty data is skipped whole", () => {
	const manager = SessionManager.inMemory();
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, []);

	expect(readArchiveBatchesFromBranch(manager.getBranch())).toEqual([]);
});

test("absent data is skipped whole", () => {
	const manager = SessionManager.inMemory();
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE);

	expect(readArchiveBatchesFromBranch(manager.getBranch())).toEqual([]);
});

test("one bad item skips its whole batch, well-formed neighbours included", () => {
	const manager = SessionManager.inMemory();
	const missingErrorState = { id: "bbbb2222", toolName: "bash", argsSummary: "", stub: "s", rawText: "r" };
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [item("aaaa1111"), missingErrorState, item("cccc3333")]);

	expect(readArchiveBatchesFromBranch(manager.getBranch())).toEqual([]);
});

test("a malformed entry beside a well-formed one keeps only the well-formed batch", () => {
	const manager = SessionManager.inMemory();
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, ["not an item"]);
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [item("aaaa1111")]);

	expect(readArchiveBatchesFromBranch(manager.getBranch())).toEqual([[item("aaaa1111")]]);
});

test("a taiknr-side-store entry written before this change still reads with its inline text", () => {
	const manager = SessionManager.inMemory();
	// The literal, not the constant: a rename of the constant must not keep this read alive.
	manager.appendCustomEntry("taiknr-side-store", [item("aaaa1111", "the original output")]);

	expect(readArchiveBatchesFromBranch(manager.getBranch())).toEqual([[item("aaaa1111", "the original output")]]);
});

test("a taiknr-side-store item missing only rawText skips its whole entry", () => {
	const manager = SessionManager.inMemory();
	const { rawText: _text, ...withoutText } = item("aaaa1111");
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [withoutText]);

	expect(readArchiveBatchesFromBranch(manager.getBranch())).toEqual([]);
});

test("an item carrying a property the shape does not name is still read", () => {
	const manager = SessionManager.inMemory();
	const withTimestamp = { ...item("aaaa1111"), archivedAt: "2026-11-14T00:00:00.000Z" };
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [withTimestamp]);

	expect(readArchiveBatchesFromBranch(manager.getBranch())).toEqual([[withTimestamp]]);
});

test("an empty id fails the guard", () => {
	const manager = SessionManager.inMemory();
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [{ ...item("aaaa1111"), id: "" }]);

	expect(readArchiveBatchesFromBranch(manager.getBranch())).toEqual([]);
});

test("a missing tool name fails the guard", () => {
	const manager = SessionManager.inMemory();
	const { toolName: _dropped, ...withoutToolName } = item("aaaa1111");
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [withoutToolName]);

	expect(readArchiveBatchesFromBranch(manager.getBranch())).toEqual([]);
});

test("a non-string stub fails the guard", () => {
	const manager = SessionManager.inMemory();
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [{ ...item("aaaa1111"), stub: 42 }]);

	expect(readArchiveBatchesFromBranch(manager.getBranch())).toEqual([]);
});

test("a non-boolean error state fails the guard", () => {
	const manager = SessionManager.inMemory();
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [{ ...item("aaaa1111"), isError: "false" }]);

	expect(readArchiveBatchesFromBranch(manager.getBranch())).toEqual([]);
});

test("two entries carrying one id both survive, the later one last", () => {
	const manager = SessionManager.inMemory();
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [item("aaaa1111", "root")]);
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [item("aaaa1111", "leaf")]);

	const batches = readArchiveBatchesFromBranch(manager.getBranch());

	expect(batches.map(([only]) => only.rawText)).toEqual(["root", "leaf"]);
});

/** The blocks a `context_edit` replacement may carry. */
type EditableBlock = TurnEndEvent["toolResults"][number]["content"][number];

/** The replacement content a settlement writes for `id`: the stub's text block, then the original's. */
function stubContent(id: string, ...rest: EditableBlock[]) {
	return { content: [{ type: "text" as const, text: `[archived ${id}]` }, ...rest] };
}

/** A context_edit entry targeting `targetId`, built rather than appended so it can sit off a branch. */
function edit(targetId: string, replacement: ContextEditEntry["replacement"]): SessionEntry {
	return { type: "context_edit", id: `edit-of-${targetId}`, parentId: null, timestamp: "", targetId, replacement };
}

/** A side-store entry carrying `data`, built rather than appended. */
function sideStore(data: unknown): SessionEntry {
	return {
		type: "custom",
		id: "custom-entry",
		parentId: null,
		timestamp: "",
		customType: TAIKNR_SIDE_STORE_TYPE,
		data,
	};
}

test("a new-type entry with one bad item is skipped whole, its good neighbours too", () => {
	const manager = SessionManager.inMemory();
	const ids = ["call-1", "call-2", "call-3"].map((toolCallId) => manager.appendMessage(toolResult({ toolCallId })));
	const { isError: _dropped, ...withoutErrorState } = item(ids[1]);
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [item(ids[0]), withoutErrorState, item(ids[2])]);
	for (const id of ids) manager.appendContextEdit(id, stubContent(id));

	expect(readEligibleArchivedIds(manager.getBranch())).toEqual(new Set());
	expect(readArchiveBatchesFromBranch(manager.getBranch())).toEqual([]);
});

test("a new-type item is eligible with content null when its stub's edit is the latest", () => {
	type ToolResultContent = ToolResult["content"];
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage(toolResult({ content: null as unknown as ToolResultContent }));
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [item(id)]);
	manager.appendContextEdit(id, stubContent(id));

	expect(readEligibleArchivedIds(manager.getBranch())).toEqual(new Set([id]));
});

test("an item whose latest edit is taiknr's stub is eligible", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage(toolResult());
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [item(id)]);
	manager.appendContextEdit(id, stubContent(id));

	expect(readEligibleArchivedIds(manager.getBranch())).toEqual(new Set([id]));
});

test("an item whose latest edit carries foreign content is ineligible", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage(toolResult());
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [item(id)]);
	manager.appendContextEdit(id, { content: [{ type: "text", text: "redacted" }] });

	expect(readEligibleArchivedIds(manager.getBranch())).toEqual(new Set());
});

test("an item whose entry is off the active branch is ineligible", () => {
	const entries = [sideStore([item("aaaa1111")]), edit("aaaa1111", stubContent("aaaa1111"))];

	expect(readEligibleArchivedIds(entries)).toEqual(new Set());
});

test("an item with no context_edit is ineligible", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage(toolResult());
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [item(id)]);

	expect(readEligibleArchivedIds(manager.getBranch())).toEqual(new Set());
});

test("a stub followed by the image the output carried leaves the item eligible", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage(toolResult());
	const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [item(id)]);
	manager.appendContextEdit(id, stubContent(id, image));

	expect(readEligibleArchivedIds(manager.getBranch())).toEqual(new Set([id]));
});

test("empty entries yield an empty set", () => {
	expect(readEligibleArchivedIds([])).toEqual(new Set());
});

test("a null replacement makes the item ineligible", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage(toolResult());
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [item(id)]);
	manager.appendContextEdit(id, null);

	expect(readEligibleArchivedIds(manager.getBranch())).toEqual(new Set());
});

test("the latest of several edits decides, and a stub landing last makes the item eligible", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage(toolResult());
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [item(id)]);
	manager.appendContextEdit(id, stubContent(id));
	manager.appendContextEdit(id, { content: [{ type: "text", text: "redacted" }] });

	expect(readEligibleArchivedIds(manager.getBranch())).toEqual(new Set());

	manager.appendContextEdit(id, stubContent(id));

	expect(readEligibleArchivedIds(manager.getBranch())).toEqual(new Set([id]));
});

test("a malformed batch contributes no item, so its edit makes nothing eligible", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage(toolResult());
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, ["not an item"]);
	manager.appendContextEdit(id, stubContent(id));

	expect(readEligibleArchivedIds(manager.getBranch())).toEqual(new Set());
});

/** A path pi types as possibly absent, failed on rather than opened as nothing. */
function requiredPath(path: string | undefined, what: string): string {
	if (path === undefined) throw new Error(`expected ${what}`);
	return path;
}

/** A directory a file-backed session case owns, removed when the case ends. */
function withSessionDirectory(run: (directory: string) => void): void {
	const directory = mkdtempSync(join(tmpdir(), "taiknr-side-store-"));
	try {
		run(directory);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

// --- rebuilding a new-type item's text from the branch ------------------------------------------

test("a new-type item rebuilds from the branch's text blocks, ignoring the image block", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage(
		toolResult({
			content: [
				{ type: "text", text: "a" },
				{ type: "image", data: "AAAA", mimeType: "image/png" },
				{ type: "text", text: "b" },
			],
		}),
	);
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persisted(id)]);

	expect(readArchiveBatchesFromBranch(manager.getBranch())).toEqual([[{ ...persisted(id), rawText: "a\nb" }]]);
});

test("the rebuild reads the branch's raw content, not the stub a context_edit left", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage(toolResult({ content: [{ type: "text", text: "the original output" }] }));
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persisted(id)]);
	manager.appendContextEdit(id, stubContent(id));

	expect(readArchiveBatchesFromBranch(manager.getBranch())).toEqual([
		[{ ...persisted(id), rawText: "the original output" }],
	]);
});

test("a stray rawText on a new-type item loses to the branch's text", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage(toolResult({ content: [{ type: "text", text: "from the branch" }] }));
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [{ ...persisted(id), rawText: "stale" }]);

	expect(readArchiveBatchesFromBranch(manager.getBranch())).toEqual([
		[{ ...persisted(id), rawText: "from the branch" }],
	]);
});

test("a new-type item carrying a property the shape does not name is still read", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage(toolResult());
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [{ ...persisted(id), archivedAt: "2026-11-14T00:00:00.000Z" }]);

	const [[only]] = readArchiveBatchesFromBranch(manager.getBranch());

	expect(only).toMatchObject({ id, rawText: "out" });
});

test("a new-type item with no matching tool result is skipped alone, its sibling loaded", () => {
	const manager = SessionManager.inMemory();
	const keptId = manager.appendMessage(toolResult({ content: [{ type: "text", text: "second" }] }));
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persisted("missing0"), persisted(keptId)]);

	expect(readArchiveBatchesFromBranch(manager.getBranch())).toEqual([[{ ...persisted(keptId), rawText: "second" }]]);
});

test("null content, non-array content and an empty rebuild each skip the item alone", () => {
	type ToolResultContent = ToolResult["content"];
	const cases: [string, ToolResultContent][] = [
		["null content", null as unknown as ToolResultContent],
		["non-array content", "not blocks" as unknown as ToolResultContent],
		["one null block", [null] as unknown as ToolResultContent],
		["a null text", [{ type: "text", text: null }] as unknown as ToolResultContent],
		["empty text blocks", [{ type: "text", text: "" }]],
		["an image only", [{ type: "image", data: "AAAA", mimeType: "image/png" }]],
	];
	for (const [name, content] of cases) {
		const manager = SessionManager.inMemory();
		const id = manager.appendMessage(toolResult({ content }));
		manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persisted(id)]);

		expect(readArchiveBatchesFromBranch(manager.getBranch()), name).toEqual([]);
	}
});

test("a content array holding a null beside a text block rebuilds from the text block", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage(
		toolResult({ content: [null, { type: "text", text: "x" }] as unknown as ToolResult["content"] }),
	);
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persisted(id)]);

	expect(readArchiveBatchesFromBranch(manager.getBranch())).toEqual([[{ ...persisted(id), rawText: "x" }]]);
});

test("a batch all of whose items are unresolved contributes no batch", () => {
	const manager = SessionManager.inMemory();
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persisted("aaaa1111"), persisted("bbbb2222")]);

	expect(readArchiveBatchesFromBranch(manager.getBranch())).toEqual([]);
});

test("non-array new-type data is skipped whole beside a well-formed entry", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage(toolResult({ content: [{ type: "text", text: "kept" }] }));
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, "not a batch");
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persisted(id)]);

	expect(readArchiveBatchesFromBranch(manager.getBranch())).toEqual([[{ ...persisted(id), rawText: "kept" }]]);
});

test("both entry types fold in branch order, the nearer leaf winning either way", () => {
	for (const legacyFirst of [true, false]) {
		const manager = SessionManager.inMemory();
		const id = manager.appendMessage(toolResult({ content: [{ type: "text", text: "from the branch" }] }));
		const legacy = () => manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [item(id, "from the legacy item")]);
		const batch = () => manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persisted(id)]);
		if (legacyFirst) legacy();
		batch();
		if (!legacyFirst) legacy();
		const store = new InMemoryArchiveStore();

		hydrateArchiveStore(readArchiveBatchesFromBranch(manager.getBranch()), store, createPiSizeEstimatorAdapter());

		const expected = legacyFirst ? "from the branch" : "from the legacy item";
		expect(store.get(id)?.rawText, `legacyFirst: ${legacyFirst}`).toBe(expected);
	}
});

test("an unresolved new-type item near the leaf leaves the older legacy item standing", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage(toolResult({ content: null as unknown as ToolResult["content"] }));
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [item(id, "from the legacy item")]);
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persisted(id)]);
	const store = new InMemoryArchiveStore();

	hydrateArchiveStore(readArchiveBatchesFromBranch(manager.getBranch()), store, createPiSizeEstimatorAdapter());

	expect(store.getAll()).toEqual([item(id, "from the legacy item")]);
});

// --- the file-backed round trip and a fork -------------------------------------------------------

test("a text-less record already in the file rebuilds on open without the writer", () => {
	withSessionDirectory((directory) => {
		const manager = SessionManager.create(directory, directory);
		manager.appendMessage({ role: "user", content: "run it", timestamp: 0 });
		const id = manager.appendMessage(toolResult({ content: [{ type: "text", text: "kept" }] }));
		// The literal, as an older build of this one wrote it: this read never needs the constant.
		manager.appendCustomEntry("taiknr-archive-batch", [persisted(id)]);

		const reopened = SessionManager.open(requiredPath(manager.getSessionFile(), "the session file"));

		expect(readArchiveBatchesFromBranch(reopened.getBranch())).toEqual([[{ ...persisted(id), rawText: "kept" }]]);
	});
});

test("a fork of a branch carrying a new-type record hydrates the same item", () => {
	withSessionDirectory((directory) => {
		const manager = SessionManager.create(directory, directory);
		const rootId = manager.appendMessage({ role: "user", content: "root", timestamp: 0 });
		manager.appendMessage(toolResult({ toolCallId: "call-0", content: [{ type: "text", text: "left behind" }] }));
		manager.branch(rootId);
		const forkedId = manager.appendMessage(
			toolResult({ toolCallId: "call-1", content: [{ type: "text", text: "forked" }] }),
		);
		manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persisted(forkedId)]);
		const leaf = manager.appendMessage({ role: "user", content: "leaf", timestamp: 0 });

		const forked = SessionManager.open(requiredPath(manager.createBranchedSession(leaf), "the forked session file"));

		const callIds = forked
			.getEntries()
			.flatMap((entry) =>
				entry.type === "message" && entry.message.role === "toolResult" ? [entry.message.toolCallId] : [],
			);
		expect(callIds).toEqual(["call-1"]);
		expect(readArchiveBatchesFromBranch(forked.getBranch())).toEqual([[{ ...persisted(forkedId), rawText: "forked" }]]);
	});
});

// --- the pre-anchor stub set the context count's figure already carries --------------------------

/** An item as a batch carries it, with the stub a case wants compared. */
function withStub(id: string, stub: string): ArchivedItem {
	return { ...item(id), stub };
}

/** An item as a `taiknr-archive-batch` record carries it, with the stub a case wants compared. */
function persistedWithStub(id: string, stub: string): Omit<ArchivedItem, "rawText"> {
	const { rawText: _text, ...rest } = withStub(id, stub);
	return rest;
}

/** A branch's entry positions by id, the index space `anchorPosition` is in. */
function positionOf(branch: readonly SessionEntry[], id: string): number {
	return branch.findIndex((entry) => entry.id === id);
}

test("B1 a pre-compaction stub stays in the count when another extension edits the item after the compaction", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage(toolResult());
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persisted(id)]);
	manager.appendContextEdit(id, stubContent(id));
	const compaction = manager.appendCompaction("summary", id, 100);
	manager.appendContextEdit(id, { content: [{ type: "text", text: "redacted" }] });
	const branch = manager.getBranch();

	expect(readStubbedInCountIds(branch, positionOf(branch, compaction))).toEqual(new Set([id]));
});

test("B2 an item committed after the compaction is out of the count at that compaction", () => {
	const manager = SessionManager.inMemory();
	const prompt = manager.appendMessage({ role: "user", content: "go", timestamp: 0 });
	manager.appendCompaction("summary", prompt, 100);
	const id = manager.appendMessage(toolResult());
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persisted(id)]);
	manager.appendContextEdit(id, stubContent(id));
	const branch = manager.getBranch();

	expect(readStubbedInCountIds(branch, positionOf(branch, prompt))).toEqual(new Set());
});

test("B3 an item whose latest edit before the anchor carries the stub is in the count", () => {
	const manager = SessionManager.inMemory();
	const carried = manager.appendMessage(toolResult({ toolCallId: "call-1" }));
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persisted(carried)]);
	manager.appendContextEdit(carried, stubContent(carried));
	const anchor = manager.appendMessage({ role: "user", content: "next", timestamp: 0 });
	const later = manager.appendMessage(toolResult({ toolCallId: "call-2" }));
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persisted(later)]);
	manager.appendContextEdit(later, stubContent(later));
	const branch = manager.getBranch();

	expect(readStubbedInCountIds(branch, positionOf(branch, anchor))).toEqual(new Set([carried]));
});

test("B4 an item whose latest edit before the anchor replaces the stub is out of the count", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage(toolResult());
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persisted(id)]);
	manager.appendContextEdit(id, stubContent(id));
	manager.appendContextEdit(id, { content: [{ type: "text", text: "redacted" }] });
	const branch = manager.getBranch();

	expect(readStubbedInCountIds(branch, branch.length)).toEqual(new Set());
});

test("B5 a foreign edit before the anchor that keeps the stub first still counts as stubbed", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage(toolResult());
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persisted(id)]);
	manager.appendContextEdit(id, stubContent(id));
	manager.appendContextEdit(id, stubContent(id, { type: "image", data: "AAAA", mimeType: "image/png" }));
	const branch = manager.getBranch();

	expect(readStubbedInCountIds(branch, branch.length)).toEqual(new Set([id]));
});

test("B6 both batch types own an item's stub, and the nearest one decides", () => {
	const nearestNew = SessionManager.inMemory();
	const id = nearestNew.appendMessage(toolResult());
	nearestNew.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [withStub(id, "[first]")]);
	nearestNew.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persistedWithStub(id, "[second]")]);
	nearestNew.appendContextEdit(id, { content: [{ type: "text", text: "[second]" }] });
	const newTypeBranch = nearestNew.getBranch();

	expect(readStubbedInCountIds(newTypeBranch, newTypeBranch.length)).toEqual(new Set([id]));

	const nearestOld = SessionManager.inMemory();
	const other = nearestOld.appendMessage(toolResult());
	nearestOld.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persistedWithStub(other, "[second]")]);
	nearestOld.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [withStub(other, "[first]")]);
	nearestOld.appendContextEdit(other, { content: [{ type: "text", text: "[second]" }] });
	const oldTypeBranch = nearestOld.getBranch();

	expect(readStubbedInCountIds(oldTypeBranch, oldTypeBranch.length)).toEqual(new Set());
});

test("B6 a target with no batch entry is out of the count, and so is an empty branch", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage(toolResult());
	manager.appendContextEdit(id, stubContent(id));
	const branch = manager.getBranch();

	expect(readStubbedInCountIds(branch, branch.length)).toEqual(new Set());
	expect(readStubbedInCountIds([], 0)).toEqual(new Set());
});

test("B6 a malformed batch owns no stub, and a null tool result's content is never read", () => {
	type ToolResultContent = ToolResult["content"];
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage(toolResult({ content: null as unknown as ToolResultContent }));
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, ["not an item"]);
	manager.appendContextEdit(id, stubContent(id));
	const branch = manager.getBranch();

	expect(readStubbedInCountIds(branch, branch.length)).toEqual(new Set());
});
