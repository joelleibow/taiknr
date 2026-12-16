import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ContextWithSystemEvent, type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import taiknr from "../../../src/app/extension/taiknr.js";
import { CONFIG_FILE_NAME } from "../../../src/config/taiknr-config.js";
import { TAIKNR_ROUND_RECORD_TYPE } from "../../../src/domain/conversation-record.js";
import { TAIKNR_SIDE_STORE_TYPE } from "../../../src/infra/adapters/pi-archive-adapter.js";
import { createContextStub, createFakePi, type FakePi } from "../../support/fake-pi.js";
import {
	createSummarizerFake,
	SUMMARIZER_TEST_MODEL,
	SUMMARIZER_TEST_PROVIDER,
} from "../../support/summarizer-fake.js";

type Messages = ContextWithSystemEvent["messages"];

const MODEL = { api: "typesafe-system-one", provider: "test-provider", id: "test-model" };

/** The two words the scoring request's task text puts before a summary. */
const SUMMARY_HEADING = "Conversation summary:";

let agentDirectory: string;
let workDirectory: string;
let originalAgentDirectory: string | undefined;

beforeEach(() => {
	originalAgentDirectory = process.env.PI_CODING_AGENT_DIR;
	agentDirectory = mkdtempSync(join(tmpdir(), "taiknr-registration-order-"));
	workDirectory = mkdtempSync(join(tmpdir(), "taiknr-registration-order-work-"));
	process.env.PI_CODING_AGENT_DIR = agentDirectory;
	// The switch's own read is stubbed away, so the summary in flight is the only summary there is.
	writeFileSync(
		join(agentDirectory, CONFIG_FILE_NAME),
		JSON.stringify({
			decisionThreshold: 0,
			defaultDecisionModelProvider: "test-provider",
			defaultDecisionModel: "test-model",
			conversationSummaryEnabled: true,
			conversationSummaryProvider: SUMMARIZER_TEST_PROVIDER,
			conversationSummaryModel: SUMMARIZER_TEST_MODEL,
		}),
	);
});

afterEach(() => {
	if (originalAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDirectory;
	rmSync(agentDirectory, { recursive: true, force: true });
	rmSync(workDirectory, { recursive: true, force: true });
});

/** What a stubbed `classify` answers: every question it was asked, at 0.9. */
function answered(context: unknown) {
	const { questions } = context as { questions: Record<string, unknown> };
	return {
		stopReason: "stop",
		answers: Object.fromEntries(Object.keys(questions).map((id) => [id, { type: "bool", probability: 0.9 }])),
	};
}

/** A prompt whose timestamp tells one key from the next. */
function prompt(text: string, timestamp = 1000) {
	return { role: "user" as const, content: [{ type: "text" as const, text }], timestamp };
}

/**
 * The branch the factory's handlers read: one carried archived item and one assistant message, no user
 * prompt. The item's two sizes are what its held-back figure is measured from.
 */
function branchOf() {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [{ type: "text" as const, text: "raw" }],
		isError: false,
		timestamp: 0,
	});
	const stub = `[archived ${id}]`;
	manager.appendCustomEntry("taiknr-side-store", [
		{
			id,
			toolName: "bash",
			argsSummary: "",
			stub,
			rawText: "x",
			isError: false,
			stubSize: 40,
			outputSize: 1000,
			measured: false,
		},
	]);
	manager.appendContextEdit(id, { content: [{ type: "text", text: stub }] });
	const assistantId = manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "done" }],
		api: "openai-completions",
		provider: "test-provider",
		model: "test-model",
		usage: {
			input: 10,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 12,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	});
	return { branch: manager.getBranch(), assistantId };
}

/**
 * The factory's own registrations, driven as pi drives them: every handler for an event runs in
 * registration order, and an async handler is awaited before the next one starts.
 */
