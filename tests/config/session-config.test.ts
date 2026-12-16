import { expect, test } from "vitest";
import {
	createSessionConfig,
	type ResolvedSessionConfig,
	type SessionConfigState,
} from "../../src/config/session-config.js";
import { type TaiknrConfig, TaiknrConfigError } from "../../src/config/taiknr-config.js";

const config: TaiknrConfig = {
	decisionThreshold: 0.9,
	defaultDecisionModel: "m",
	defaultDecisionModelProvider: "p",
	minCharsToArchive: 100,
	classifierTimeoutMs: 5000,
	enabled: true,
	disabledModels: [],
	jeffersonInstruments: true,
	conversationSummaryEnabled: false,
	conversationSummaryProvider: undefined,
	conversationSummaryModel: undefined,
	conversationSummaryThinkingLevel: "high",
};

const ready: ResolvedSessionConfig = { status: "ready", config };
const rejected: ResolvedSessionConfig = {
	status: "rejected",
	error: new TaiknrConfigError("/tmp/pi-taiknr.json", "enabled", "must be a boolean"),
};

/** The config a ready state carries, failing the case when the state is not ready. */
function readyConfig(state: SessionConfigState): TaiknrConfig {
	if (state.status !== "ready") throw new Error(`expected a ready state, got ${state.status}`);
	return state.config;
}

test("a fresh holder is unresolved and inactive", () => {
	const session = createSessionConfig();

	expect(session.state).toEqual({ status: "unresolved" });
	expect(session.isActive()).toBe(false);
});

test("the authority explains unresolved, rejected, global-off and listed decisions in precedence order", () => {
	const session = createSessionConfig();
	expect(session.decision).toEqual({ status: "unresolved" });
	session.select({ provider: "p", id: "m" }, { provider: "p", id: "m" });
	session.assign(rejected);
	expect(session.decision).toEqual({ status: "rejected", error: rejected.error });
	session.assign({ status: "ready", config: { ...config, enabled: false, disabledModels: ["p/m"] } });
	expect(session.decision).toEqual({ status: "global-off" });
	session.setEnabled(true);
	expect(session.decision).toEqual({ status: "model-listed", selection: { provider: "p", id: "m" } });
});

test("a rejected holder is inactive", () => {
	const session = createSessionConfig();
	session.assign(rejected);

	expect(session.isActive()).toBe(false);
});

test("a ready holder with enabled false is inactive", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...config, enabled: false } });

	expect(session.isActive()).toBe(false);
});

test("a selected listed model is inactive without changing enabled", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...config, disabledModels: ["p/m"] } });
	session.select({ provider: "p", id: "m" }, { provider: "p", id: "m" });

	expect(session.isActive()).toBe(false);
	expect(readyConfig(session.state).enabled).toBe(true);
});

test("duplicate listed models have the same inactive decision as one entry", () => {
	const selection = { provider: "p", id: "m" };
	for (const disabledModels of [["p/m"], ["p/m", "p/m"]]) {
		const session = createSessionConfig();
		session.assign({ status: "ready", config: { ...config, disabledModels } });
		session.select(selection, selection);
		expect(session.decision).toEqual({ status: "model-listed", selection });
		expect(session.isActive()).toBe(false);
		expect(readyConfig(session.state).enabled).toBe(true);
	}
});

test("a new opening replaces the prior closed settlement candidate", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config });
	session.openTurn();
	session.closeTurn();
	expect(session.permitsBeforeSettle()).toBe(true);
	session.openTurn();
	expect(session.permitsBeforeSettle()).toBe(false);
	expect(session.permitsSettledProducer()).toBe(false);
	session.closeTurn();
	expect(session.permitsBeforeSettle()).toBe(true);
	const delivery = {};
	session.claimSettled(delivery);
	expect(session.permitsSettled(delivery)).toBe(true);
	expect(session.permitsSettled({})).toBe(false);
	expect(session.permitsBeforeSettle()).toBe(false);
});

test.each([
	[{ provider: "alpha/team", id: "name" }, false],
	[{ provider: "alpha", id: "team/name" }, false],
	[{ provider: "Alpha", id: "team/name" }, true],
	[{ provider: "alpha", id: "team" }, true],
	[undefined, true],
])("model list matching is exact for %j", (selection, active) => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...config, disabledModels: ["alpha/team/name"] } });
	session.select(selection, selection);

	expect(session.isActive()).toBe(active);
});

test("selection assessment identifies an observed active listing without changing admission", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...config, disabledModels: ["p/listed"] } });
	const listed = { provider: "p", id: "listed" };
	const active = { provider: "p", id: "active" };
	session.select(active, active);

	expect(session.assessSelection(listed, active)).toBe("stale");
	expect(session.assessSelection(active, active)).toBe("other");
	expect(session.assessSelection(listed, listed)).toBe("capture-anchor");
	expect(session.isActive()).toBe(true);
	expect(session.selection).toEqual(active);
});

