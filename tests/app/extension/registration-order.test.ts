import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ContextWithSystemEvent, type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import taiknr from "../../../src/app/extension/taiknr.js";
import { CONFIG_FILE_NAME } from "../../../src/config/taiknr-config.js";
import { AGENT_AWARENESS } from "../../../src/domain/agent-awareness.js";
import { TAIKNR_ROUND_RECORD_TYPE, TAIKNR_SUMMARY_ENTRY_TYPE } from "../../../src/domain/conversation-record.js";
import { emptyState } from "../../../src/domain/conversation-state.js";
import { TAIKNR_ARCHIVE_BATCH_TYPE, TAIKNR_SIDE_STORE_TYPE } from "../../../src/infra/adapters/pi-archive-adapter.js";
import { readPiTotal } from "../../../src/infra/adapters/pi-session-totals-adapter.js";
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

	return { fake, summarizer, signals, requests, classify, dispatch, branch, assistantId, order, ctx };
}

test("awareness registration follows turn opening", () => {
	const { fake } = drive();
	const opening = fake.registered.findIndex(({ event }) => event === "turn_start");
	expect(fake.registered.slice(opening, opening + 3).map(({ event }) => event)).toEqual([
		"turn_start",
		"before_agent_start",
		"session_tree",
	]);
});

test("awareness dispatch respects admission", async () => {
	const { dispatch } = drive();
	const unresolved = { systemPromptOptions: { sections: { peer: "peer" } } };
	await dispatch("before_agent_start", unresolved);
	expect(unresolved.systemPromptOptions.sections).toEqual({ peer: "peer" });
	await dispatch("session_start", { type: "session_start", reason: "startup" });
	const active = { systemPromptOptions: { sections: { peer: "peer" } } };
	await dispatch("before_agent_start", active);
	expect(active.systemPromptOptions.sections).toEqual({ peer: "peer", taiknr: AGENT_AWARENESS });
	await expect(dispatch("before_agent_start", {})).rejects.toEqual(
		new Error("taiknr requires Pi before_agent_start.systemPromptOptions.sections"),
	);
});

test("a fresh session clears the previous session's recall cache", async () => {
	const { classify, dispatch } = drive();
	const request = { type: "context_with_system", messages: [prompt("same question")] };
	await dispatch("session_start", { type: "session_start", reason: "startup" });
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 });
	await dispatch("context_with_system", request);
	await dispatch("context_with_system", request);
	expect(classify).toHaveBeenCalledTimes(1);

	await dispatch("session_start", { type: "session_start", reason: "reload" });
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 });
	await dispatch("context_with_system", request);
	expect(classify).toHaveBeenCalledTimes(2);
});

test("listed startup publishes before first activation, which refreshes without redeclaring", () => {
	writeFileSync(join(agentDirectory, CONFIG_FILE_NAME), JSON.stringify({ disabledModels: ["p/listed"] }));
	const fake = createFakePi();
	const listed = { provider: "p", id: "listed" };
	const next = { provider: "p", id: "next" };
	const listedContext = createContextStub({ cwd: workDirectory, trusted: false, model: listed });
	const nextContext = createContextStub({ cwd: workDirectory, trusted: false, model: next });
	const reads: number[] = [];
	const openingReads: number[] = [];
	const openingBranch = listedContext.sessionManager.getBranch.bind(listedContext.sessionManager);
	vi.spyOn(listedContext.sessionManager, "getBranch").mockImplementation(() => {
		openingReads.push(fake.emitted.length);
		return openingBranch();
	});
	const readBranch = nextContext.sessionManager.getBranch.bind(nextContext.sessionManager);
	vi.spyOn(nextContext.sessionManager, "getBranch").mockImplementation(() => {
		reads.push(fake.emitted.length);
		return readBranch();
	});
	taiknr(fake.pi);
	for (const registration of fake.registered.filter(({ event }) => event === "session_start")) {
		registration.handler({ type: "session_start", reason: "startup" }, listedContext);
	}
	expect(fake.emitted.filter(({ channel }) => channel === "jefferson:registration")).toHaveLength(1);
	expect(fake.emitted.filter(({ channel }) => channel === "jefferson:update")).toHaveLength(19);
	expect(openingReads).toEqual([1]);
	expect(fake.emitted.slice(-2).map(({ data }) => data)).toEqual([
		expect.objectContaining({ field: "recallRunning", value: false }),
		expect.objectContaining({ field: "recallIds", value: 0 }),
	]);
	expect(fake.appended).toEqual([]);
	for (const registration of fake.registered.filter(({ event }) => event === "model_select")) {
		registration.handler({ type: "model_select", model: next, previousModel: listed, source: "set" }, nextContext);
	}
	expect(fake.emitted.filter(({ channel }) => channel === "jefferson:registration")).toHaveLength(1);
	expect(fake.emitted.filter(({ channel }) => channel === "jefferson:update")).toHaveLength(38);
	expect(reads[0]).toBe(20);
	expect(fake.appended).toEqual([]);
});

test("first activation declares synchronously after restore and before display reads", async () => {
	const fake = createFakePi();
	const ctx = createContextStub({ cwd: workDirectory, trusted: false, model: { provider: "p", id: "active" } });
	const readCounts: number[] = [];
	const original = ctx.sessionManager.getBranch.bind(ctx.sessionManager);
	vi.spyOn(ctx.sessionManager, "getBranch").mockImplementation(() => {
		readCounts.push(fake.emitted.length);
		return original();
	});
	taiknr(fake.pi);
	const start = fake.registered.find(({ event }) => event === "session_start");
	if (start === undefined) throw new Error("missing session_start handler");
	const result = start.handler({ type: "session_start", reason: "startup" }, ctx);
	expect(fake.emitted[0]?.channel).toBe("jefferson:registration");
	expect(readCounts[0]).toBe(0);
	expect(readCounts).toContain(1);
	await result;
});