function drive() {
	const fake = createFakePi();
	const summarizer = createSummarizerFake();
	const signals: boolean[] = [];
	const requests: string[] = [];
	const classify = vi.fn((_model: unknown, context: unknown) => {
		signals.push(summarizer.calls[0]?.options.signal?.aborted === true);
		requests.push(JSON.stringify(context));
		return Promise.resolve(answered(context));
	});
	const { branch, assistantId } = branchOf();
	const ctx = createContextStub({
		cwd: workDirectory,
		trusted: false,
		branch,
		contextWindow: 200_000,
		modelRegistry: { ...summarizer.modelRegistry, findOfType: vi.fn(() => MODEL), classify },
	});
	// A pair's order is read off these two effects: the entries a handler appends, and what it posts
	// on the bus, each recorded as it happens.
	const order: string[] = [];
	const appendEntry = fake.pi.appendEntry.bind(fake.pi);
	fake.pi.appendEntry = (customType: string, data?: unknown) => {
		order.push(`append:${customType}`);
		appendEntry(customType, data);
	};
	const emit = fake.pi.events.emit.bind(fake.pi.events);
	fake.pi.events.emit = (channel: string, data: unknown) => {
		order.push(`emit:${(data as { field?: string }).field ?? channel}`);
		emit(channel, data);
	};
	taiknr(fake.pi);

	const dispatch = async (event: string, payload: unknown) => {
		for (const registration of fake.registered.filter(({ event: name }) => name === event)) {
			await registration.handler(payload, ctx);
		}
	};

	return { fake, summarizer, signals, requests, classify, dispatch, branch, assistantId, order };
}

test("listed startup stays silent and first idle selection restores before one display installation", () => {
	writeFileSync(join(agentDirectory, CONFIG_FILE_NAME), JSON.stringify({ disabledModels: ["p/listed"] }));
	const fake = createFakePi();
	const listed = { provider: "p", id: "listed" };
	const next = { provider: "p", id: "next" };
	const listedContext = createContextStub({ cwd: workDirectory, trusted: false, model: listed });
	const nextContext = createContextStub({ cwd: workDirectory, trusted: false, model: next });
	const reads: number[] = [];
	const readBranch = nextContext.sessionManager.getBranch.bind(nextContext.sessionManager);
	vi.spyOn(nextContext.sessionManager, "getBranch").mockImplementation(() => {
		reads.push(fake.emitted.length);
		return readBranch();
	});
	taiknr(fake.pi);
	for (const registration of fake.registered.filter(({ event }) => event === "session_start")) {
		registration.handler({ type: "session_start", reason: "startup" }, listedContext);
	}
	expect(fake.emitted).toEqual([]);
	for (const registration of fake.registered.filter(({ event }) => event === "model_select")) {
		registration.handler({ type: "model_select", model: next, previousModel: listed, source: "set" }, nextContext);
	}
	expect(fake.emitted.filter(({ channel }) => channel === "jefferson:registration")).toHaveLength(1);
	expect(fake.emitted.filter(({ channel }) => channel === "jefferson:update")).toHaveLength(19);
	expect(reads[0]).toBe(0);
	expect(reads).toContain(1);
});

test.each([
	['{"enabled":false}', false],
	['{"enabled":"invalid"}', true],
])("inactive startup %s never registers a display", (config, rejected) => {
	writeFileSync(join(agentDirectory, CONFIG_FILE_NAME), config);
	const fake = createFakePi();
	const ctx = createContextStub({ cwd: workDirectory, trusted: false, hostReadsThrow: true });
	Object.defineProperty(ctx, "model", { value: undefined });
	taiknr(fake.pi);
	let failure: unknown;
	try {
		for (const registration of fake.registered.filter(({ event }) => event === "session_start")) {
			registration.handler({ type: "session_start", reason: "startup" }, ctx);
		}
	} catch (error) {
		failure = error;
	}

	expect(failure instanceof Error).toBe(rejected);
	expect(fake.emitted).toEqual([]);
});

test("a failed resume is silent and a fresh start reuses the installed declaration", () => {
	writeFileSync(join(agentDirectory, CONFIG_FILE_NAME), JSON.stringify({ disabledModels: ["p/listed"] }));
	const fake = createFakePi();
	const listed = { provider: "p", id: "listed" };
	const active = { provider: "p", id: "active" };
	const normal = createContextStub({ cwd: workDirectory, trusted: false, model: active });
	const disabled = createContextStub({ cwd: workDirectory, trusted: false, model: listed });
	const broken = createContextStub({ cwd: workDirectory, trusted: false, model: active });
	expect(broken.model?.id).toBe("active");
	const cause = new Error("branch read failed");
	vi.spyOn(broken.sessionManager, "getBranch").mockImplementation(() => {
		throw cause;
	});
	const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
	taiknr(fake.pi);
	const dispatch = (event: string, payload: unknown, context: typeof normal) => {
		for (const registration of fake.registered.filter(({ event: name }) => name === event))
			registration.handler(payload, context);
	};
	dispatch("session_start", { type: "session_start", reason: "startup" }, normal);
	dispatch("model_select", { type: "model_select", model: listed, previousModel: active, source: "set" }, disabled);
	const before = fake.emitted.length;
	let caught: unknown;
	try {
		dispatch("model_select", { type: "model_select", model: active, previousModel: listed, source: "set" }, broken);
	} catch (error) {
		caught = error;
	}

	expect(caught).toBeInstanceOf(Error);
	expect((caught as Error).message).toContain("model_select");
	expect((caught as Error).message).toContain("p/active");
	expect((caught as Error).cause).toBe(cause);
	expect(fake.emitted).toHaveLength(before);
	for (const log of logs) expect(log).not.toHaveBeenCalled();
	dispatch("session_start", { type: "session_start", reason: "reload" }, normal);
	expect(fake.emitted.filter(({ channel }) => channel === "jefferson:registration")).toHaveLength(1);
	expect(fake.emitted.length).toBeGreaterThan(before);
	for (const log of logs) log.mockRestore();
});

