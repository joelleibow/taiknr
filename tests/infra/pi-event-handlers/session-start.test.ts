import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
	CONFIG_DIR_NAME,
	type ExtensionContext,
	type SessionEntry,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createConversationStateHolder } from "../../../src/app/extension/conversation-state-holder.js";
import { createConversationSummaryState } from "../../../src/app/extension/conversation-summary-state.js";
import { createGatedPi } from "../../../src/app/extension/handler-gate.js";
import { createSessionActivation } from "../../../src/app/extension/session-activation.js";
import {
	createSessionConfig,
	type SessionConfig,
	type SessionConfigState,
} from "../../../src/config/session-config.js";
import {
	CONFIG_FILE_NAME,
	DEFAULT_TAIKNR_CONFIG,
	type TaiknrConfig,
	TaiknrConfigError,
} from "../../../src/config/taiknr-config.js";
import type { ArchivedItem, ArchivedToolOutput } from "../../../src/domain/archived-output.js";
import { TAIKNR_ROUND_RECORD_TYPE } from "../../../src/domain/conversation-record.js";
import { emptyState } from "../../../src/domain/conversation-state.js";
import {
	InMemoryArchiveStore,
	readEligibleArchivedIds,
	TAIKNR_ARCHIVE_BATCH_TYPE,
	TAIKNR_SIDE_STORE_TYPE,
} from "../../../src/infra/adapters/pi-archive-adapter.js";
import { createPiSizeEstimatorAdapter } from "../../../src/infra/adapters/pi-size-estimator-adapter.js";
import { registerSessionCompactHandler } from "../../../src/infra/pi-event-handlers/session-compact.js";
import { registerSessionStartHandler } from "../../../src/infra/pi-event-handlers/session-start.js";
import { createContextStub, createFakePi } from "../../support/fake-pi.js";
import { twoCompactionPath } from "../../support/two-compaction-path.js";

let originalAgentDir: string | undefined;
let originalCwd: string;
let workDirectory: string;
let agentDirectory: string;

beforeEach(() => {
	originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	originalCwd = process.cwd();
	workDirectory = mkdtempSync(join(tmpdir(), "taiknr-session-start-"));
	// Every case points the agent directory at its own throwaway directory, so none reads the real one.
	agentDirectory = mkdtempSync(join(tmpdir(), "taiknr-session-start-agent-"));
	process.env.PI_CODING_AGENT_DIR = agentDirectory;
});

afterEach(() => {
	process.chdir(originalCwd);
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	rmSync(workDirectory, { recursive: true, force: true });
	rmSync(agentDirectory, { recursive: true, force: true });
	vi.restoreAllMocks();
});

/** Write the agent config file and return its path. */
function agentConfigFile(text: string): string {
	const path = join(agentDirectory, CONFIG_FILE_NAME);
	writeFileSync(path, text);
	return path;
}

/** Write a project config file under `<cwd>/<CONFIG_DIR_NAME>/` and return its path. */
function projectConfigFile(cwd: string, text: string): string {
	const directory = join(cwd, CONFIG_DIR_NAME);
	mkdirSync(directory, { recursive: true });
	const path = join(directory, CONFIG_FILE_NAME);
	writeFileSync(path, text);
	return path;
}

/** Register the bridge on a fresh fake `pi`, against the case's own store. */
function register(session: SessionConfig, store = new InMemoryArchiveStore()) {
	const fake = createFakePi();
	const conversation = createConversationStateHolder();
	const summary = createConversationSummaryState();
	const activation = createSessionActivation(
		session,
		() => {},
		() => {},
	);
	registerSessionStartHandler(fake.pi, {
		store,
		session,
		conversation,
		summary,
		activation,
		initialize: () => {},
		revoke: () => {},
		beginSession: () => {},
	});
	return { fake, conversation, summary, activation };
}

/** An archived item carrying just the id this file asserts on, and complete metrics. */
function item(id: string): ArchivedItem {
	return {
		id,
		toolName: "bash",
		argsSummary: "",
		isError: false,
		stub: `[archived ${id}]`,
		rawText: "x",
		stubSize: 0,
		outputSize: 0,
		measured: false,
	};
}

