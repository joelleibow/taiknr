import type { ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { createGatedPi } from "../../../src/app/extension/handler-gate.js";
import { createSessionConfig, type SessionConfig } from "../../../src/config/session-config.js";
import { type TaiknrConfig, TaiknrConfigError } from "../../../src/config/taiknr-config.js";
import { createFakePi } from "../../support/fake-pi.js";

const config: TaiknrConfig = {
	decisionThreshold: 0.5,
	defaultDecisionModel: "m",
	defaultDecisionModelProvider: "p",
	minCharsToArchive: 600,
	classifierTimeoutMs: 5000,
	enabled: true,
	disabledModels: [],
	jeffersonInstruments: true,
	conversationSummaryEnabled: false,
	conversationSummaryProvider: undefined,
	conversationSummaryModel: undefined,
	conversationSummaryThinkingLevel: "high",
};

const result: ToolCallEventResult = { block: false };

function setup(session: SessionConfig) {
	const fake = createFakePi();
	return { fake, gated: createGatedPi(fake.pi, session) };
}

test("an unresolved holder leaves the registered handler uncalled", () => {
	const session = createSessionConfig();
	const { fake, gated } = setup(session);
	const handler = vi.fn(() => result);
	gated.on("tool_call", handler);

	expect(fake.registered[0].handler("event", "ctx")).toBeUndefined();
	expect(handler).not.toHaveBeenCalled();
});

test("a holder that becomes ready calls the handler once and returns its result", () => {
	const session = createSessionConfig();
	const { fake, gated } = setup(session);
	const handler = vi.fn(() => result);
	gated.on("tool_call", handler);

	session.assign({ status: "ready", config });

	expect(fake.registered[0].handler("event", "ctx")).toBe(result);
	expect(handler).toHaveBeenCalledTimes(1);
	expect(handler).toHaveBeenCalledWith("event", "ctx");
});

test("pending and failed sessions refuse operational calls while the active control runs", () => {
	const effects: string[] = [];
	for (const kind of ["active", "pending", "failed"] as const) {
		const session = createSessionConfig();
		session.assign({ status: "ready", config: { ...config, disabledModels: ["p/listed"] } });
		const listed = { provider: "p", id: "listed" };
		const active = { provider: "p", id: "active" };
		if (kind === "pending") {
			session.select(listed, listed);
			session.openTurn();
			session.select(active, active, listed);
		}
		if (kind === "failed") {
			session.failActivation({
				transition: "resume",
				event: "turn_start",
				selection: active,
				cause: new Error("failed"),
			});
		}
		const { fake, gated } = setup(session);
		gated.on("tool_call", () => {
			effects.push(kind);
			return result;
		});
		expect(session.decision.status).toBe(
			kind === "pending" ? "awaiting-next-turn" : kind === "failed" ? "restore-failed" : "active",
		);
		fake.registered[0].handler("event", "ctx");
	}
	expect(effects).toEqual(["active"]);
});

test("a ready holder on a listed model leaves the handler uncalled", () => {
	const session = createSessionConfig();
	const { fake, gated } = setup(session);
	const handler = vi.fn(() => result);
	gated.on("tool_call", handler);
	session.assign({ status: "ready", config: { ...config, disabledModels: ["p/m"] } });
	session.select({ provider: "p", id: "m" }, { provider: "p", id: "m" });

	expect(fake.registered[0].handler("event", "ctx")).toBeUndefined();
	expect(handler).not.toHaveBeenCalled();
});

test("reading the listed gate repeatedly leaves the authority and handler unchanged", () => {
	const session = createSessionConfig();
	const { fake, gated } = setup(session);
	const handler = vi.fn(() => result);
	gated.on("tool_call", handler);
	session.assign({ status: "ready", config: { ...config, disabledModels: ["p/m"] } });
	const listed = { provider: "p", id: "m" };
	session.select(listed, listed);
	const before = session.decision;

	expect(fake.registered[0].handler("event", "ctx")).toBeUndefined();
	expect(fake.registered[0].handler("event", "ctx")).toBeUndefined();
	expect(session.decision).toEqual(before);
	expect(session.selection).toEqual(listed);
	expect(handler).not.toHaveBeenCalled();
});

test("an active session without a closed admitted turn cannot enter pre-settlement", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config });
	const { fake, gated } = setup(session);
	const handler = vi.fn(() => ({ entries: [] }));
	gated.on("agent_before_settle", handler);

	expect(fake.registered[0].handler({}, {})).toBeUndefined();
	expect(handler).not.toHaveBeenCalled();
});