test("a stale listed selection cannot replace the live unlisted selection", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...config, disabledModels: ["p/listed"] } });
	session.select({ provider: "p", id: "active" }, { provider: "p", id: "active" });
	session.select({ provider: "p", id: "listed" }, { provider: "p", id: "active" });

	expect(session.isActive()).toBe(true);
});

test("selection freshness compares raw pairs even when their full references spell alike", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...config, disabledModels: ["alpha/team/name"] } });
	const current = { provider: "alpha", id: "team/name" };
	session.select(current, current);
	session.select({ provider: "alpha/team", id: "name" }, current);

	expect(session.selection).toEqual(current);
	expect(session.isActive()).toBe(false);
});

test("a selection delivery is stale when no model is live", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config });
	session.select({ provider: "p", id: "old" }, undefined);

	expect(session.selection).toBeUndefined();
});

test("returning from a listed selection during a turn waits for activation at a later opening", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...config, disabledModels: ["p/listed"] } });
	const listed = { provider: "p", id: "listed" };
	const unlisted = { provider: "p", id: "unlisted" };
	session.select(listed, listed);
	session.openTurn();
	session.select(unlisted, unlisted);

	expect(session.isActive()).toBe(false);
	session.commitActivation(session.activationCandidate);
	expect(session.isActive()).toBe(false);
	session.closeTurn();
	expect(session.isActive()).toBe(false);
	session.openTurn();
	expect(session.isActive()).toBe(false);
	session.commitActivation(session.activationCandidate);
	expect(session.isActive()).toBe(true);
});

test("pending status follows unlisted selection changes and relisting cancels it", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...config, disabledModels: ["p/listed", "p/other-listed"] } });
	const listed = { provider: "p", id: "listed" };
	const next = { provider: "p", id: "next" };
	const newer = { provider: "p", id: "newer" };
	const relisted = { provider: "p", id: "other-listed" };
	session.select(listed, listed);
	session.openTurn();
	session.select(next, next);
	session.closeTurn();
	session.select(newer, newer);
	expect(session.decision).toEqual({ status: "awaiting-next-turn", selection: newer });
	session.select(relisted, relisted);
	expect(session.decision).toEqual({ status: "model-listed", selection: relisted });
	session.openTurn();
	session.commitActivation(session.activationCandidate);
	expect(session.isActive()).toBe(false);
	session.closeTurn();
	session.select(next, next);
	expect(session.decision).toEqual({ status: "active" });
	session.commitActivation(session.activationCandidate);
	expect(session.isActive()).toBe(true);
});

test("a missed listed selection revokes the underway turn before returning to an unlisted model", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...config, disabledModels: ["p/listed"] } });
	const first = { provider: "p", id: "first" };
	const listed = { provider: "p", id: "listed" };
	const next = { provider: "p", id: "next" };
	session.select(first, first);
	session.openTurn();
	session.select(next, next, listed, "not-an-observed-anchor");

	expect(session.decision).toEqual({ status: "awaiting-next-turn", selection: next });
	expect(session.isActive()).toBe(false);
	expect(session.anchorLeafId).toBeUndefined();
});

test("a real listing captures its leaf once across relisting", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...config, disabledModels: ["p/one", "p/two"] } });
	const one = { provider: "p", id: "one" };
	const two = { provider: "p", id: "two" };
	session.select(one, one, undefined, "first-leaf");
	session.select(two, two, one, "later-leaf");

	expect(session.anchorLeafId).toBe("first-leaf");
});

test("a revoked activation cannot regain authorization when the selection returns", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...config, disabledModels: ["p/listed"] } });
	const first = { provider: "p", id: "first" };
	const listed = { provider: "p", id: "listed" };
	session.select(first, first);
	const old = session.captureActivation();
	expect(old?.isAuthorized()).toBe(true);
	session.select(listed, listed);
	expect(old?.isAuthorized()).toBe(false);
	session.select(first, first);
	session.commitActivation(session.activationCandidate);

	expect(old?.isAuthorized()).toBe(false);
	expect(session.captureActivation()?.isAuthorized()).toBe(true);
});

test("a revoked activation closes before its own cancellation signal is triggered", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...config, disabledModels: ["p/listed"] } });
	const lease = session.captureActivation();
	const listed = { provider: "p", id: "listed" };
	session.select(listed, listed);

	expect(lease?.isAuthorized()).toBe(false);
	expect(lease?.signal.aborted).toBe(false);
	lease?.cancel();
	expect(lease?.signal.aborted).toBe(true);
});

test("repeating an activation commit cannot replace a live identity", () => {
	const session = createSessionConfig();
	session.freshStart();
	session.assign(ready);
	const candidate = session.activationCandidate;
	session.commitActivation(candidate);
	const first = session.captureActivation();
	session.commitActivation(candidate);
	const second = session.captureActivation();

	expect(second?.signal).toBe(first?.signal);
});

test("a restore candidate superseded by a current selection cannot open admission", () => {
	const session = createSessionConfig();
	session.freshStart();
	session.assign(ready);
	const first = { provider: "p", id: "first" };
	const second = { provider: "p", id: "second" };
	session.select(first, first);
	const candidate = session.activationCandidate;
	session.select(second, second);
	session.commitActivation(candidate);

	expect(session.isActive()).toBe(false);
});

