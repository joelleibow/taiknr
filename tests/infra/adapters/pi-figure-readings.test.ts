import type { Usage as PiUsage } from "@earendil-works/pi-ai";
import {
	buildSessionProjection,
	estimateTokens,
	type SessionManager,
	SessionManager as SessionManagerClass,
} from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import type { ArchivedItem } from "../../../src/domain/archived-output.js";
import { TAIKNR_ARCHIVE_BATCH_TYPE, TAIKNR_SIDE_STORE_TYPE } from "../../../src/infra/adapters/pi-archive-adapter.js";
import { readFigureReadings, readFigureReadingsFromEntries } from "../../../src/infra/adapters/pi-figure-readings.js";
import { createContextStub } from "../../support/fake-pi.js";
import { item } from "../../support/figures-harness.js";

/** A real session manager, so a compaction anchor's own projection can walk the branch. */
function branchOf(): SessionManager {
	return SessionManagerClass.inMemory();
}

/** An archived item whose stub a branch's edit carries. */
function archived(id: string): ArchivedItem {
	return { ...item(id, 0, 0), stub: `[archived ${id}]` };
}

/** The blocks a `context_edit` replacement carries: taiknr's stub alone. */
function stubContent(id: string) {
	return { content: [{ type: "text" as const, text: `[archived ${id}]` }] };
}

/** The readings over the branch as it stands, with the stub's window and host count a case wants. */
function readingsAt(manager: SessionManager, options: { contextWindow?: number; tokens?: number | null } = {}) {
	const ctx = createContextStub({
		cwd: "/work",
		trusted: false,
		branch: manager.getBranch(),
		contextWindow: options.contextWindow,
		tokens: options.tokens,
	});
	return { ctx, readings: readFigureReadings(ctx) };
}

test("one branch's entries give the eligible set, its tool-result ids, the context reading and pi's total", () => {
	const manager = branchOf();
	const carried = manager.appendMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [{ type: "text", text: "out" }],
		isError: false,
		timestamp: 0,
	});
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [archived(carried)]);
	manager.appendContextEdit(carried, stubContent(carried));
	const pending = manager.appendMessage({
		role: "toolResult",
		toolCallId: "call-2",
		toolName: "bash",
		content: [{ type: "text", text: "out" }],
		isError: false,
		timestamp: 0,
	});
	const usage: PiUsage = {
		input: 1_200,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 1_200,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 },
	};
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		usage,
		stopReason: "stop",
		timestamp: 0,
	});

	const { readings } = readingsAt(manager, { contextWindow: 10_000 });

	expect([...readings.eligibleIds]).toEqual([carried]);
	expect([...readings.pathToolResultIds]).toEqual([carried, pending]);
	expect(readings.context).toEqual({ tokens: 1_200, window: 10_000 });
	expect([...readings.stubbedInCount]).toEqual([carried]);
	expect(readings.piTotal).toEqual({ tokens: 1_200, costDollars: 0.25 });
});

test("the count's anchor decides which committed stubs the figure already carries", () => {
	const manager = branchOf();
	const beforeCompaction = manager.appendMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [{ type: "text", text: "out" }],
		isError: false,
		timestamp: 0,
	});
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [archived(beforeCompaction)]);
	manager.appendContextEdit(beforeCompaction, stubContent(beforeCompaction));
	const prompt = manager.appendMessage({ role: "user", content: "go", timestamp: 0 });
	const compactionId = manager.appendCompaction("history summary", prompt, 1_000);
	const afterCompaction = manager.appendMessage({
		role: "toolResult",
		toolCallId: "call-2",
		toolName: "bash",
		content: [{ type: "text", text: "out" }],
		isError: false,
		timestamp: 0,
	});
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [archived(afterCompaction)]);
	manager.appendContextEdit(afterCompaction, stubContent(afterCompaction));
	manager.appendMessage({ role: "user", content: "a later sizeable prompt ".repeat(100), timestamp: 0 });

	const { readings } = readingsAt(manager, { contextWindow: 10_000 });
	const branch = manager.getBranch();
	const expected = buildSessionProjection(branch, compactionId).messages.reduce(
		(sum, message) => sum + estimateTokens(message),
		0,
	);
	expect(readings.context.tokens).toBe(expected);

	// The anchor is the compaction, so the item committed after it is not one the count carries a stub for.
	expect([...readings.stubbedInCount]).toEqual([beforeCompaction]);
});