test("a failed first restore publishes neither declaration nor updates", () => {
	const fake = createFakePi();
	const ctx = createContextStub({ cwd: workDirectory, trusted: false, model: { provider: "p", id: "active" } });
	const cause = new Error("branch read failed");
	vi.spyOn(ctx.sessionManager, "getBranch").mockImplementation(() => {
		throw cause;
	});
	taiknr(fake.pi);
	const start = fake.registered.find(({ event }) => event === "session_start");
	if (start === undefined) throw new Error("missing session_start handler");

	expect(() => start.handler({ type: "session_start", reason: "startup" }, ctx)).toThrow("p/active");
	expect(fake.emitted).toEqual([]);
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

test("listed model changes and inactive navigation stay silent until current-branch activation", async () => {
	writeFileSync(join(agentDirectory, CONFIG_FILE_NAME), JSON.stringify({ disabledModels: ["p/one", "p/two"] }));
	const fake = createFakePi();
	const active = { provider: "p", id: "active" };
	const one = { provider: "p", id: "one" };
	const two = { provider: "p", id: "two" };
	const { branch } = branchOf();
	const notices: string[] = [];
	const context = (model: typeof active, currentBranch: SessionEntry[]) =>
		createContextStub({
			cwd: workDirectory,
			trusted: false,
			model,
			branch: currentBranch,
			notify: (message) => notices.push(message),
		});
	const started = context(active, branch);
	const first = context(one, branch);
	const second = context(two, []);
	const resumed = context(active, []);
	const reads = [vi.spyOn(second.sessionManager, "getBranch"), vi.spyOn(second.sessionManager, "getEntries")];
	const resumedBranch = vi.spyOn(resumed.sessionManager, "getBranch");
	taiknr(fake.pi);
	const dispatch = async (name: string, event: unknown, ctx: typeof started) => {
		for (const registration of fake.registered.filter(({ event: registered }) => registered === name)) {
			await registration.handler(event, ctx);
		}
	};
	await dispatch("session_start", { type: "session_start", reason: "startup" }, started);
	const update = (field: string) =>
		fake.emitted
			.filter(({ channel, data }) => channel === "jefferson:update" && (data as { field?: string }).field === field)
			.at(-1)?.data as { value?: unknown } | undefined;
	expect(update("sizesEstimated")?.value).toBe(1);
	await dispatch("model_select", { type: "model_select", model: one, previousModel: active, source: "set" }, first);
	const offset = fake.emitted.length;
	await dispatch("model_select", { type: "model_select", model: two, previousModel: one, source: "set" }, second);
	await dispatch("session_tree", { type: "session_tree" }, second);
	await dispatch("session_compact", { type: "session_compact", reason: "manual" }, second);
	expect(fake.emitted.slice(offset)).toEqual([]);
	for (const read of reads) expect(read).not.toHaveBeenCalled();
	const command = fake.commands[0]?.options as { handler: (args: string, ctx: unknown) => Promise<void> };
	await command.handler("session", second);
	expect(notices).toHaveLength(1);
	expect(notices[0]).toContain("p/two");
	for (const read of reads) expect(read).not.toHaveBeenCalled();
	await dispatch("model_select", { type: "model_select", model: active, previousModel: two, source: "set" }, resumed);
	expect(resumedBranch).toHaveBeenCalled();
	expect(update("sizesEstimated")?.value).toBe(0);
	expect(fake.emitted.filter(({ channel }) => channel === "jefferson:registration")).toHaveLength(1);
});

test("model selection uses the original config until the next session start", async () => {
	const configPath = join(agentDirectory, CONFIG_FILE_NAME);
	writeFileSync(configPath, JSON.stringify({ disabledModels: ["p/listed"] }));
	const fake = createFakePi();
	const active = { provider: "p", id: "active" };
	const listed = { provider: "p", id: "listed" };
	const notices: string[] = [];
	const context = (model: typeof active) =>
		createContextStub({ cwd: workDirectory, trusted: false, model, notify: (message) => notices.push(message) });
	taiknr(fake.pi);
	const dispatch = async (name: string, event: unknown, ctx: ReturnType<typeof context>) => {
		for (const registration of fake.registered.filter(({ event: registered }) => registered === name))
			await registration.handler(event, ctx);
	};
	await dispatch("session_start", { type: "session_start", reason: "startup" }, context(active));
	writeFileSync(configPath, "{invalid");
	await expect(
		dispatch(
			"model_select",
			{ type: "model_select", model: listed, previousModel: active, source: "set" },
			context(listed),
		),
	).resolves.toBeUndefined();
	const command = fake.commands[0]?.options as { handler: (args: string, ctx: unknown) => Promise<void> };
	await command.handler("session", context(listed));
	expect(notices).toHaveLength(1);
	expect(notices[0]).toContain("p/listed");
	expect(notices[0]).toContain("disabledModels");
	await expect(dispatch("session_start", { type: "session_start", reason: "reload" }, context(listed))).rejects.toThrow(
		CONFIG_FILE_NAME,
	);
});

test("unsettled scoring spend is not written or restored after shutdown", async () => {
	writeFileSync(
		join(agentDirectory, CONFIG_FILE_NAME),
		JSON.stringify({
			decisionThreshold: 0,
			defaultDecisionModelProvider: "test-provider",
			defaultDecisionModel: "test-model",
			disabledModels: ["p/listed"],
		}),
	);
	const { branch } = branchOf();
	const active = { provider: "p", id: "active" };
	const listed = { provider: "p", id: "listed" };
	const registry = {
		findOfType: () => MODEL,
		classify: (_model: unknown, request: unknown) =>
			Promise.resolve({ ...answered(request), usage: { cost: { total: 0.25 } } }),
	};
	const notices: string[] = [];
	const context = (model: typeof active) =>
		createContextStub({
			cwd: workDirectory,
			trusted: false,
			model,
			branch,
			contextWindow: 200_000,
			modelRegistry: registry,
			notify: (message) => notices.push(message),
		});
	const fake = createFakePi();
	taiknr(fake.pi);
	const dispatch = async (host: typeof fake, name: string, event: unknown, ctx: ReturnType<typeof context>) => {
		for (const registration of host.registered.filter(({ event: registered }) => registered === name))
			await registration.handler(event, ctx);
	};
	await dispatch(fake, "session_start", { type: "session_start", reason: "startup" }, context(active));
	await dispatch(fake, "turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, context(active));
	await dispatch(
		fake,
		"context_with_system",
		{ type: "context_with_system", messages: [prompt("score", 1)] },
		context(active),
	);
	const spend = fake.emitted.filter(({ data }) => (data as { field?: string }).field === "spendDollars").at(-1)
		?.data as { value: number };
	expect(spend.value).toBe(0.25);
	await dispatch(
		fake,
		"model_select",
		{ type: "model_select", model: listed, previousModel: active, source: "set" },
		context(listed),
	);
	const offset = fake.emitted.length;
	await dispatch(fake, "session_shutdown", { type: "session_shutdown" }, context(listed));
	await Promise.resolve();
	expect(fake.appended).toEqual([]);
	expect(fake.emitted.slice(offset)).toEqual([]);
	const fresh = createFakePi();
	taiknr(fresh.pi);
	await dispatch(fresh, "session_start", { type: "session_start", reason: "reload" }, context(active));
	const command = fresh.commands[0]?.options as { handler: (args: string, ctx: unknown) => Promise<void> };
	await command.handler("session", context(active));
	expect(notices).toHaveLength(1);
	expect(notices[0]).toContain("taiknr's own spend: $0.0000");
});

test("a revoked run tail leaves prior scoring accrual intact and adds no gap response facts", async () => {
	writeFileSync(
		join(agentDirectory, CONFIG_FILE_NAME),
		JSON.stringify({
			decisionThreshold: 0,
			defaultDecisionModelProvider: "test-provider",
			defaultDecisionModel: "test-model",
			disabledModels: ["p/listed"],
		}),
	);
	const fake = createFakePi();
	const initial = branchOf().branch;
	let branch = initial;
	const active = { provider: "p", id: "active" };
	const listed = { provider: "p", id: "listed" };
	const registry = {
		find: () => undefined,
		findOfType: () => MODEL,
		classify: (_model: unknown, request: unknown) =>
			Promise.resolve({ ...answered(request), usage: { cost: { total: 0.25 } } }),
	};
	const context = (model: typeof active) =>
		createContextStub({
			cwd: workDirectory,
			trusted: false,
			model,
			branch,
			contextWindow: 200_000,
			modelRegistry: registry,
		});
	taiknr(fake.pi);
	const dispatch = async (name: string, event: unknown, ctx: ReturnType<typeof context>) => {
		const results: unknown[] = [];
		for (const registration of fake.registered.filter(({ event: registered }) => registered === name))
			results.push(await registration.handler(event, ctx));
		return results;
	};
	await dispatch("session_start", { type: "session_start", reason: "startup" }, context(active));
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, context(active));
	await dispatch(
		"context_with_system",
		{ type: "context_with_system", messages: [prompt("score", 1)] },
		context(active),
	);
	const spend = fake.emitted.filter(({ data }) => (data as { field?: string }).field === "spendDollars").at(-1)
		?.data as { value: number };
	expect(spend.value).toBe(0.25);
	await dispatch(
		"model_select",
		{ type: "model_select", model: listed, previousModel: active, source: "set" },
		context(listed),
	);
	const previous = initial.findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
	if (previous?.type !== "message" || previous.message.role !== "assistant") throw new Error("missing assistant");
	branch = [
		...initial,
		{
			...previous,
			id: "disabled-answer",
			parentId: previous.id,
			message: {
				...previous.message,
				usage: { ...previous.message.usage, cost: { ...previous.message.usage.cost, total: 0.75 } },
			},
		},
	];
	await dispatch(
		"turn_end",
		{ type: "turn_end", turnIndex: 0, messageEntryId: "disabled-answer", toolResults: [], toolResultEntryIds: [] },
		context(listed),
	);
	await dispatch(
		"model_select",
		{ type: "model_select", model: active, previousModel: listed, source: "set" },
		context(active),
	);
	const offset = fake.emitted.length;
	const drafts = await dispatch("agent_before_settle", { type: "agent_before_settle", entries: [] }, context(active));
	await dispatch("agent_settled", { type: "agent_settled", aborted: false }, context(active));
	expect(drafts.every((draft) => draft === undefined)).toBe(true);
	expect(fake.appended).toEqual([]);
	expect(fake.emitted.slice(offset)).toEqual([]);
	await dispatch("turn_start", { type: "turn_start", turnIndex: 1, timestamp: 2 }, context(active));
	await dispatch("agent_end", { type: "agent_end", messages: [] }, context(active));
	await dispatch("agent_settled", { type: "agent_settled", aborted: false }, context(active));
	const rounds = fake.appended.filter(({ customType }) => customType === TAIKNR_ROUND_RECORD_TYPE);
	expect(rounds).toHaveLength(1);
	expect(rounds[0].data).toMatchObject({
		path: { turnOrdinal: 0, recalledTurns: {} },
		deltas: { spendDollars: 0.25, heldBack: 0, stubSavingDollars: 0, rewriteDollars: 0, recallDollars: 0 },
	});
});

test("a never-admitted listed turn cannot settle after activation in the run tail", async () => {
	writeFileSync(
		join(agentDirectory, CONFIG_FILE_NAME),
		JSON.stringify({
			disabledModels: ["p/listed"],
			conversationSummaryEnabled: true,
			conversationSummaryProvider: SUMMARIZER_TEST_PROVIDER,
			conversationSummaryModel: SUMMARIZER_TEST_MODEL,
		}),
	);
	const fake = createFakePi();
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "work", timestamp: 1 });
	const tool = {
		role: "toolResult" as const,
		toolCallId: "gap",
		toolName: "bash",
		content: [{ type: "text" as const, text: "x".repeat(700) }],
		isError: false,
		timestamp: 2,
	};
	const toolId = manager.appendMessage(tool);
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "done" }],
		api: "openai-completions",
		provider: "p",
		model: "listed",
		usage: {
			input: 10,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 11,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
		},
		stopReason: "stop",
		timestamp: 3,
	});
	const summarizer = createSummarizerFake();
	const listed = { provider: "p", id: "listed" };
	const active = { provider: "p", id: "active" };
	const context = (model: typeof listed) =>
		createContextStub({
			cwd: workDirectory,
			trusted: false,
			model,
			branch: manager.getBranch(),
			modelRegistry: summarizer.modelRegistry,
		});
	taiknr(fake.pi);
	const dispatch = async (name: string, event: unknown, ctx: ReturnType<typeof context>) => {
		const results: unknown[] = [];
		for (const registration of fake.registered.filter(({ event: registered }) => registered === name))
			results.push(await registration.handler(event, ctx));
		return results;
	};
	await dispatch("session_start", { type: "session_start", reason: "startup" }, context(listed));
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, context(listed));
	await dispatch(
		"turn_end",
		{ type: "turn_end", turnIndex: 0, toolResults: [tool], toolResultEntryIds: [toolId] },
		context(listed),
	);
	await dispatch(
		"model_select",
		{ type: "model_select", model: active, previousModel: listed, source: "set" },
		context(active),
	);
	const offset = fake.emitted.length;
	const drafts = await dispatch("agent_before_settle", { type: "agent_before_settle", entries: [] }, context(active));
	const settled = { type: "agent_settled", aborted: false };
	await dispatch("agent_settled", settled, context(active));
	expect(drafts.every((draft) => draft === undefined)).toBe(true);
	expect(fake.appended).toEqual([]);
	expect(summarizer.calls).toEqual([]);
	expect(fake.emitted.slice(offset)).toEqual([]);
});