test("an older suspended settled delivery cannot write after a newer delivery claims its tail", async () => {
	const fake = createFakePi();
	const ctx = createContextStub({ cwd: workDirectory, trusted: false });
	const old = { type: "agent_settled" as const, aborted: false };
	const newer = { type: "agent_settled" as const, aborted: false };
	let release: (() => void) | undefined;
	let reached: (() => void) | undefined;
	const paused = new Promise<void>((resolve) => {
		release = resolve;
	});
	const entered = new Promise<void>((resolve) => {
		reached = resolve;
	});
	fake.pi.on("agent_settled", async (event) => {
		if (event === old) {
			reached?.();
			await paused;
		}
	});
	taiknr(fake.pi);
	const dispatch = async (event: string, payload: unknown) => {
		for (const registration of fake.registered.filter(({ event: name }) => name === event)) {
			await registration.handler(payload, ctx);
		}
	};
	await dispatch("session_start", { type: "session_start", reason: "startup" });
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 });
	await dispatch("agent_end", { type: "agent_end", messages: [] });
	const olderDelivery = dispatch("agent_settled", old);
	await entered;
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 1 });
	await dispatch("agent_end", { type: "agent_end", messages: [] });
	await dispatch("agent_settled", newer);
	release?.();
	await olderDelivery;

	expect(fake.appended.filter(({ customType }) => customType === TAIKNR_ROUND_RECORD_TYPE)).toHaveLength(1);
});

test("round-open cancels the summary in flight before the scorer reads the request", async () => {
	const { summarizer, signals, requests, dispatch } = drive();
	summarizer.answer("hang");

	await dispatch("session_start", { type: "session_start", reason: "startup" });
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 });
	await dispatch("agent_end", { type: "agent_end", messages: [] });
	await dispatch("agent_settled", { type: "agent_settled" });
	await vi.waitFor(() => expect(summarizer.calls).toHaveLength(1));

	const messages: Messages = [prompt("why?")];
	await dispatch("context_with_system", { type: "context_with_system", messages });

	expect(signals).toEqual([true]);
	expect(requests).toHaveLength(1);
	expect(requests[0]).not.toContain(SUMMARY_HEADING);
});

/** The updates the bus carried after a marker. */
function updatesSince(fake: FakePi, from: number): { field: string; value: unknown }[] {
	return fake.emitted
		.slice(from)
		.flatMap(({ channel, data }) =>
			channel === "jefferson:update" ? [data as { field: string; value: unknown }] : [],
		);
}

/** The last value one field was posted at since a marker, or `undefined` when it was never posted. */
function lastPosted(fake: FakePi, field: string, from: number): unknown {
	return updatesSince(fake, from)
		.filter((update) => update.field === field)
		.at(-1)?.value;
}

/** The archive's item count as the figures post it: the measured and the estimated census summed. */
function postedItems(fake: FakePi, from: number): number {
	return Number(lastPosted(fake, "sizesMeasured", from) ?? 0) + Number(lastPosted(fake, "sizesEstimated", from) ?? 0);
}

