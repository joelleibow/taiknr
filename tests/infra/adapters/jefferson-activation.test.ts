import { expect, test } from "vitest";
import { createConversationStateHolder } from "../../../src/app/extension/conversation-state-holder.js";
import { createDisplayHolder } from "../../../src/app/extension/display-holder.js";
import { createSessionConfig } from "../../../src/config/session-config.js";
import { DEFAULT_TAIKNR_CONFIG } from "../../../src/config/taiknr-config.js";
import { createJeffersonActivation } from "../../../src/infra/adapters/jefferson-activation.js";
import { TAIKNR_FIELDS, TAIKNR_REGISTRATION } from "../../../src/infra/adapters/jefferson-instruments-declaration.js";
import { InMemoryArchiveStore } from "../../../src/infra/adapters/pi-archive-adapter.js";
import { createContextStub, createFakePi } from "../../support/fake-pi.js";

test("a bus that refuses emits still leaves the display installed", () => {
	const fake = createFakePi({ emitThrows: true });
	const config = createSessionConfig();
	config.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	const displays = createDisplayHolder();
	const activate = createJeffersonActivation({
		config,
		displays,
		conversation: createConversationStateHolder(),
		store: new InMemoryArchiveStore(),
	});
	activate(fake.pi, createContextStub({ cwd: ".", trusted: false }));

	expect(displays.hasDisplay()).toBe(true);
});

test("a declined publishing switch stays declined across later activation", () => {
	const fake = createFakePi();
	const config = createSessionConfig();
	config.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, jeffersonInstruments: false } });
	const displays = createDisplayHolder();
	const activate = createJeffersonActivation({
		config,
		displays,
		conversation: createConversationStateHolder(),
		store: new InMemoryArchiveStore(),
	});
	const ctx = createContextStub({ cwd: ".", trusted: false, hostReadsThrow: true });
	activate(fake.pi, ctx);
	config.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	let error: unknown;
	try {
		activate(fake.pi, ctx);
	} catch (caught) {
		error = caught;
	}

	expect(fake.emitted).toEqual([]);
	expect(error).toBeUndefined();
	expect(displays.hasDisplay()).toBe(false);
});

test("a failed first display read leaves installation intact for a later refresh", () => {
	const fake = createFakePi();
	const config = createSessionConfig();
	config.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	const displays = createDisplayHolder();
	const activate = createJeffersonActivation({
		config,
		displays,
		conversation: createConversationStateHolder(),
		store: new InMemoryArchiveStore(),
	});
	const broken = createContextStub({ cwd: ".", trusted: false, hostReadsThrow: true });
	const working = createContextStub({ cwd: ".", trusted: false });

	expect(() => activate(fake.pi, broken)).toThrow("an instrument read the host while it was off");
	expect(displays.hasDisplay()).toBe(true);
	activate(fake.pi, working);
	expect(fake.emitted.filter(({ channel }) => channel === "jefferson:registration")).toHaveLength(1);
	expect(fake.emitted.filter(({ channel }) => channel === "jefferson:update").length).toBeGreaterThan(0);
});

test("a display push failure propagates while installation and activation remain sound", () => {
	const fake = createFakePi();
	const config = createSessionConfig();
	config.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	const displays = createDisplayHolder();
	let fail = true;
	displays.install({
		pushFigures: () => {
			if (fail) throw new Error("display push failed");
		},
		pushIndicator: () => {},
	});
	const activate = createJeffersonActivation({
		config,
		displays,
		conversation: createConversationStateHolder(),
		store: new InMemoryArchiveStore(),
	});
	const ctx = createContextStub({ cwd: ".", trusted: false });

	expect(() => activate(fake.pi, ctx)).toThrow("display push failed");
	expect(config.isActive()).toBe(true);
	expect(displays.hasDisplay()).toBe(true);
	fail = false;
	activate(fake.pi, ctx);
	expect(fake.emitted.filter(({ channel }) => channel === "jefferson:registration")).toHaveLength(1);
	expect(fake.emitted.filter(({ channel }) => channel === "jefferson:update").length).toBeGreaterThan(0);
});

test("a non-finite reading fails publication without changing the restored state", () => {
	const fake = createFakePi();
	const config = createSessionConfig();
	config.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	const conversation = createConversationStateHolder();
	const before = conversation.current();
	const displays = createDisplayHolder();
	const activate = createJeffersonActivation({ config, displays, conversation, store: new InMemoryArchiveStore() });
	const ctx = createContextStub({ cwd: ".", trusted: false, contextWindow: 1000, tokens: Number.NaN });

	expect(() => activate(fake.pi, ctx)).toThrow("context.tokens");
	expect(conversation.current()).toBe(before);
	expect(config.decision.status).toBe("active");
	expect(displays.hasDisplay()).toBe(true);
	expect(fake.emitted.filter(({ channel }) => channel === "jefferson:registration")).toHaveLength(1);
});

test("a later activation refreshes the installed display without redeclaring", () => {
	const fake = createFakePi();
	const config = createSessionConfig();
	config.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	const displays = createDisplayHolder();
	const activate = createJeffersonActivation({
		config,
		displays,
		conversation: createConversationStateHolder(),
		store: new InMemoryArchiveStore(),
	});
	const ctx = createContextStub({ cwd: ".", trusted: false });
	activate(fake.pi, ctx);
	const firstCount = fake.emitted.length;
	activate(fake.pi, ctx);

	expect(fake.emitted.filter(({ channel }) => channel === "jefferson:registration")).toHaveLength(1);
	expect(fake.emitted.length).toBeGreaterThan(firstCount);
});

test("the first activation declares once and installs before its first reading", () => {
	const fake = createFakePi();
	const config = createSessionConfig();
	config.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	const displays = createDisplayHolder();
	const activate = createJeffersonActivation({
		config,
		displays,
		conversation: createConversationStateHolder(),
		store: new InMemoryArchiveStore(),
	});
	const ctx = createContextStub({ cwd: ".", trusted: false });
	const original = ctx.sessionManager.getBranch;
	let emittedAtRead: number | undefined;
	Object.assign(ctx.sessionManager, {
		getBranch: () => {
			emittedAtRead = fake.emitted.length;
			return original();
		},
	});
	activate(fake.pi, ctx);

	expect(fake.emitted[0]).toEqual({ channel: "jefferson:registration", data: TAIKNR_REGISTRATION });
	expect(displays.hasDisplay()).toBe(true);
	expect(emittedAtRead).toBe(1);
	const updates = fake.emitted.filter(({ channel }) => channel === "jefferson:update");
	expect(updates.map(({ data }) => (data as { field: string }).field).sort()).toEqual(
		Object.keys(TAIKNR_FIELDS).sort(),
	);
	for (const { data } of updates) {
		const { extension, field, value } = data as {
			extension: string;
			field: keyof typeof TAIKNR_FIELDS;
			value: unknown;
		};
		expect(extension).toBe("taiknr");
		expect(typeof value).toBe(TAIKNR_FIELDS[field]);
		if (typeof value === "number") expect(Number.isFinite(value)).toBe(true);
	}
});