test("declined publishing avoids figure reads across lifecycle events without changing rounds or reports", async () => {
	const { branch } = branchOf();
	const results: { record: unknown; notices: string[] }[] = [];
	for (const jeffersonInstruments of [true, false]) {
		writeFileSync(join(agentDirectory, CONFIG_FILE_NAME), JSON.stringify({ jeffersonInstruments }));
		const fake = createFakePi();
		const notices: string[] = [];
		const context = () =>
			createContextStub({
				cwd: workDirectory,
				trusted: false,
				model: { provider: "p", id: "active" },
				branch,
				contextWindow: 200_000,
				notify: (message) => notices.push(message),
			});
		taiknr(fake.pi);
		const figureIndex: Record<string, number> = {
			context_with_system: 2,
			turn_end: 2,
			agent_settled: 2,
			session_tree: 1,
			session_compact: 1,
		};
		const dispatch = async (name: string, event: unknown) => {
			const ctx = context();
			const reads = [
				vi.spyOn(ctx.sessionManager, "getBranch"),
				vi.spyOn(ctx.sessionManager, "getEntries"),
				vi.spyOn(ctx, "getContextUsage"),
			];
			const registrations = fake.registered.filter(({ event: registered }) => registered === name);
			for (const [index, registration] of registrations.entries()) {
				const before = reads.map((read) => read.mock.calls.length);
				await registration.handler(event, ctx);
				if (!jeffersonInstruments && index === figureIndex[name]) {
					expect(reads.map((read) => read.mock.calls.length)).toEqual(before);
				}
			}
			if (!jeffersonInstruments && name === "session_start") expect(reads[2]).not.toHaveBeenCalled();
		};
		await dispatch("session_start", { type: "session_start", reason: "startup" });
		await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 });
		await dispatch("context_with_system", { type: "context_with_system", messages: [] });
		await dispatch("turn_end", { type: "turn_end", turnIndex: 0, toolResults: [], toolResultEntryIds: [] });
		const settled = { type: "agent_settled", aborted: false };
		await dispatch("agent_settled", settled);
		await dispatch("session_compact", { type: "session_compact", reason: "manual" });
		await dispatch("session_tree", { type: "session_tree" });
		const records = fake.appended.filter(({ customType }) => customType === TAIKNR_ROUND_RECORD_TYPE);
		expect(records).toHaveLength(1);
		const command = fake.commands[0]?.options as { handler: (args: string, ctx: unknown) => Promise<void> };
		await command.handler("session", context());
		expect(notices).toHaveLength(1);
		if (jeffersonInstruments)
			expect(fake.emitted.some(({ channel }) => channel === "jefferson:registration")).toBe(true);
		else expect(fake.emitted).toEqual([]);
		results.push({ record: records[0].data, notices });
	}
	expect(results[1]).toEqual(results[0]);
});

test("an aborted admitted turn settles once without a pre-settlement delivery", async () => {
	writeFileSync(join(agentDirectory, CONFIG_FILE_NAME), "{}");
	const fake = createFakePi();
	const { branch: original, assistantId } = branchOf();
	const branch = original.map((entry) =>
		entry.type === "message" && entry.message.role === "assistant"
			? { ...entry, message: { ...entry.message, stopReason: "aborted" as const } }
			: entry,
	);
	const context = () =>
		createContextStub({
			cwd: workDirectory,
			trusted: false,
			model: { provider: "p", id: "active" },
			branch,
			modelRegistry: { find: () => undefined, findOfType: () => undefined },
		});
	taiknr(fake.pi);
	const dispatch = async (name: string, event: unknown) => {
		const ctx = context();
		for (const registration of fake.registered.filter(({ event: registered }) => registered === name))
			await registration.handler(event, ctx);
	};
	await dispatch("session_start", { type: "session_start", reason: "startup" });
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 });
	await dispatch("turn_end", {
		type: "turn_end",
		turnIndex: 0,
		messageEntryId: assistantId,
		toolResults: [],
		toolResultEntryIds: [],
		outcome: "aborted",
	});
	const first = { type: "agent_settled", aborted: true };
	await dispatch("agent_settled", first);
	await dispatch("agent_settled", { type: "agent_settled", aborted: true });
	expect(fake.appended.filter(({ customType }) => customType === TAIKNR_ROUND_RECORD_TYPE)).toHaveLength(1);
});

test("idle selection restores immediately after before-agent-start or standalone compaction", async () => {
	writeFileSync(join(agentDirectory, CONFIG_FILE_NAME), JSON.stringify({ disabledModels: ["p/listed"] }));
	const fake = createFakePi();
	const { branch } = branchOf();
	const active = { provider: "p", id: "active" };
	const listed = { provider: "p", id: "listed" };
	const notices: string[] = [];
	let reads = 0;
	const context = (model: typeof active) => {
		const ctx = createContextStub({
			cwd: workDirectory,
			trusted: false,
			model,
			branch,
			notify: (message) => notices.push(message),
		});
		const getBranch = ctx.sessionManager.getBranch.bind(ctx.sessionManager);
		Object.assign(ctx.sessionManager, {
			getBranch: () => {
				reads++;
				return getBranch();
			},
		});
		return ctx;
	};
	taiknr(fake.pi);
	const dispatch = async (name: string, event: unknown, ctx: ReturnType<typeof context>) => {
		for (const registration of fake.registered.filter(({ event: registered }) => registered === name))
			await registration.handler(event, ctx);
	};
	const command = fake.commands[0]?.options as { handler: (args: string, ctx: unknown) => Promise<void> };
	await dispatch("session_start", { type: "session_start", reason: "startup" }, context(active));
	for (const idleEvent of ["before_agent_start", "session_compact"]) {
		await dispatch(
			"model_select",
			{ type: "model_select", model: listed, previousModel: active, source: "set" },
			context(listed),
		);
		const beforeIdle = reads;
		await dispatch(idleEvent, { type: idleEvent }, context(listed));
		expect(reads).toBe(beforeIdle);
		const offset = fake.emitted.length;
		await dispatch(
			"model_select",
			{ type: "model_select", model: active, previousModel: listed, source: "set" },
			context(active),
		);
		expect(reads).toBeGreaterThan(beforeIdle);
		expect(fake.emitted.length).toBeGreaterThan(offset);
		await command.handler("session", context(active));
		expect(notices.at(-1)).toContain("taiknr session");
	}
});

test("pending activation survives both settlement callbacks and an idle gap", async () => {
	writeFileSync(join(agentDirectory, CONFIG_FILE_NAME), JSON.stringify({ disabledModels: ["p/listed"] }));
	const fake = createFakePi();
	const { branch } = branchOf();
	const listed = { provider: "p", id: "listed" };
	const active = { provider: "p", id: "active" };
	const notices: string[] = [];
	let reads = 0;
	const context = (model: typeof listed) => {
		const ctx = createContextStub({
			cwd: workDirectory,
			trusted: false,
			model,
			branch,
			notify: (message) => notices.push(message),
		});
		const getBranch = ctx.sessionManager.getBranch.bind(ctx.sessionManager);
		const getEntries = ctx.sessionManager.getEntries.bind(ctx.sessionManager);
		const getUsage = ctx.getContextUsage.bind(ctx);
		ctx.getContextUsage = () => {
			reads++;
			return getUsage();
		};
		Object.assign(ctx.sessionManager, {
			getBranch: () => {
				reads++;
				return getBranch();
			},
			getEntries: () => {
				reads++;
				return getEntries();
			},
		});
		return ctx;
	};
	taiknr(fake.pi);
	const dispatch = async (name: string, event: unknown, ctx: ReturnType<typeof context>) => {
		const results: unknown[] = [];
		for (const registration of fake.registered.filter(({ event: registered }) => registered === name))
			results.push(await registration.handler(event, ctx));
		return results;
	};
	await dispatch("session_start", { type: "session_start", reason: "startup" }, context(listed));
	expect(fake.emitted.filter(({ channel }) => channel === "jefferson:registration")).toHaveLength(1);
	expect(fake.emitted.filter(({ channel }) => channel === "jefferson:update")).toHaveLength(19);
	const opening = [...fake.emitted];
	const openingReads = reads;
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, context(listed));
	await dispatch(
		"model_select",
		{ type: "model_select", model: active, previousModel: listed, source: "set" },
		context(active),
	);
	await dispatch(
		"turn_end",
		{ type: "turn_end", turnIndex: 0, toolResults: [], toolResultEntryIds: [] },
		context(active),
	);
	const command = fake.commands[0]?.options as { handler: (args: string, ctx: unknown) => Promise<void> };
	const drafts = await dispatch("agent_before_settle", { type: "agent_before_settle", entries: [] }, context(active));
	await command.handler("session", context(active));
	await dispatch("agent_settled", { type: "agent_settled", aborted: false }, context(active));
	await command.handler("session", context(active));
	await dispatch("agent_end", { type: "agent_end", messages: [] }, context(active));
	await dispatch("before_agent_start", { type: "before_agent_start", prompt: "later" }, context(active));
	await dispatch("session_compact", { type: "session_compact", reason: "manual" }, context(active));
	await command.handler("session", context(active));
	expect(drafts.every((result) => result === undefined)).toBe(true);
	expect(notices).toHaveLength(3);
	for (const notice of notices) expect(notice).toContain("next turn");
	expect(fake.appended).toEqual([]);
	expect(fake.emitted).toEqual(opening);
	expect(reads).toBe(openingReads);
});