test("a restore failure remains latched across selections and manual enable until a fresh start", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...config, disabledModels: ["p/listed"] } });
	const failure = {
		transition: "first" as const,
		event: "session_start",
		selection: undefined,
		cause: new Error("read"),
	};
	session.failActivation(failure);
	const listed = { provider: "p", id: "listed" };
	session.select(listed, listed);
	session.setEnabled(true);

	expect(session.decision).toEqual({ status: "restore-failed", failure, selection: listed, listed: true });
	expect(session.isActive()).toBe(false);
	session.freshStart();
	session.assign(ready);
	expect(session.isActive()).toBe(false);
	session.commitActivation(session.activationCandidate);
	expect(session.isActive()).toBe(true);
});

test("only successful activation records the first success, and fresh start resets it", () => {
	const session = createSessionConfig();
	session.freshStart();
	session.assign({ status: "ready", config: { ...config, disabledModels: ["p/listed"] } });
	const listed = { provider: "p", id: "listed" };
	const unlisted = { provider: "p", id: "unlisted" };
	session.select(listed, listed);
	session.commitActivation(session.activationCandidate);
	expect(session.hasActivated).toBe(false);
	session.select(unlisted, unlisted);
	session.commitActivation(session.activationCandidate);
	expect(session.hasActivated).toBe(true);
	session.freshStart();
	expect(session.hasActivated).toBe(false);
});

test("global off takes precedence over a latched failure without clearing it", () => {
	const session = createSessionConfig();
	session.assign(ready);
	const failure = {
		transition: "resume" as const,
		event: "turn_start",
		selection: undefined,
		cause: new Error("read"),
	};
	session.failActivation(failure);
	session.setEnabled(false);
	expect(session.decision).toEqual({ status: "global-off" });
	session.setEnabled(true);
	expect(session.decision).toEqual({ status: "restore-failed", failure, selection: undefined, listed: false });
});

test("manual enabling cannot clear a pending turn", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...config, disabledModels: ["p/listed"] } });
	const listed = { provider: "p", id: "listed" };
	const unlisted = { provider: "p", id: "unlisted" };
	session.select(listed, listed);
	session.openTurn();
	session.select(unlisted, unlisted);
	session.setEnabled(false);
	session.setEnabled(true);

	expect(session.decision).toEqual({ status: "awaiting-next-turn", selection: unlisted });
	expect(session.isActive()).toBe(false);
});

test("manual enabling does not override a listed selection", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...config, disabledModels: ["p/m"], enabled: false } });
	session.select({ provider: "p", id: "m" }, { provider: "p", id: "m" });

	expect(session.setEnabled(true)).toBe(true);
	expect(readyConfig(session.state).enabled).toBe(true);
	expect(session.isActive()).toBe(false);
});

test("unknown/unknown is compared literally", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...config, disabledModels: ["unknown/unknown"] } });
	session.select({ provider: "unknown", id: "unknown" }, { provider: "unknown", id: "unknown" });

	expect(session.isActive()).toBe(false);
});

test("a ready holder with enabled true is active", () => {
	const session = createSessionConfig();
	session.assign(ready);

	expect(session.isActive()).toBe(true);
});

test("assign replaces the state whole, so ready clears a rejection", () => {
	const session = createSessionConfig();
	session.assign(rejected);
	session.assign(ready);

	expect(session.state).toEqual(ready);
	expect(session.isActive()).toBe(true);
});

test("setEnabled from ready returns true and leaves the previous config untouched", () => {
	const session = createSessionConfig();
	session.assign(ready);
	const before = session.state;

	expect(session.setEnabled(false)).toBe(true);

	const after = readyConfig(session.state);
	expect(after).not.toBe(config);
	expect(after).toEqual({ ...config, enabled: false });
	expect(readyConfig(before)).toBe(config);
	expect(readyConfig(before).enabled).toBe(true);
});

test("setEnabled with the value already held returns true and still yields a new config", () => {
	const session = createSessionConfig();
	session.assign(ready);

	expect(session.setEnabled(true)).toBe(true);

	expect(readyConfig(session.state)).not.toBe(config);
	expect(readyConfig(session.state).enabled).toBe(true);
});

test("setEnabled from unresolved returns false and changes nothing", () => {
	const session = createSessionConfig();
	const before = session.state;

	expect(session.setEnabled(true)).toBe(false);
	expect(session.state).toBe(before);
});

test("setEnabled from rejected returns false and changes nothing", () => {
	const session = createSessionConfig();
	session.assign(rejected);
	const before = session.state;

	expect(session.setEnabled(true)).toBe(false);
	expect(session.state).toBe(before);
});

test("two holders do not share state", () => {
	const first = createSessionConfig();
	const second = createSessionConfig();

	first.assign(ready);

	expect(second.state).toEqual({ status: "unresolved" });
});
