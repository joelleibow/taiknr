import type { ContextWithSystemEvent } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { createConversationStateHolder } from "../../../src/app/extension/conversation-state-holder.js";
import { createConversationSummaryState } from "../../../src/app/extension/conversation-summary-state.js";
import { createGatedPi } from "../../../src/app/extension/handler-gate.js";
import { createSessionConfig } from "../../../src/config/session-config.js";
import { DEFAULT_TAIKNR_CONFIG } from "../../../src/config/taiknr-config.js";
import { type ConversationState, emptyState } from "../../../src/domain/conversation-state.js";
import { extractLatestUserPrompt } from "../../../src/infra/adapters/pi-context-adapter.js";
import { registerRoundOpenHandler } from "../../../src/infra/pi-event-handlers/round-open.js";
import type { ConversationSummaryState } from "../../../src/use-cases/ports.js";
import { createContextStub, createFakePi } from "../../support/fake-pi.js";

type Messages = ContextWithSystemEvent["messages"];

/** A user message, whose timestamp tells one prompt key from the next. */
function prompt(text: string, timestamp = 1_000) {
	return { role: "user" as const, content: [{ type: "text" as const, text }], timestamp };
}

/** A system message, which opens no round. */
const SYSTEM = { role: "system" as const, content: "Keep answers short.", timestamp: 0 };

/** A run's mid-turn note, which carries no user message of its own. */
const CUSTOM = {
	role: "custom" as const,
	customType: "probe",
	content: [{ type: "text" as const, text: "note" }],
	display: true,
	timestamp: 5,
};

/** A summary state that records each cancel, so "nothing happens" is observable. */
function recordingSummary() {
	const cancels: number[] = [];
	const summary: ConversationSummaryState = {
		current: () => undefined,
		write: async () => ({ outcome: "failed", text: undefined, canCommit: () => false, complete: () => {} }),
		cancel: () => {
			cancels.push(1);
		},
		restore: () => {},
		shutdown: () => {},
	};
	return { summary, cancels };
}

/** The handler registered as the composition root registers it, over a fake host and the summary given. */
function harness(
	options: { state?: Partial<ConversationState>; ready?: boolean; summary?: ConversationSummaryState } = {},
) {
	const fake = createFakePi();
	const session = createSessionConfig();
	const conversation = createConversationStateHolder();
	conversation.update(() => ({ ...emptyState(), ...options.state }));
	const summary = options.summary ?? recordingSummary().summary;
	registerRoundOpenHandler(createGatedPi(fake.pi, session), { conversation, summary });
	if (options.ready ?? true) session.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	const ctx = createContextStub({ cwd: "/work", trusted: false });

	/** Fire the registered handler once, as the host does. */
	const fire = (messages: Messages) => fake.registered[0].handler({ type: "context_with_system", messages }, ctx);

	return { conversation, fire };
}

test("a new prompt key opens the round and hands the key the event carries", () => {
	const { summary, cancels } = recordingSummary();
	const { conversation, fire } = harness({ summary });
	const messages: Messages = [SYSTEM, prompt("why?")];

	const result = fire(messages);

	expect(conversation.current().openingKey).toBe(extractLatestUserPrompt(messages)?.promptKey);
	expect(result).toBeUndefined();
	expect(cancels).toHaveLength(1);
});

test("a steer's new key opens a second round and empties the recalled ids", () => {
	const { summary, cancels } = recordingSummary();
	const { conversation, fire } = harness({
		summary,
		state: { openingKey: "1000|first", roundRecalledIds: ["a1", "a2"] },
	});

	fire([SYSTEM, prompt("first"), prompt("steer", 2_000)]);

	expect(conversation.current().openingKey).toBe("2000|steer");
	expect(conversation.current().roundRecalledIds).toEqual([]);
	expect(cancels).toHaveLength(1);
});

test("a request carrying the same key opens nothing and cancels no summary", () => {
	const { summary, cancels } = recordingSummary();
	const { conversation, fire } = harness({
		summary,
		state: { openingKey: "1000|why?", roundRecalledIds: ["a1"] },
	});

	fire([SYSTEM, prompt("why?")]);

	expect(conversation.current().openingKey).toBe("1000|why?");
	expect(conversation.current().roundRecalledIds).toEqual(["a1"]);
	expect(cancels).toEqual([]);
});

test("a request with no user message opens nothing and cancels no summary", () => {
	const { summary, cancels } = recordingSummary();
	const { conversation, fire } = harness({ summary, state: { openingKey: "1000|why?" } });

	const result = fire([SYSTEM, CUSTOM]);

	expect(conversation.current().openingKey).toBe("1000|why?");
	expect(result).toBeUndefined();
	expect(cancels).toEqual([]);
});

test("nothing runs while the session is inactive", () => {
	const { summary, cancels } = recordingSummary();
	const { conversation, fire } = harness({ summary, ready: false });

	fire([SYSTEM, prompt("why?")]);

	expect(conversation.current().openingKey).toBeUndefined();
	expect(cancels).toEqual([]);
});

test("the cancel ends the summary's write in flight", async () => {
	const summary = createConversationSummaryState();
	const { fire } = harness({ summary });
	const write = summary.write(
		"assistant-1",
		(signal) =>
			new Promise<string | undefined>((_resolve, reject) => {
				signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			}),
		() => true,
	);

	fire([SYSTEM, prompt("why?")]);

	await expect(write).resolves.toMatchObject({ outcome: "cancelled" });
});
