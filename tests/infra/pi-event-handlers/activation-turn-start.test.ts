import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { createConversationStateHolder } from "../../../src/app/extension/conversation-state-holder.js";
import { createConversationSummaryState } from "../../../src/app/extension/conversation-summary-state.js";
import { createGatedPi } from "../../../src/app/extension/handler-gate.js";
import { createSessionActivation } from "../../../src/app/extension/session-activation.js";
import { createSessionConfig } from "../../../src/config/session-config.js";
import { DEFAULT_TAIKNR_CONFIG } from "../../../src/config/taiknr-config.js";
import { InMemoryArchiveStore, TAIKNR_SIDE_STORE_TYPE } from "../../../src/infra/adapters/pi-archive-adapter.js";
import { registerActivationTurnStartHandler } from "../../../src/infra/pi-event-handlers/activation-turn-start.js";
import { registerRoundOpenHandler } from "../../../src/infra/pi-event-handlers/round-open.js";
import { createContextStub, createFakePi } from "../../support/fake-pi.js";

test("a repeated turn index still activates a pending tool continuation", () => {
	const fake = createFakePi();
	const session = createSessionConfig();
	session.freshStart();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const listed = { provider: "p", id: "listed" };
	const next = { provider: "p", id: "next" };
	const events: string[] = [];
	registerActivationTurnStartHandler(fake.pi, {
		activation: createSessionActivation(
			session,
			() => {},
			() => {},
		),
		conversation: createConversationStateHolder(),
		store: new InMemoryArchiveStore(),
		summary: createConversationSummaryState(),
		initialize: () => {
			events.push("initialize");
		},
		revoke: () => {
			events.push("revoke");
		},
	});
	const listedContext = createContextStub({ cwd: ".", trusted: false, model: listed });
	const nextContext = createContextStub({ cwd: ".", trusted: false, model: next });
	fake.registered[0].handler({ type: "turn_start", turnIndex: 0, timestamp: 0 }, listedContext);
	session.select(next, next, listed);
	session.closeTurn();
	fake.registered[0].handler({ type: "turn_start", turnIndex: 0, timestamp: 1 }, nextContext);

	expect(session.isActive()).toBe(true);
	expect(events).toEqual(["initialize"]);
});

test("pending activation restores the visible old prompt before a new unpersisted prompt opens the round", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage({
		role: "toolResult",
		toolCallId: "old",
		toolName: "bash",
		content: [{ type: "text", text: "raw" }],
		isError: false,
		timestamp: 0,
	});
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [
		{ id, toolName: "bash", argsSummary: "", isError: false, stub: "stub", rawText: "raw" },
	]);
	manager.appendContextEdit(id, { content: [{ type: "text", text: "stub" }] });
	manager.appendMessage({ role: "user", content: "old prompt", timestamp: 1000 });
	const branch = manager.getBranch();
	const fake = createFakePi();
	const session = createSessionConfig();
	session.freshStart();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const listed = { provider: "p", id: "listed" };
	const active = { provider: "p", id: "active" };
	const conversation = createConversationStateHolder();
	const store = new InMemoryArchiveStore();
	const summary = createConversationSummaryState();
	registerActivationTurnStartHandler(fake.pi, {
		activation: createSessionActivation(
			session,
			() => {},
			() => {},
		),
		conversation,
		store,
		summary,
		initialize: () => {},
		revoke: () => {},
	});
	registerRoundOpenHandler(createGatedPi(fake.pi, session), { conversation, summary });
	const listedContext = createContextStub({ cwd: ".", trusted: false, model: listed, branch });
	const activeContext = createContextStub({ cwd: ".", trusted: false, model: active, branch });
	const listedBranch = vi.spyOn(listedContext.sessionManager, "getBranch");
	const listedEntries = vi.spyOn(listedContext.sessionManager, "getEntries");
	const readBranch = vi.spyOn(activeContext.sessionManager, "getBranch");
	const readEntries = vi.spyOn(activeContext.sessionManager, "getEntries");
	fake.registered[0].handler({ type: "turn_start", turnIndex: 0, timestamp: 0 }, listedContext);
	session.select(active, active, listed);
	session.closeTurn();
	expect(listedBranch).not.toHaveBeenCalled();
	expect(listedEntries).not.toHaveBeenCalled();
	expect(readBranch).not.toHaveBeenCalled();
	expect(readEntries).not.toHaveBeenCalled();
	fake.registered[0].handler({ type: "turn_start", turnIndex: 1, timestamp: 1 }, activeContext);
	expect(readBranch).toHaveBeenCalled();
	expect(store.getAll().map((item) => item.id)).toEqual([id]);
	expect(conversation.current().openingKey).toBe("1000|old prompt");
	conversation.update((state) => ({ ...state, roundRecalledIds: [id] }));
	fake.registered[1].handler(
		{
			type: "context_with_system",
			messages: [{ role: "user", content: [{ type: "text", text: "new prompt" }], timestamp: 2000 }],
		},
		activeContext,
	);
	expect(conversation.current().openingKey).toBe("2000|new prompt");
	expect(conversation.current().roundRecalledIds).toEqual([]);
});

test("turn opening reconciles a newly listed live selection before operations", () => {
	const fake = createFakePi();
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const events: string[] = [];
	registerActivationTurnStartHandler(fake.pi, {
		activation: createSessionActivation(
			session,
			() => {},
			() => {},
		),
		conversation: createConversationStateHolder(),
		store: new InMemoryArchiveStore(),
		summary: createConversationSummaryState(),
		initialize: () => {
			events.push("initialize");
		},
		revoke: () => {
			events.push("revoke");
		},
	});
	const context = createContextStub({ cwd: ".", trusted: false, model: { provider: "p", id: "listed" } });
	fake.registered[0].handler({ type: "turn_start", turnIndex: 0, timestamp: 0 }, context);

	expect(fake.registered.map(({ event }) => event)).toEqual(["turn_start"]);
	expect(session.isActive()).toBe(false);
	expect(events).toEqual(["revoke"]);
});