test("an unlisted switch reuses recall and counts the classifier cost once", async () => {
	writeFileSync(
		join(agentDirectory, CONFIG_FILE_NAME),
		JSON.stringify({
			decisionThreshold: 0,
			defaultDecisionModelProvider: "test-provider",
			defaultDecisionModel: "test-model",
			disabledModels: ["p/listed"],
		}),
	);
	const fake = createFakePi();
	const { branch: initialBranch } = branchOf();
	const branch = initialBranch.map((entry) =>
		entry.type === "message" && entry.message.role === "assistant"
			? {
					...entry,
					message: {
						...entry.message,
						usage: { ...entry.message.usage, cost: { ...entry.message.usage.cost, total: 1 } },
					},
				}
			: entry,
	);
	const first = { provider: "p", id: "first" };
	const second = { provider: "p", id: "second" };
	let calls = 0;
	const registry = {
		findOfType: () => ({
			...MODEL,
			type: "classifier",
			name: "test classifier",
			baseUrl: "http://127.0.0.1:9",
			input: ["text"],
			cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 262144,
		}),
		classify: (_model: unknown, request: unknown) => {
			calls++;
			return Promise.resolve(
				calls === 1 ? { ...answered(request), usage: { cost: { total: 0.25 } } } : answered(request),
			);
		},
	};
	const context = (model: typeof first) =>
		createContextStub({
			cwd: workDirectory,
			trusted: false,
			model,
			branch,
			contextWindow: 200_000,
			modelRegistry: registry,
		});
	taiknr(fake.pi);
	const dispatch = async (name: string, event: unknown, ctx: ReturnType<typeof context>) => {
		const results: unknown[] = [];
		for (const registration of fake.registered.filter(({ event: registered }) => registered === name)) {
			results.push(await registration.handler(event, ctx));
		}
		return results;
	};
	const field = (name: string) =>
		(
			fake.emitted
				.filter(({ channel, data }) => channel === "jefferson:update" && (data as { field?: string }).field === name)
				.at(-1)?.data as { value?: number } | undefined
		)?.value;
	await dispatch("session_start", { type: "session_start", reason: "startup" }, context(first));
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, context(first));
	const request = { type: "context_with_system", messages: [prompt("same question", 10)] };
	const original = await dispatch("context_with_system", request, context(first));
	const originalMessages = (original[1] as { messages: Messages }).messages;
	expect(JSON.stringify(originalMessages)).toContain("<recalled_context>");
	expect(calls).toBe(1);
	expect(field("spendDollars")).toBe(0.25);
	const piTotal = readPiTotal(context(first).sessionManager.getEntries()).costDollars;
	expect(piTotal).toBe(1);
	expect(field("trueTotalDollars")).toBe(1.25);
	expect(Number(field("trueTotalDollars")) - piTotal).toBe(0.25);
	await dispatch(
		"model_select",
		{ type: "model_select", model: second, previousModel: first, source: "set" },
		context(second),
	);
	const repeated = await dispatch("context_with_system", request, context(second));
	expect((repeated[1] as { messages: Messages }).messages).toEqual(originalMessages);
	expect(calls).toBe(1);
	expect(field("spendDollars")).toBe(0.25);
	expect(field("trueTotalDollars")).toBe(1.25);
	expect(fake.emitted.filter(({ channel }) => channel === "jefferson:registration")).toHaveLength(1);
	await dispatch(
		"context_with_system",
		{ type: "context_with_system", messages: [prompt("new question", 11)] },
		context(second),
	);
	expect(calls).toBe(2);
	expect(field("spendDollars")).toBe(0.25);
	expect(field("unreportedCalls")).toBe(1);
	expect(field("unpricedCalls")).toBe(0);
	await dispatch("agent_end", { type: "agent_end", messages: [] }, context(second));
	const settled = { type: "agent_settled", aborted: false };
	await dispatch("agent_settled", settled, context(second));
	const rounds = fake.appended.filter(({ customType }) => customType === TAIKNR_ROUND_RECORD_TYPE);
	expect(rounds).toHaveLength(1);
	expect(rounds[0].data).toMatchObject({ deltas: { spendDollars: 0.25, unpricedCalls: 0 } });
	expect((rounds[0].data as { deltas: { unreportedCalls: unknown[] } }).deltas.unreportedCalls).toHaveLength(1);
});

test("switching while no scoring runs leaves the display unchanged", async () => {
	writeFileSync(join(agentDirectory, CONFIG_FILE_NAME), JSON.stringify({ disabledModels: ["p/listed"] }));
	const { fake, ctx, dispatch } = drive();
	const active = { provider: "p", id: "active" };
	const listed = { provider: "p", id: "listed" };
	let live = active;
	Object.defineProperty(ctx, "model", { get: () => live });
	await dispatch("session_start", { type: "session_start", reason: "startup" });
	const before = fake.emitted.length;
	live = listed;
	await dispatch("model_select", { type: "model_select", model: listed, previousModel: active, source: "set" });

	expect(fake.emitted.slice(before)).toEqual([]);
});

test("switching to a listed model immediately clears only a running scoring indicator", async () => {
	writeFileSync(
		join(agentDirectory, CONFIG_FILE_NAME),
		JSON.stringify({
			decisionThreshold: 0,
			defaultDecisionModelProvider: "test-provider",
			defaultDecisionModel: "test-model",
			disabledModels: ["p/listed"],
		}),
	);
	const { fake, classify, ctx, dispatch } = drive();
	const active = { provider: "p", id: "active" };
	const listed = { provider: "p", id: "listed" };
	let live = active;
	Object.defineProperty(ctx, "model", { get: () => live });
	let resolveAnswer: ((value: ReturnType<typeof answered>) => void) | undefined;
	let markStarted: (() => void) | undefined;
	let question: unknown;
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	classify.mockImplementation((_model, request) => {
		question = request;
		markStarted?.();
		return new Promise((resolve) => {
			resolveAnswer = resolve;
		});
	});
	await dispatch("session_start", { type: "session_start", reason: "startup" });
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 });
	const inFlight = dispatch("context_with_system", { type: "context_with_system", messages: [prompt("why?")] });
	await started;
	const before = fake.emitted.length;
	live = listed;
	await dispatch("model_select", { type: "model_select", model: listed, previousModel: active, source: "set" });
	const switchUpdates = fake.emitted.slice(before).map(({ channel, data }) => ({
		channel,
		field: (data as { field?: string }).field,
		value: (data as { value?: unknown }).value,
	}));
	expect(switchUpdates).toEqual([
		{ channel: "jefferson:update", field: "recallRunning", value: false },
		{ channel: "jefferson:update", field: "recallIds", value: 0 },
	]);
	resolveAnswer?.(answered(question));
	await inFlight;
	expect(fake.emitted.slice(before)).toHaveLength(2);
});

test("a fresh start retires a running scoring indicator without later switch updates", async () => {
	writeFileSync(
		join(agentDirectory, CONFIG_FILE_NAME),
		JSON.stringify({
			decisionThreshold: 0,
			defaultDecisionModelProvider: "test-provider",
			defaultDecisionModel: "test-model",
			disabledModels: ["p/listed"],
		}),
	);
	const { fake, classify, ctx, dispatch } = drive();
	const active = { provider: "p", id: "active" };
	const listed = { provider: "p", id: "listed" };
	let live = active;
	Object.defineProperty(ctx, "model", { get: () => live });
	let resolveAnswer: ((value: ReturnType<typeof answered>) => void) | undefined;
	let markStarted: (() => void) | undefined;
	let question: unknown;
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	classify.mockImplementation((_model, request) => {
		question = request;
		markStarted?.();
		return new Promise((resolve) => {
			resolveAnswer = resolve;
		});
	});
	await dispatch("session_start", { type: "session_start", reason: "startup" });
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 });
	const inFlight = dispatch("context_with_system", { type: "context_with_system", messages: [prompt("why?")] });
	await started;
	await dispatch("session_start", { type: "session_start", reason: "reload" });
	const before = fake.emitted.length;
	live = listed;
	await dispatch("model_select", { type: "model_select", model: listed, previousModel: active, source: "set" });
	expect(fake.emitted.slice(before)).toEqual([]);
	resolveAnswer?.(answered(question));
	await inFlight;
	expect(fake.emitted.slice(before)).toEqual([]);
});