/** An item as a `taiknr-archive-batch` record carries it: every field but the text. */
function persistedItem(id: string): Omit<ArchivedItem, "rawText"> {
	const { rawText: _text, ...rest } = item(id);
	return rest;
}

/** A tool-result message a real session manager persists, its content as the case wants it. */
function toolResultMessage(toolCallId: string, content: unknown) {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "bash",
		content,
		isError: false,
		timestamp: 0,
	} as unknown as Parameters<SessionManager["appendMessage"]>[0];
}

/** A real branch carrying one side-store entry per batch handed to it. */
function branchWith(...batches: ArchivedToolOutput[][]): SessionEntry[] {
	const manager = SessionManager.inMemory();
	for (const batch of batches) manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, batch);
	return manager.getBranch();
}

/** Fire the recorded `session_start` handler with a context stub. */
function startSession(fake: ReturnType<typeof createFakePi>, ctx: ExtensionContext): void {
	fake.registered[0].handler({ type: "session_start", reason: "startup" }, ctx);
}

function readyConfig(state: SessionConfigState): TaiknrConfig {
	if (state.status !== "ready") throw new Error(`expected a ready state, got ${state.status}`);
	return state.config;
}

function rejectedError(state: SessionConfigState): TaiknrConfigError {
	if (state.status !== "rejected") throw new Error(`expected a rejected state, got ${state.status}`);
	return state.error;
}

