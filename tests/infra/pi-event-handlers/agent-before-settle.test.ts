import { type SessionBoundaryDraft, SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { createConversationStateHolder } from "../../../src/app/extension/conversation-state-holder.js";
import { createConversationSummaryState } from "../../../src/app/extension/conversation-summary-state.js";
import { createGatedPi } from "../../../src/app/extension/handler-gate.js";
import { createSessionConfig } from "../../../src/config/session-config.js";
import { DEFAULT_TAIKNR_CONFIG } from "../../../src/config/taiknr-config.js";
import type { ArchivedItem } from "../../../src/domain/archived-output.js";
import { stagePending } from "../../../src/domain/conversation-state.js";
import {
	InMemoryArchiveStore,
	readEligibleArchivedIds,
	TAIKNR_ARCHIVE_BATCH_TYPE,
} from "../../../src/infra/adapters/pi-archive-adapter.js";
import { registerAgentBeforeSettleHandler } from "../../../src/infra/pi-event-handlers/agent-before-settle.js";
import { registerSessionTreeHandler } from "../../../src/infra/pi-event-handlers/session-tree.js";
import { createContextStub, createFakePi } from "../../support/fake-pi.js";

type ToolResultMessage = import("@earendil-works/pi-coding-agent").TurnEndEvent["toolResults"][number];

/** An archived item whose stub this file knows, and complete metrics. */
function item(id: string, stub = `[archived ${id}]`): ArchivedItem {
	return {
		id,
		toolName: "bash",
		argsSummary: "",
		isError: false,
		stub,
		rawText: "x".repeat(600),
		stubSize: 0,
		outputSize: 0,
		measured: false,
	};
}

/** The item the commit writes: the staged item stamped with the turn it committed at, without its text. */
function stamped(id: string): Omit<ArchivedItem, "rawText"> {
	const { rawText: _text, ...rest } = { ...item(id), stubbedAtTurn: 0 };
	return rest;
}

/** A tool result carrying 600 characters of text. */
function toolResult(overrides: Partial<ToolResultMessage> = {}): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [{ type: "text", text: "x".repeat(600) }],
		isError: false,
		timestamp: 0,
		...overrides,
	};
}

/**
 * The handler wired as the composition root wires it: a real store, a real branch, the test's own
 * config holder, and the gate (M10; Decision 12).
 */
function harness() {
	const fake = createFakePi();
	const session = createSessionConfig();
	session.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	const manager = SessionManager.inMemory();
	const store = new InMemoryArchiveStore();
	const conversation = createConversationStateHolder();
	const deps = {
		store,
		conversation,
		originalContentByEntryId: new Map<string, unknown[]>(),
	};
	registerAgentBeforeSettleHandler(createGatedPi(fake.pi, session), deps);

	function settle(entries: SessionBoundaryDraft[] = []) {
		session.openTurn();
		session.closeTurn();
		return settleRaw(entries);
	}

	function settleRaw(entries: SessionBoundaryDraft[] = []) {
		// The branch is read at event time, as Pi's own context would carry it.
		const ctx = createContextStub({ cwd: "/tmp", trusted: false, branch: manager.getBranch() });
		return fake.registered[0].handler({ type: "agent_before_settle", entries, continue: false, context: {} }, ctx);
	}

	/** Persist a tool result on the branch, stage it as pending, and return its entry id. */
	function stage(overrides: Partial<ToolResultMessage> = {}): string {
		const result = toolResult(overrides);
		const id = manager.appendMessage(result);
		deps.conversation.update((current) => stagePending(current, [item(id)]));
		deps.originalContentByEntryId.set(id, result.content);
		return id;
	}

	/** The pending items the state holds now. */
	function pending(): ArchivedItem[] {
		return conversation.current().pendingItems;
	}

	return { deps, manager, pending, session, store, settle, settleRaw, stage };
}

test("a revoked run tail leaves staged content for the next admitted settlement", () => {
	const test_ = harness();
	test_.session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const id = test_.stage();
	test_.session.openTurn();
	test_.session.closeTurn();
	const listed = { provider: "p", id: "listed" };
	const active = { provider: "p", id: "active" };
	test_.session.select(listed, listed);
	test_.session.select(active, active, listed);
	test_.session.commitActivation(test_.session.activationCandidate);

	expect(test_.settleRaw()).toBeUndefined();
	expect(test_.pending().map((entry) => entry.id)).toEqual([id]);
	expect(test_.deps.originalContentByEntryId.has(id)).toBe(true);
	test_.settle();
	expect(test_.store.getAll().map((entry) => entry.id)).toEqual([id]);
	expect(test_.deps.originalContentByEntryId.size).toBe(0);
});