/** The three branch entries one carried item needs, so a re-hydration finds it again. */
function carriedItemEntries(id: string, parentId: string | null): SessionEntry[] {
	const base = (entryId: string, parent: string | null) => ({
		id: entryId,
		parentId: parent,
		timestamp: "2026-01-01T00:00:00.000Z",
	});
	return [
		{
			...base(id, parentId),
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: `call-${id}`,
				toolName: "bash",
				content: [{ type: "text", text: "out" }],
				isError: false,
				timestamp: 0,
			},
		} as SessionEntry,
		{
			...base(`edit-${id}`, id),
			type: "context_edit",
			targetId: id,
			replacement: { content: [{ type: "text", text: `[archived ${id}]` }] },
		} as unknown as SessionEntry,
		{
			...base(`store-${id}`, `edit-${id}`),
			type: "custom",
			customType: TAIKNR_SIDE_STORE_TYPE,
			data: [
				{
					id,
					toolName: "bash",
					argsSummary: "",
					stub: `[archived ${id}]`,
					rawText: "x",
					isError: false,
					stubSize: 40,
					outputSize: 1000,
					measured: false,
				},
			],
		} as unknown as SessionEntry,
	];
}

test("figures-turn's push carries the response the facts bridge has just applied", async () => {
	const { fake, dispatch, assistantId } = drive();
	await dispatch("session_start", { type: "session_start", reason: "startup" });
	const from = fake.emitted.length;

	await dispatch("turn_end", {
		type: "turn_end",
		turnIndex: 0,
		message: { role: "assistant", content: [{ type: "text", text: "done" }] },
		toolResults: [],
		messageEntryId: assistantId,
		toolResultEntryIds: [],
	});

	// The carried item's 1000 tokens less its 40-token stub: only the applied response adds it up.
	expect(lastPosted(fake, "tokensHeldBack", from)).toBe(960);
	expect(lastPosted(fake, "tokensHeldBackTurn", from)).toBe(960);
});

test("figures-settled's push follows the round record that settled the run", async () => {
	const { dispatch, order } = drive();
	await dispatch("session_start", { type: "session_start", reason: "startup" });
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 });
	await dispatch("agent_end", { type: "agent_end", messages: [] });
	const from = order.length;

	await dispatch("agent_settled", { type: "agent_settled", aborted: false });

	const settled = order.slice(from);
	expect(settled).toContain(`append:${TAIKNR_ROUND_RECORD_TYPE}`);
	expect(settled.filter((step) => step === "emit:contextTokens")).toHaveLength(1);
	expect(settled.indexOf("emit:contextTokens")).toBeGreaterThan(settled.indexOf(`append:${TAIKNR_ROUND_RECORD_TYPE}`));
});

test("figures-compact's push reads the store the restore has just re-hydrated", async () => {
	const { fake, dispatch, branch } = drive();
	const opening = fake.emitted.length;
	await dispatch("session_start", { type: "session_start", reason: "startup" });
	expect(postedItems(fake, opening)).toBe(1);

	// A second archived item reaches the branch between the session's start and the compaction.
	const leaf = branch.at(-1)?.id ?? null;
	branch.push(...carriedItemEntries("item-2", leaf));
	const from = fake.emitted.length;

	await dispatch("session_compact", { type: "session_compact", reason: "threshold" });

	expect(postedItems(fake, from)).toBe(2);
	expect(lastPosted(fake, "sizesEstimated", from)).toBe(2);
});

test("figures-tree's push reads the store the restore has just re-hydrated", async () => {
	const { fake, dispatch, branch } = drive();
	const opening = fake.emitted.length;
	await dispatch("session_start", { type: "session_start", reason: "startup" });
	// The branch the session started on carries one archived item, and it is in the store.
	expect(postedItems(fake, opening)).toBe(1);

	// The jump lands on a branch that never carried the item: the result, its edit and its store entry.
	branch.splice(
		0,
		branch.length,
		...branch.filter((entry) => entry.type === "message" && entry.message.role === "assistant"),
	);
	const from = fake.emitted.length;

	await dispatch("session_tree", { type: "session_tree", reason: "navigate" });

	expect(postedItems(fake, from)).toBe(0);
});

test("figures-request's push follows the scoring that context.ts reports", async () => {
	const { dispatch, order } = drive();
	await dispatch("session_start", { type: "session_start", reason: "startup" });
	const from = order.length;

	await dispatch("context_with_system", { type: "context_with_system", messages: [prompt("why?")] });

	const request = order.slice(from);
	expect(request).toContain("emit:recallRunning");
	expect(request.filter((step) => step === "emit:contextTokens")).toHaveLength(1);
	expect(request.indexOf("emit:contextTokens")).toBeGreaterThan(request.indexOf("emit:recallRunning"));
});
