import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Usage as PiUsage } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	type ExtensionContext,
	type SessionEntry,
	SessionManager,
	type SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ArchivedToolOutput } from "../../../src/domain/archived-output.js";
import type { PathEntry } from "../../../src/domain/path-entry.js";
import { TAIKNR_ARCHIVE_BATCH_TYPE, TAIKNR_SIDE_STORE_TYPE } from "../../../src/infra/adapters/pi-archive-adapter.js";
import { extractLatestUserPrompt } from "../../../src/infra/adapters/pi-context-adapter.js";
import {
	createPiBranchReader,
	createSessionReader,
	readPiTotal,
} from "../../../src/infra/adapters/pi-session-totals-adapter.js";
import { installClassifierGuard, writeClassifierAgentConfig } from "../../support/classifier-guard.js";
import { createContextStub } from "../../support/fake-pi.js";
import { sessionHarness } from "../../support/session-harness.js";

const STAMP = "2026-01-01T00:00:00.000Z";

/** A pi usage whose four counts are set and whose cost is what the provider reported. */
function piUsage(
	input: number,
	cost: number,
	counts: { output?: number; cacheRead?: number; cacheWrite?: number } = {},
): PiUsage {
	const output = counts.output ?? 0;
	const cacheRead = counts.cacheRead ?? 0;
	const cacheWrite = counts.cacheWrite ?? 0;
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

/** A branch entry's shared fields. */
function base(id: string, parentId: string | null = null) {
	return { id, parentId, timestamp: STAMP };
}

function userEntry(id: string, text: string): SessionMessageEntry {
	return { ...base(id), type: "message", message: { role: "user", content: text, timestamp: 0 } };
}

function assistantEntry(
	id: string,
	usage: PiUsage,
	stopReason: Extract<SessionMessageEntry["message"], { role: "assistant" }>["stopReason"] = "stop",
): SessionMessageEntry {
	return {
		...base(id),
		type: "message",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-opus-5-5",
			usage,
			stopReason,
			timestamp: 0,
		},
	};
}

function toolResultEntry(
	id: string,
	content: Extract<SessionMessageEntry["message"], { role: "toolResult" }>["content"],
): SessionMessageEntry {
	return {
		...base(id),
		type: "message",
		message: { role: "toolResult", toolCallId: "call-1", toolName: "big_out", content, isError: false, timestamp: 0 },
	};
}

function bashEntry(id: string): SessionMessageEntry {
	return {
		...base(id),
		type: "message",
		message: {
			role: "bashExecution",
			command: "ls",
			output: "x",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: 0,
		},
	};
}

function compaction(id: string, firstKeptEntryId: string, usage?: PiUsage): SessionEntry {
	return { ...base(id), type: "compaction", summary: "s", firstKeptEntryId, tokensBefore: 10, usage };
}

function branchSummary(id: string, usage?: PiUsage): SessionEntry {
	return { ...base(id), type: "branch_summary", fromId: "a", summary: "s", usage };
}

function usageEntry(id: string, kind: string, usage: PiUsage): SessionEntry {
	return { ...base(id), type: "usage", kind, provider: "anthropic", model: "claude-opus-5-5", usage };
}

function modelChange(id: string): SessionEntry {
	return { ...base(id), type: "model_change", provider: "anthropic", modelId: "claude-opus-5-5" };
}

function thinkingChange(id: string): SessionEntry {
	return { ...base(id), type: "thinking_level_change", thinkingLevel: "high" };
}

function customMessage(id: string): SessionEntry {
	return {
		...base(id),
		type: "custom_message",
		customType: "note",
		content: "hello",
		display: true,
	};
}

function contextEdit(id: string, targetId: string, replacement: { content: string } | null): SessionEntry {
	return { ...base(id), type: "context_edit", targetId, replacement };
}

function customEntry(id: string, customType: string, data: unknown): SessionEntry {
	return { ...base(id), type: "custom", customType, data };
}

/** A context whose branch and file are the entries the case gives. */
function contextOf(branch: SessionEntry[], entries: SessionEntry[] = branch): ExtensionContext {
	return createContextStub({ cwd: "/tmp", trusted: false, branch, entries });
}

/** The branch as the session reader's own path, which is the only way production reads it. */
function pathOf(branch: SessionEntry[]): PathEntry[] {
	return createSessionReader(createContextStub({ cwd: "/work", trusted: false, branch })).path();
}