test("pre-settlement accepts a closed admitted turn but not its revoked tail after reactivation", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...config, disabledModels: ["p/listed"] } });
	const { fake, gated } = setup(session);
	const draft = { entries: [] };
	const handler = vi.fn(() => draft);
	gated.on("agent_before_settle", handler);
	session.openTurn();
	session.closeTurn();
	expect(fake.registered[0].handler({}, {})).toBe(draft);
	const listed = { provider: "p", id: "listed" };
	const active = { provider: "p", id: "active" };
	session.select(listed, listed);
	session.select(active, active, listed);
	session.commitActivation(session.activationCandidate);

	expect(session.isActive()).toBe(true);
	expect(fake.registered[0].handler({}, {})).toBeUndefined();
	expect(handler).toHaveBeenCalledTimes(1);
});

test("a settled record cannot run before its producer claims the delivery", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config });
	session.openTurn();
	session.closeTurn();
	const { fake, gated } = setup(session);
	const effects: string[] = [];
	gated.on("agent_settled", () => {
		effects.push("record");
	});
	fake.registered[0].handler({ type: "agent_settled" }, {});

	expect(effects).toEqual([]);
});

test("one settled delivery reaches all its consumers, but a distinct delivery cannot reuse it", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config });
	session.openTurn();
	session.closeTurn();
	const { fake, gated } = setup(session);
	const effects: string[] = [];
	createGatedPi(fake.pi, session, "settled-producer").on("agent_settled", (event) => {
		session.claimSettled(event);
		effects.push("producer");
	});
	gated.on("agent_settled", () => {
		effects.push("record");
	});
	gated.on("agent_settled", () => {
		effects.push("figures");
	});
	const first = { type: "agent_settled" };
	const second = { type: "agent_settled" };
	for (const registration of fake.registered) registration.handler(first, {});
	for (const registration of fake.registered) registration.handler(second, {});

	expect(effects).toEqual(["producer", "record", "figures"]);
});

test("an older settled delivery cannot reuse the newer turn's claimed tail", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config });
	const fake = createFakePi();
	const effects: string[] = [];
	createGatedPi(fake.pi, session, "settled-producer").on("agent_settled", (event) => {
		session.claimSettled(event);
		effects.push("producer");
	});
	createGatedPi(fake.pi, session).on("agent_settled", () => {
		effects.push("record");
	});
	session.openTurn();
	session.closeTurn();
	const old = { type: "agent_settled" };
	session.openTurn();
	session.closeTurn();
	const newer = { type: "agent_settled" };
	for (const registration of fake.registered) registration.handler(newer, {});
	for (const registration of fake.registered) registration.handler(old, {});

	expect(effects).toEqual(["producer", "record"]);
});

test("a ready holder with enabled false leaves the handler uncalled", () => {
	const session = createSessionConfig();
	const { fake, gated } = setup(session);
	const handler = vi.fn(() => result);
	gated.on("tool_call", handler);

	session.assign({ status: "ready", config: { ...config, enabled: false } });

	expect(fake.registered[0].handler("event", "ctx")).toBeUndefined();
	expect(handler).not.toHaveBeenCalled();
});

test("a rejected holder leaves the handler uncalled", () => {
	const session = createSessionConfig();
	const { fake, gated } = setup(session);
	const handler = vi.fn(() => result);
	gated.on("tool_call", handler);

	session.assign({
		status: "rejected",
		error: new TaiknrConfigError("/tmp/pi-taiknr.json", "enabled", "must be a boolean"),
	});

	expect(fake.registered[0].handler("event", "ctx")).toBeUndefined();
	expect(handler).not.toHaveBeenCalled();
});

test("gated.on returns what the fake's own on returned", () => {
	const { fake, gated } = setup(createSessionConfig());

	expect(
		gated.on(
			"tool_call",
			vi.fn(() => result),
		),
	).toBe(fake.onReturn);
});

test("a member other than on is forwarded by identity", () => {
	const { fake, gated } = setup(createSessionConfig());

	expect(Reflect.get(gated, "marker")).toBe(fake.marker);
});

test("two handlers on different events are gated independently", () => {
	const session = createSessionConfig();
	const { fake, gated } = setup(session);
	const turnEnd = vi.fn();
	const context = vi.fn();
	gated.on("turn_end", turnEnd);
	gated.on("context", context);

	fake.registered[0].handler("turn_end event", "ctx");
	fake.registered[1].handler("context event", "ctx");
	expect(turnEnd).not.toHaveBeenCalled();
	expect(context).not.toHaveBeenCalled();

	session.assign({ status: "ready", config });

	fake.registered[0].handler("turn_end event", "ctx");
	fake.registered[1].handler("context event", "ctx");
	expect(turnEnd).toHaveBeenCalledTimes(1);
	expect(turnEnd).toHaveBeenCalledWith("turn_end event", "ctx");
	expect(context).toHaveBeenCalledTimes(1);
	expect(context).toHaveBeenCalledWith("context event", "ctx");
});
