import type { Usage as PiUsage } from "@earendil-works/pi-ai";
import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { readContextUsage } from "../../../src/infra/adapters/pi-context-usage-adapter.js";
import { createContextStub } from "../../support/fake-pi.js";

const STAMP = "2026-01-01T00:00:00.000Z";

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

function assistant(
	id: string,
	usage: PiUsage,
	stopReason: Extract<SessionMessageEntry["message"], { role: "assistant" }>["stopReason"] = "stop",
): SessionMessageEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: STAMP,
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

function compaction(id: string, firstKeptEntryId: string): SessionEntry {
	return { type: "compaction", id, parentId: null, timestamp: STAMP, summary: "s", firstKeptEntryId, tokensBefore: 0 };
}

test("a valid response's settled count is pi's calculateContextTokens of its usage", () => {
	const branch = [assistant("a1", piUsage(1200))];
	const reading = readContextUsage(createContextStub({ cwd: "/tmp", trusted: false, branch, contextWindow: 10_000 }));
	expect(reading).toEqual({ tokens: 1200, window: 10_000 });
});

test("the settled count wins over pi's estimate when both exist", () => {
	const branch = [assistant("a1", piUsage(1200))];
	const reading = readContextUsage(
		createContextStub({ cwd: "/tmp", trusted: false, branch, contextWindow: 10_000, tokens: 1300 }),
	);
	expect(reading.tokens).toBe(1200);
});

test("a response's totalTokens wins over its four counts when it is set", () => {
	const branch = [assistant("a1", piUsage(1200, 1500))];
	const reading = readContextUsage(createContextStub({ cwd: "/tmp", trusted: false, branch, contextWindow: 10_000 }));
	expect(reading.tokens).toBe(1500);
});

test("an aborted, errored or zero-usage response is skipped and the earlier count stands", () => {
	const branch = [
		assistant("a1", piUsage(1200)),
		assistant("a2", piUsage(900), "aborted"),
		assistant("a3", piUsage(800), "error"),
		assistant("a4", piUsage(0)),
	];
	const reading = readContextUsage(createContextStub({ cwd: "/tmp", trusted: false, branch, contextWindow: 10_000 }));
	expect(reading.tokens).toBe(1200);
});

test("a compaction between the head and the last response keeps the pre-compaction count", () => {
	const branch = [assistant("a1", piUsage(1200)), compaction("k1", "a1")];
	const reading = readContextUsage(createContextStub({ cwd: "/tmp", trusted: false, branch, contextWindow: 10_000 }));
	expect(reading).toEqual({ tokens: 1200, window: 10_000 });
});

test("a compaction with no valid response anywhere falls back to pi's null, and the window still stands", () => {
	const branch = [compaction("k1", "a1")];
	const reading = readContextUsage(createContextStub({ cwd: "/tmp", trusted: false, branch, contextWindow: 10_000 }));
	expect(reading).toEqual({ tokens: null, window: 10_000 });
});

test("with no valid response the fallback is pi's own estimate", () => {
	const branch = [assistant("a1", piUsage(1200), "aborted")];
	const reading = readContextUsage(
		createContextStub({ cwd: "/tmp", trusted: false, branch, contextWindow: 10_000, tokens: 1300 }),
	);
	expect(reading).toEqual({ tokens: 1300, window: 10_000 });
});

test("with no window the host reports no usage and both values are null", () => {
	const reading = readContextUsage(createContextStub({ cwd: "/tmp", trusted: false, branch: [] }));
	expect(reading).toEqual({ tokens: null, window: null });
});
