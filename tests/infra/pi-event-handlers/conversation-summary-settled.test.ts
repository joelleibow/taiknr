import { type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { createConversationStateHolder } from "../../../src/app/extension/conversation-state-holder.js";
import { createConversationSummaryState } from "../../../src/app/extension/conversation-summary-state.js";
import { createGatedPi } from "../../../src/app/extension/handler-gate.js";
import { createSessionConfig } from "../../../src/config/session-config.js";
import { DEFAULT_TAIKNR_CONFIG } from "../../../src/config/taiknr-config.js";
import { TAIKNR_SUMMARY_ENTRY_TYPE } from "../../../src/domain/conversation-record.js";
import { registerConversationSummarySettledHandler } from "../../../src/infra/pi-event-handlers/conversation-summary-settled.js";
import type { ConversationStateHolder, ConversationSummaryState } from "../../../src/use-cases/ports.js";
import { createContextStub, createFakePi } from "../../support/fake-pi.js";
import {
	createSummarizerFake,
	SUMMARIZER_TEST_MODEL,
	SUMMARIZER_TEST_PROVIDER,
	type SummarizerAnswer,
} from "../../support/summarizer-fake.js";

/** One branch entry, carrying the type, id and message the key derivation and the rendering read. */
function branchEntry(id: string, type: string, role?: string): SessionEntry {
	const content = role === "user" ? "hi" : [{ type: "text", text: "hello" }];
	return {
		type,
		id,
		parentId: null,
		timestamp: "2026-11-20T00:00:00.000Z",
		message: { role, content },
	} as unknown as SessionEntry;
}

const BRANCH: SessionEntry[] = [branchEntry("e1", "message", "user"), branchEntry("e2", "message", "assistant")];

const CONFIG = {
	...DEFAULT_TAIKNR_CONFIG,
	conversationSummaryEnabled: true,
	conversationSummaryProvider: SUMMARIZER_TEST_PROVIDER,
	conversationSummaryModel: SUMMARIZER_TEST_MODEL,
};

function harness(
	options: { enabled?: boolean; summaryOn?: boolean; branch?: SessionEntry[]; answer?: SummarizerAnswer } = {},
) {
	const fake = createFakePi();
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...CONFIG, conversationSummaryEnabled: options.summaryOn ?? true } });
	if (options.enabled === false) session.setEnabled(false);
	const conversation = createConversationStateHolder();
	const summary = createConversationSummaryState();
	const summarizer = createSummarizerFake();
	summarizer.answer(options.answer ?? { text: "Goal: g" });
	const notified: string[] = [];

	registerConversationSummarySettledHandler(createGatedPi(fake.pi, session, "settled-producer"), {
		config: session,
		summary,
		captureConversation: () => conversation,
	});

	const fire = () => {
		session.openTurn();
		session.closeTurn();
		return fake.registered[0].handler(
			{ type: "agent_settled", aborted: false },
			createContextStub({
				cwd: "/work",
				trusted: false,
				branch: options.branch ?? BRANCH,
				modelRegistry: summarizer.modelRegistry,
				notify: (message: string) => notified.push(message),
			}),
		);
	};

	return { fake, session, conversation, summary, summarizer, notified, fire };
}

/** The summary entries the fake host was handed, in call order. */
function summaryEntries(fake: ReturnType<typeof createFakePi>) {
	return fake.appended.filter((entry) => entry.customType === TAIKNR_SUMMARY_ENTRY_TYPE);
}

test("the summary-off producer claims its closed turn for only its own delivery", () => {
	const fake = createFakePi();
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...CONFIG, conversationSummaryEnabled: false } });
	session.openTurn();
	session.closeTurn();
	registerConversationSummarySettledHandler(createGatedPi(fake.pi, session, "settled-producer"), {
		config: session,
		summary: createConversationSummaryState(),
		captureConversation: createConversationStateHolder,
	});
	const delivery = { type: "agent_settled", aborted: false };
	fake.registered[0].handler(delivery, createContextStub({ cwd: "/work", trusted: false, branch: BRANCH }));

	expect(session.permitsSettled(delivery)).toBe(true);
	expect(session.permitsSettled({ type: "agent_settled", aborted: false })).toBe(false);
});

