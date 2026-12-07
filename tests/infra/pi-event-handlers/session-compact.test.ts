import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { createConversationStateHolder } from "../../../src/app/extension/conversation-state-holder.js";
import { createConversationSummaryState } from "../../../src/app/extension/conversation-summary-state.js";
import { createGatedPi } from "../../../src/app/extension/handler-gate.js";
import { createSessionConfig } from "../../../src/config/session-config.js";
import { DEFAULT_TAIKNR_CONFIG, TaiknrConfigError } from "../../../src/config/taiknr-config.js";
import type { ArchivedItem, ArchivedToolOutput } from "../../../src/domain/archived-output.js";
import { InMemoryArchiveStore, TAIKNR_SIDE_STORE_TYPE } from "../../../src/infra/adapters/pi-archive-adapter.js";
import { registerSessionCompactHandler } from "../../../src/infra/pi-event-handlers/session-compact.js";
import { createContextStub, createFakePi } from "../../support/fake-pi.js";
import { twoCompactionPath } from "../../support/two-compaction-path.js";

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

/** The handler wired as the composition root wires it: a real store, a real branch, the gate. */
function harness(hook: (session: ReturnType<typeof createSessionConfig>) => void = ready) {
	const fake = createFakePi();
	const session = createSessionConfig();
	const manager = SessionManager.inMemory();
	const store = new InMemoryArchiveStore();
	const conversation = createConversationStateHolder();
	const summary = createConversationSummaryState();
	hook(session);
	registerSessionCompactHandler(createGatedPi(fake.pi, session), store, conversation);

	/** Fire the recorded `session_compact` handler against the branch as it stands. */
	function compact() {
		const ctx = createContextStub({ cwd: "/tmp", trusted: false, branch: manager.getBranch() });
		const compactionEntry = manager.getBranch().findLast(({ type }) => type === "compaction");
		const event = {
			type: "session_compact",
			compactionEntry,
			fromExtension: false,
			reason: "manual",
			willRetry: false,
		};
		return fake.registered[0].handler(event, ctx);
	}

	/** Persist a side-store entry carrying `batch` and return its entry id. */
	function archive(batch: ArchivedToolOutput[]): string {
		return manager.appendCustomEntry(TAIKNR_SIDE_STORE_TYPE, batch);
	}

	return { manager, session, store, conversation, summary, compact, archive };
}

function ready(session: ReturnType<typeof createSessionConfig>): void {
	session.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
}

test("a compaction over a branch holding side-store entries hydrates their items", () => {
	const test_ = harness();
	test_.archive([item("aaaa1111")]);
	test_.archive([item("bbbb2222")]);
	test_.manager.appendCompaction("summary", null, 100);

	test_.compact();

	expect(test_.store.getAll().map(({ id }) => id)).toEqual(["aaaa1111", "bbbb2222"]);
});

test("a side-store entry from before the compaction still contributes its items", () => {
	const test_ = harness();
	test_.manager.appendMessage({ role: "user", content: "go", timestamp: 0 });
	const archivedId = test_.archive([item("aaaa1111")]);
	test_.manager.appendCompaction("summary", archivedId, 100);

	test_.compact();

	expect(test_.store.getAll().map(({ id }) => id)).toEqual(["aaaa1111"]);
});

test("an item the derivation prunes is absent from the restored store", () => {
	const test_ = harness();
	const { prunedId, keptId } = twoCompactionPath(test_.manager, test_.archive);

	test_.compact();

	expect(test_.store.getAll().map(({ id }) => id)).toEqual([keptId]);
	expect(test_.store.getAll().map(({ id }) => id)).not.toContain(prunedId);
});

test("a branch carrying no archive leaves the store empty and prints nothing", () => {
	const test_ = harness();
	const spies = [
		vi.spyOn(console, "log"),
		vi.spyOn(console, "info"),
		vi.spyOn(console, "warn"),
		vi.spyOn(console, "error"),
	];
	test_.manager.appendCompaction("summary", null, 100);

	test_.compact();

	expect(test_.store.getAll()).toEqual([]);
	for (const spy of spies) expect(spy).not.toHaveBeenCalled();
	vi.restoreAllMocks();
});

test("hydration appends no session entry", () => {
	const test_ = harness();
	test_.archive([item("aaaa1111")]);
	test_.manager.appendCompaction("summary", null, 100);
	const entriesBefore = test_.manager.getEntries().length;

	test_.compact();

	expect(test_.manager.getEntries().length).toBe(entriesBefore);
});

test("an unresolved holder never reaches the handler", () => {
	const test_ = harness(() => {});
	const stale = item("stale");
	test_.store.addBatch([stale]);
	test_.archive([item("aaaa1111")]);

	expect(test_.compact()).toBeUndefined();

	expect(test_.store.getAll()).toEqual([stale]);
});

test("a rejected holder never reaches the handler", () => {
	const test_ = harness((session) =>
		session.assign({
			status: "rejected",
			error: new TaiknrConfigError("/tmp/pi-taiknr.json", undefined, "unreadable"),
		}),
	);
	const stale = item("stale");
	test_.store.addBatch([stale]);
	test_.archive([item("aaaa1111")]);

	expect(test_.compact()).toBeUndefined();

	expect(test_.store.getAll()).toEqual([stale]);
});

test("a session configured off never reaches the handler", () => {
	const test_ = harness((session) =>
		session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, enabled: false } }),
	);
	const stale = item("stale");
	test_.store.addBatch([stale]);
	test_.archive([item("aaaa1111")]);

	expect(test_.compact()).toBeUndefined();

	expect(test_.store.getAll()).toEqual([stale]);
});

test("the first compaction after taiknr is turned on hydrates", () => {
	const test_ = harness((session) =>
		session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, enabled: false } }),
	);
	test_.archive([item("aaaa1111")]);
	test_.compact();
	expect(test_.store.getAll()).toEqual([]);

	test_.session.setEnabled(true);
	test_.compact();

	expect(test_.store.getAll().map(({ id }) => id)).toEqual(["aaaa1111"]);
});

test("a compaction marks the pending item it summarized and drops the one an earlier compaction pruned", () => {
	const test_ = harness();
	const { prunedId, keptId } = twoCompactionPath(test_.manager, test_.archive);
	test_.conversation.update((state) => ({ ...state, pendingItems: [item(prunedId), item(keptId)] }));

	test_.compact();

	const state = test_.conversation.current();
	expect(state.pendingItems.map(({ id }) => id)).toEqual([keptId]);
	expect(state.marks.get(keptId)).toEqual({ turn: 0, recalledTurns: 0 });
	expect(state.marks.has(prunedId)).toBe(false);
});
