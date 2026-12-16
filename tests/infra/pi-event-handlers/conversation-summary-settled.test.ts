import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { createConversationStateHolder } from "../../../src/app/extension/conversation-state-holder.js";
import { createConversationSummaryState } from "../../../src/app/extension/conversation-summary-state.js";
import { createGatedPi } from "../../../src/app/extension/handler-gate.js";
import { createSessionConfig } from "../../../src/config/session-config.js";
import { DEFAULT_TAIKNR_CONFIG } from "../../../src/config/taiknr-config.js";
import { TAIKNR_SUMMARY_ENTRY_TYPE } from "../../../src/domain/conversation-record.js";
import { registerConversationSummarySettledHandler } from "../../../src/infra/pi-event-handlers/conversation-summary-settled.js";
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
		conversation,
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
		conversation: createConversationStateHolder(),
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
		conversation,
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
