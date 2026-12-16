import { expect, test } from "vitest";
import { createConversationStateHolder } from "../../../src/app/extension/conversation-state-holder.js";
import { createConversationSummaryState } from "../../../src/app/extension/conversation-summary-state.js";
import { createSessionActivation } from "../../../src/app/extension/session-activation.js";
import { createSessionConfig } from "../../../src/config/session-config.js";
import { DEFAULT_TAIKNR_CONFIG } from "../../../src/config/taiknr-config.js";
import { InMemoryArchiveStore } from "../../../src/infra/adapters/pi-archive-adapter.js";
import { registerActivationTurnStartHandler } from "../../../src/infra/pi-event-handlers/activation-turn-start.js";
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