/** Install a spy on each console method, so a case can prove nothing was printed. */
function spyOnConsole() {
	return [vi.spyOn(console, "log"), vi.spyOn(console, "info"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
}

test("a listed startup retains the existing store and leaves admission closed", () => {
	agentConfigFile('{"disabledModels":["p/listed"]}');
	const session = createSessionConfig();
	const store = new InMemoryArchiveStore();
	store.addBatch([item("old")]);
	const { fake } = register(session, store);
	startSession(fake, createContextStub({ cwd: workDirectory, trusted: false, model: { provider: "p", id: "listed" } }));

	expect(session.isActive()).toBe(false);
	expect(session.decision).toEqual({ status: "model-listed", selection: { provider: "p", id: "listed" } });
	expect(store.getAll().map(({ id }) => id)).toEqual(["old"]);
});

test("an agent file under the agent directory reaches the holder", () => {
	agentConfigFile('{"decisionThreshold":0.9}');
	const session = createSessionConfig();
	const { fake } = register(session);

	startSession(fake, createContextStub({ cwd: workDirectory, trusted: false, branch: [] }));

	expect(fake.registered.map(({ event }) => event)).toEqual(["session_start"]);
	expect(readyConfig(session.state)).toEqual({ ...DEFAULT_TAIKNR_CONFIG, decisionThreshold: 0.9 });
});

test("an untrusted project file is never read", () => {
	agentConfigFile('{"decisionThreshold":0.9}');
	projectConfigFile(workDirectory, '{"minCharsToArchive":');
	const session = createSessionConfig();
	const { fake } = register(session);

	expect(() => startSession(fake, createContextStub({ cwd: workDirectory, trusted: false, branch: [] }))).not.toThrow();

	expect(readyConfig(session.state)).toEqual({ ...DEFAULT_TAIKNR_CONFIG, decisionThreshold: 0.9 });
});

test("a trusted project file wins over the agent file", () => {
	agentConfigFile('{"enabled":true}');
	projectConfigFile(workDirectory, '{"enabled":false}');
	const session = createSessionConfig();
	const { fake } = register(session);

	startSession(fake, createContextStub({ cwd: workDirectory, trusted: true, branch: [] }));

	expect(readyConfig(session.state).enabled).toBe(false);
});

test("no parent directory is searched for a project file", () => {
	writeFileSync(join(workDirectory, CONFIG_FILE_NAME), '{"decisionThreshold":');
	projectConfigFile(workDirectory, '{"minCharsToArchive":');
	const childDirectory = join(workDirectory, "child");
	mkdirSync(childDirectory);
	const session = createSessionConfig();
	const { fake } = register(session);

	expect(() => startSession(fake, createContextStub({ cwd: childDirectory, trusted: true, branch: [] }))).not.toThrow();

	expect(readyConfig(session.state)).toEqual(DEFAULT_TAIKNR_CONFIG);
});

test("a rejected file leaves the holder rejected and throws the report", () => {
	agentConfigFile('{"decisionThreshold":2}');
	const session = createSessionConfig();
	const { fake } = register(session);

	let thrown: unknown;
	try {
		startSession(fake, createContextStub({ cwd: workDirectory, trusted: false, branch: [] }));
	} catch (error) {
		thrown = error;
	}

	const error = rejectedError(session.state);
	expect(error).toBeInstanceOf(TaiknrConfigError);
	expect(error.field).toBe("decisionThreshold");
	expect(thrown).toBeInstanceOf(Error);
	expect((thrown as Error).message.startsWith(error.filePath)).toBe(true);
	expect((thrown as Error).message.endsWith("; fix the file, then run /reload or start a new session")).toBe(true);
	expect((thrown as Error).cause).toBe(error);
});

test("a rejected trusted project file does not fall back to the agent file", () => {
	agentConfigFile('{"decisionThreshold":0.9}');
	const projectPath = projectConfigFile(workDirectory, '{"minCharsToArchive":-1}');
	const session = createSessionConfig();
	const { fake } = register(session);

	expect(() => startSession(fake, createContextStub({ cwd: workDirectory, trusted: true, branch: [] }))).toThrow();

	const error = rejectedError(session.state);
	expect(error.filePath).toBe(projectPath);
	expect(error.field).toBe("minCharsToArchive");
	expect(session.isActive()).toBe(false);
});

test("a second session start re-reads, so an in-memory flip ends", () => {
	agentConfigFile('{"decisionThreshold":0.9,"enabled":true}');
	projectConfigFile(workDirectory, '{"minCharsToArchive":100}');
	const secondDirectory = join(workDirectory, "second");
	projectConfigFile(secondDirectory, '{"minCharsToArchive":10}');
	const session = createSessionConfig();
	const { fake } = register(session);

	startSession(fake, createContextStub({ cwd: workDirectory, trusted: true, branch: [] }));
	expect(readyConfig(session.state)).toEqual({
		...DEFAULT_TAIKNR_CONFIG,
		decisionThreshold: 0.9,
		minCharsToArchive: 100,
	});

	session.setEnabled(false);
	expect(readyConfig(session.state).enabled).toBe(false);

	startSession(fake, createContextStub({ cwd: secondDirectory, trusted: true, branch: [] }));
	expect(readyConfig(session.state)).toEqual({
		...DEFAULT_TAIKNR_CONFIG,
		decisionThreshold: 0.9,
		minCharsToArchive: 10,
	});
});

test("a relative agent directory still yields an absolute agent path", () => {
	process.chdir(workDirectory);
	process.env.PI_CODING_AGENT_DIR = "agent";
	mkdirSync(join(workDirectory, "agent"));
	writeFileSync(join(workDirectory, "agent", CONFIG_FILE_NAME), "");
	const session = createSessionConfig();
	const { fake } = register(session);

	let thrown: unknown;
	try {
		startSession(fake, createContextStub({ cwd: workDirectory, trusted: false, branch: [] }));
	} catch (error) {
		thrown = error;
	}

	const error = rejectedError(session.state);
	expect(error.reason.startsWith("cannot be parsed: ")).toBe(true);
	expect(isAbsolute(error.filePath)).toBe(true);
	expect((thrown as Error).message.startsWith(error.filePath)).toBe(true);
});

test("a fixed file clears a prior rejection", () => {
	const path = agentConfigFile("[]");
	const session = createSessionConfig();
	const { fake } = register(session);

	expect(() => startSession(fake, createContextStub({ cwd: workDirectory, trusted: false, branch: [] }))).toThrow();
	expect(session.state.status).toBe("rejected");

	writeFileSync(path, '{"decisionThreshold":0.9}');
	startSession(fake, createContextStub({ cwd: workDirectory, trusted: false, branch: [] }));

	expect(readyConfig(session.state).decisionThreshold).toBe(0.9);
});

test("a valid off is silent", () => {
	agentConfigFile('{"enabled":false}');
	const spies = spyOnConsole();
	const session = createSessionConfig();
	const { fake } = register(session);

	startSession(fake, createContextStub({ cwd: workDirectory, trusted: false, branch: [] }));

	expect(readyConfig(session.state).enabled).toBe(false);
	for (const spy of spies) expect(spy).not.toHaveBeenCalled();
});

test("no config file anywhere resolves to the defaults, loudly and silently", () => {
	const spies = spyOnConsole();
	const session = createSessionConfig();
	const { fake } = register(session);

	expect(() => startSession(fake, createContextStub({ cwd: workDirectory, trusted: true, branch: [] }))).not.toThrow();

	expect(readyConfig(session.state)).toEqual(DEFAULT_TAIKNR_CONFIG);
	for (const spy of spies) expect(spy).not.toHaveBeenCalled();
});

test("an active session hydrates the store from its branch", () => {
	const session = createSessionConfig();
	const store = new InMemoryArchiveStore();
	const { fake } = register(session, store);
	const branch = branchWith([item("aaaa1111")], [item("bbbb2222"), item("cccc3333")]);

	startSession(fake, createContextStub({ cwd: workDirectory, trusted: false, branch }));

	expect(store.getAll().map(({ id }) => id)).toEqual(["aaaa1111", "bbbb2222", "cccc3333"]);
});

test("a session configured off hydrates nothing", () => {
	agentConfigFile('{"enabled":false}');
	const session = createSessionConfig();
	const store = new InMemoryArchiveStore();
	store.addBatch([item("stale")]);
	const { fake } = register(session, store);

	startSession(fake, createContextStub({ cwd: workDirectory, trusted: false, branch: branchWith([item("aaaa1111")]) }));

	expect(store.getAll().map(({ id }) => id)).toEqual(["stale"]);
});

test("a rejected config file hydrates nothing and reports only the rejection", () => {
	agentConfigFile('{"decisionThreshold":2}');
	const session = createSessionConfig();
	const store = new InMemoryArchiveStore();
	store.addBatch([item("stale")]);
	const { fake } = register(session, store);

	expect(() =>
		startSession(
			fake,
			createContextStub({ cwd: workDirectory, trusted: false, branch: branchWith([item("aaaa1111")]) }),
		),
	).toThrow();

	expect(store.getAll().map(({ id }) => id)).toEqual(["stale"]);
});

test("a path with two compactions leaves the pruned item out of the store", () => {
	const session = createSessionConfig();
	const store = new InMemoryArchiveStore();
	const { fake } = register(session, store);
	const manager = SessionManager.inMemory();
	const { prunedId, keptId } = twoCompactionPath(manager, (batch) =>
		manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, batch),
	);

	startSession(fake, createContextStub({ cwd: workDirectory, trusted: false, branch: manager.getBranch() }));

	expect(store.getAll().map(({ id }) => id)).toEqual([keptId]);
	expect(store.getAll().map(({ id }) => id)).not.toContain(prunedId);
});

test("a successful fresh start clears a previous session summary when the new branch has no match", () => {
	const session = createSessionConfig();
	const { fake, summary } = register(session);
	summary.restore("old", "old summary");
	startSession(fake, createContextStub({ cwd: workDirectory, trusted: false, branch: [] }));

	expect(summary.current()).toBeUndefined();
});

test("a fresh start after a failed resume folds the new file and clears the old live work", () => {
	agentConfigFile('{"disabledModels":["p/listed"]}');
	const session = createSessionConfig();
	const { fake, conversation, activation } = register(session);
	const active = { provider: "p", id: "active" };
	const listed = { provider: "p", id: "listed" };
	startSession(fake, createContextStub({ cwd: workDirectory, trusted: false, model: active }));
	conversation.update((state) => ({ ...state, round: { ...state.round, heldBack: 25 }, pendingItems: [item("old")] }));
	const actions = {
		readLeafId: () => undefined,
		restore: () => {
			throw new Error("resume branch failed");
		},
		initialize: () => {},
		revoke: () => {},
	};
	activation.select(listed, listed, active, actions);
	expect(() => activation.select(active, active, listed, actions)).toThrow("model_select");
	expect(session.decision.status).toBe("restore-failed");

	const manager = SessionManager.inMemory();
	manager.appendCustomEntry(TAIKNR_ROUND_RECORD_TYPE, {
		deltas: { ...emptyState().round, heldBack: 100 },
		path: { turnOrdinal: 4, recalledTurns: {} },
	});
	startSession(
		fake,
		createContextStub({ cwd: workDirectory, trusted: false, model: active, branch: manager.getBranch() }),
	);

	expect(session.isActive()).toBe(true);
	expect(conversation.current().fileTotals.heldBack).toBe(100);
	expect(conversation.current().turnOrdinal).toBe(4);
	expect(conversation.current().round).toEqual(emptyState().round);
	expect(conversation.current().pendingItems).toEqual([]);
});

test("a failed startup branch read latches one contextual error until a fresh start", () => {
	const session = createSessionConfig();
	const store = new InMemoryArchiveStore();
	store.addBatch([item("stale")]);
	const { fake, conversation } = register(session, store);
	const before = conversation.current();
	const notifications: string[] = [];
	const logs = spyOnConsole();
	const context = createContextStub({
		cwd: workDirectory,
		trusted: false,
		branch: [],
		model: { provider: "p", id: "model" },
		notify: (message) => notifications.push(message),
	});
	expect(context.model?.id).toBe("model");
	const cause = new Error("branch read failed");
	const read = vi.spyOn(context.sessionManager, "getBranch").mockImplementation(() => {
		throw cause;
	});
	let error: unknown;
	try {
		startSession(fake, context);
	} catch (caught) {
		error = caught;
	}

	expect(error).toBeInstanceOf(Error);
	expect((error as Error).message).toContain("session_start");
	expect((error as Error).message).toContain("p/model");
	expect((error as Error).cause).toBe(cause);
	expect(session.state.status).toBe("ready");
	expect(session.decision.status).toBe("restore-failed");
	expect(session.isActive()).toBe(false);
	expect(conversation.current()).toBe(before);
	expect(store.getAll().map(({ id }) => id)).toEqual(["stale"]);
	expect(notifications).toEqual([]);
	for (const log of logs) expect(log).not.toHaveBeenCalled();
	read.mockRestore();
	startSession(fake, context);
	expect(session.isActive()).toBe(true);
	expect(store.getAll()).toEqual([]);
});

test("a restore whose read throws reaches the caller with the store and the state unchanged", () => {
	const session = createSessionConfig();
	const store = new InMemoryArchiveStore();
	store.addBatch([item("stale")]);
	const { fake, conversation } = register(session, store);
	const before = conversation.current();

	expect(() =>
		startSession(fake, createContextStub({ cwd: workDirectory, trusted: false, branch: [], hostReadsThrow: true })),
	).toThrow();

	expect(store.getAll().map(({ id }) => id)).toEqual(["stale"]);
	expect(conversation.current()).toBe(before);
});

test("a branch carrying no side-store entry leaves the store empty", () => {
	const session = createSessionConfig();
	const store = new InMemoryArchiveStore();
	const { fake } = register(session, store);

	startSession(fake, createContextStub({ cwd: workDirectory, trusted: false, branch: [] }));

	expect(store.getAll()).toEqual([]);
});

test("hydration appends no session entry and prints nothing", () => {
	const session = createSessionConfig();
	const store = new InMemoryArchiveStore();
	const { fake } = register(session, store);
	const manager = SessionManager.inMemory();
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [item("aaaa1111")]);
	const entriesBefore = manager.getEntries().length;
	const spies = spyOnConsole();

	startSession(fake, createContextStub({ cwd: workDirectory, trusted: false, branch: manager.getBranch() }));

	expect(store.getAll()).toHaveLength(1);
	expect(manager.getEntries().length).toBe(entriesBefore);
	for (const spy of spies) expect(spy).not.toHaveBeenCalled();
});

