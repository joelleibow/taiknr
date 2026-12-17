import { expect, test } from "vitest";
import { createConversationStateHolder } from "../../../src/app/extension/conversation-state-holder.js";
import { createDisplayHolder } from "../../../src/app/extension/display-holder.js";
import { createSessionConfig } from "../../../src/config/session-config.js";
import { DEFAULT_TAIKNR_CONFIG, TaiknrConfigError } from "../../../src/config/taiknr-config.js";
import { createJeffersonActivation } from "../../../src/infra/adapters/jefferson-activation.js";
import { TAIKNR_FIELDS, TAIKNR_REGISTRATION } from "../../../src/infra/adapters/jefferson-instruments-declaration.js";
import { InMemoryArchiveStore } from "../../../src/infra/adapters/pi-archive-adapter.js";
import { readFigureReadings } from "../../../src/infra/adapters/pi-figure-readings.js";
import { composeFigures } from "../../../src/use-cases/publish-figures.js";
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

test("activation starts idle and refreshes changed figures without a second declaration", () => {
	const fake = createFakePi();
	const config = createSessionConfig();
	config.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	const activate = createJeffersonActivation({
		config,
		displays: createDisplayHolder(),
		conversation: createConversationStateHolder(),
		store: new InMemoryArchiveStore(),
	});
	const first = createContextStub({ cwd: ".", trusted: false, contextWindow: 200_000, tokens: 300 });
	const second = createContextStub({ cwd: ".", trusted: false, contextWindow: 200_000, tokens: 700 });
	activate(fake.pi, first);
	const offset = fake.emitted.length;
	activate(fake.pi, second);

	const updates = (entries: typeof fake.emitted) =>
		entries
			.filter(({ channel }) => channel === "jefferson:update")
			.map(({ data }) => data as { field: string; value: unknown });
	const initial = updates(fake.emitted.slice(0, offset));
	const refresh = updates(fake.emitted.slice(offset));
	expect(initial.find(({ field }) => field === "contextTokens")?.value).toBe(300);
	expect(refresh.find(({ field }) => field === "contextTokens")?.value).toBe(700);
	for (const batch of [initial, refresh]) {
		expect(batch.filter(({ field }) => field === "recallRunning" || field === "recallIds")).toEqual([
			expect.objectContaining({ field: "recallRunning", value: false }),
			expect.objectContaining({ field: "recallIds", value: 0 }),
		]);
	}
	expect(fake.emitted.slice(offset).every(({ channel }) => channel === "jefferson:update")).toBe(true);
	expect(fake.emitted.filter(({ channel }) => channel === "jefferson:registration")).toHaveLength(1);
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

test("global off leaves an uninitialized display silent", () => {
	const fake = createFakePi();
	const config = createSessionConfig();
	config.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, enabled: false } });
	const displays = createDisplayHolder();
	const activate = createJeffersonActivation({
		config,
		displays,
		conversation: createConversationStateHolder(),
		store: new InMemoryArchiveStore(),
	});
	activate(fake.pi, createContextStub({ cwd: ".", trusted: false }));
	expect(fake.emitted).toEqual([]);
	expect(displays.hasDisplay()).toBe(false);
});

test("opening is evaluated only after installation and supplies the published figures", () => {
	const fake = createFakePi();
	const config = createSessionConfig();
	config.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	const displays = createDisplayHolder();
	const conversation = createConversationStateHolder();
	const activate = createJeffersonActivation({ config, displays, conversation, store: new InMemoryArchiveStore() });
	const ctx = createContextStub({ cwd: ".", trusted: false, contextWindow: 1000, tokens: 7 });
	const source = createContextStub({ cwd: ".", trusted: false, contextWindow: 1000, tokens: 42 });
	let calls = 0;
	activate(fake.pi, ctx, () => {
		calls++;
		expect(displays.hasDisplay()).toBe(true);
		expect(fake.emitted).toEqual([{ channel: "jefferson:registration", data: TAIKNR_REGISTRATION }]);
		return composeFigures(readFigureReadings(source), conversation.current(), []);
	});
	expect(calls).toBe(1);
	const updates = fake.emitted.slice(1).map(({ data }) => data as { field: string; value: unknown });
	expect(updates).toHaveLength(19);
	expect(updates.find(({ field }) => field === "contextTokens")?.value).toBe(42);
	expect(updates.slice(-2)).toEqual([
		expect.objectContaining({ field: "recallRunning", value: false }),
		expect.objectContaining({ field: "recallIds", value: 0 }),
	]);
});