test("a returned recall list stays accepted when listing blocks its payload and response hooks", async () => {
	writeFileSync(
		join(agentDirectory, CONFIG_FILE_NAME),
		JSON.stringify({
			decisionThreshold: 0,
			defaultDecisionModelProvider: "test-provider",
			defaultDecisionModel: "test-model",
			disabledModels: ["anthropic/listed"],
		}),
	);
	const fake = createFakePi();
	const { branch } = branchOf();
	const active = {
		provider: "anthropic",
		id: "claude-haiku-4-5",
		api: "anthropic-messages",
		baseUrl: "https://api.anthropic.com",
	};
	const listed = {
		provider: "anthropic",
		id: "listed",
		api: "anthropic-messages",
		baseUrl: "https://api.anthropic.com",
	};
	const registry = {
		findOfType: () => MODEL,
		classify: (_model: unknown, request: unknown) => Promise.resolve(answered(request)),
	};
	const context = (model: typeof active | typeof listed) =>
		createContextStub({
			cwd: workDirectory,
			trusted: false,
			model,
			branch,
			contextWindow: 200_000,
			modelRegistry: registry,
		});
	taiknr(fake.pi);
	const dispatch = async (name: string, event: unknown, ctx: ReturnType<typeof context>) => {
		const results: unknown[] = [];
		for (const registration of fake.registered.filter(({ event: registered }) => registered === name))
			results.push(await registration.handler(event, ctx));
		return results;
	};
	await dispatch("session_start", { type: "session_start", reason: "startup" }, context(active));
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, context(active));
	const request = await dispatch(
		"context_with_system",
		{ type: "context_with_system", messages: [prompt("first", 1)] },
		context(active),
	);
	const accepted = (request[1] as { messages: Messages }).messages;
	const snapshot = structuredClone(accepted);
	const user = accepted[0];
	if (user.role !== "user" || !Array.isArray(user.content)) throw new Error("missing recalled user");
	const block = user.content.at(-1);
	if (block?.type !== "text") throw new Error("missing recall block");
	const marker = { type: "ephemeral", ttl: "1h" };
	const text = (value: string, marked = false) => ({
		type: "text",
		text: value,
		...(marked ? { cache_control: marker } : {}),
	});
	const base = { model: active.id, max_tokens: 32_000, system: [text("identity", true), text("rules")], tools: [] };
	const payload = {
		...base,
		system: [text("identity", true), text("rules", true)],
		messages: [{ role: "user", content: [text("first"), text(block.text, true)] }],
	};
	await dispatch(
		"model_select",
		{ type: "model_select", model: listed, previousModel: active, source: "set" },
		context(listed),
	);
	const edit = await dispatch("before_provider_request", { type: "before_provider_request", payload }, context(listed));
	expect(edit).toEqual([undefined]);
	await dispatch(
		"message_end",
		{
			type: "message_end",
			message: {
				role: "assistant",
				stopReason: "stop",
				usage: {
					input: 10,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 11,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		},
		context(listed),
	);
	expect(accepted).toEqual(snapshot);
	await dispatch(
		"model_select",
		{ type: "model_select", model: active, previousModel: listed, source: "set" },
		context(active),
	);
	await dispatch("agent_end", { type: "agent_end", messages: [] }, context(active));
	await dispatch("turn_start", { type: "turn_start", turnIndex: 1, timestamp: 1 }, context(active));
	const handoff = {
		...base,
		messages: [
			{ role: "user", content: [text("first")] },
			{ role: "assistant", content: [text("reply")] },
			{ role: "user", content: [text("next", true)] },
		],
	};
	const after = await dispatch(
		"before_provider_request",
		{ type: "before_provider_request", payload: handoff },
		context(active),
	);
	expect(after).toEqual([undefined]);
	expect(accepted).toEqual(snapshot);
});

test("a listed switch aborts the classifier signal without aborting Pi or carrying prior placement", async () => {
	writeFileSync(
		join(agentDirectory, CONFIG_FILE_NAME),
		JSON.stringify({
			decisionThreshold: 0,
			defaultDecisionModelProvider: "test-provider",
			defaultDecisionModel: "test-model",
			disabledModels: ["p/listed"],
		}),
	);
	const fake = createFakePi();
	const active = {
		provider: "anthropic",
		id: "claude-haiku-4-5",
		api: "anthropic-messages",
		baseUrl: "https://api.anthropic.com",
	};
	const listed = { provider: "p", id: "listed" };
	const piSignal = new AbortController();
	const { branch } = branchOf();
	let classifyCalls = 0;
	let classifierSignal: AbortSignal | undefined;
	let question: unknown;
	let resolveAnswer: ((value: ReturnType<typeof answered>) => void) | undefined;
	let markStarted: (() => void) | undefined;
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	const registry = {
		findOfType: () => MODEL,
		classify: (_model: unknown, request: unknown, options: { signal: AbortSignal }) => {
			classifyCalls++;
			if (classifyCalls === 1) return Promise.resolve(answered(request));
			classifierSignal = options.signal;
			question = request;
			markStarted?.();
			return new Promise<ReturnType<typeof answered>>((resolve) => {
				resolveAnswer = resolve;
			});
		},
	};
	const context = (model: typeof active | typeof listed) =>
		createContextStub({
			cwd: workDirectory,
			trusted: false,
			model,
			branch,
			contextWindow: 200_000,
			modelRegistry: registry,
			signal: piSignal.signal,
		});
	taiknr(fake.pi);
	const dispatch = async (name: string, event: unknown, ctx: ReturnType<typeof context>) => {
		const results: unknown[] = [];
		for (const registration of fake.registered.filter(({ event: registered }) => registered === name)) {
			results.push(await registration.handler(event, ctx));
		}
		return results;
	};
	await dispatch("session_start", { type: "session_start", reason: "startup" }, context(active));
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, context(active));
	const first = await dispatch(
		"context_with_system",
		{ type: "context_with_system", messages: [prompt("first", 1)] },
		context(active),
	);
	const messages = (first[1] as { messages: Messages }).messages;
	const user = messages[0];
	if (user.role !== "user" || !Array.isArray(user.content)) throw new Error("missing recalled user");
	const block = user.content.at(-1);
	if (block?.type !== "text") throw new Error("missing recall block");
	const marker = { type: "ephemeral", ttl: "1h" };
	const text = (value: string, marked = false) => ({
		type: "text",
		text: value,
		...(marked ? { cache_control: marker } : {}),
	});
	const base = { model: active.id, max_tokens: 32_000, system: [text("identity", true), text("rules")], tools: [] };
	const edited = await dispatch(
		"before_provider_request",
		{
			type: "before_provider_request",
			payload: { ...base, messages: [{ role: "user", content: [text("first"), text(block.text, true)] }] },
		},
		context(active),
	);
	expect(edited[0]).toBeDefined();
	await dispatch(
		"message_end",
		{
			type: "message_end",
			message: {
				role: "assistant",
				stopReason: "stop",
				usage: {
					input: 10,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 11,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		},
		context(active),
	);
	const old = dispatch(
		"context_with_system",
		{ type: "context_with_system", messages: [prompt("second", 2)] },
		context(active),
	);
	await started;
	expect(classifierSignal?.aborted).toBe(false);
	await dispatch(
		"model_select",
		{ type: "model_select", model: listed, previousModel: active, source: "set" },
		context(listed),
	);
	expect(classifierSignal?.aborted).toBe(true);
	expect(piSignal.signal.aborted).toBe(false);
	resolveAnswer?.(answered(question));
	await old;
	await dispatch(
		"model_select",
		{ type: "model_select", model: active, previousModel: listed, source: "set" },
		context(active),
	);
	await dispatch("agent_end", { type: "agent_end", messages: [] }, context(active));
	await dispatch("turn_start", { type: "turn_start", turnIndex: 1, timestamp: 1 }, context(active));
	const handoff = {
		...base,
		messages: [
			{ role: "user", content: [text("first")] },
			{ role: "assistant", content: [text("reply")] },
			{ role: "user", content: [text("next", true)] },
		],
	};
	const after = await dispatch(
		"before_provider_request",
		{ type: "before_provider_request", payload: handoff },
		context(active),
	);
	expect(after[0]).toBeUndefined();
});

test("a tree return restores the file-only summary for the exact preceding assistant", async () => {
	writeFileSync(
		join(agentDirectory, CONFIG_FILE_NAME),
		JSON.stringify({
			decisionThreshold: 0,
			defaultDecisionModelProvider: "test-provider",
			defaultDecisionModel: "test-model",
		}),
	);
	const fake = createFakePi();
	const manager = SessionManager.inMemory();
	const itemId = manager.appendMessage({
		role: "toolResult",
		toolCallId: "call",
		toolName: "bash",
		content: [{ type: "text", text: "raw" }],
		isError: false,
		timestamp: 0,
	});
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [
		{ id: itemId, toolName: "bash", argsSummary: "", isError: false, stub: "stub", rawText: "raw" },
	]);
	manager.appendContextEdit(itemId, { content: [{ type: "text", text: "stub" }] });
	manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	const assistant = (text: string, timestamp: number) => ({
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: "openai-completions" as const,
		provider: "p",
		model: "active",
		usage: {
			input: 10,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 11,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp,
	});
	const first = manager.appendMessage(assistant("first answer", 2));
	manager.appendCustomEntry(TAIKNR_SUMMARY_ENTRY_TYPE, {
		assistantEntryId: first,
		text: "Goal: first summary",
		spendDollars: 0,
	});
	manager.appendMessage({ role: "user", content: "second", timestamp: 3 });
	const second = manager.appendMessage(assistant("second answer", 4));
	manager.appendCustomEntry(TAIKNR_SUMMARY_ENTRY_TYPE, {
		assistantEntryId: second,
		text: "Goal: second summary",
		spendDollars: 0,
	});
	const summarizer = createSummarizerFake();
	const questions: string[] = [];
	const registry = {
		...summarizer.modelRegistry,
		findOfType: () => MODEL,
		classify: (_model: unknown, request: unknown) => {
			questions.push(JSON.stringify(request));
			return Promise.resolve(answered(request));
		},
	};
	const active = { provider: "p", id: "active" };
	const context = () =>
		createContextStub({
			cwd: workDirectory,
			trusted: false,
			model: active,
			branch: manager.getBranch(),
			entries: manager.getEntries(),
			contextWindow: 200_000,
			modelRegistry: registry,
		});
	taiknr(fake.pi);
	const dispatch = async (name: string, event: unknown) => {
		const ctx = context();
		for (const registration of fake.registered.filter(({ event: registered }) => registered === name))
			await registration.handler(event, ctx);
	};
	await dispatch("session_start", { type: "session_start", reason: "startup" });
	manager.branch(first);
	await dispatch("session_tree", { type: "session_tree" });
	manager.branch(second);
	await dispatch("session_tree", { type: "session_tree" });
	manager.branch(first);
	await dispatch("session_tree", { type: "session_tree" });
	expect(
		manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === TAIKNR_SUMMARY_ENTRY_TYPE),
	).toBe(false);
	manager.appendMessage({ role: "user", content: "new question", timestamp: 5 });
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 5 });
	await dispatch("context_with_system", { type: "context_with_system", messages: [prompt("new question", 5)] });
	expect(questions).toHaveLength(1);
	expect(questions[0]).toContain("Goal: first summary");
	expect(questions[0]).not.toContain("Goal: second summary");
});