test("revocation cannot retract returned settlement drafts and hydration removes discarded optimistic items", () => {
	const test_ = harness();
	test_.session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const id = test_.stage();
	const result = test_.settle() as { entries: SessionBoundaryDraft[] };
	const snapshot = structuredClone(result);
	expect(result.entries).toHaveLength(2);
	expect(test_.store.getAll().map((entry) => entry.id)).toEqual([id]);
	const listed = { provider: "p", id: "listed" };
	const active = { provider: "p", id: "active" };
	test_.session.select(listed, listed);
	expect(result).toEqual(snapshot);
	expect(test_.store.getAll().map((entry) => entry.id)).toEqual([id]);
	test_.session.select(active, active, listed);
	test_.session.commitActivation(test_.session.activationCandidate);
	const fake = createFakePi();
	registerSessionTreeHandler(
		createGatedPi(fake.pi, test_.session),
		test_.store,
		test_.deps.conversation,
		createConversationSummaryState(),
	);
	const ctx = createContextStub({ cwd: ".", trusted: false, branch: test_.manager.getBranch() });
	fake.registered[0].handler({ type: "session_tree" }, ctx);
	expect(test_.store.getAll()).toEqual([]);
	expect(result).toEqual(snapshot);
});

test("every partially persisted settlement edit has an earlier matching batch member", () => {
	const test_ = harness();
	const first = test_.stage();
	const second = test_.stage({ toolCallId: "call-2" });
	const base = test_.manager.getLeafId();
	if (base === null) throw new Error("missing branch leaf");
	const result = test_.settle() as { entries: SessionBoundaryDraft[] };
	expect(result.entries).toHaveLength(3);
	for (let prefix = 1; prefix <= result.entries.length; prefix++) {
		test_.manager.branch(base);
		const preceding = new Map<string, Omit<ArchivedItem, "rawText">>();
		const edited: string[] = [];
		for (const draft of result.entries.slice(0, prefix)) {
			if (draft.type === "custom" && draft.customType === TAIKNR_ARCHIVE_BATCH_TYPE) {
				for (const member of draft.data as Omit<ArchivedItem, "rawText">[]) preceding.set(member.id, member);
				test_.manager.appendCustomEntry(draft.customType, draft.data);
			} else if (draft.type === "context_edit") {
				const member = preceding.get(draft.targetId);
				expect(member).toEqual(stamped(draft.targetId));
				expect(draft.replacement).toEqual({ content: [{ type: "text", text: member?.stub }] });
				test_.manager.appendContextEdit(draft.targetId, draft.replacement);
				edited.push(draft.targetId);
			}
		}
		expect([...readEligibleArchivedIds(test_.manager.getBranch())]).toEqual(edited);
	}
	expect(result.entries[0]).toMatchObject({ type: "custom", data: [stamped(first), stamped(second)] });
});

test("eligible items settle as side-store first, then their replacements, after another extension's draft", () => {
	const test_ = harness();
	const firstId = test_.stage();
	const secondId = test_.stage({ toolCallId: "call-2" });
	const other = { type: "custom" as const, customType: "another-extension", data: { note: true } };

	const result = test_.settle([other]);

	expect(result).toEqual({
		entries: [
			other,
			{
				type: "custom",
				customType: TAIKNR_ARCHIVE_BATCH_TYPE,
				data: [stamped(firstId), stamped(secondId)],
			},
			{
				type: "context_edit",
				targetId: firstId,
				replacement: { content: [{ type: "text", text: `[archived ${firstId}]` }] },
			},
			{
				type: "context_edit",
				targetId: secondId,
				replacement: { content: [{ type: "text", text: `[archived ${secondId}]` }] },
			},
		],
	});
	expect(test_.store.getAll().map(({ id }) => id)).toEqual([firstId, secondId]);
	expect(test_.pending()).toEqual([]);
	expect(test_.deps.originalContentByEntryId.size).toBe(0);
});

test("an item the branch no longer holds is dropped without a draft or a throw", () => {
	const test_ = harness();
	const anchorId = test_.manager.appendMessage({ role: "user", content: "go", timestamp: 0 });
	const goneId = test_.stage();
	test_.manager.branch(anchorId);

	expect(() => test_.settle()).not.toThrow();

	expect(test_.settle()).toBeUndefined();
	expect(test_.pending()).toEqual([]);
	expect(test_.deps.originalContentByEntryId.has(goneId)).toBe(false);
	expect(test_.store.getAll()).toEqual([]);
});

test("an item whose target already carries a replacement edit is dropped, and the edit stands", () => {
	const test_ = harness();
	const id = test_.stage();
	test_.manager.appendContextEdit(id, { content: [{ type: "text", text: "redacted" }] });

	const result = test_.settle();

	expect(result).toBeUndefined();
	expect(test_.pending()).toEqual([]);
	expect(test_.store.getAll()).toEqual([]);
});

