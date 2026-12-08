import type { Usage as PiUsage } from "@earendil-works/pi-ai";
import {
	buildSessionProjection,
	calculateContextTokens,
	estimateTokens,
	type SessionEntry,
	type SessionManager,
	SessionManager as SessionManagerClass,
	type SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import {
	type ContextAnchor,
	estimateMessagesTokens,
	readContextAnchor,
	readContextUsage,
} from "../../../src/infra/adapters/pi-context-usage-adapter.js";
import { createContextStub } from "../../support/fake-pi.js";

/** A pi usage whose four counts sum to `total`, with `totalTokens` either set or zero. */
function piUsage(total: number, totalTokens = 0): PiUsage {
	return {
		input: total,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** A real session manager, so pi's own projection can walk every branch a case appends. */
function branchOf(): SessionManager {
	return SessionManagerClass.inMemory();
}

function appendUser(manager: SessionManager, text: string): string {
	return manager.appendMessage({ role: "user", content: text, timestamp: 0 });
}

function appendAssistant(
	manager: SessionManager,
	usage: PiUsage,
	stopReason: Extract<SessionMessageEntry["message"], { role: "assistant" }>["stopReason"] = "stop",
): string {
	return manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		usage,
		stopReason,
		timestamp: 0,
	});
}

function appendToolResult(manager: SessionManager, toolCallId: string): string {
	return manager.appendMessage({
		role: "toolResult",
		toolCallId,
		toolName: "bash",
		content: [{ type: "text", text: "out" }],
		isError: false,
		timestamp: 0,
	});
}

/** pi's own count at a compaction entry: the oracle every post-compaction reading is compared to. */
function estimateAt(branch: SessionEntry[], compactionId: string): number {
	return estimateMessagesTokens(buildSessionProjection(branch, compactionId).messages);
}

/** The anchor and the reading a case asserts on, over the branch as it stands. */
function readAt(
	manager: SessionManager,
	options: { contextWindow?: number | null; tokens?: number | null; branch?: SessionEntry[] } = {},
): { branch: SessionEntry[]; anchor: ContextAnchor; reading: { tokens: number | null; window: number | null } } {
	const branch = options.branch ?? manager.getBranch();
	const anchor = readContextAnchor(branch);
	const ctx = createContextStub({
		cwd: "/tmp",
		trusted: false,
		branch,
		contextWindow: options.contextWindow ?? undefined,
		tokens: options.tokens,
	});
	return { branch, anchor, reading: readContextUsage(ctx, branch, anchor) };
}

/** One branch holding a compaction with no valid response after it: its kept range starts at the prompt. */
function compactedBranch(): { manager: SessionManager; compactionId: string; firstKeptId: string } {
	const manager = branchOf();
	appendUser(manager, "go");
	appendAssistant(manager, piUsage(5_000));
	appendToolResult(manager, "call-1");
	const firstKeptId = manager.getBranch()[0].id;
	const compactionId = manager.appendCompaction("history summary", firstKeptId, 5_000);
	return { manager, compactionId, firstKeptId };
}

test("A1 a valid response's settled count is pi's calculateContextTokens of its usage", () => {
	const manager = branchOf();
	appendUser(manager, "go");
	appendAssistant(manager, piUsage(1_200));

	const { branch, anchor, reading } = readAt(manager, { contextWindow: 10_000 });

	expect(anchor).toEqual({ kind: "response", position: branch.length - 1, usage: piUsage(1_200) });
	expect(reading).toEqual({ tokens: calculateContextTokens(piUsage(1_200)), window: 10_000 });
});

test("A1 a response's totalTokens wins over its four counts when it is set", () => {
	const manager = branchOf();
	appendUser(manager, "go");
	appendAssistant(manager, piUsage(1_200, 1_500));

	expect(readAt(manager, { contextWindow: 10_000 }).reading.tokens).toBe(1_500);
});

test("A1 the settled count wins over pi's moving estimate when both exist", () => {
	const manager = branchOf();
	appendUser(manager, "go");
	appendAssistant(manager, piUsage(1_200));

	expect(readAt(manager, { contextWindow: 10_000, tokens: 1_300 }).reading.tokens).toBe(1_200);
});

test("A2 the estimate holds still while prompts, tool results and edits append after the compaction", () => {
	const { manager, compactionId } = compactedBranch();
	const read = () => readAt(manager, { contextWindow: 10_000 });
	const estimate = estimateAt(manager.getBranch(), compactionId);

	expect(read().reading.tokens).toBe(estimate);

	appendUser(manager, "a follow-up prompt");
	expect(read().anchor.kind).toBe("compaction");
	expect(read().reading.tokens).toBe(estimate);

	const resultId = appendToolResult(manager, "call-2");
	expect(read().reading.tokens).toBe(estimate);

	manager.appendContextEdit(resultId, { content: [{ type: "text", text: "[archived]" }] });
	expect(read().reading.tokens).toBe(estimate);
});

test("A3 the first valid response after a compaction is the settled count", () => {
	const { manager, compactionId } = compactedBranch();
	const estimate = estimateAt(manager.getBranch(), compactionId);
	expect(readAt(manager, { contextWindow: 10_000 }).reading.tokens).toBe(estimate);

	appendUser(manager, "a follow-up prompt");
	appendAssistant(manager, piUsage(900));

	const { branch, anchor, reading } = readAt(manager, { contextWindow: 10_000 });

	expect(anchor).toEqual({ kind: "response", position: branch.length - 1, usage: piUsage(900) });
	expect(reading.tokens).toBe(calculateContextTokens(piUsage(900)));
});

test("A4 with no compaction and no valid response the leaf anchor carries pi's own count", () => {
	const manager = branchOf();
	appendUser(manager, "go");
	appendAssistant(manager, piUsage(1_200), "aborted");

	const { branch, anchor, reading } = readAt(manager, { contextWindow: 10_000, tokens: 1_300 });

	expect(anchor).toEqual({ kind: "leaf", position: branch.length });
	expect(reading).toEqual({ tokens: 1_300, window: 10_000 });
});

test("A5 an aborted, errored or zero-usage reply after a compaction keeps the estimate", () => {
	for (const reply of [
		(manager: SessionManager) => appendAssistant(manager, piUsage(900), "aborted"),
		(manager: SessionManager) => appendAssistant(manager, piUsage(800), "error"),
		(manager: SessionManager) => appendAssistant(manager, piUsage(0)),
	]) {
		const { manager, compactionId } = compactedBranch();
		reply(manager);

		const { anchor, reading } = readAt(manager, { contextWindow: 10_000 });

		expect(anchor.kind).toBe("compaction");
		expect(reading.tokens).toBe(estimateAt(manager.getBranch(), compactionId));
	}
});

test("A6 an aborted reply carrying usage after a valid reply keeps the earlier response", () => {
	const manager = branchOf();
	appendUser(manager, "go");
	const valid = appendAssistant(manager, piUsage(1_200));
	appendAssistant(manager, piUsage(900), "aborted");
	appendAssistant(manager, piUsage(800), "error");
	appendAssistant(manager, piUsage(0));

	const { branch, anchor, reading } = readAt(manager, { contextWindow: 10_000 });

	expect(anchor).toEqual({
		kind: "response",
		position: branch.findIndex((entry) => entry.id === valid),
		usage: piUsage(1_200),
	});
	expect(reading.tokens).toBe(1_200);
});

test("A7 the latest of two compactions decides, even with a valid response between them", () => {
	const manager = branchOf();
	const prompt = appendUser(manager, "go");
	appendAssistant(manager, piUsage(5_000));
	manager.appendCompaction("first summary", prompt, 5_000);
	const secondPrompt = appendUser(manager, "again");
	appendAssistant(manager, piUsage(700));
	const latest = manager.appendCompaction("second summary", secondPrompt, 4_000);

	const { branch, anchor, reading } = readAt(manager, { contextWindow: 10_000 });

	expect(anchor).toEqual({ kind: "compaction", position: branch.findIndex((entry) => entry.id === latest) });
	expect(reading.tokens).toBe(estimateAt(branch, latest));
});

test("A8 a leaf after a compaction reads the estimate, and one before it the normal rule", () => {
	const manager = branchOf();
	const prompt = appendUser(manager, "go");
	const beforeCompaction = appendAssistant(manager, piUsage(1_200));
	const compaction = manager.appendCompaction("history summary", prompt, 5_000);

	const after = readAt(manager, { contextWindow: 10_000 });
	expect(after.anchor).toEqual({ kind: "compaction", position: after.branch.findIndex(({ id }) => id === compaction) });
	expect(after.reading.tokens).toBe(estimateAt(after.branch, compaction));

	const before = readAt(manager, {
		contextWindow: 10_000,
		branch: manager.getBranch(beforeCompaction),
	});
	expect(before.anchor).toEqual({ kind: "response", position: 1, usage: piUsage(1_200) });
	expect(before.reading.tokens).toBe(calculateContextTokens(piUsage(1_200)));
});

test("A9 a compaction whose summary and kept messages estimate to nothing publishes 0 tokens", () => {
	const manager = branchOf();
	const compaction = manager.appendCompaction("", null, 100);

	const { branch, anchor, reading } = readAt(manager, { contextWindow: 10_000 });

	expect(anchor).toEqual({ kind: "compaction", position: branch.findIndex(({ id }) => id === compaction) });
	expect(reading.tokens).toBe(estimateAt(branch, compaction));
	expect(reading.tokens).toBe(0);
});

test("A10 the window is forwarded exactly as the host gave it", () => {
	const { manager } = compactedBranch();

	const windows: (number | null)[] = [null, 0, -1, Number.NaN];

	expect(windows.map((window) => readAt(manager, { contextWindow: window }).reading.window)).toEqual(windows);
	expect(readAt(manager).reading.window).toBeNull();
});

test("A10 a leaf anchor with no host count publishes null, and no window publishes null", () => {
	const manager = branchOf();
	appendUser(manager, "go");

	expect(readAt(manager, { contextWindow: 10_000 }).reading).toEqual({ tokens: null, window: 10_000 });
	expect(readAt(manager).reading).toEqual({ tokens: null, window: null });
});

test("A11 estimateMessagesTokens is pi's own estimateTokens summed over the messages", () => {
	const { manager, compactionId } = compactedBranch();
	const messages = buildSessionProjection(manager.getBranch(), compactionId).messages;

	expect(messages.length).toBeGreaterThan(0);
	expect(estimateMessagesTokens(messages)).toBe(
		messages.reduce((sum: number, message) => sum + estimateTokens(message), 0),
	);
	expect(estimateMessagesTokens([])).toBe(0);
});

test("A13 a host read that throws reaches the caller, because nothing catches it here", () => {
	expect(() =>
		readContextUsage(createContextStub({ cwd: "/tmp", trusted: false, hostReadsThrow: true }), [], {
			kind: "leaf",
			position: 0,
		}),
	).toThrow("an instrument read the host while it was off");
});