test("a settled listed-model run neither starts nor stores a summary", async () => {
	writeFileSync(
		join(agentDirectory, CONFIG_FILE_NAME),
		JSON.stringify({
			disabledModels: ["p/listed"],
			conversationSummaryEnabled: true,
			conversationSummaryProvider: SUMMARIZER_TEST_PROVIDER,
			conversationSummaryModel: SUMMARIZER_TEST_MODEL,
		}),
	);
	const fake = createFakePi();
	const { branch } = branchOf();
	const summarizer = createSummarizerFake();
	const listed = { provider: "p", id: "listed" };
	const context = () =>
		createContextStub({
			cwd: workDirectory,
			trusted: false,
			model: listed,
			branch,
			modelRegistry: summarizer.modelRegistry,
		});
	taiknr(fake.pi);
	const dispatch = async (name: string, event: unknown) => {
		const ctx = context();
		for (const registration of fake.registered.filter(({ event: registered }) => registered === name))
			await registration.handler(event, ctx);
	};
	await dispatch("session_start", { type: "session_start", reason: "startup" });
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 });
	await dispatch("turn_end", { type: "turn_end", turnIndex: 0, toolResults: [], toolResultEntryIds: [] });
	await dispatch("agent_end", { type: "agent_end", messages: [] });
	await dispatch("agent_settled", { type: "agent_settled", aborted: false });
	expect(summarizer.calls).toEqual([]);
	expect(fake.appended.filter(({ customType }) => customType === TAIKNR_SUMMARY_ENTRY_TYPE)).toEqual([]);
});

test("a listed switch cancels a summary and a later admitted run stores the next exact-key summary", async () => {
	writeFileSync(
		join(agentDirectory, CONFIG_FILE_NAME),
		JSON.stringify({
			decisionThreshold: 0,
			defaultDecisionModelProvider: "test-provider",
			defaultDecisionModel: "test-model",
			disabledModels: ["p/listed"],
			conversationSummaryEnabled: true,
			conversationSummaryProvider: SUMMARIZER_TEST_PROVIDER,
			conversationSummaryModel: SUMMARIZER_TEST_MODEL,
		}),
	);
	const fake = createFakePi();
	const manager = SessionManager.inMemory();
	const itemId = manager.appendMessage({
		role: "toolResult",
		toolCallId: "call",
		toolName: "bash",
		content: [{ type: "text", text: "raw" }],
		isError: false,
		timestamp: 0,
	});
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [
		{ id: itemId, toolName: "bash", argsSummary: "", isError: false, stub: "stub", rawText: "raw" },
	]);
	manager.appendContextEdit(itemId, { content: [{ type: "text", text: "stub" }] });
	manager.appendMessage({ role: "user", content: "old question", timestamp: 1 });
	const assistantId = manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "old answer" }],
		api: "openai-completions",
		provider: "p",
		model: "active",
		usage: {
			input: 10,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 11,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
	});
	const summarizer = createSummarizerFake();
	summarizer.answer("hang");
	const questions: string[] = [];
	const registry = {
		...summarizer.modelRegistry,
		findOfType: () => MODEL,
		classify: (_model: unknown, request: unknown) => {
			questions.push(JSON.stringify(request));
			return Promise.resolve(answered(request));
		},
	};
	const active = { provider: "p", id: "active" };
	const listed = { provider: "p", id: "listed" };
	const notices: string[] = [];
	const context = (model: typeof active) =>
		createContextStub({
			cwd: workDirectory,
			trusted: false,
			model,
			branch: manager.getBranch(),
			entries: manager.getEntries(),
			contextWindow: 200_000,
			modelRegistry: registry,
			notify: (message) => notices.push(message),
		});
	const append = fake.pi.appendEntry.bind(fake.pi);
	fake.pi.appendEntry = (customType: string, data?: unknown) => {
		append(customType, data);
		return manager.appendCustomEntry(customType, data);
	};
	taiknr(fake.pi);
	const dispatch = async (name: string, event: unknown, ctx: ReturnType<typeof context>) => {
		for (const registration of fake.registered.filter(({ event: registered }) => registered === name))
			await registration.handler(event, ctx);
	};
	await dispatch("session_start", { type: "session_start", reason: "startup" }, context(active));
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, context(active));
	await dispatch("agent_end", { type: "agent_end", messages: [] }, context(active));
	await dispatch("agent_settled", { type: "agent_settled", aborted: false }, context(active));
	await vi.waitFor(() => expect(summarizer.calls).toHaveLength(1));
	const signal = summarizer.calls[0].options.signal;
	expect(signal?.aborted).toBe(false);
	await dispatch(
		"model_select",
		{ type: "model_select", model: listed, previousModel: active, source: "set" },
		context(listed),
	);
	expect(signal?.aborted).toBe(true);
	await vi.waitFor(() =>
		expect(fake.appended.filter(({ customType }) => customType === TAIKNR_SUMMARY_ENTRY_TYPE)).toEqual([]),
	);
	expect(notices).toEqual([]);
	await dispatch(
		"model_select",
		{ type: "model_select", model: active, previousModel: listed, source: "set" },
		context(active),
	);
	const summaryOffset = fake.emitted.length;
	summarizer.answer({ text: "Goal: resumed summary", input: 100, costTotal: 0.15 });
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 3 }, context(active));
	await dispatch("agent_end", { type: "agent_end", messages: [] }, context(active));
	await dispatch("agent_settled", { type: "agent_settled", aborted: false }, context(active));
	await vi.waitFor(() =>
		expect(fake.appended.filter(({ customType }) => customType === TAIKNR_SUMMARY_ENTRY_TYPE)).toHaveLength(1),
	);
	expect(summarizer.calls).toHaveLength(2);
	expect(
		fake.emitted
			.slice(summaryOffset)
			.filter(
				({ channel, data }) =>
					channel === "jefferson:update" && ["recallRunning", "recallIds"].includes((data as { field: string }).field),
			),
	).toEqual([]);
	const summary = fake.appended.find(({ customType }) => customType === TAIKNR_SUMMARY_ENTRY_TYPE);
	expect(summary?.data).toMatchObject({ assistantEntryId: assistantId, text: "Goal: resumed summary" });
	const rounds = fake.appended.filter(({ customType }) => customType === TAIKNR_ROUND_RECORD_TYPE);
	expect(rounds).toHaveLength(2);
	expect(rounds[1].data).toMatchObject({ deltas: { cancelledSummaries: 1 } });
	expect((rounds[1].data as { deltas: { unreportedCalls: unknown[] } }).deltas.unreportedCalls).toHaveLength(1);
	manager.appendMessage({ role: "user", content: "new question", timestamp: 4 });
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 4 }, context(active));
	await dispatch(
		"context_with_system",
		{ type: "context_with_system", messages: [prompt("new question", 4)] },
		context(active),
	);
	expect(questions).toHaveLength(1);
	expect(questions[0]).toContain("Goal: resumed summary");
	expect(notices).toEqual([]);
});

