import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ContextWithSystemEvent, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import taiknr from "../../../src/app/extension/taiknr.js";
import { CONFIG_FILE_NAME } from "../../../src/config/taiknr-config.js";
import { createContextStub, createFakePi } from "../../support/fake-pi.js";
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

/** The branch the factory's handlers read: one archived item and one assistant message, no user prompt. */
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
			stubSize: 0,
			outputSize: 0,
			measured: false,
		},
	]);
	manager.appendContextEdit(id, { content: [{ type: "text", text: stub }] });
	manager.appendMessage({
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
	return manager.getBranch();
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
	const ctx = createContextStub({
		cwd: workDirectory,
		trusted: false,
		branch: branchOf(),
		contextWindow: 200_000,
		modelRegistry: { ...summarizer.modelRegistry, findOfType: vi.fn(() => MODEL), classify },
	});
	taiknr(fake.pi);

	const dispatch = async (event: string, payload: unknown) => {
		for (const registration of fake.registered.filter(({ event: name }) => name === event)) {
			await registration.handler(payload, ctx);
		}
	};

	return { fake, summarizer, signals, requests, classify, dispatch };
}

test("round-open cancels the summary in flight before the scorer reads the request", async () => {
	const { summarizer, signals, requests, dispatch } = drive();
	summarizer.answer("hang");

	await dispatch("session_start", { type: "session_start", reason: "startup" });
	await dispatch("agent_settled", { type: "agent_settled" });
	await vi.waitFor(() => expect(summarizer.calls).toHaveLength(1));

	const messages: Messages = [prompt("why?")];
	await dispatch("context_with_system", { type: "context_with_system", messages });

	expect(signals).toEqual([true]);
	expect(requests).toHaveLength(1);
	expect(requests[0]).not.toContain(SUMMARY_HEADING);
});