test("captured branch gives context while the file includes abandoned usage", () => {
	const manager = branchOf();
	const root = manager.appendMessage({ role: "user", content: "hello", timestamp: 0 });
	manager.appendUsage("cache_warm", "p", "m", {
		input: 25,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 25,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 2 },
	});
	manager.branch(root);
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "anthropic-messages",
		provider: "p",
		model: "m",
		stopReason: "stop",
		timestamp: 0,
		usage: {
			input: 12,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 12,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
		},
	});
	const branch = manager.getBranch();
	const entries = manager.getEntries();
	const ctx = createContextStub({ cwd: "/work", trusted: false, branch, entries, contextWindow: 500, tokens: 42 });
	const branchRead = vi.spyOn(ctx.sessionManager, "getBranch");
	const fileRead = vi.spyOn(ctx.sessionManager, "getEntries");
	const usageRead = vi.spyOn(ctx, "getContextUsage");
	const readings = readFigureReadingsFromEntries(ctx, branch, entries);
	expect(readings.context).toEqual({ tokens: 12, window: 500 });
	expect(readings.piTotal).toEqual({ tokens: 37, costDollars: 3 });
	expect(branchRead).toHaveBeenCalledTimes(0);
	expect(fileRead).toHaveBeenCalledTimes(0);
	expect(usageRead).toHaveBeenCalledTimes(1);
	readFigureReadings(ctx);
	expect(branchRead).toHaveBeenCalledTimes(1);
	expect(fileRead).toHaveBeenCalledTimes(1);
	expect(usageRead).toHaveBeenCalledTimes(2);
});

test("an aborted reply with usage after a commit keeps the count on the earlier response and the item out of the stubs", () => {
	const manager = branchOf();
	manager.appendMessage({ role: "user", content: "go", timestamp: 0 });
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		usage: {
			input: 1_200,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1_200,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	});
	const committed = manager.appendMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [{ type: "text", text: "out" }],
		isError: false,
		timestamp: 0,
	});
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [archived(committed)]);
	manager.appendContextEdit(committed, stubContent(committed));
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		usage: {
			input: 900,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 900,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "aborted",
		timestamp: 0,
	});

	const { readings } = readingsAt(manager, { contextWindow: 10_000 });

	expect(readings.context.tokens).toBe(1_200);
	expect([...readings.stubbedInCount]).toEqual([]);
});

test("the branch is read once, and the one anchor serves the count and the stub set", () => {
	const manager = branchOf();
	manager.appendMessage({ role: "user", content: "go", timestamp: 0 });
	const { ctx } = readingsAt(manager, { contextWindow: 10_000 });
	const spy = vi.spyOn(ctx.sessionManager, "getBranch");

	readFigureReadings(ctx);

	expect(spy).toHaveBeenCalledTimes(1);
});

test("a host read that throws reaches the caller, because nothing catches it here", () => {
	const ctx = createContextStub({ cwd: "/work", trusted: false, hostReadsThrow: true });

	expect(() => readFigureReadings(ctx)).toThrow("an instrument read the host while it was off");
});

test("an empty branch reads an empty stub set and no eligible item", () => {
	const manager = branchOf();

	const { readings } = readingsAt(manager, { contextWindow: 10_000 });

	expect([...readings.stubbedInCount]).toEqual([]);
	expect([...readings.eligibleIds]).toEqual([]);
	expect(readings.pathToolResultIds.size).toBe(0);
});
