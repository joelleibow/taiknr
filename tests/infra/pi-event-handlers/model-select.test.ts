import { expect, test, vi } from "vitest";
import { createConversationStateHolder } from "../../../src/app/extension/conversation-state-holder.js";
import { createConversationSummaryState } from "../../../src/app/extension/conversation-summary-state.js";
import { createSessionActivation } from "../../../src/app/extension/session-activation.js";
import { createSessionConfig } from "../../../src/config/session-config.js";
import { DEFAULT_TAIKNR_CONFIG, TaiknrConfigError } from "../../../src/config/taiknr-config.js";
import { InMemoryArchiveStore } from "../../../src/infra/adapters/pi-archive-adapter.js";
import { registerModelSelectHandler } from "../../../src/infra/pi-event-handlers/model-select.js";
import { createContextStub, createFakePi } from "../../support/fake-pi.js";

test.each(["rejected", "global-off"] as const)("an unlisted selection cannot activate a %s session", (kind) => {
	const fake = createFakePi();
	const session = createSessionConfig();
	const listed = { provider: "p", id: "listed" };
	const next = { provider: "p", id: "next" };
	if (kind === "rejected") {
		session.assign({ status: "rejected", error: new TaiknrConfigError("config.json", "enabled", "invalid") });
	} else {
		session.assign({
			status: "ready",
			config: { ...DEFAULT_TAIKNR_CONFIG, enabled: false, disabledModels: ["p/listed"] },
		});
	}
	session.select(listed, listed);
	const initialized: string[] = [];
	registerModelSelectHandler(fake.pi, {
		activation: createSessionActivation(
			session,
			() => {},
			() => {},
		),
		conversation: createConversationStateHolder(),
		store: new InMemoryArchiveStore(),
		summary: createConversationSummaryState(),
		initialize: () => {
			initialized.push("initialized");
		},
		revoke: () => {},
	});
	const context = createContextStub({ cwd: ".", trusted: false, model: next });
	const branch = vi.spyOn(context.sessionManager, "getBranch");
	fake.registered[0].handler({ type: "model_select", model: next, previousModel: listed, source: "set" }, context);
	expect(session.decision.status).toBe(kind);
	expect(session.isActive()).toBe(false);
	expect(session.captureActivation()).toBeUndefined();
	expect(branch).not.toHaveBeenCalled();
	expect(initialized).toEqual([]);
});

test("a delayed listed event cannot override the newer live model", () => {
	const fake = createFakePi();
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const active = { provider: "p", id: "active" };
	session.select(active, active);
	const events: string[] = [];
	registerModelSelectHandler(fake.pi, {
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
	const context = createContextStub({ cwd: ".", trusted: false, model: active });
	fake.registered[0].handler(
		{ type: "model_select", model: { provider: "p", id: "listed" }, previousModel: active, source: "set" },
		context,
	);

	expect(session.selection).toEqual(active);
	expect(session.isActive()).toBe(true);
	expect(events).toEqual([]);
});

test("a return from a missed listing revokes without inventing a leaf and restores while idle", () => {
	const fake = createFakePi();
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const first = { provider: "p", id: "first" };
	const next = { provider: "p", id: "next" };
	const listed = { provider: "p", id: "listed" };
	session.select(first, first);
	const old = session.captureActivation();
	const events: string[] = [];
	registerModelSelectHandler(fake.pi, {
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
	const context = createContextStub({ cwd: ".", trusted: false, model: next });
	Object.assign(context.sessionManager, {
		getLeafId: () => {
			throw new Error("unexpected leaf read");
		},
	});
	fake.registered[0].handler({ type: "model_select", model: next, previousModel: listed, source: "set" }, context);

	expect(events).toEqual(["revoke", "initialize"]);
	expect(old?.isAuthorized()).toBe(false);
	expect(old?.signal.aborted).toBe(true);
	expect(session.anchorLeafId).toBeUndefined();
	expect(session.isActive()).toBe(true);
});

test("a current listed selection revokes the active authority", () => {
	const fake = createFakePi();
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const events: string[] = [];
	registerModelSelectHandler(fake.pi, {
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
	fake.registered[0].handler(
		{
			type: "model_select",
			model: { provider: "p", id: "listed", name: "display name" },
			previousModel: undefined,
			source: "set",
		},
		context,
	);

	expect(fake.registered.map(({ event }) => event)).toEqual(["model_select"]);
	expect(session.selection).toEqual({ provider: "p", id: "listed" });
	expect(session.isActive()).toBe(false);
	expect(events).toEqual(["revoke"]);
});