test("H1: the handler returns before the summarizer answers, having started one call", async () => {
	const { fire, summary, summarizer } = harness({ answer: "hang" });

	expect(fire()).toBeUndefined();

	expect(summarizer.calls).toHaveLength(1);
	expect(summary.current()).toBeUndefined();
});

test.each([
	["an inactive session", { enabled: false }],
	["the summary switched off", { summaryOn: false }],
	["a branch with no assistant message", { branch: [branchEntry("e1", "message", "user")] }],
])("H2-H4: %s makes no call and stores no summary", async (_case, options) => {
	const { fire, summary, summarizer, notified, fake } = harness(options);

	fire();
	await Promise.resolve();

	expect(summarizer.calls).toEqual([]);
	expect(summary.current()).toBeUndefined();
	expect(notified).toEqual([]);
	expect(summaryEntries(fake)).toEqual([]);
});

test("H5: a stored summary is keyed on the newest assistant entry and its facts enter the file totals", async () => {
	const { fire, summary, summarizer, conversation, fake } = harness({ answer: { text: "Goal: g", costTotal: 0.0021 } });

	fire();
	await vi.waitFor(() => expect(summary.current()).toBeDefined());

	expect(summary.current()).toEqual({ key: "e2", text: "Goal: g" });
	const context = summarizer.calls[0].context as { messages: { content: string }[] };
	expect(context.messages[0].content).toContain("user: ");
	expect(context.messages[0].content).toContain("assistant: ");
	expect(summaryEntries(fake)).toEqual([
		{ customType: TAIKNR_SUMMARY_ENTRY_TYPE, data: { assistantEntryId: "e2", text: "Goal: g", spendDollars: 0.0021 } },
	]);
	expect(conversation.current().fileTotals.spendDollars).toBe(0.0021);
	expect(conversation.current().round.spendDollars).toBe(0);
});

test("an idle summary appends at the current leaf while retaining its original assistant key", async () => {
	const fake = createFakePi();
	const session = createSessionConfig();
	session.assign({ status: "ready", config: CONFIG });
	session.openTurn();
	session.closeTurn();
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	const assistantId = manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "answer" }],
		api: "openai-completions",
		provider: "p",
		model: "m",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
	});
	const summary = createConversationSummaryState();
	const conversation = createConversationStateHolder();
	const summarizer = createSummarizerFake();
	summarizer.answer({ text: "Goal: g", input: 100, costTotal: 0.25 });
	const append = fake.pi.appendEntry.bind(fake.pi);
	fake.pi.appendEntry = (customType: string, data?: unknown) => {
		append(customType, data);
		return manager.appendCustomEntry(customType, data);
	};
	registerConversationSummarySettledHandler(createGatedPi(fake.pi, session, "settled-producer"), {
		config: session,
		summary,
		captureConversation: () => conversation,
	});
	const ctx = createContextStub({
		cwd: ".",
		trusted: false,
		branch: manager.getBranch(),
		modelRegistry: summarizer.modelRegistry,
	});
	const result = fake.registered[0].handler({ type: "agent_settled", aborted: false }, ctx);
	expect(result).toBeUndefined();
	expect(summary.current()).toBeUndefined();
	const newLeaf = manager.appendMessage({ role: "user", content: "later", timestamp: 3 });
	await vi.waitFor(() => expect(summaryEntries(fake)).toHaveLength(1));
	const entry = manager
		.getEntries()
		.find((candidate) => candidate.type === "custom" && candidate.customType === TAIKNR_SUMMARY_ENTRY_TYPE);
	expect(entry?.parentId).toBe(newLeaf);
	expect(entry).toMatchObject({ data: { assistantEntryId: assistantId, text: "Goal: g", spendDollars: 0.25 } });
	expect(conversation.current().fileTotals.spendDollars).toBe(0.25);
	expect(conversation.current().round.spendDollars).toBe(0);
	expect(summary.current()).toEqual({ key: assistantId, text: "Goal: g" });
});

