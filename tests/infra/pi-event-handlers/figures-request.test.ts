import { expect, test } from "vitest";
import { createConversationStateHolder } from "../../../src/app/extension/conversation-state-holder.js";
import { createDisplayHolder } from "../../../src/app/extension/display-holder.js";
import { createGatedPi } from "../../../src/app/extension/handler-gate.js";
import { createSessionActivation } from "../../../src/app/extension/session-activation.js";
import { createSessionConfig } from "../../../src/config/session-config.js";
import { DEFAULT_TAIKNR_CONFIG } from "../../../src/config/taiknr-config.js";
import { InMemoryArchiveStore } from "../../../src/infra/adapters/pi-archive-adapter.js";
import { registerFiguresRequestHandler } from "../../../src/infra/pi-event-handlers/figures-request.js";
import { createContextStub, createFakePi } from "../../support/fake-pi.js";
import { branchWithResponse, figuresHarness } from "../../support/figures-harness.js";

test("a request figure waits for its own authorized completion", () => {
	const fake = createFakePi();
	const session = createSessionConfig();
	session.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	const activation = createSessionActivation(
		session,
		() => {},
		() => {},
	);
	const owner = session.captureActivation();
	if (owner === undefined) throw new Error("expected active owner");
	const displays = createDisplayHolder();
	const figures: unknown[] = [];
	displays.install({ pushFigures: (value) => figures.push(value), pushIndicator: () => {} });
	registerFiguresRequestHandler(createGatedPi(fake.pi, session, "request-figures", activation.permitsRequestFigures), {
		displays,
		conversation: createConversationStateHolder(),
		store: new InMemoryArchiveStore(),
	});
	const ctx = createContextStub({ cwd: ".", trusted: false });
	const request = activation.admitRequest(ctx, owner);
	fake.registered[0].handler({}, ctx);
	expect(figures).toEqual([]);
	request.complete();
	fake.registered[0].handler({}, ctx);
	expect(figures).toHaveLength(1);
});

test("a completed request cannot authorize figures for a different dispatch context", () => {
	const fake = createFakePi();
	const session = createSessionConfig();
	session.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	const activation = createSessionActivation(
		session,
		() => {},
		() => {},
	);
	const owner = session.captureActivation();
	if (owner === undefined) throw new Error("expected active owner");
	const displays = createDisplayHolder();
	const figures: unknown[] = [];
	displays.install({ pushFigures: (value) => figures.push(value), pushIndicator: () => {} });
	registerFiguresRequestHandler(createGatedPi(fake.pi, session, "request-figures", activation.permitsRequestFigures), {
		displays,
		conversation: createConversationStateHolder(),
		store: new InMemoryArchiveStore(),
	});
	const completed = createContextStub({ cwd: ".", trusted: false, contextWindow: 1000, tokens: 123 });
	const different = createContextStub({ cwd: ".", trusted: false, contextWindow: 1000, tokens: 456 });
	activation.admitRequest(completed, owner).complete();
	fake.registered[0].handler({}, completed);
	expect(figures).toHaveLength(1);
	fake.registered[0].handler({}, different);
	expect(figures).toHaveLength(1);
	expect(figures[0]).toMatchObject({ contextTokens: 123 });
});

test("with no display installed the reading is never evaluated and nothing is pushed", () => {
	const { pushed, fire } = figuresHarness(registerFiguresRequestHandler, { hostReadsThrow: true });

	expect(fire).not.toThrow();
	expect(pushed).toEqual([]);
});

test("with a display installed one figure set carries the host's readings", () => {
	const { pushed, contextReads, fire } = figuresHarness(registerFiguresRequestHandler, {
		installed: true,
		branch: branchWithResponse(1_050, 0.25),
		contextWindow: 200_000,
	});

	fire();

	expect(contextReads).toHaveBeenCalledTimes(1);
	expect(pushed).toHaveLength(1);
	expect(pushed[0]?.contextTokens).toBe(1_050);
	expect(pushed[0]?.contextPercent).toBeCloseTo(0.525, 9);
	expect(pushed[0]?.trueTotalDollars).toBeCloseTo(0.25, 9);
});

test("a reading that throws reaches the caller, because nothing catches it here", () => {
	const { fire } = figuresHarness(registerFiguresRequestHandler, { installed: true, hostReadsThrow: true });

	expect(fire).toThrow("an instrument read the host while it was off");
});