test.each(["uninitialized", "declined", "installed"] as const)(
	"non-ready and global-off calls preserve %s outcome",
	(outcome) => {
		const fake = createFakePi();
		const config = createSessionConfig();
		const displays = createDisplayHolder();
		const conversation = createConversationStateHolder();
		const activate = createJeffersonActivation({ config, displays, conversation, store: new InMemoryArchiveStore() });
		const ctx = createContextStub({ cwd: ".", trusted: false, hostReadsThrow: true });
		const working = createContextStub({ cwd: ".", trusted: false, tokens: 18 });
		if (outcome !== "uninitialized") {
			config.assign({
				status: "ready",
				config: { ...DEFAULT_TAIKNR_CONFIG, jeffersonInstruments: outcome === "installed" },
			});
			activate(fake.pi, working);
		}
		const before = [...fake.emitted];
		let openings = 0;
		const opening = () => {
			openings++;
			return composeFigures(readFigureReadings(working), conversation.current(), []);
		};
		config.freshStart();
		activate(fake.pi, ctx, opening);
		config.assign({ status: "rejected", error: new TaiknrConfigError("config", "enabled", "invalid") });
		activate(fake.pi, ctx, opening);
		config.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, enabled: false } });
		activate(fake.pi, ctx, opening);
		expect(fake.emitted).toEqual(before);
		expect(openings).toBe(0);
		config.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
		activate(fake.pi, working, opening);
		expect(openings).toBe(outcome === "declined" ? 0 : 1);
		expect(fake.emitted.filter(({ channel }) => channel === "jefferson:registration")).toHaveLength(
			outcome === "declined" ? 0 : 1,
		);
		expect(fake.emitted.length - before.length).toBe(outcome === "declined" ? 0 : outcome === "installed" ? 19 : 20);
	},
);

test("a fresh initializer declares again even after a previous factory declined", () => {
	const fake = createFakePi();
	const config = createSessionConfig();
	const deps = {
		config,
		displays: createDisplayHolder(),
		conversation: createConversationStateHolder(),
		store: new InMemoryArchiveStore(),
	};
	const ctx = createContextStub({ cwd: ".", trusted: false });
	config.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, jeffersonInstruments: false } });
	createJeffersonActivation(deps)(fake.pi, ctx);
	config.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	createJeffersonActivation(deps)(fake.pi, ctx);
	expect(fake.emitted.filter(({ channel }) => channel === "jefferson:registration")).toHaveLength(1);
	expect(fake.emitted.filter(({ channel }) => channel === "jefferson:update")).toHaveLength(19);
});

test("opening is not evaluated if installation leaves no display", () => {
	const fake = createFakePi();
	const config = createSessionConfig();
	config.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	const conversation = createConversationStateHolder();
	const displays = { install: () => {}, hasDisplay: () => false, pushFigures: () => {}, pushIndicator: () => {} };
	const activate = createJeffersonActivation({ config, displays, conversation, store: new InMemoryArchiveStore() });
	const ctx = createContextStub({ cwd: ".", trusted: false });
	let openings = 0;
	activate(fake.pi, ctx, () => {
		openings++;
		return composeFigures(readFigureReadings(ctx), conversation.current(), []);
	});
	expect(openings).toBe(0);
	expect(fake.emitted).toEqual([{ channel: "jefferson:registration", data: TAIKNR_REGISTRATION }]);
});