test("a late old scoring cannot clear a successor or publish its request figures", async () => {
	writeFileSync(
		join(agentDirectory, CONFIG_FILE_NAME),
		JSON.stringify({
			decisionThreshold: 0,
			defaultDecisionModelProvider: "test-provider",
			defaultDecisionModel: "test-model",
			disabledModels: ["p/listed"],
		}),
	);
	const { fake, classify, ctx, branch, dispatch } = drive();
	const active = { provider: "p", id: "active" };
	const listed = { provider: "p", id: "listed" };
	let live = active;
	Object.defineProperty(ctx, "model", { get: () => live });
	const nextContext = createContextStub({
		cwd: workDirectory,
		trusted: false,
		branch,
		contextWindow: 200_000,
		modelRegistry: ctx.modelRegistry,
		model: active,
	});
	const pending: { request: unknown; resolve: (value: ReturnType<typeof answered>) => void }[] = [];
	let firstStarted: (() => void) | undefined;
	let secondStarted: (() => void) | undefined;
	const first = new Promise<void>((resolve) => {
		firstStarted = resolve;
	});
	const second = new Promise<void>((resolve) => {
		secondStarted = resolve;
	});
	classify.mockImplementation(
		(_model, request) =>
			new Promise((resolve) => {
				pending.push({ request, resolve });
				if (pending.length === 1) firstStarted?.();
				if (pending.length === 2) secondStarted?.();
			}),
	);
	const dispatchContext = async (context: typeof ctx, text: string) => {
		for (const registration of fake.registered.filter(({ event }) => event === "context_with_system")) {
			await registration.handler({ type: "context_with_system", messages: [prompt(text)] }, context);
		}
	};
	await dispatch("session_start", { type: "session_start", reason: "startup" });
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 });
	const oldRequest = dispatchContext(ctx, "old question");
	await first;
	live = listed;
	await dispatch("model_select", { type: "model_select", model: listed, previousModel: active, source: "set" });
	live = active;
	await dispatch("model_select", { type: "model_select", model: active, previousModel: listed, source: "set" });
	await dispatch("agent_end", { type: "agent_end", messages: [] });
	await dispatch("turn_start", { type: "turn_start", turnIndex: 1, timestamp: 1 });
	const newRequest = dispatchContext(nextContext, "new question");
	await second;
	const beforeLate = fake.emitted.length;
	pending[0].resolve(answered(pending[0].request));
	await oldRequest;

	expect(fake.emitted.slice(beforeLate)).toEqual([]);
	pending[1].resolve(answered(pending[1].request));
	await newRequest;
	await dispatch("agent_end", { type: "agent_end", messages: [] });
	await dispatch("agent_settled", { type: "agent_settled", aborted: false });
	const records = fake.appended.filter(({ customType }) => customType === TAIKNR_ROUND_RECORD_TYPE);
	expect(records).toHaveLength(1);
	expect((records[0].data as { deltas: { unreportedCalls: unknown[] } }).deltas.unreportedCalls).toHaveLength(2);
});

test("an authorized empty request can publish its request figures", async () => {
	const { fake, dispatch } = drive();
	await dispatch("session_start", { type: "session_start", reason: "startup" });
	const before = fake.emitted.length;
	await dispatch("context_with_system", { type: "context_with_system", messages: [] });

	expect(fake.emitted.slice(before).filter(({ channel }) => channel === "jefferson:update")).toHaveLength(17);
});

test("a zero-budget authorized request can still publish its request figures", async () => {
	const { fake, ctx, classify, dispatch } = drive();
	Object.assign(ctx, { getContextUsage: () => ({ tokens: 0, contextWindow: 1, percent: 0 }) });
	await dispatch("session_start", { type: "session_start", reason: "startup" });
	const before = fake.emitted.length;
	await dispatch("context_with_system", { type: "context_with_system", messages: [prompt("why?")] });

	expect(classify).not.toHaveBeenCalled();
	expect(fake.emitted.slice(before).filter(({ channel }) => channel === "jefferson:update")).toHaveLength(17);
});

test("revoking scoring with publishing off performs no display reads or emits", async () => {
	writeFileSync(
		join(agentDirectory, CONFIG_FILE_NAME),
		JSON.stringify({
			decisionThreshold: 0,
			defaultDecisionModelProvider: "test-provider",
			defaultDecisionModel: "test-model",
			disabledModels: ["p/listed"],
			jeffersonInstruments: false,
		}),
	);
	const { fake, classify, ctx, dispatch } = drive();
	const active = { provider: "p", id: "active" };
	const listed = { provider: "p", id: "listed" };
	let live = active;
	Object.defineProperty(ctx, "model", { get: () => live });
	const branch = vi.spyOn(ctx.sessionManager, "getBranch");
	let resolveAnswer: ((value: ReturnType<typeof answered>) => void) | undefined;
	let markStarted: (() => void) | undefined;
	let question: unknown;
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	classify.mockImplementation((_model, request) => {
		question = request;
		markStarted?.();
		return new Promise((resolve) => {
			resolveAnswer = resolve;
		});
	});
	await dispatch("session_start", { type: "session_start", reason: "startup" });
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 });
	const pending = dispatch("context_with_system", { type: "context_with_system", messages: [prompt("why?")] });
	await started;
	const reads = branch.mock.calls.length;
	live = listed;
	await dispatch("model_select", { type: "model_select", model: listed, previousModel: active, source: "set" });
	expect(branch).toHaveBeenCalledTimes(reads);
	expect(fake.emitted).toEqual([]);
	resolveAnswer?.(answered(question));
	await pending;
	expect(fake.emitted).toEqual([]);
});

test("a matching carrier is not reused after a listed gap", async () => {
	writeFileSync(
		join(agentDirectory, CONFIG_FILE_NAME),
		JSON.stringify({
			decisionThreshold: 0,
			defaultDecisionModelProvider: "test-provider",
			defaultDecisionModel: "test-model",
			disabledModels: ["p/listed"],
		}),
	);
	const { fake, ctx, dispatch } = drive();
	const active = {
		provider: "anthropic",
		id: "claude-haiku-4-5",
		api: "anthropic-messages",
		baseUrl: "https://api.anthropic.com",
	};
	const listed = { provider: "p", id: "listed" };
	let live: { provider: string; id: string; api?: string; baseUrl?: string } = active;
	Object.defineProperty(ctx, "model", { get: () => live });
	await dispatch("session_start", { type: "session_start", reason: "startup" });
	const contextHandlers = fake.registered.filter(({ event }) => event === "context_with_system");
	const request = { type: "context_with_system", messages: [prompt("why?")] };
	await contextHandlers[0].handler(request, ctx);
	const recalled = (await contextHandlers[1].handler(request, ctx)) as { messages: Messages };
	const user = recalled.messages[0];
	if (user.role !== "user" || !Array.isArray(user.content)) throw new Error("expected a recalled user message");
	const last = user.content.at(-1);
	if (last?.type !== "text") throw new Error("expected a recall block");
	const marker = { type: "ephemeral", ttl: "1h" };
	const text = (value: string, marked = false) => ({
		type: "text",
		text: value,
		...(marked ? { cache_control: marker } : {}),
	});
	const base = {
		model: active.id,
		max_tokens: 32_000,
		system: [text("identity", true), text("rules")],
		tools: [{ name: "bash", description: "bash", input_schema: { type: "object" } }],
	};
	const beforeProvider = fake.registered.find(({ event }) => event === "before_provider_request");
	if (beforeProvider === undefined) throw new Error("missing payload handler");
	const first = beforeProvider.handler(
		{
			type: "before_provider_request",
			payload: { ...base, messages: [{ role: "user", content: [text("why?"), text(last.text, true)] }] },
		},
		ctx,
	);
	expect(first).toBeDefined();
	await dispatch("message_end", {
		type: "message_end",
		message: {
			role: "assistant",
			stopReason: "stop",
			usage: {
				input: 70,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 75,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		},
	});
	live = listed;
	await dispatch("model_select", { type: "model_select", model: listed, previousModel: active, source: "set" });
	live = active;
	await dispatch("model_select", { type: "model_select", model: active, previousModel: listed, source: "set" });
	const handoff = {
		...base,
		messages: [
			{ role: "user", content: [text("why?")] },
			{ role: "assistant", content: [text("reply")] },
			{ role: "user", content: [text("next", true)] },
		],
	};

	expect(beforeProvider.handler({ type: "before_provider_request", payload: handoff }, ctx)).toBeUndefined();
});

test("late scoring accounting remains with its originating session after a fresh start", async () => {
	writeFileSync(
		join(agentDirectory, CONFIG_FILE_NAME),
		JSON.stringify({
			decisionThreshold: 0,
			defaultDecisionModelProvider: "test-provider",
			defaultDecisionModel: "test-model",
		}),
	);
	const { fake, classify, dispatch } = drive();
	let resolveAnswer: ((value: ReturnType<typeof answered>) => void) | undefined;
	let markStarted: (() => void) | undefined;
	let question: unknown;
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	classify.mockImplementation((_model, request) => {
		question = request;
		markStarted?.();
		return new Promise((resolve) => {
			resolveAnswer = resolve;
		});
	});
	await dispatch("session_start", { type: "session_start", reason: "startup" });
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 });
	const inFlight = dispatch("context_with_system", { type: "context_with_system", messages: [prompt("why?")] });
	await started;
	await dispatch("session_start", { type: "session_start", reason: "reload" });
	resolveAnswer?.(answered(question));
	await inFlight;
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 1 });
	await dispatch("agent_end", { type: "agent_end", messages: [] });
	await dispatch("agent_settled", { type: "agent_settled", aborted: false });
	const records = fake.appended.filter(({ customType }) => customType === TAIKNR_ROUND_RECORD_TYPE);

	expect(records).toHaveLength(1);
	expect((records[0].data as { deltas: { unreportedCalls: unknown[] } }).deltas.unreportedCalls).toEqual([]);
});

