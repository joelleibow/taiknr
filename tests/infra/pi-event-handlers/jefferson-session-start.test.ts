import { expect, test, vi } from "vitest";
import { createConversationStateHolder } from "../../../src/app/extension/conversation-state-holder.js";
import { createDisplayHolder } from "../../../src/app/extension/display-holder.js";
import { createGatedPi } from "../../../src/app/extension/handler-gate.js";
import { createSessionConfig, type SessionConfig } from "../../../src/config/session-config.js";
import { DEFAULT_TAIKNR_CONFIG, TaiknrConfigError } from "../../../src/config/taiknr-config.js";
import { TAIKNR_FIELDS, TAIKNR_REGISTRATION } from "../../../src/infra/adapters/jefferson-instruments-declaration.js";
import { InMemoryArchiveStore } from "../../../src/infra/adapters/pi-archive-adapter.js";
import { registerJeffersonSessionStartHandler } from "../../../src/infra/pi-event-handlers/jefferson-session-start.js";
import { createContextStub, createFakePi } from "../../support/fake-pi.js";

/** The declared fields, in the order the registration lists them. */
const NAMES = Object.keys(TAIKNR_FIELDS);

/** A config holder carrying `jeffersonInstruments` as the case wants it, at the session's own layer. */
function ready(mutable: Partial<typeof DEFAULT_TAIKNR_CONFIG> = {}): SessionConfig {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, ...mutable } });
	return session;
}

/**
 * The bridge registered as the composition root registers it, through the gate the session's config
 * holds, with a fake bus, a real display holder and the empty state.
 */
function harness(
	options: { session?: SessionConfig; emitThrows?: boolean; hostReadsThrow?: true; contextWindow?: number } = {},
) {
	const fake = createFakePi({ emitThrows: options.emitThrows });
	const session = options.session ?? ready();
	const displays = createDisplayHolder();
	const store = new InMemoryArchiveStore();
	const conversation = createConversationStateHolder();

	registerJeffersonSessionStartHandler(createGatedPi(fake.pi, session), {
		config: session,
		displays,
		conversation,
		store,
	});

	const ctx = createContextStub({
		cwd: "/tmp",
		trusted: false,
		branch: [],
		contextWindow: options.contextWindow,
		hostReadsThrow: options.hostReadsThrow,
	});
	const fire = () => fake.registered[0]?.handler({ type: "session_start", reason: "startup" }, ctx);

	return { fake, session, displays, store, conversation, ctx, fire };
}

/** Every update's field name, in the order the bus received them. */
function postedFields(emitted: readonly { channel: string; data: unknown }[]): string[] {
	return emitted
		.filter(({ channel }) => channel === "jefferson:update")
		.map(({ data }) => (data as { field: string }).field);
}

test("the registration is out before the handler reads the host, and every variable is posted after it", () => {
	const { fake, displays, ctx, fire } = harness({ contextWindow: 200_000 });
	const arrivals: number[] = [];
	const branch = vi.spyOn(ctx.sessionManager, "getBranch").mockImplementation(() => {
		arrivals.push(fake.emitted.length);
		return [];
	});

	fire();

	expect(fake.emitted[0]).toEqual({ channel: "jefferson:registration", data: TAIKNR_REGISTRATION });
	expect(displays.hasDisplay()).toBe(true);
	// The reading evaluated once a display was installed, and the registration was already on the bus.
	expect(arrivals.length).toBeGreaterThan(0);
	expect(arrivals[0]).toBe(1);
	branch.mockRestore();
	expect(postedFields(fake.emitted).sort()).toEqual([...NAMES].sort());
	for (const { data } of fake.emitted.slice(1)) {
		const { extension, field, value } = data as { extension: string; field: string; value: unknown };
		expect(extension).toBe("taiknr");
		const declared = TAIKNR_FIELDS[field as keyof typeof TAIKNR_FIELDS];
		expect(typeof value, field).toBe(declared);
		if (typeof value === "number") expect(Number.isFinite(value), field).toBe(true);
	}
});

test("with the switch off nothing is registered, no value is pushed and no reading is evaluated", () => {
	const { fake, displays, fire } = harness({
		session: ready({ jeffersonInstruments: false }),
		hostReadsThrow: true,
	});

	expect(fire).not.toThrow();
	expect(fake.emitted).toEqual([]);
	expect(displays.hasDisplay()).toBe(false);
});

test("a session that is off registers nothing, because the gate holds its handlers", () => {
	const { fake, displays, fire } = harness({ session: ready({ enabled: false }) });

	fire();

	expect(fake.emitted).toEqual([]);
	expect(displays.hasDisplay()).toBe(false);
});

test("a rejected config registers nothing either", () => {
	const session = createSessionConfig();
	session.assign({ status: "rejected", error: new TaiknrConfigError("/tmp/pi-taiknr.json", "enabled", "boom") });
	const { fake, displays, fire } = harness({ session, hostReadsThrow: true });

	expect(fire).not.toThrow();
	expect(fake.emitted).toEqual([]);
	expect(displays.hasDisplay()).toBe(false);
});

test("a bus that refuses every emit costs nothing: each fault is caught and the display stays installed", () => {
	const { displays, fire } = harness({ emitThrows: true, contextWindow: 200_000 });

	expect(fire).not.toThrow();
	expect(displays.hasDisplay()).toBe(true);
});

test("with no window and no response every pushed figure is still a number", () => {
	const { fake, fire } = harness();

	fire();

	const values = fake.emitted
		.filter(({ channel }) => channel === "jefferson:update")
		.map(({ data }) => (data as { value: unknown }).value);
	expect(values).toHaveLength(18);
	for (const value of values) {
		expect(Number.isFinite(value) || typeof value === "boolean").toBe(true);
	}
});