test("a prepared stored result revoked before commit accrues spend without text, entry or notice", async () => {
	const fake = createFakePi();
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...CONFIG, disabledModels: ["p/listed"] } });
	session.openTurn();
	session.closeTurn();
	const realSummary = createConversationSummaryState();
	const realConversation = createConversationStateHolder();
	const summarizer = createSummarizerFake();
	summarizer.answer({ text: "Goal: g", costTotal: 0.25 });
	const notified: string[] = [];
	let markPrepared: (() => void) | undefined;
	let release: (() => void) | undefined;
	let markAccounted: (() => void) | undefined;
	const prepared = new Promise<void>((resolve) => {
		markPrepared = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const accounted = new Promise<void>((resolve) => {
		markAccounted = resolve;
	});
	const summary: ConversationSummaryState = {
		...realSummary,
		write: async (...args) => {
			const result = await realSummary.write(...args);
			markPrepared?.();
			await gate;
			return result;
		},
	};
	const conversation: ConversationStateHolder = {
		current: () => realConversation.current(),
		update: (fn) => {
			realConversation.update(fn);
			markAccounted?.();
		},
	};
	registerConversationSummarySettledHandler(createGatedPi(fake.pi, session, "settled-producer"), {
		config: session,
		summary,
		captureConversation: () => conversation,
	});
	const ctx = createContextStub({
		cwd: "/work",
		trusted: false,
		branch: BRANCH,
		modelRegistry: summarizer.modelRegistry,
		notify: (message) => notified.push(message),
	});
	fake.registered[0].handler({ type: "agent_settled", aborted: false }, ctx);
	await prepared;
	expect(realSummary.current()).toBeUndefined();
	const listed = { provider: "p", id: "listed" };
	session.select(listed, listed);
	release?.();
	await accounted;

	expect(realSummary.current()).toBeUndefined();
	expect(summaryEntries(fake)).toEqual([]);
	expect(notified).toEqual([]);
	expect(realConversation.current().round.spendDollars).toBe(0.25);
	expect(realConversation.current().round.cancelledSummaries).toBe(0);
});

test("a superseded prepared result cannot warn, append or replace a newer summary", async () => {
	const fake = createFakePi();
	const session = createSessionConfig();
	session.assign({ status: "ready", config: CONFIG });
	session.openTurn();
	session.closeTurn();
	const realSummary = createConversationSummaryState();
	const conversation = createConversationStateHolder();
	const summarizer = createSummarizerFake();
	summarizer.answer({ text: "Goal: old", costTotal: Number.NaN });
	const notified: string[] = [];
	let markPrepared: (() => void) | undefined;
	let release: (() => void) | undefined;
	let markCompleted: (() => void) | undefined;
	const prepared = new Promise<void>((resolve) => {
		markPrepared = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const completed = new Promise<void>((resolve) => {
		markCompleted = resolve;
	});
	const summary: ConversationSummaryState = {
		...realSummary,
		write: async (...args) => {
			const result = await realSummary.write(...args);
			markPrepared?.();
			await gate;
			return {
				...result,
				complete: (accepted) => {
					result.complete(accepted);
					markCompleted?.();
				},
			};
		},
	};
	registerConversationSummarySettledHandler(createGatedPi(fake.pi, session, "settled-producer"), {
		config: session,
		summary,
		captureConversation: () => conversation,
	});
	fake.registered[0].handler(
		{ type: "agent_settled", aborted: false },
		createContextStub({
			cwd: "/work",
			trusted: false,
			branch: BRANCH,
			modelRegistry: summarizer.modelRegistry,
			notify: (message) => notified.push(message),
		}),
	);
	await prepared;
	const successor = await realSummary.write(
		"new",
		async () => "Goal: new",
		() => true,
	);
	successor.complete(true);
	release?.();
	await completed;

	expect(realSummary.current()).toEqual({ key: "new", text: "Goal: new" });
	expect(summaryEntries(fake)).toEqual([]);
	expect(notified).toEqual([]);
});

test.each([false, true])("an unexpected commit error reports only while authorized (revoked=%s)", async (revoked) => {
	const fake = createFakePi();
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...CONFIG, disabledModels: ["p/listed"] } });
	session.openTurn();
	session.closeTurn();
	const real = createConversationStateHolder();
	let markFailed: (() => void) | undefined;
	const failed = new Promise<void>((resolve) => {
		markFailed = resolve;
	});
	const conversation: ConversationStateHolder = {
		current: () => real.current(),
		update: () => {
			if (revoked) {
				const listed = { provider: "p", id: "listed" };
				session.select(listed, listed);
			}
			markFailed?.();
			throw new Error("state write failed");
		},
	};
	const summary = createConversationSummaryState();
	const summarizer = createSummarizerFake();
	summarizer.answer({ text: "Goal: g", costTotal: 0.25 });
	const notified: string[] = [];
	registerConversationSummarySettledHandler(createGatedPi(fake.pi, session, "settled-producer"), {
		config: session,
		summary,
		captureConversation: () => conversation,
	});
	fake.registered[0].handler(
		{ type: "agent_settled", aborted: false },
		createContextStub({
			cwd: "/work",
			trusted: false,
			branch: BRANCH,
			modelRegistry: summarizer.modelRegistry,
			notify: (message) => notified.push(message),
		}),
	);
	await failed;
	await Promise.resolve();

	if (revoked) expect(notified).toEqual([]);
	else {
		expect(notified).toHaveLength(1);
		expect(notified[0]).toContain("summary record commit");
		expect(notified[0]).toContain("state write failed");
	}
});