test("an item whose target carries a null replacement is dropped, so Pi's omission stands", () => {
	const test_ = harness();
	const id = test_.stage();
	test_.manager.appendContextEdit(id, null);

	expect(test_.settle()).toBeUndefined();

	expect(test_.pending()).toEqual([]);
	expect(test_.store.getAll()).toEqual([]);
});

test("an item another extension edits at this boundary is dropped, and that draft survives", () => {
	const test_ = harness();
	const id = test_.stage();
	const other = {
		type: "context_edit" as const,
		targetId: id,
		replacement: { content: [{ type: "text" as const, text: "from another extension" }] },
	};

	const result = test_.settle([other]);

	expect(result).toBeUndefined();
	expect(test_.pending()).toEqual([]);
	expect(test_.store.getAll()).toEqual([]);
});

test("a settlement with nothing to commit drains nothing and keeps the store as it was", () => {
	const test_ = harness();
	const earlier = item("aaaa1111");
	test_.store.addBatch([earlier]);
	const anchorId = test_.manager.appendMessage({ role: "user", content: "go", timestamp: 0 });
	const id = test_.stage();
	test_.manager.branch(anchorId);

	const result = test_.settle();

	expect(result).toBeUndefined();
	expect(test_.pending()).toEqual([]);
	expect(test_.store.getAll()).toEqual([earlier]);
	expect(test_.deps.originalContentByEntryId.has(id)).toBe(false);
});

test("a mixed drop-and-commit settlement releases every recorded content", () => {
	const test_ = harness();
	const keptId = test_.stage();
	const droppedId = test_.stage({ toolCallId: "call-2" });
	test_.manager.appendContextEdit(droppedId, { content: [{ type: "text", text: "replaced" }] });
	expect(test_.deps.originalContentByEntryId.size).toBe(2);

	test_.settle();

	expect(test_.deps.originalContentByEntryId.size).toBe(0);
	expect(test_.store.getAll().map(({ id }) => id)).toEqual([keptId]);
});

test("two items staged across two turns both commit at one settlement", () => {
	const test_ = harness();
	const firstId = test_.stage();
	const secondId = test_.stage({ toolCallId: "call-2" });

	const result = test_.settle();

	const record = (result as { entries: SessionBoundaryDraft[] }).entries[0] as {
		data: Omit<ArchivedItem, "rawText">[];
	};
	expect(record.data.map(({ id }) => id)).toEqual([firstId, secondId]);
	expect(test_.store.getAll().map(({ id }) => id)).toEqual([firstId, secondId]);
});

test("a committed item settled again produces no second replacement and no repeated record", () => {
	const test_ = harness();
	const id = test_.stage();
	test_.settle();

	const again = test_.settle();

	expect(again).toBeUndefined();
	expect(test_.store.getAll().map((each) => each.id)).toEqual([id]);
});

test("a session that ends with items pending commits nothing", () => {
	const test_ = harness();
	test_.stage();

	expect(test_.store.getAll()).toHaveLength(0);
	expect(test_.pending()).toHaveLength(1);
});

test("nothing settles while taiknr is off, and settlement resumes when it is on", () => {
	const test_ = harness();
	const firstId = test_.stage();
	test_.settle();
	expect(test_.store.getAll().map(({ id }) => id)).toEqual([firstId]);

	test_.session.setEnabled(false);
	const secondId = test_.stage({ toolCallId: "call-2" });

	expect(test_.settle()).toBeUndefined();
	expect(test_.pending().map(({ id }) => id)).toEqual([secondId]);
	expect(test_.store.getAll()).toHaveLength(1);

	test_.session.setEnabled(true);
	test_.settle();

	expect(test_.store.getAll().map(({ id }) => id)).toEqual([firstId, secondId]);
});

test("a recorded content for an id the restore already pruned is released at settlement too", () => {
	const test_ = harness();
	const settledId = test_.stage();
	// A restore pruned the item out of the pending list and left the content its id recorded.
	test_.deps.originalContentByEntryId.set("pruned-entry", [{ type: "text", text: "out" }]);
	expect(test_.deps.originalContentByEntryId.size).toBe(2);

	test_.settle();

	expect(test_.deps.originalContentByEntryId.size).toBe(0);
	expect(test_.store.getAll().map(({ id }) => id)).toEqual([settledId]);
});

test("a settlement with nothing pending still releases a recorded content the restore pruned", () => {
	const test_ = harness();
	test_.deps.originalContentByEntryId.set("pruned-entry", [{ type: "text", text: "out" }]);

	test_.settle();

	expect(test_.deps.originalContentByEntryId.size).toBe(0);
});