test("a config file edited after session start changes nothing until the next session start", () => {
	agentConfigFile('{"enabled":true}');
	const session = createSessionConfig();
	const { fake } = register(session);
	startSession(fake, createContextStub({ cwd: workDirectory, trusted: false, branch: [] }));
	expect(readyConfig(session.state).enabled).toBe(true);

	agentConfigFile('{"enabled":false}');
	expect(readyConfig(session.state).enabled).toBe(true);

	startSession(fake, createContextStub({ cwd: workDirectory, trusted: false, branch: [] }));
	expect(readyConfig(session.state).enabled).toBe(false);
});

/** A branch holding two new-type items, the first's tool result carrying `content`. */
function branchWithUnreadableFirst(content: unknown): { manager: SessionManager; badId: string; goodId: string } {
	const manager = SessionManager.inMemory();
	const badId = manager.appendMessage(toolResultMessage("call-1", content));
	const goodId = manager.appendMessage(toolResultMessage("call-2", [{ type: "text", text: "ok" }]));
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persistedItem(badId), persistedItem(goodId)]);
	return { manager, badId, goodId };
}

test("a restore survives a tool result with null content and loads the item it can resolve", () => {
	const session = createSessionConfig();
	const store = new InMemoryArchiveStore();
	const { fake } = register(session, store);
	const { manager, goodId } = branchWithUnreadableFirst(null);

	expect(() =>
		startSession(fake, createContextStub({ cwd: workDirectory, trusted: false, branch: manager.getBranch() })),
	).not.toThrow();

	expect(store.getAll()).toEqual([{ ...persistedItem(goodId), rawText: "ok" }]);
});