test("a summary stays private at append and becomes current only after the record succeeds", async () => {
	const { fake, fire, summary } = harness({ answer: { text: "Goal: g", costTotal: 0.25 } });
	const seen: unknown[] = [];
	let appended: (() => void) | undefined;
	const done = new Promise<void>((resolve) => {
		appended = resolve;
	});
	const append = fake.pi.appendEntry.bind(fake.pi);
	fake.pi.appendEntry = (type, data) => {
		if (type === TAIKNR_SUMMARY_ENTRY_TYPE) seen.push(summary.current());
		append(type, data);
		if (type === TAIKNR_SUMMARY_ENTRY_TYPE) appended?.();
	};
	fire();
	await done;

	expect(seen).toEqual([undefined]);
	expect(summary.current()).toEqual({ key: "e2", text: "Goal: g" });
});

test("H6: an invalid summary fact shows one warning naming the field and its source, and a second shows none", async () => {
	const { fire, notified, fake } = harness({ answer: { text: "Goal: g", costTotal: Number.NaN } });

	fire();
	await vi.waitFor(() => expect(notified).toHaveLength(1));
	expect(notified[0]).toContain("source=summary");
	expect(notified[0]).toContain("field=spendDollars");

	fire();
	await Promise.resolve();
	await Promise.resolve();

	expect(notified).toHaveLength(1);
	expect(summaryEntries(fake)).toEqual([]);
});

test("H7: a cancelled summary's facts enter the accrual and its count rises, with no entry written", async () => {
	const { fire, summary, conversation, fake } = harness({ answer: "hang" });

	fire();
	summary.cancel();
	await vi.waitFor(() => expect(conversation.current().round.cancelledSummaries).toBe(1));

	expect(conversation.current().round.spendDollars).toBe(0);
	expect(conversation.current().round.unreportedCalls).toHaveLength(1);
	expect(conversation.current().fileTotals.spendDollars).toBe(0);
	expect(summaryEntries(fake)).toEqual([]);
});

test("H8: two settled runs whose summarizer errors show one warning in all", async () => {
	const { fire, notified } = harness({ answer: "error" });

	fire();
	await vi.waitFor(() => expect(notified).toHaveLength(1));
	fire();
	await Promise.resolve();
	await Promise.resolve();

	expect(notified).toHaveLength(1);
});

test("H9: a run with the summary switched off makes no call even when its model does not resolve", async () => {
	const fake = createFakePi();
	const session = createSessionConfig();
	session.assign({
		status: "ready",
		config: { ...CONFIG, conversationSummaryEnabled: false, conversationSummaryModel: "not-a-model" },
	});
	const conversation = createConversationStateHolder();
	const summary = createConversationSummaryState();
	const summarizer = createSummarizerFake();
	const notified: string[] = [];
	registerConversationSummarySettledHandler(createGatedPi(fake.pi, session, "settled-producer"), {
		config: session,
		summary,
		captureConversation: () => conversation,
	});
	session.openTurn();
	session.closeTurn();

	fake.registered[0].handler(
		{ type: "agent_settled", aborted: false },
		createContextStub({
			cwd: "/work",
			trusted: false,
			branch: BRANCH,
			modelRegistry: summarizer.modelRegistry,
			notify: (message: string) => notified.push(message),
		}),
	);
	await Promise.resolve();
	await Promise.resolve();

	expect(summarizer.calls).toEqual([]);
	expect(notified).toEqual([]);
	expect(fake.appended).toEqual([]);
	expect(conversation.current().round.cancelledSummaries).toBe(0);
});