test("late cancelled summary accounting does not enter a fresh session's next round", async () => {
	const { fake, summarizer, dispatch } = drive();
	summarizer.answer("hang");
	await dispatch("session_start", { type: "session_start", reason: "startup" });
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 });
	await dispatch("agent_end", { type: "agent_end", messages: [] });
	await dispatch("agent_settled", { type: "agent_settled", aborted: false });
	expect(summarizer.calls).toHaveLength(1);
	await dispatch("session_start", { type: "session_start", reason: "reload" });
	summarizer.answer({ text: "Goal: new", costTotal: 0.1 });
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 1 });
	await dispatch("agent_end", { type: "agent_end", messages: [] });
	await dispatch("agent_settled", { type: "agent_settled", aborted: false });
	const records = fake.appended.filter(({ customType }) => customType === TAIKNR_ROUND_RECORD_TYPE);

	expect(records).toHaveLength(2);
	expect(
		(records[1].data as { deltas: { unreportedCalls: unknown[]; cancelledSummaries: number } }).deltas,
	).toMatchObject({ unreportedCalls: [], cancelledSummaries: 0 });
});

test("raw shutdown silently aborts scoring without reading, flushing or publishing", async () => {
	const { fake, ctx, dispatch } = drive();
	const branch = vi.spyOn(ctx.sessionManager, "getBranch");
	let signal: AbortSignal | undefined;
	let question: unknown;
	let resolveAnswer: ((value: ReturnType<typeof answered>) => void) | undefined;
	let markStarted: (() => void) | undefined;
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	Object.assign(ctx.modelRegistry, {
		classify: (_model: unknown, request: unknown, options: { signal?: AbortSignal }) => {
			signal = options.signal;
			question = request;
			markStarted?.();
			return new Promise((resolve) => {
				resolveAnswer = resolve;
			});
		},
	});
	await dispatch("session_start", { type: "session_start", reason: "startup" });
	await dispatch("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 });
	const inFlight = dispatch("context_with_system", { type: "context_with_system", messages: [prompt("why?")] });
	await started;
	const beforeEmits = fake.emitted.length;
	const beforeReads = branch.mock.calls.length;
	await dispatch("session_shutdown", { type: "session_shutdown" });

	expect(signal?.aborted).toBe(true);
	expect(fake.emitted).toHaveLength(beforeEmits);
	expect(branch).toHaveBeenCalledTimes(beforeReads);
	expect(fake.appended).toEqual([]);
	resolveAnswer?.(answered(question));
	await inFlight;
	expect(fake.emitted).toHaveLength(beforeEmits);
	expect(fake.appended).toEqual([]);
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

test("failed first activation retains the listed opening until a fresh start", async () => {
	writeFileSync(join(agentDirectory, CONFIG_FILE_NAME), JSON.stringify({ disabledModels: ["p/listed"] }));
	const fake = createFakePi();
	const listed = { provider: "p", id: "listed" };
	const active = { provider: "p", id: "active" };
	const notices: string[] = [];
	const opening = createContextStub({ cwd: workDirectory, trusted: false, model: listed });
	const eligible = createContextStub({
		cwd: workDirectory,
		trusted: false,
		model: active,
		notify: (message) => notices.push(message),
	});
	const original = eligible.sessionManager.getBranch.bind(eligible.sessionManager);
	const cause = new Error("first branch read failed");
	let count = 0;
	vi.spyOn(eligible.sessionManager, "getBranch").mockImplementation(() => {
		if (count++ === 0) throw cause;
		return original();
	});
	taiknr(fake.pi);
	const dispatch = (event: string, payload: unknown, ctx: typeof eligible) => {
		for (const registration of fake.registered.filter(({ event: name }) => name === event))
			registration.handler(payload, ctx);
	};
	dispatch("session_start", { type: "session_start", reason: "startup" }, opening);
	const initial = [...fake.emitted];
	let failure: unknown;
	try {
		dispatch("model_select", { type: "model_select", model: active, previousModel: listed, source: "set" }, eligible);
	} catch (error) {
		failure = error;
	}
	expect(failure).toBeInstanceOf(Error);
	expect((failure as Error).message).toContain("Conversation activation restore failed at model_select for p/active");
	expect((failure as Error).cause).toBe(cause);
	expect(fake.emitted).toEqual(initial);
	const command = fake.commands[0].options as { handler: (args: string, ctx: unknown) => Promise<void> };
	await command.handler("session", eligible);
	expect(notices.at(-1)).toContain("conversation restore failed");
	dispatch("model_select", { type: "model_select", model: active, previousModel: listed, source: "set" }, eligible);
	expect(count).toBe(1);
	expect(fake.emitted).toEqual(initial);
	dispatch("session_start", { type: "session_start", reason: "reload" }, eligible);
	expect(fake.emitted.filter(({ channel }) => channel === "jefferson:registration")).toHaveLength(1);
	expect(fake.emitted.filter(({ channel }) => channel === "jefferson:update")).toHaveLength(38);
});

test("first activation refreshes the rebuilt marked archive without redeclaring", () => {
	writeFileSync(join(agentDirectory, CONFIG_FILE_NAME), JSON.stringify({ disabledModels: ["p/listed"] }));
	const fake = createFakePi();
	const listed = { provider: "p", id: "listed" };
	const active = { provider: "p", id: "active" };
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage({
		role: "toolResult",
		toolCallId: "call",
		toolName: "bash",
		content: [{ type: "text", text: "raw output" }],
		isError: false,
		timestamp: 0,
	});
	const stub = `[archived ${id}]`;
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [
		{
			id,
			toolName: "bash",
			argsSummary: "",
			stub,
			isError: false,
			outputSize: 20,
			stubSize: 1,
			measured: true,
			stubbedAtTurn: 2,
		},
	]);
	const kept = manager.appendMessage({ role: "user", content: "retained", timestamp: 0 });
	manager.appendCustomEntry(TAIKNR_ROUND_RECORD_TYPE, {
		deltas: { ...emptyState().round, heldBack: 100 },
		path: { turnOrdinal: 7, recalledTurns: { [id]: 1 } },
	});
	manager.appendCompaction("summary", kept, 100);
	manager.appendContextEdit(id, { content: [{ type: "text", text: stub }] });
	const opening = createContextStub({ cwd: workDirectory, trusted: false, model: listed });
	const eligible = createContextStub({
		cwd: workDirectory,
		trusted: false,
		model: active,
		branch: manager.getBranch(),
		entries: manager.getEntries(),
		contextWindow: 2000,
	});
	taiknr(fake.pi);
	for (const registration of fake.registered.filter(({ event }) => event === "session_start"))
		registration.handler({ type: "session_start", reason: "startup" }, opening);
	const offset = fake.emitted.length;
	for (const registration of fake.registered.filter(({ event }) => event === "model_select"))
		registration.handler({ type: "model_select", model: active, previousModel: listed, source: "set" }, eligible);
	const updates = fake.emitted.slice(offset);
	expect(fake.emitted.filter(({ channel }) => channel === "jefferson:registration")).toHaveLength(1);
	expect(updates).toHaveLength(19);
	expect(updates.every(({ channel }) => channel === "jefferson:update")).toBe(true);
	expect(updates.map(({ data }) => (data as { field: string }).field)).toEqual([
		"contextTokens",
		"contextPercent",
		"tokensHeldBackTurn",
		"tokensHeldBack",
		"pendingArchive",
		"sizesMeasured",
		"sizesEstimated",
		"stubActiveTurns",
		"stubSavingDollars",
		"rewriteDollars",
		"recallDollars",
		"savingDollars",
		"spendDollars",
		"trueTotalDollars",
		"taiknrLessTotalDollars",
		"unreportedCalls",
		"unpricedCalls",
		"recallRunning",
		"recallIds",
	]);
	expect(updates.slice(-2).map(({ data }) => data)).toEqual([
		expect.objectContaining({ field: "recallRunning", value: false }),
		expect.objectContaining({ field: "recallIds", value: 0 }),
	]);
	const value = (field: string) =>
		(updates.find(({ data }) => (data as { field: string }).field === field)?.data as { value: number } | undefined)
			?.value;
	expect(value("sizesMeasured")).toBe(1);
	expect(value("sizesEstimated")).toBe(0);
	expect(value("stubActiveTurns")).toBe(4);
	expect(value("tokensHeldBackTurn")).toBe(0);
	expect(value("pendingArchive")).toBe(0);
	expect(value("tokensHeldBack")).toBe(100);
});