test("a restore survives a content array holding a null block and loads the item it can resolve", () => {
	const session = createSessionConfig();
	const store = new InMemoryArchiveStore();
	const { fake } = register(session, store);
	const { manager, goodId } = branchWithUnreadableFirst([null]);

	expect(() =>
		startSession(fake, createContextStub({ cwd: workDirectory, trusted: false, branch: manager.getBranch() })),
	).not.toThrow();

	expect(store.getAll()).toEqual([{ ...persistedItem(goodId), rawText: "ok" }]);
});

test("an unresolved new-type item at the leaf leaves the older legacy item standing", () => {
	const session = createSessionConfig();
	const store = new InMemoryArchiveStore();
	const { fake } = register(session, store);
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage(toolResultMessage("call-1", null));
	manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, [item(id)]);
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persistedItem(id)]);

	startSession(fake, createContextStub({ cwd: workDirectory, trusted: false, branch: manager.getBranch() }));

	expect(store.getAll()).toEqual([item(id)]);
});

test("a pre-compaction new-type item still resolves its tool result", () => {
	const session = createSessionConfig();
	const store = new InMemoryArchiveStore();
	const { fake, conversation } = register(session, store);
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "go", timestamp: 0 });
	const id = manager.appendMessage(toolResultMessage("call-1", [{ type: "text", text: "before the compaction" }]));
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persistedItem(id)]);
	manager.appendContextEdit(id, { content: [{ type: "text", text: `[archived ${id}]` }] });
	const firstKept = manager.appendMessage({ role: "user", content: "after it", timestamp: 0 });
	manager.appendCompaction("summary", firstKept, 100);

	startSession(fake, createContextStub({ cwd: workDirectory, trusted: false, branch: manager.getBranch() }));

	expect(store.getAll()).toEqual([{ ...persistedItem(id), rawText: "before the compaction" }]);
	expect(conversation.current().marks.has(id)).toBe(true);
	// Marked and still recallable: the mark follows the compaction, not the item's eligibility.
	expect(readEligibleArchivedIds(manager.getBranch()).has(id)).toBe(true);
});