// --- the file's totals -------------------------------------------------------------------------

test("an empty file totals zero and nothing", () => {
	expect(readPiTotal([])).toEqual({ tokens: 0, costDollars: 0 });
});

test("a file holding only one kind counts that kind", () => {
	const totals = readPiTotal([usageEntry("u1", "cache_warm", piUsage(40, 0.4))]);
	expect(totals).toEqual({ tokens: 40, costDollars: 0.4 });
});

test("an aborted or errored assistant message is counted", () => {
	const file = [assistantEntry("a1", piUsage(10, 0.1), "aborted"), assistantEntry("a2", piUsage(20, 0.2), "error")];
	expect(readPiTotal(file)).toEqual({ tokens: 30, costDollars: 0.30000000000000004 });
});

test("a usage entry such as cache_warm is counted", () => {
	const file = [assistantEntry("a1", piUsage(10, 0.1)), usageEntry("u1", "cache_warm", piUsage(40, 0.4))];
	expect(readPiTotal(file)).toEqual({ tokens: 50, costDollars: 0.5 });
});

test("the sum is the file's, so an off-branch assistant entry counts", () => {
	const branch = [assistantEntry("a1", piUsage(10, 0.1))];
	const file = [...branch, assistantEntry("a2", piUsage(20, 0.2))];
	expect(readPiTotal(file)).toEqual({ tokens: 30, costDollars: 0.30000000000000004 });
});

test("a captured branch reader stays fixed as the live branch advances", () => {
	const batch = [{ id: "t1", stub: "s", rawText: "x", toolName: "big_out", argsSummary: "", isError: false }];
	const branch = [userEntry("u1", "hello"), customEntry("c1", TAIKNR_SIDE_STORE_TYPE, batch)];
	const captured = [...branch];
	const fixed = createPiBranchReader(() => captured);
	const context = contextOf(branch);
	context.sessionManager.getBranch = () => [...branch];
	const live = createSessionReader(context);
	expect(fixed.path()).toEqual(live.path());
	expect(fixed.sideStoreBatches()).toEqual(live.sideStoreBatches());
	expect(fixed.sideStoreBatches()).toEqual([batch]);
	branch.push(userEntry("u2", "later"), customEntry("c2", TAIKNR_SIDE_STORE_TYPE, batch));
	expect(fixed.path().map((entry) => entry.id)).toEqual(["u1", "c1"]);
	expect(fixed.sideStoreBatches()).toEqual([batch]);
	expect(live.path().map((entry) => entry.id)).toEqual(["u1", "c1", "u2", "c2"]);
	expect(live.sideStoreBatches()).toEqual([batch, batch]);
});

// --- the path's plain entries ------------------------------------------------------------------

test("an assistant entry's contextTokens is pi's calculateContextTokens of its usage", () => {
	const path = pathOf([assistantEntry("a1", piUsage(1200, 0.1))]);
	expect(path[0]).toMatchObject({ kind: "assistant", contextTokens: 1200 });
});

test("an assistant entry's totalTokens is used when it is set", () => {
	const usage = { ...piUsage(1200, 0.1), totalTokens: 1500 };
	const path = pathOf([assistantEntry("a1", usage)]);
	expect(path[0]).toMatchObject({ kind: "assistant", contextTokens: 1500 });
});