test("failed opening composition sends no values and a later source refreshes the same installation", () => {
	const fake = createFakePi();
	const config = createSessionConfig();
	config.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	const displays = createDisplayHolder();
	const conversation = createConversationStateHolder();
	const activate = createJeffersonActivation({ config, displays, conversation, store: new InMemoryArchiveStore() });
	const ctx = createContextStub({ cwd: ".", trusted: false, contextWindow: 1000, tokens: 81 });
	const broken = createContextStub({ cwd: ".", trusted: false, hostReadsThrow: true });
	const nonfinite = createContextStub({ cwd: ".", trusted: false, contextWindow: 1000, tokens: Number.NaN });
	expect(() =>
		activate(fake.pi, ctx, () => composeFigures(readFigureReadings(broken), conversation.current(), [])),
	).toThrow("an instrument read the host while it was off");
	expect(displays.hasDisplay()).toBe(true);
	expect(fake.emitted).toEqual([{ channel: "jefferson:registration", data: TAIKNR_REGISTRATION }]);
	expect(() =>
		activate(fake.pi, ctx, () => composeFigures(readFigureReadings(nonfinite), conversation.current(), [])),
	).toThrow("context.tokens");
	expect(fake.emitted).toEqual([{ channel: "jefferson:registration", data: TAIKNR_REGISTRATION }]);
	activate(fake.pi, ctx);
	const updates = fake.emitted.slice(1).map(({ data }) => data as { field: string; value: unknown });
	expect(updates).toHaveLength(19);
	expect(updates.find(({ field }) => field === "contextTokens")?.value).toBe(81);
	expect(updates.slice(-2)).toEqual([
		expect.objectContaining({ field: "recallRunning", value: false }),
		expect.objectContaining({ field: "recallIds", value: 0 }),
	]);

	const throwingDisplays = createDisplayHolder();
	const attempted: string[] = [];
	throwingDisplays.install({
		pushFigures: () => {
			attempted.push("figures");
			throw new Error("push failed");
		},
		pushIndicator: () => {
			attempted.push("indicator");
		},
	});
	const throwingActivate = createJeffersonActivation({
		config,
		displays: throwingDisplays,
		conversation,
		store: new InMemoryArchiveStore(),
	});
	expect(() =>
		throwingActivate(fake.pi, ctx, () => composeFigures(readFigureReadings(ctx), conversation.current(), [])),
	).toThrow("push failed");
	expect(attempted).toEqual(["figures"]);
	expect(throwingDisplays.hasDisplay()).toBe(true);
});

test("an installed factory refreshes even if a later configuration declines publishing", () => {
	const fake = createFakePi();
	const config = createSessionConfig();
	config.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	const conversation = createConversationStateHolder();
	const activate = createJeffersonActivation({
		config,
		displays: createDisplayHolder(),
		conversation,
		store: new InMemoryArchiveStore(),
	});
	const ctx = createContextStub({ cwd: ".", trusted: false, contextWindow: 1000, tokens: 33 });
	activate(fake.pi, ctx);
	const offset = fake.emitted.length;
	let switchReads = 0;
	config.assign({
		status: "ready",
		config: {
			...DEFAULT_TAIKNR_CONFIG,
			get jeffersonInstruments() {
				switchReads++;
				return false;
			},
		},
	});
	activate(fake.pi, ctx, () => composeFigures(readFigureReadings(ctx), conversation.current(), []));
	expect(switchReads).toBe(0);
	expect(fake.emitted.slice(offset)).toHaveLength(19);
	expect(fake.emitted.filter(({ channel }) => channel === "jefferson:registration")).toHaveLength(1);
	expect(
		fake.emitted.slice(offset).find(({ data }) => (data as { field: string }).field === "contextTokens")?.data,
	).toEqual(expect.objectContaining({ value: 33 }));
});

test("the first opt-out neither reads nor evaluates its opening and stays declined", () => {
	const fake = createFakePi();
	const config = createSessionConfig();
	let switchReads = 0;
	config.assign({
		status: "ready",
		config: {
			...DEFAULT_TAIKNR_CONFIG,
			get jeffersonInstruments() {
				switchReads++;
				return false;
			},
		},
	});
	const displays = createDisplayHolder();
	const conversation = createConversationStateHolder();
	const activate = createJeffersonActivation({ config, displays, conversation, store: new InMemoryArchiveStore() });
	const ctx = createContextStub({ cwd: ".", trusted: false, hostReadsThrow: true });
	let openings = 0;
	const source = createContextStub({ cwd: ".", trusted: false });
	const opening = () => {
		openings++;
		return composeFigures(readFigureReadings(source), conversation.current(), []);
	};
	activate(fake.pi, ctx, opening);
	activate(fake.pi, ctx, opening);
	expect(switchReads).toBe(1);
	config.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	activate(fake.pi, ctx, opening);
	expect(openings).toBe(0);
	expect(fake.emitted).toEqual([]);
	expect(displays.hasDisplay()).toBe(false);
});