test("a new-type item whose metrics are invalid loads as an old item, sized from its rebuilt text", () => {
	const session = createSessionConfig();
	const store = new InMemoryArchiveStore();
	const { fake } = register(session, store);
	const manager = SessionManager.inMemory();
	const badId = manager.appendMessage(toolResultMessage("call-1", [{ type: "text", text: "bad output" }]));
	const goodId = manager.appendMessage(toolResultMessage("call-2", [{ type: "text", text: "good output" }]));
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [
		{ ...persistedItem(badId), stubSize: -1, measured: true, stubbedAtTurn: 3 },
		{ ...persistedItem(goodId), outputSize: 11, measured: true, stubbedAtTurn: 3 },
	]);

	startSession(fake, createContextStub({ cwd: workDirectory, trusted: false, branch: manager.getBranch() }));

	const estimator = createPiSizeEstimatorAdapter();
	const bad = store.get(badId);
	expect(bad).toEqual({
		...persistedItem(badId),
		rawText: "bad output",
		stubSize: estimator.estimate(persistedItem(badId).stub),
		outputSize: estimator.estimate("bad output"),
		measured: false,
	});
	expect(store.get(goodId)).toEqual({
		...persistedItem(goodId),
		rawText: "good output",
		outputSize: 11,
		measured: true,
		stubbedAtTurn: 3,
	});
});