test("A34 the session reader's path carries the assistant entry a rebuild reads", () => {
	const path = pathOf([assistantEntry("a1", piUsage(200, 0), "aborted")]);

	expect(path[0]).toMatchObject({
		kind: "assistant",
		id: "a1",
		provider: "anthropic",
		model: "claude-opus-5-5",
		stopReason: "aborted",
		timestampMs: Date.parse(STAMP),
		usage: { input: 200, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
});

test("a zero-usage assistant entry is omitted when a null edit targets it and not otherwise", () => {
	const assistant = assistantEntry("a1", piUsage(0, 0));
	const edited = pathOf([assistant, contextEdit("e1", "a1", null)]);
	expect(edited[0]).toMatchObject({ kind: "assistant", omitted: true });
	const unedited = pathOf([assistant, contextEdit("e1", "a1", { content: "replaced" })]);
	expect(unedited[0]).toMatchObject({ kind: "assistant", omitted: false });
});

test("a custom message and a message map to their own kinds", () => {
	const path = pathOf([userEntry("u1", "hi"), customMessage("c1")]);
	expect(path.map((entry) => entry.kind)).toEqual(["user", "customMessage"]);
});

test("a cache_warm entry maps to cacheWarm wherever it sits", () => {
	const path = pathOf([
		usageEntry("w1", "cache_warm", piUsage(40, 0.4)),
		userEntry("u1", "hi"),
		usageEntry("w2", "cache_warm", piUsage(80, 0.8)),
	]);
	expect(path.map((entry) => entry.kind)).toEqual(["cacheWarm", "user", "cacheWarm"]);
	expect(path[0]).toMatchObject({ usage: { input: 40, costTotal: 0.4 } });
});

test("each compaction's firstKeptEntryId resolves to an entry on the path", () => {
	const path = pathOf([
		userEntry("u1", "hi"),
		compaction("k1", "u1"),
		userEntry("u2", "again"),
		compaction("k2", "u2"),
	]);
	const ids = new Set(path.map((entry) => entry.id));
	const kept = path.flatMap((entry) => (entry.kind === "compaction" ? [entry.firstKeptEntryId] : []));
	expect(kept).toEqual(["u1", "u2"]);
	for (const id of kept) expect(ids.has(id)).toBe(true);
});

test("a tool result carrying an image block is flagged as a non-text block", () => {
	const path = pathOf([
		toolResultEntry("t1", [
			{ type: "text", text: "x" },
			{ type: "image", data: "AA==", mimeType: "image/png" },
		]),
		toolResultEntry("t2", [{ type: "text", text: "x" }]),
	]);
	expect(path[0]).toMatchObject({ kind: "toolResult", hasNonTextBlock: true });
	expect(path[1]).toMatchObject({ kind: "toolResult", hasNonTextBlock: false });
});

test("a tool result with null content has no non-text block, and a malformed block counts as one", () => {
	// Pi's `Message` type forbids both shapes, and a hand-edited or older file can carry them.
	type ToolResultContent = Extract<SessionMessageEntry["message"], { role: "toolResult" }>["content"];
	const path = pathOf([
		toolResultEntry("t1", null as unknown as ToolResultContent),
		toolResultEntry("t2", [null] as unknown as ToolResultContent),
		toolResultEntry("t3", [{ type: "text", text: null }] as unknown as ToolResultContent),
	]);
	// A non-array content holds no blocks; a non-object member or a non-string text is not a text block.
	expect(path[0]).toMatchObject({ kind: "toolResult", hasNonTextBlock: false });
	expect(path[1]).toMatchObject({ kind: "toolResult", hasNonTextBlock: true });
	expect(path[2]).toMatchObject({ kind: "toolResult", hasNonTextBlock: true });
});

test("a usage entry of another kind, a thinking-level change and a model change map to other kinds", () => {
	const path = pathOf([
		usageEntry("u1", "cache_miss", piUsage(1, 0.1)),
		thinkingChange("h1"),
		modelChange("m1"),
		branchSummary("b1"),
	]);
	expect(path.map((entry) => entry.kind)).toEqual(["other", "other", "modelChange", "branchSummary"]);
});

test("a bashExecution message maps to otherMessage", () => {
	const path = pathOf([bashEntry("b1")]);
	expect(path[0]).toMatchObject({ kind: "otherMessage" });
});

test("both of a compaction's neighbours are assistant entries and keep their order", () => {
	const path = pathOf([
		assistantEntry("a1", piUsage(10, 0.1)),
		compaction("k1", "a1"),
		assistantEntry("a2", piUsage(20, 0.2)),
	]);
	expect(path.map((entry) => entry.kind)).toEqual(["assistant", "compaction", "assistant"]);
});

// --- the reader's two keys and its side-store batches ------------------------------------------

test("latestPromptKey is extractLatestUserPrompt's key for the same branch", () => {
	const branch = [userEntry("u1", "first"), assistantEntry("a1", piUsage(10, 0.1)), userEntry("u2", "why?")];
	const messages = branch.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
	expect(createSessionReader(contextOf(branch)).latestPromptKey()).toBe(extractLatestUserPrompt(messages)?.promptKey);
});

test("newestAssistantEntryId is the newest assistant entry's id", () => {
	const branch = [
		assistantEntry("a1", piUsage(10, 0.1)),
		userEntry("u2", "again"),
		assistantEntry("a2", piUsage(20, 0.2)),
	];
	expect(createSessionReader(contextOf(branch)).newestAssistantEntryId()).toBe("a2");
});

test("sideStoreBatches skips a malformed batch and reads a valid one back", () => {
	const batch: ArchivedToolOutput[] = [
		{ id: "t1", stub: "s", rawText: "x", toolName: "big_out", argsSummary: "", isError: false },
	];
	const branch = [
		customEntry("c1", TAIKNR_SIDE_STORE_TYPE, { not: "a batch" }),
		customEntry("c2", TAIKNR_SIDE_STORE_TYPE, batch),
	];
	expect(createSessionReader(contextOf(branch)).sideStoreBatches()).toEqual([batch]);
});

/** A tool-result message a real session manager persists, carrying one text block. */
function toolResultMessage(toolCallId: string, text: string) {
	return {
		role: "toolResult" as const,
		toolCallId,
		toolName: "big_out",
		content: [{ type: "text" as const, text }],
		isError: false,
		timestamp: 0,
	};
}

/** An item as a `taiknr-archive-batch` record carries it: its base fields, with no text. */
function persistedItem(id: string) {
	return { id, stub: "s", toolName: "big_out", argsSummary: "", isError: false };
}

test("sideStoreBatches reads the branch, so a new-type entry on an abandoned branch is absent", () => {
	const manager = SessionManager.inMemory();
	const rootId = manager.appendMessage({ role: "user", content: "root", timestamp: 0 });
	const abandonedId = manager.appendMessage(toolResultMessage("call-0", "abandoned"));
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persistedItem(abandonedId)]);
	manager.branch(rootId);
	const keptId = manager.appendMessage(toolResultMessage("call-1", "kept"));
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persistedItem(keptId)]);

	expect(createSessionReader(contextOf(manager.getBranch(), manager.getEntries())).sideStoreBatches()).toEqual([
		[{ ...persistedItem(keptId), rawText: "kept" }],
	]);
});

