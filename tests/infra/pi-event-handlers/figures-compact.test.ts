import {
	buildSessionProjection,
	estimateTokens,
	type SessionEntry,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { registerFiguresCompactHandler } from "../../../src/infra/pi-event-handlers/figures-compact.js";
import { branchWithResponse, figuresHarness } from "../../support/figures-harness.js";

test("with no display installed the reading is never evaluated and nothing is pushed", () => {
	const { pushed, fire } = figuresHarness(registerFiguresCompactHandler, { hostReadsThrow: true });

	expect(fire).not.toThrow();
	expect(pushed).toEqual([]);
});

test("with a display installed one figure set carries the host's readings", () => {
	const { pushed, contextReads, fire } = figuresHarness(registerFiguresCompactHandler, {
		installed: true,
		branch: branchWithResponse(1_050, 0.25),
		contextWindow: 200_000,
	});

	fire();

	expect(contextReads).toHaveBeenCalledTimes(1);
	expect(pushed).toHaveLength(1);
	expect(pushed[0]?.contextTokens).toBe(1_050);
	expect(pushed[0]?.contextPercent).toBeCloseTo(0.525, 9);
	expect(pushed[0]?.trueTotalDollars).toBeCloseTo(0.25, 9);
});

test("a reading that throws reaches the caller, because nothing catches it here", () => {
	const { fire } = figuresHarness(registerFiguresCompactHandler, { installed: true, hostReadsThrow: true });

	expect(fire).toThrow("an instrument read the host while it was off");
});

/** A pi usage whose four counts sum to `total`. */
function piUsage(total: number) {
	return {
		input: total,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: total,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** pi's own post-compaction estimate at a compaction entry: the oracle the pushed count is compared to. */
function estimateAt(branch: SessionEntry[], compactionId: string): number {
	const messages = buildSessionProjection(branch, compactionId).messages;
	return messages.reduce((sum, message) => sum + estimateTokens(message), 0);
}

/** A real branch whose leaf is a compaction, with the stale pre-compaction count behind it. */
function compactedSession(): { manager: SessionManager; compactionId: string } {
	const manager = SessionManager.inMemory();
	const prompt = manager.appendMessage({ role: "user", content: "go and read the file", timestamp: 0 });
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		usage: piUsage(4_800),
		stopReason: "stop",
		timestamp: 0,
	});
	const compactionId = manager.appendCompaction("history summary", prompt, 4_800);
	return { manager, compactionId };
}

test("the push after a compaction carries pi's estimate at that compaction, not the pre-compaction count", () => {
	const { manager, compactionId } = compactedSession();
	const branch = manager.getBranch();
	const { pushed, fire } = figuresHarness(registerFiguresCompactHandler, {
		installed: true,
		branch,
		contextWindow: 200_000,
		tokens: 4_800,
	});

	fire();

	const estimate = estimateAt(branch, compactionId);
	expect(pushed[0]?.contextTokens).toBe(estimate);
	expect(pushed[0]?.contextPercent).toBeCloseTo((estimate / 200_000) * 100, 9);
});

test("a compaction with no usable window pushes the estimate and 0 percent", () => {
	const { manager, compactionId } = compactedSession();
	const branch = manager.getBranch();
	const { pushed, fire } = figuresHarness(registerFiguresCompactHandler, { installed: true, branch });

	fire();

	expect(pushed[0]?.contextTokens).toBe(estimateAt(branch, compactionId));
	expect(pushed[0]?.contextPercent).toBe(0);
});