test("a pending item the live compaction marked carries the same mark when the session is resumed", () => {
	// One branch, one store and one state holder across the live compaction and the resume (D5).
	const manager = SessionManager.inMemory();
	const store = new InMemoryArchiveStore();
	const conversation = createConversationStateHolder();
	const session = createSessionConfig();
	session.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });

	const live = createFakePi();
	registerSessionCompactHandler(createGatedPi(live.pi, session), store, conversation);

	// (1) The item's tool result sits before the compaction's kept boundary, and the item is pending.
	const archivedId = manager.appendMessage(toolResultMessage("call-1", [{ type: "text", text: "out" }]));
	const prompt = manager.appendMessage({ role: "user", content: "go", timestamp: 0 });
	conversation.update((state) => ({ ...state, pendingItems: [item(archivedId)] }));
	manager.appendCompaction("history summary", prompt, 100);
	live.registered[0].handler(
		{
			type: "session_compact",
			compactionEntry: manager.getBranch().findLast(({ type }) => type === "compaction"),
			fromExtension: false,
			reason: "manual",
			willRetry: false,
		},
		createContextStub({ cwd: "/tmp", trusted: false, branch: manager.getBranch() }),
	);

	const liveMark = conversation.current().marks.get(archivedId);
	expect(liveMark).toBeDefined();
	expect(liveMark).toEqual({ turn: 0, recalledTurns: 0 });

	// (2) The settlement's batch and its stub edit land on that same branch.
	manager.appendCustomEntry(TAIKNR_ARCHIVE_BATCH_TYPE, [persistedItem(archivedId)]);
	manager.appendContextEdit(archivedId, { content: [{ type: "text", text: `[archived ${archivedId}]` }] });

	// (3) A fresh start over that branch restores the same mark, and the item stays recallable.
	const resumed = createFakePi();
	registerSessionStartHandler(resumed.pi, {
		store,
		session,
		conversation,
		summary: createConversationSummaryState(),
		activation: createSessionActivation(
			session,
			() => {},
			() => {},
		),
		initialize: () => {},
		revoke: () => {},
		beginSession: () => {},
	});
	resumed.registered[0].handler(
		{ type: "session_start", reason: "startup" },
		createContextStub({ cwd: "/tmp", trusted: false, branch: manager.getBranch() }),
	);

	expect(conversation.current().marks.get(archivedId)).toEqual(liveMark);
	expect(readEligibleArchivedIds(manager.getBranch()).has(archivedId)).toBe(true);
});