test("sideStoreBatches rebuilds only from tool results on the branch, not from the whole file", () => {
	const manager = SessionManager.inMemory();
	const rootId = manager.appendMessage({ role: "user", content: "root", timestamp: 0 });
	const abandonedId = manager.appendMessage(toolResultMessage("call-0", "abandoned"));
	manager.branch(rootId);
	const keptId = manager.appendMessage(toolResultMessage("call-1", "kept"));
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persistedItem(abandonedId), persistedItem(keptId)]);

	expect(createSessionReader(contextOf(manager.getBranch(), manager.getEntries())).sideStoreBatches()).toEqual([
		[{ ...persistedItem(keptId), rawText: "kept" }],
	]);
});

// --- the pin over a real session ---------------------------------------------------------------

let originalAgentDir: string | undefined;
let workDirectory: string;
let agentDirectory: string;

beforeEach(() => {
	originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	workDirectory = mkdtempSync(join(tmpdir(), "taiknr-session-totals-"));
	agentDirectory = mkdtempSync(join(tmpdir(), "taiknr-session-totals-agent-"));
	mkdirSync(workDirectory, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDirectory;
	installClassifierGuard();
	writeClassifierAgentConfig(agentDirectory);
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	rmSync(workDirectory, { recursive: true, force: true });
	rmSync(agentDirectory, { recursive: true, force: true });
});

test("the sum equals pi's own session totals over a real session", async () => {
	const { session } = await sessionHarness({ workDirectory, agentDirectory });
	const manager = session.sessionManager;
	// One entry of each kind, each with a cost and input count no other kind carries.
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		usage: piUsage(10, 0.1),
		stopReason: "stop",
		timestamp: 0,
	});
	manager.appendMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "big_out",
		content: [{ type: "text", text: "x" }],
		isError: false,
		usage: piUsage(20, 0.2),
		timestamp: 0,
	});
	const firstKept = manager.getLeafId();
	manager.appendCompaction("s", firstKept, 10, undefined, false, piUsage(40, 0.4));
	manager.branchWithSummary(manager.getLeafId(), "s", undefined, false, piUsage(80, 0.8));
	manager.appendUsage("cache_warm", "anthropic", "claude-opus-5-5", piUsage(160, 1.6));

	const stats = (session as AgentSession).getSessionStats();
	const totals = readPiTotal(manager.getEntries());
	expect(totals.tokens).toBe(stats.tokens.total);
	expect(totals.costDollars).toBe(stats.cost);
});
