import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FauxProviderHandle,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	type AgentSession,
	type AgentSettledEvent,
	buildSessionProjection,
	CONFIG_DIR_NAME,
	type CompactionResult,
	calculateContextTokens,
	type ExtensionAPI,
	estimateTokens,
	getLastAssistantUsage,
	type SessionEntry,
	type SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CONFIG_FILE_NAME } from "../../../src/config/taiknr-config.js";
import { type ArchivedItem, asArchivedItem } from "../../../src/domain/archived-output.js";
import {
	isValidRoundRecord,
	TAIKNR_PREVIOUS_REQUEST_TYPE,
	TAIKNR_ROUND_RECORD_TYPE,
} from "../../../src/domain/conversation-record.js";
import { emptyState } from "../../../src/domain/conversation-state.js";
import {
	readArchiveBatchesFromBranch,
	TAIKNR_ARCHIVE_BATCH_TYPE,
} from "../../../src/infra/adapters/pi-archive-adapter.js";
import {
	type ClassifierGuard,
	installClassifierGuard,
	writeClassifierAgentConfig,
} from "../../support/classifier-guard.js";
import { BIG_TEXT, type Harness, IMAGE, type InlineExtension, sessionHarness } from "../../support/session-harness.js";

const STUB = `[archived {id}] big_out({}) status=ok (700 chars, 1 lines) preview: ${"x".repeat(180)}`;

let guard: ClassifierGuard;
let originalAgentDir: string | undefined;
let originalCwd: string;
let workDirectory: string;
let agentDirectory: string;

beforeEach(() => {
	originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	originalCwd = process.cwd();
	workDirectory = mkdtempSync(join(tmpdir(), "taiknr-archive-session-"));
	agentDirectory = mkdtempSync(join(tmpdir(), "taiknr-archive-session-agent-"));
	process.env.PI_CODING_AGENT_DIR = agentDirectory;
	// The suite never reaches the live classifier: a recording stub answers, and the config names it.
	guard = installClassifierGuard();
	writeClassifierAgentConfig(agentDirectory);
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	process.chdir(originalCwd);
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	rmSync(workDirectory, { recursive: true, force: true });
	rmSync(agentDirectory, { recursive: true, force: true });
});

/** Another extension that redacts the latest tool result at the settlement boundary. */
function competitorExtension(): InlineExtension {
	return (pi) => {
		pi.on("agent_before_settle", (event, ctx) => {
			const target = ctx.sessionManager
				.getBranch()
				.findLast((entry) => entry.type === "message" && entry.message.role === "toolResult");
			if (target === undefined || target.type !== "message") return;
			return {
				entries: [
					...event.entries,
					{
						type: "context_edit" as const,
						targetId: target.id,
						replacement: { content: [{ type: "text" as const, text: "redacted" }] },
					},
				],
			};
		});
	};
}

/** The side-store records the branch carries, in branch order, as the file holds them. */
function sideStoreBatches(session: AgentSession): Omit<ArchivedItem, "rawText">[][] {
	return session.sessionManager
		.getBranch()
		.flatMap((entry) =>
			entry.type === "custom" && entry.customType === TAIKNR_ARCHIVE_BATCH_TYPE
				? [entry.data as Omit<ArchivedItem, "rawText">[]]
				: [],
		);
}

/** The context edits the branch carries, in branch order. */
function contextEdits(session: AgentSession) {
	return session.sessionManager.getBranch().flatMap((entry) => (entry.type === "context_edit" ? [entry] : []));
}

/** The tool result as the model would see it, after the branch's edits. */
function projectedToolResult(session: AgentSession) {
	const message = session.sessionManager.buildSessionProjection().messages.find(({ role }) => role === "toolResult");
	return message?.role === "toolResult" ? message : undefined;
}

/** The round records the branch carries, in branch order. */
function roundRecords(session: AgentSession): unknown[] {
	return session.sessionManager
		.getBranch()
		.flatMap((entry) => (entry.type === "custom" && entry.customType === TAIKNR_ROUND_RECORD_TYPE ? [entry.data] : []));
}

/** The id Pi gave the branch's latest tool result. */
function latestToolResultEntryId(session: AgentSession): string {
	const entry = session.sessionManager
		.getBranch()
		.findLast((branchEntry) => branchEntry.type === "message" && branchEntry.message.role === "toolResult");
	if (entry === undefined) throw new Error("expected a persisted tool result on the branch");
	return entry.id;
}

/** The named model configured for the session fixture. */
function fauxModel(faux: FauxProviderHandle, id: "active" | "listed") {
	const model = faux.getModel(id);
	if (model === undefined) throw new Error(`missing faux model ${id}`);
	return model;
}

/** Queue the two responses a settled tool run needs: the call, then the turn that settles it. */
function queueToolRun(faux: FauxProviderHandle): void {
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("big_out", {}, { id: "call-1" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("done")], { stopReason: "stop" }),
	]);
}

test("a listed startup leaves results raw and only later active work is archived", async () => {
	writeClassifierAgentConfig(agentDirectory, { disabledModels: ["faux/listed"] });
	const { errors, faux, session } = await sessionHarness({ workDirectory, agentDirectory }, { initialModel: "listed" });
	queueToolRun(faux);
	await session.prompt("run while listed");
	const ignoredId = latestToolResultEntryId(session);
	expect(sideStoreBatches(session)).toEqual([]);
	expect(contextEdits(session)).toEqual([]);

	await session.setModel(fauxModel(faux, "active"));
	queueToolRun(faux);
	await session.prompt("run after activation");
	const admittedId = latestToolResultEntryId(session);

	expect(errors).toEqual([]);
	expect(admittedId).not.toBe(ignoredId);
	expect(
		sideStoreBatches(session)
			.flat()
			.map(({ id }) => id),
	).toEqual([admittedId]);
	expect(contextEdits(session).map(({ targetId }) => targetId)).toEqual([admittedId]);
});

test("switching active before the first prompt admits and settles the first tool run", async () => {
	writeClassifierAgentConfig(agentDirectory, { disabledModels: ["faux/listed"] });
	const { errors, faux, session } = await sessionHarness({ workDirectory, agentDirectory }, { initialModel: "listed" });
	await session.setModel(fauxModel(faux, "active"));
	queueToolRun(faux);
	await session.prompt("first run");
	const id = latestToolResultEntryId(session);
	expect(errors).toEqual([]);
	expect(
		sideStoreBatches(session)
			.flat()
			.map((item) => item.id),
	).toEqual([id]);
	expect(contextEdits(session).map((edit) => edit.targetId)).toEqual([id]);
	expect(roundRecords(session)).toHaveLength(1);
});

test("a switch to a listed model keeps older stubs and does not archive new results", async () => {
	writeClassifierAgentConfig(agentDirectory, { disabledModels: ["faux/listed"] });
	const { errors, faux, session } = await sessionHarness({ workDirectory, agentDirectory });
	queueToolRun(faux);
	await session.prompt("first active run");
	const firstId = latestToolResultEntryId(session);
	await session.setModel(fauxModel(faux, "listed"));
	queueToolRun(faux);
	await session.prompt("listed run");
	const ignoredId = latestToolResultEntryId(session);
	await session.setModel(fauxModel(faux, "active"));
	faux.setResponses([fauxAssistantMessage([fauxText("done")], { stopReason: "stop" })]);
	await session.prompt("active again");

	expect(errors).toEqual([]);
	expect(
		sideStoreBatches(session)
			.flat()
			.map(({ id }) => id),
	).toEqual([firstId]);
	expect(contextEdits(session).map(({ targetId }) => targetId)).toEqual([firstId]);
	expect(ignoredId).not.toBe(firstId);
});

test("a retry with the same turn index activates after a listed failed attempt", async () => {
	writeClassifierAgentConfig(agentDirectory, { disabledModels: ["faux/listed"] });
	const probe: RecallProbe = { before: [], after: [] };
	const openings: number[] = [];
	let provider: FauxProviderHandle;
	const retrySwitch: InlineExtension = (pi) => {
		pi.on("turn_start", (event) => {
			openings.push(event.turnIndex);
		});
		pi.on("turn_end", async (event) => {
			if (event.message.role === "assistant" && event.message.stopReason === "error") {
				await pi.setModel(fauxModel(provider, "active"));
			}
		});
	};
	const { errors, faux, session } = await sessionHarness(
		{ workDirectory, agentDirectory },
		{
			beforeTaiknr: [beforeProbe(probe), retrySwitch],
			afterTaiknr: [afterProbe(probe)],
			settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 0 } },
		},
	);
	provider = faux;
	queueToolRun(faux);
	await session.prompt("archive first");
	const archivedId = latestToolResultEntryId(session);
	await session.setModel(fauxModel(faux, "listed"));
	openings.length = 0;
	probe.before.length = 0;
	probe.after.length = 0;
	guard.answer((ids) => Object.fromEntries(ids.map((id) => [id, 0.9])));
	const calls = guard.requests.length;
	faux.setResponses([
		fauxAssistantMessage([fauxText("")], { stopReason: "error", errorMessage: "overloaded" }),
		fauxAssistantMessage([fauxText("ok")], { stopReason: "stop" }),
	]);

	await session.prompt("retry and recall");

	expect(errors).toEqual([]);
	expect(openings).toEqual([0, 0]);
	expect(probe.before).toHaveLength(2);
	expect(probe.after[0]).toBe(probe.before[0]);
	expect(recallBlockOf(snapshot(probe.before[1]), snapshot(probe.after[1]))).toContain(archivedId);
	expect(guard.requests).toHaveLength(calls + 1);
	expect(
		sideStoreBatches(session)
			.flat()
			.map(({ id }) => id),
	).toEqual([archivedId]);
});

test("a tool continuation archives only its admitted result after a listed turn", async () => {
	writeClassifierAgentConfig(agentDirectory, { disabledModels: ["faux/listed"] });
	let provider: FauxProviderHandle;
	const switchAfterGapTool: InlineExtension = (pi) => {
		pi.on("turn_end", async (event) => {
			if (event.toolResults.some(({ toolCallId }) => toolCallId === "gap-tool")) {
				await pi.setModel(fauxModel(provider, "active"));
			}
		});
	};
	const { errors, faux, session } = await sessionHarness(
		{ workDirectory, agentDirectory },
		{ beforeTaiknr: [switchAfterGapTool] },
	);
	provider = faux;
	queueToolRun(faux);
	await session.prompt("archive first");
	const firstId = latestToolResultEntryId(session);
	const roundsBefore = roundRecords(session).length;
	await session.setModel(fauxModel(faux, "listed"));
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("big_out", {}, { id: "gap-tool" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxToolCall("big_out", {}, { id: "admitted-tool" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("done")], { stopReason: "stop" }),
	]);

	await session.prompt("continue with two tools");

	const branch = session.sessionManager.getBranch();
	const toolIds = branch.flatMap((entry) =>
		entry.type === "message" && entry.message.role === "toolResult" ? [entry.id] : [],
	);
	const assistantIds = branch.flatMap((entry) =>
		entry.type === "message" && entry.message.role === "assistant" ? [entry.id] : [],
	);
	const predecessors = branch.flatMap((entry) =>
		entry.type === "custom" && entry.customType === TAIKNR_PREVIOUS_REQUEST_TYPE ? [entry.data] : [],
	);
	expect(errors).toEqual([]);
	expect(toolIds).toHaveLength(3);
	expect(
		sideStoreBatches(session)
			.flat()
			.map(({ id }) => id),
	).toEqual([firstId, toolIds[2]]);
	expect(contextEdits(session).map(({ targetId }) => targetId)).toEqual([firstId, toolIds[2]]);
	expect(roundRecords(session)).toHaveLength(roundsBefore + 1);
	expect(predecessors.at(-1)).toMatchObject({ assistantEntryId: assistantIds.at(-1) });
	expect(assistantIds.at(-1)).not.toBe(assistantIds.at(-3));
});

test("earlier stubs stay in place through a listed gap and become recallable after reactivation", async () => {
	writeClassifierAgentConfig(agentDirectory, { disabledModels: ["faux/listed"] });
	const probe: RecallProbe = { before: [], after: [] };
	const { errors, faux, session } = await sessionHarness(
		{ workDirectory, agentDirectory },
		{ beforeTaiknr: [beforeProbe(probe)], afterTaiknr: [afterProbe(probe)] },
	);
	guard.answer((ids) => Object.fromEntries(ids.map((id) => [id, 0.9])));
	queueToolRun(faux);
	await session.prompt("archive first");
	const id = latestToolResultEntryId(session);
	const edits = contextEdits(session);
	const calls = guard.requests.length;
	await session.setModel(fauxModel(faux, "listed"));
	probe.before.length = 0;
	probe.after.length = 0;
	faux.setResponses([fauxAssistantMessage([fauxText("listed answer")], { stopReason: "stop" })]);
	await session.prompt("listed question");
	const branchUsers = branchUserBlocks(session);
	expect(probe.before).toHaveLength(1);
	expect(probe.after).toEqual(probe.before);
	expect(userBlocks(snapshot(probe.after[0]))).toEqual(branchUsers);
	expect(guard.requests).toHaveLength(calls);
	expect(contextEdits(session)).toEqual(edits);
	expect(projectedToolResult(session)?.content).toEqual([{ type: "text", text: STUB.replace("{id}", id) }, IMAGE]);
	await session.setModel(fauxModel(faux, "active"));
	probe.before.length = 0;
	probe.after.length = 0;
	faux.setResponses([fauxAssistantMessage([fauxText("active answer")], { stopReason: "stop" })]);
	await session.prompt("active question");
	expect(errors).toEqual([]);
	expect(guard.requests).toHaveLength(calls + 1);
	expect(recallBlockOf(snapshot(probe.before[0]), snapshot(probe.after[0]))).toContain(id);
	expect(contextEdits(session)).toEqual(edits);
});

test("a staged item and its original blocks survive a listed gap until a later admitted settlement", async () => {
	writeClassifierAgentConfig(agentDirectory, { disabledModels: ["faux/listed"] });
	const { errors, faux, session, state } = await sessionHarness(
		{ workDirectory, agentDirectory },
		{ abortInTool: true },
	);
	faux.setResponses([fauxAssistantMessage([fauxToolCall("big_out", {}, { id: "call-1" })], { stopReason: "toolUse" })]);
	await session.prompt("stage and abort");
	const pendingId = latestToolResultEntryId(session);
	expect(sideStoreBatches(session)).toEqual([]);
	await session.setModel(fauxModel(faux, "listed"));
	await session.setModel(fauxModel(faux, "active"));
	state.abortInTool = false;
	faux.setResponses([fauxAssistantMessage([fauxText("done")], { stopReason: "stop" })]);
	await session.prompt("settle later");

	expect(errors).toEqual([]);
	expect(
		sideStoreBatches(session)
			.flat()
			.map(({ id }) => id),
	).toEqual([pendingId]);
	const edit = contextEdits(session).find(({ targetId }) => targetId === pendingId);
	expect(edit?.replacement?.content).toContainEqual(IMAGE);
});

test("a settled run stubs its large output, keeps the image and records the item", async () => {
	const { errors, faux, session } = await sessionHarness({ workDirectory, agentDirectory });
	queueToolRun(faux);

	await session.prompt("run it");

	expect(errors).toEqual([]);
	const id = latestToolResultEntryId(session);
	const batches = sideStoreBatches(session);
	expect(batches).toHaveLength(1);
	expect(batches[0]).toHaveLength(1);
	expect(batches[0][0]).toMatchObject({
		id,
		toolName: "big_out",
		argsSummary: "{}",
		isError: false,
		stub: STUB.replace("{id}", id),
	});
	expect(Object.hasOwn(batches[0][0], "rawText")).toBe(false);
	// The metrics the figures read, by type and never by value: this suite's faux provider rewrites every
	// response's usage to characters / 4 at zero cost, so it proves wiring and no figure (its `measured`
	// flag would move the moment the gate could measure the item). What proves the figures is
	// `agent-before-settle.test.ts`'s draft case and the use case's, with usage and cost scripted.
	// The run applies two responses (the tool call, then the answer), so the ordinal it commits at is 2.
	const [[hydrated]] = readArchiveBatchesFromBranch(session.sessionManager.getBranch());
	expect(hydrated.rawText).toBe(BIG_TEXT);
	const stored = asArchivedItem(hydrated) as ArchivedItem;
	expect(stored.measured).toEqual(expect.any(Boolean));
	expect(stored.stubSize).toBeGreaterThanOrEqual(0);
	expect(stored.outputSize).toBeGreaterThanOrEqual(0);
	expect(stored.stubbedAtTurn).toBe(2);
	expect(contextEdits(session)).toHaveLength(1);
	expect(contextEdits(session)[0]).toMatchObject({
		targetId: id,
		replacement: { content: [{ type: "text", text: STUB.replace("{id}", id) }, IMAGE] },
	});
	expect(projectedToolResult(session)?.content).toEqual([{ type: "text", text: STUB.replace("{id}", id) }, IMAGE]);
});

test("the persisted round contains only deltas and path, never the raw output or stub", async () => {
	const { errors, faux, session } = await sessionHarness({ workDirectory, agentDirectory });
	queueToolRun(faux);
	await session.prompt("archive first");
	const branch = session.sessionManager.getBranch();
	const raw = branch.find((entry) => entry.type === "message" && entry.message.role === "toolResult");
	const id = latestToolResultEntryId(session);
	const records = roundRecords(session);
	expect(errors).toEqual([]);
	expect(JSON.stringify(raw)).toContain(BIG_TEXT);
	expect(records).toHaveLength(1);
	expect(Object.keys(records[0] as object).sort()).toEqual(["deltas", "path"]);
	expect(JSON.stringify(records[0])).not.toContain(BIG_TEXT);
	expect(JSON.stringify(records[0])).not.toContain(STUB.replace("{id}", id));
});

test("a settled run in a session with no display installed appends exactly one round record", async () => {
	// The switch is the only way a session has no display: with it on taiknr installs Jefferson's.
	writeClassifierAgentConfig(agentDirectory, { jeffersonInstruments: false });
	const { errors, faux, session } = await sessionHarness({ workDirectory, agentDirectory });
	queueToolRun(faux);

	await session.prompt("run it");

	expect(errors).toEqual([]);
	// No display is installed, so the record's own append is the only thing the settled run leaves
	// behind for a later push to read.
	const records = roundRecords(session);
	expect(records).toHaveLength(1);
	expect(isValidRoundRecord(records[0])).toBe(true);
	expect(records[0]).toMatchObject({ path: { turnOrdinal: 2 } });
});

test("a /tree onto a branch before the settlement projects the whole original output again", async () => {
	const { errors, faux, session } = await sessionHarness({ workDirectory, agentDirectory });
	queueToolRun(faux);

	await session.prompt("run it");

	const id = latestToolResultEntryId(session);
	expect(errors).toEqual([]);
	expect(contextEdits(session)).toHaveLength(1);
	expect(projectedToolResult(session)?.content).toEqual([{ type: "text", text: STUB.replace("{id}", id) }, IMAGE]);

	// The target is the persisted tool result, not the user entry the Validate finding names: a user
	// entry sends `navigateTree` to its parent, dropping the result off the branch altogether.
	await session.navigateTree(id, { summarize: false });

	expect(errors).toEqual([]);
	expect(projectedToolResult(session)?.content).toEqual([{ type: "text", text: BIG_TEXT }, IMAGE]);
});

test("the recorded item costs the request after the settlement no context", async () => {
	const { errors, faux, session } = await sessionHarness({ workDirectory, agentDirectory });
	queueToolRun(faux);
	await session.prompt("run it");
	let transcript: TranscriptContext | undefined;
	faux.setResponses([
		(context) => {
			transcript = context;
			return fauxAssistantMessage([fauxText("done 2")], { stopReason: "stop" });
		},
	]);

	await session.prompt("what did you see?");

	expect(errors).toEqual([]);
	expect(sideStoreBatches(session)).toHaveLength(1);
	expect(JSON.stringify(transcript)).not.toContain(TAIKNR_ARCHIVE_BATCH_TYPE);
	expect(JSON.stringify(transcript)).not.toContain(BIG_TEXT);
	expect(JSON.stringify(transcript)).toContain(STUB.replace("{id}", latestToolResultEntryId(session)));
});

test("an aborted run stages but settles nothing, and the next settled run commits the carried item", async () => {
	const { errors, faux, session } = await sessionHarness({ workDirectory, agentDirectory }, { abortInTool: true });
	const settled: AgentSettledEvent[] = [];
	session.subscribe((event) => {
		if (event.type === "agent_settled") settled.push(event);
	});
	faux.setResponses([fauxAssistantMessage([fauxToolCall("big_out", {}, { id: "call-1" })], { stopReason: "toolUse" })]);

	await session.prompt("run it");

	expect(errors).toEqual([]);
	expect(settled.map(({ aborted }) => aborted)).toEqual([true]);
	expect(contextEdits(session)).toEqual([]);
	expect(sideStoreBatches(session)).toEqual([]);

	faux.setResponses([fauxAssistantMessage([fauxText("done 2")], { stopReason: "stop" })]);
	await session.prompt("carry on");

	expect(errors).toEqual([]);
	expect(sideStoreBatches(session).map((batch) => batch.map(({ id }) => id))).toEqual([
		[latestToolResultEntryId(session)],
	]);
});

test("a /tree after an abort drops the off-branch item instead of failing the boundary", async () => {
	const { errors, faux, session } = await sessionHarness({ workDirectory, agentDirectory }, { abortInTool: true });
	faux.setResponses([fauxAssistantMessage([fauxToolCall("big_out", {}, { id: "call-1" })], { stopReason: "toolUse" })]);
	await session.prompt("run it");
	const userEntryId = session.sessionManager
		.getBranch()
		.findLast((entry) => entry.type === "message" && entry.message.role === "user")?.id;

	await session.navigateTree(String(userEntryId), { summarize: false });
	faux.setResponses([fauxAssistantMessage([fauxText("done 2")], { stopReason: "stop" })]);
	await session.prompt("carry on");

	expect(errors).toEqual([]);
	expect(contextEdits(session)).toEqual([]);
	expect(sideStoreBatches(session)).toEqual([]);
});

test("a competitor registered before taiknr redacts the result and taiknr drops its item", async () => {
	const { errors, faux, session } = await sessionHarness(
		{ workDirectory, agentDirectory },
		{ beforeTaiknr: [competitorExtension()] },
	);
	queueToolRun(faux);

	await session.prompt("run it");

	expect(errors).toEqual([]);
	expect(sideStoreBatches(session)).toEqual([]);
	expect(contextEdits(session).map(({ replacement }) => replacement)).toEqual([
		{ content: [{ type: "text", text: "redacted" }] },
	]);
});

test("a competitor registered after taiknr keeps taiknr's record and its own draft", async () => {
	const { errors, faux, session } = await sessionHarness(
		{ workDirectory, agentDirectory },
		{ afterTaiknr: [competitorExtension()] },
	);
	queueToolRun(faux);

	await session.prompt("run it");

	expect(errors).toEqual([]);
	expect(sideStoreBatches(session)).toHaveLength(1);
	expect(contextEdits(session).map(({ replacement }) => replacement)).toEqual([
		{ content: [{ type: "text", text: STUB.replace("{id}", latestToolResultEntryId(session)) }, IMAGE] },
		{ content: [{ type: "text", text: "redacted" }] },
	]);
});

test("a compaction keeps the side-store entry it carried before the kept range", async () => {
	const { errors, faux, session } = await sessionHarness(
		{ workDirectory, agentDirectory },
		{ settings: { compaction: { enabled: false, keepRecentTokens: 0 } } },
	);
	queueToolRun(faux);
	await session.prompt("run it");
	faux.setResponses([fauxAssistantMessage([fauxText("done 2")], { stopReason: "stop" })]);
	await session.prompt("one more");

	faux.setResponses([
		fauxAssistantMessage([fauxText("history summary")], { stopReason: "stop" }),
		fauxAssistantMessage([fauxText("turn prefix summary")], { stopReason: "stop" }),
	]);
	await session.compact();

	expect(errors).toEqual([]);
	const branch = session.sessionManager.getBranch();
	const sideStoreIndex = branch.findIndex(
		(entry) => entry.type === "custom" && entry.customType === TAIKNR_ARCHIVE_BATCH_TYPE,
	);
	const compaction = branch.findLast(({ type }) => type === "compaction");
	const firstKeptEntryId = compaction?.type === "compaction" ? compaction.firstKeptEntryId : "";
	const firstKeptIndex = branch.findIndex(({ id }) => id === firstKeptEntryId);
	expect(sideStoreIndex).toBeGreaterThanOrEqual(0);
	expect(sideStoreIndex).toBeLessThan(firstKeptIndex);
	expect(sideStoreBatches(session)).toHaveLength(1);
});

test("a listed compaction refreshes marked figures and the retained item remains recallable", async () => {
	writeClassifierAgentConfig(agentDirectory, { disabledModels: ["faux/listed"] });
	const probe: RecallProbe = { before: [], after: [] };
	const { bus, session } = busSession({
		beforeTaiknr: [beforeProbe(probe)],
		afterTaiknr: [afterProbe(probe)],
		settings: { compaction: { enabled: false, keepRecentTokens: 0 } },
	});
	const harness = await session;
	await runTwoPrompts(harness);
	const id = latestToolResultEntryId(harness.session);
	expect(Number(lastPush(bus)?.tokensHeldBackTurn)).toBeGreaterThan(0);
	await harness.session.setModel(fauxModel(harness.faux, "listed"));
	const updates = bus.updates.length;
	harness.faux.setResponses([
		fauxAssistantMessage([fauxText("history summary")], { stopReason: "stop" }),
		fauxAssistantMessage([fauxText("turn prefix summary")], { stopReason: "stop" }),
	]);
	await harness.session.compact();
	expect(bus.updates).toHaveLength(updates);
	const branch = harness.session.sessionManager.getBranch();
	const compaction = branch.findLast((entry) => entry.type === "compaction");
	if (compaction?.type !== "compaction") throw new Error("expected compaction");
	expect(positionOf(branch, id)).toBeLessThan(positionOf(branch, compaction.firstKeptEntryId));
	await harness.session.setModel(fauxModel(harness.faux, "active"));
	expect(lastPush(bus)?.contextTokens).toBe(piEstimateAt(branch, compaction.id));
	expect(lastPush(bus)?.pendingArchive).toBe(0);
	expect(postedItems(bus)).toBe(1);
	guard.answer((ids) => Object.fromEntries(ids.map((itemId) => [itemId, 0.9])));
	const calls = guard.requests.length;
	probe.before.length = 0;
	probe.after.length = 0;
	harness.faux.setResponses([fauxAssistantMessage([fauxText("done")], { stopReason: "stop" })]);
	await harness.session.prompt("recall after compaction");
	expect(harness.errors).toEqual([]);
	expect(guard.requests).toHaveLength(calls + 1);
	expect(Object.keys(guard.requests.at(-1)?.body.questions ?? {})).toContain(id);
	const block = recallBlockOf(snapshot(probe.before[0]), snapshot(probe.after[0]));
	expect(block).toContain(id);
	expect(block).toContain(BIG_TEXT);
});

test("a listed tree jump refreshes the target archive on reactivation", async () => {
	writeClassifierAgentConfig(agentDirectory, { disabledModels: ["faux/listed"] });
	const { bus, session } = busSession();
	const { errors, faux, session: agent } = await session;
	queueToolRun(faux);
	await agent.prompt("archive first");
	const id = latestToolResultEntryId(agent);
	expect(postedItems(bus)).toBe(1);
	await agent.setModel(fauxModel(faux, "listed"));
	const updates = bus.updates.length;
	await agent.navigateTree(id, { summarize: false });
	expect(bus.updates).toHaveLength(updates);
	expect(projectedToolResult(agent)?.content).toEqual([{ type: "text", text: BIG_TEXT }, IMAGE]);
	await agent.setModel(fauxModel(faux, "active"));
	expect(errors).toEqual([]);
	expect(postedItems(bus)).toBe(0);
	expect(sideStoreBatches(agent)).toEqual([]);
});

test("a cancelled compaction leaves the archive eligible and emits no successful compact push", async () => {
	const probe: RecallProbe = { before: [], after: [] };
	const cancel: InlineExtension = (pi) => {
		pi.on("session_before_compact", () => ({ cancel: true }));
	};
	const { bus, session } = busSession({
		beforeTaiknr: [beforeProbe(probe), cancel],
		afterTaiknr: [afterProbe(probe)],
		settings: { compaction: { enabled: false, keepRecentTokens: 0 } },
	});
	const harness = await session;
	await runTwoPrompts(harness);
	const id = latestToolResultEntryId(harness.session);
	const before = harness.session.sessionManager.getBranch();
	const markers = logOf(bus).filter((entry) => entry.kind === "marker" && entry.event === "session_compact").length;
	const updates = bus.updates.length;
	harness.faux.setResponses([
		fauxAssistantMessage([fauxText("history summary")], { stopReason: "stop" }),
		fauxAssistantMessage([fauxText("turn prefix summary")], { stopReason: "stop" }),
	]);
	await expect(harness.session.compact()).rejects.toThrow("Compaction cancelled");
	expect(harness.session.sessionManager.getBranch()).toEqual(before);
	expect(logOf(bus).filter((entry) => entry.kind === "marker" && entry.event === "session_compact")).toHaveLength(
		markers,
	);
	expect(bus.updates).toHaveLength(updates);
	guard.answer((ids) => Object.fromEntries(ids.map((itemId) => [itemId, 0.9])));
	const calls = guard.requests.length;
	probe.before.length = 0;
	probe.after.length = 0;
	harness.faux.setResponses([fauxAssistantMessage([fauxText("done")], { stopReason: "stop" })]);
	await harness.session.prompt("recall after cancellation");
	expect(harness.errors).toEqual([]);
	expect(guard.requests).toHaveLength(calls + 1);
	expect(Object.keys(guard.requests.at(-1)?.body.questions ?? {})).toContain(id);
	expect(recallBlockOf(snapshot(probe.before[0]), snapshot(probe.after[0]))).toContain(BIG_TEXT);
});

test("a trusted project file that turns taiknr off leaves the output raw", async () => {
	mkdirSync(join(workDirectory, CONFIG_DIR_NAME), { recursive: true });
	writeFileSync(join(workDirectory, CONFIG_DIR_NAME, CONFIG_FILE_NAME), '{"enabled":false}');
	const { errors, faux, session } = await sessionHarness({ workDirectory, agentDirectory }, { projectTrusted: true });
	queueToolRun(faux);

	await session.prompt("run it");

	expect(errors).toEqual([]);
	expect(sideStoreBatches(session)).toEqual([]);
	expect(contextEdits(session)).toEqual([]);
	expect(projectedToolResult(session)?.content).toEqual([{ type: "text", text: BIG_TEXT }, IMAGE]);
	expect(guard.requests).toEqual([]);
});

test("a trusted project file that leaves taiknr on stubs the output", async () => {
	mkdirSync(join(workDirectory, CONFIG_DIR_NAME), { recursive: true });
	writeFileSync(join(workDirectory, CONFIG_DIR_NAME, CONFIG_FILE_NAME), '{"enabled":true}');
	const { errors, faux, session } = await sessionHarness({ workDirectory, agentDirectory }, { projectTrusted: true });
	queueToolRun(faux);

	await session.prompt("run it");

	expect(errors).toEqual([]);
	expect(sideStoreBatches(session)).toHaveLength(1);
	expect(contextEdits(session)).toHaveLength(1);
});

/** What a recall probe recorded, and the host API the test drives the tool set with. */
type RecallProbe = { before: string[]; after: string[]; api?: ExtensionAPI };

/** A probe loaded before taiknr: it owns both tools and snapshots what the event carried. */
function beforeProbe(state: RecallProbe): InlineExtension {
	return (pi) => {
		state.api = pi;
		pi.registerTool({
			name: "noop",
			label: "No Op",
			description: "Does nothing at all",
			parameters: { type: "object", properties: {} } as never,
			execute: async () => ({ content: [{ type: "text", text: "nothing" }], details: undefined }),
		});
		pi.on("context_with_system", (event) => {
			state.before.push(JSON.stringify(event.messages));
		});
	};
}

/** A probe loaded after taiknr: it snapshots the list the host is about to send. */
function afterProbe(state: RecallProbe): InlineExtension {
	return (pi) => {
		pi.on("context_with_system", (event) => {
			state.after.push(JSON.stringify(event.messages));
		});
	};
}

/** One message as a snapshot holds it: JSON, so an in-place mutation cannot pass vacuously. */
type SnapshotMessage = { role: string; content: string | { type: string; text?: string }[] };

const snapshot = (text: string): SnapshotMessage[] => JSON.parse(text) as SnapshotMessage[];

/** A message's blocks, with a string content read as one text block. */
function blocksOf(message: SnapshotMessage): { type: string; text?: string }[] {
	return typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
}

function userBlocks(messages: SnapshotMessage[]) {
	return messages.filter(({ role }) => role === "user").map(blocksOf);
}

function branchUserBlocks(session: AgentSession) {
	const messages = session.sessionManager
		.getBranch()
		.flatMap((entry) => (entry.type === "message" && entry.message.role === "user" ? [entry.message] : []));
	return userBlocks(snapshot(JSON.stringify(messages)));
}

/**
 * Assert one request's recall: every message untouched but the latest user message, which gains
 * exactly one trailing text block. Returns that block's text.
 */
function recallBlockOf(before: SnapshotMessage[], after: SnapshotMessage[]): string {
	expect(after).toHaveLength(before.length);
	const userIndex = before.findLastIndex(({ role }) => role === "user");
	expect(userIndex).toBeGreaterThanOrEqual(0);
	before.forEach((message, index) => {
		if (index !== userIndex) expect(after[index]).toEqual(message);
	});

	const beforeBlocks = blocksOf(before[userIndex]);
	const afterBlocks = blocksOf(after[userIndex]);
	expect(afterBlocks.slice(0, beforeBlocks.length)).toEqual(beforeBlocks);
	expect(afterBlocks).toHaveLength(beforeBlocks.length + 1);
	return afterBlocks[afterBlocks.length - 1].text ?? "";
}

/** Queue the turn whose reply calls `noop` and then stops, so the turn makes two requests. */
function queueNoopRun(faux: FauxProviderHandle): void {
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("noop", {}, { id: "call-2" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("done 2")], { stopReason: "stop" }),
	]);
}

/** A session whose archive holds one stubbed item, with a probe on each side of taiknr. */
async function recallSession(): Promise<{ probe: RecallProbe; harness: Harness }> {
	const probe: RecallProbe = { before: [], after: [] };
	const harness = await sessionHarness(
		{ workDirectory, agentDirectory },
		{ beforeTaiknr: [beforeProbe(probe)], afterTaiknr: [afterProbe(probe)] },
	);
	// The tool set starts narrow, so the `noop` the turn calls can join it mid-conversation.
	probe.api?.setActiveTools(["big_out"]);
	queueToolRun(harness.faux);
	await harness.session.prompt("run it");
	// Prompt 1's own requests are not the turn under test; only what the next prompt builds is compared.
	probe.before.length = 0;
	probe.after.length = 0;
	return { probe, harness };
}

test("recall reaches the request, and every system message stays where the host put it", async () => {
	const { probe, harness } = await recallSession();
	probe.api?.setActiveTools(["big_out", "noop"]);
	guard.answer((ids) => Object.fromEntries(ids.map((id) => [id, 0.9])));
	queueNoopRun(harness.faux);

	await harness.session.prompt("what did you see?");

	expect(harness.errors).toEqual([]);
	expect(probe.before).toHaveLength(2);
	expect(probe.after).toHaveLength(2);
	const requests = probe.before.map((before, index) => ({
		before: snapshot(before),
		after: snapshot(probe.after[index]),
	}));
	const blocks = requests.map(({ before, after }) => recallBlockOf(before, after));

	expect(requests[0].before.some(({ role }, index) => index > 0 && role === "system")).toBe(true);
	expect(blocks[0].startsWith("<recalled_context>")).toBe(true);
	expect(blocks[0]).toContain(BIG_TEXT);
	expect(blocks[1]).toBe(blocks[0]);
});

test("a recall request writes nothing, and one turn under one key makes one classifier call", async () => {
	const { probe, harness } = await recallSession();
	probe.api?.setActiveTools(["big_out", "noop"]);
	guard.answer((ids) => Object.fromEntries(ids.map((id) => [id, 0.9])));
	const batches = sideStoreBatches(harness.session);
	const edits = contextEdits(harness.session);
	const calls = guard.requests.length;
	queueNoopRun(harness.faux);

	await harness.session.prompt("what did you see?");

	expect(harness.errors).toEqual([]);
	expect(sideStoreBatches(harness.session)).toEqual(batches);
	expect(contextEdits(harness.session)).toEqual(edits);
	expect(guard.requests).toHaveLength(calls + 1);
});

test("a classifier that never answers fails open, and stubbing carries on", async () => {
	writeClassifierAgentConfig(agentDirectory, { classifierTimeoutMs: 50 });
	guard.answer("hang");
	const { errors, faux, session } = await sessionHarness({ workDirectory, agentDirectory });
	queueToolRun(faux);
	await session.prompt("run it");
	let transcript: TranscriptContext | undefined;
	faux.setResponses([
		(context) => {
			transcript = context;
			return fauxAssistantMessage([fauxText("done 2")], { stopReason: "stop" });
		},
	]);
	const calls = guard.requests.length;

	await session.prompt("what did you see?");
	const branchUsers = branchUserBlocks(session);

	expect(errors).toEqual([]);
	if (transcript === undefined) throw new Error("missing provider transcript");
	expect(userBlocks(snapshot(JSON.stringify(transcript.messages)))).toEqual(branchUsers);
	expect(guard.requests).toHaveLength(calls + 1);

	queueToolRun(faux);
	await session.prompt("run it again");

	expect(errors).toEqual([]);
	expect(sideStoreBatches(session)).toHaveLength(2);
});

/** One field report as it crossed the Jefferson bus, by the field name the registration declares. */
type BusUpdate = { extension: string; field: string; value: unknown };

/** One thing the recorder logged, in arrival order: a marker an extension fired, or one posted field. */
type BusEvent = { kind: "update"; update: BusUpdate } | { kind: "marker"; event: string };

/** What crossed the Jefferson bus, in the order it arrived. */
type BusRecord = { registrations: unknown[]; updates: BusUpdate[]; order: string[]; events: BusEvent[] };

/** An empty recorder, for a case that watches its own bus. */
function newBus(): BusRecord {
	return { registrations: [], updates: [], order: [], events: [] };
}

/** An extension loaded after taiknr that records the bus from its factory body. */
function busListener(state: BusRecord): InlineExtension {
	return (pi) => {
		// Subscribed in the factory body: an afterTaiknr extension's session_start runs after taiknr's,
		// so a subscription made there would miss the registration and the opening values.
		pi.events.on("jefferson:registration", (data) => {
			state.registrations.push(data);
			state.order.push("registration");
		});
		pi.events.on("jefferson:update", (data) => {
			state.updates.push(data as BusUpdate);
			state.events.push({ kind: "update", update: data as BusUpdate });
			state.order.push("update");
		});
	};
}

/** An extension loaded before taiknr that logs each of the four lifecycle markers it reads its log by. */
function markerListener(state: BusRecord): InlineExtension {
	return (pi) => {
		const mark = (event: string): void => {
			state.events.push({ kind: "marker", event });
		};
		pi.on("session_compact", () => mark("session_compact"));
		pi.on("turn_end", () => mark("turn_end"));
		pi.on("before_agent_start", () => mark("before_agent_start"));
		pi.on("agent_settled", () => mark("agent_settled"));
	};
}

/** One point on a case's log: a lifecycle marker, or one whole figure push. */
type LogEntry = { kind: "marker"; event: string } | { kind: "push"; figures: Record<string, unknown> };

/** The log as markers and whole pushes, so a case can ask what followed what. */
function logOf(state: BusRecord): LogEntry[] {
	const found: LogEntry[] = [];
	let figures: Record<string, unknown> | undefined;
	const flush = (): void => {
		if (figures !== undefined) found.push({ kind: "push", figures });
		figures = undefined;
	};
	for (const event of state.events) {
		if (event.kind === "marker") {
			flush();
			found.push(event);
			continue;
		}
		// A field posted twice starts a new push: every push carries each of the seventeen exactly once.
		if (figures !== undefined && figures[event.update.field] !== undefined) flush();
		figures = figures ?? {};
		figures[event.update.field] = event.update.value;
	}
	flush();
	return found;
}

/** Every figure push the case logged, in order: a push carrying the seventeen is a figure set, not an indicator. */
function pushesIn(state: BusRecord): Record<string, unknown>[] {
	return logOf(state).flatMap((entry) =>
		entry.kind === "push" && entry.figures.contextTokens !== undefined ? [entry.figures] : [],
	);
}

/** The figure pushes logged after the n-th marker named `event`, up to the next marker. */
function pushesAfter(state: BusRecord, event: string, occurrence = 1): Record<string, unknown>[] {
	const log = logOf(state);
	const markers = log.flatMap((entry, index) => (entry.kind === "marker" && entry.event === event ? [index] : []));
	const start = markers[occurrence - 1];
	if (start === undefined) return [];
	const found: Record<string, unknown>[] = [];
	for (const entry of log.slice(start + 1)) {
		if (entry.kind === "marker") break;
		if (entry.figures.contextTokens !== undefined) found.push(entry.figures);
	}
	return found;
}

/** The first push logged after the n-th marker named `event`. */
function pushAfter(state: BusRecord, event: string, occurrence = 1): Record<string, unknown> | undefined {
	return pushesAfter(state, event, occurrence)[0];
}

/** The last figure push logged before the first marker named `event`. */
function pushBefore(state: BusRecord, event: string): Record<string, unknown> | undefined {
	const log = logOf(state);
	const start = log.findIndex((entry) => entry.kind === "marker" && entry.event === event);
	if (start < 0) return undefined;
	const before = log
		.slice(0, start)
		.flatMap((entry) => (entry.kind === "push" && entry.figures.contextTokens !== undefined ? [entry.figures] : []));
	return before.at(-1);
}

/** The first figure push logged after the first marker named `event` that follows the marker `after`. */
function pushAfterMarker(state: BusRecord, event: string, after: string): Record<string, unknown> | undefined {
	const log = logOf(state);
	const start = log.findIndex((entry) => entry.kind === "marker" && entry.event === after);
	const found = log.findIndex((entry, index) => index > start && entry.kind === "marker" && entry.event === event);
	if (start < 0 || found < 0) return undefined;
	const push = log.slice(found + 1).find((entry) => entry.kind === "push" && entry.figures.contextTokens !== undefined);
	return push?.kind === "push" ? push.figures : undefined;
}

/** The last figure push the case logged. */
function lastPush(state: BusRecord): Record<string, unknown> | undefined {
	return pushesIn(state).at(-1);
}

/** The compaction results pi reported, one per real cut: a no-op cut carries no result. */
function watchCompactions(session: AgentSession): CompactionResult[] {
	const results: CompactionResult[] = [];
	session.subscribe((event) => {
		if (event.type === "compaction_end" && event.result !== undefined) results.push(event.result);
	});
	return results;
}

/** pi's own post-compaction estimate at a compaction entry: the oracle for this file, no `src/` import. */
function piEstimateAt(branch: SessionEntry[], compactionId: string): number {
	const messages = buildSessionProjection(branch, compactionId).messages;
	return messages.reduce((sum: number, message) => sum + estimateTokens(message), 0);
}

/** pi's own settled count of the branch's last valid response, or undefined when there is none. */
function piCount(branch: SessionEntry[]): number | undefined {
	const usage = getLastAssistantUsage(branch);
	return usage === undefined ? undefined : calculateContextTokens(usage);
}

/** A branch entry's position, the index space a compaction's kept boundary is compared in. */
function positionOf(branch: readonly SessionEntry[], id: string | null): number {
	return id === null ? branch.length : branch.findIndex((entry) => entry.id === id);
}

/** The branch's compaction entries, in branch order. */
function compactionsOf(branch: readonly SessionEntry[]): { id: string; firstKeptEntryId: string }[] {
	return branch.flatMap((entry) =>
		entry.type === "compaction" ? [{ id: entry.id, firstKeptEntryId: entry.firstKeptEntryId }] : [],
	);
}

/** An extension that proposes a compaction entry at the settlement boundary, a boundary-proposed cut. */
function boundaryCompactor(): InlineExtension {
	return (pi) => {
		pi.on("agent_before_settle", (event, ctx) => {
			const lastAssistant = ctx.sessionManager
				.getBranch()
				.findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
			if (lastAssistant === undefined) return;
			return {
				entries: [
					...event.entries,
					{ type: "compaction" as const, summary: "boundary summary", firstKeptEntryId: lastAssistant.id },
				],
			};
		});
	};
}

/** The last value posted for one field, or `undefined` when nothing ever was. */
function lastField(state: BusRecord, field: string): unknown {
	return state.updates.filter((update) => update.field === field).at(-1)?.value;
}

/** The archive's item count as the figures post it: the measured and the estimated census summed. */
function postedItems(state: BusRecord): number {
	return Number(lastField(state, "sizesMeasured") ?? 0) + Number(lastField(state, "sizesEstimated") ?? 0);
}

/** The values one field was posted at, in the order they crossed the bus. */
function postedValues(state: BusRecord, field: string): unknown[] {
	return state.updates.filter((update) => update.field === field).map(({ value }) => value);
}

/** An extension that proposes a boundary entry pi cannot apply, so pi discards the whole boundary. */
function discardingCompetitor(): InlineExtension {
	return (pi) => {
		pi.on("agent_before_settle", (event) => ({
			entries: [
				...event.entries,
				{ type: "context_edit" as const, targetId: "no-such-entry", replacement: { content: [] } },
			],
		}));
	};
}

/** The one bus session a case watches: its recorder, and the harness that ran it. */
function busSession(
	options: {
		afterTaiknr?: InlineExtension[];
		beforeTaiknr?: InlineExtension[];
		initialModel?: "active" | "listed";
		settings?: Parameters<typeof SettingsManager.inMemory>[0];
	} = {},
) {
	const bus = newBus();
	return {
		bus,
		session: sessionHarness(
			{ workDirectory, agentDirectory },
			{
				...options,
				// The marker extension loads before taiknr, so a `session_compact` marker precedes taiknr's push.
				beforeTaiknr: [...(options.beforeTaiknr ?? []), markerListener(bus)],
				afterTaiknr: [...(options.afterTaiknr ?? []), busListener(bus)],
			},
		),
	};
}

/** One settled tool run and one more prompt: the two prompts the compaction case needs. */
async function runTwoPrompts(harness: Harness): Promise<void> {
	queueToolRun(harness.faux);
	await harness.session.prompt("run it");
	harness.faux.setResponses([fauxAssistantMessage([fauxText("done 2")], { stopReason: "stop" })]);
	await harness.session.prompt("one more");
}

test("a tree jump re-posts the archive's item count after the branch drops the item", async () => {
	const { bus, session } = busSession();
	const { errors, faux, session: agent } = await session;
	queueToolRun(faux);

	await agent.prompt("run it");

	expect(errors).toEqual([]);
	expect(bus.order[0]).toBe("registration");
	expect(bus.registrations).toHaveLength(1);
	expect(postedItems(bus)).toBe(1);

	await agent.navigateTree(latestToolResultEntryId(agent), { summarize: false });

	expect(errors).toEqual([]);
	expect(postedItems(bus)).toBe(0);
});

test("the pending-archive figure holds from the first staged output until a response carries the stub", async () => {
	const { bus, session } = busSession();
	const { errors, faux, session: agent } = await session;
	queueToolRun(faux);

	await agent.prompt("run it");

	expect(errors).toEqual([]);
	const [[output]] = readArchiveBatchesFromBranch(agent.sessionManager.getBranch());
	const stored = output === undefined ? undefined : asArchivedItem(output);
	if (stored === undefined) throw new Error("expected the settled run's item in the side store");
	const held = stored.outputSize - stored.stubSize;
	expect(held).toBeGreaterThan(0);
	// Posted while the tool result was pending, and still posted once the settlement committed it: the
	// context figure carries the full output until the next round's first response arrives.
	expect(postedValues(bus, "pendingArchive").filter((value) => value === held).length).toBeGreaterThan(1);
	expect(lastField(bus, "pendingArchive")).toBe(held);

	const before = bus.updates.length;
	faux.setResponses([fauxAssistantMessage([fauxText("done 2")], { stopReason: "stop" })]);
	await agent.prompt("one more");

	const after = bus.updates
		.slice(before)
		.filter((update) => update.field === "pendingArchive")
		.map(({ value }) => value);
	// The push before the response still carries the full output, and the one after it carries the stub.
	expect(after[0]).toBe(held);
	expect(after.at(-1)).toBe(0);
});

test("a compaction after a discarded boundary re-posts the archive as the branch now carries it", async () => {
	const { bus, session } = busSession({
		afterTaiknr: [discardingCompetitor()],
		settings: { compaction: { enabled: false, keepRecentTokens: 0 } },
	});
	const harness = await session;

	await runTwoPrompts(harness);

	// The discarded boundary is the evidence: the store gained the item, and the branch never did.
	expect(harness.errors).toHaveLength(2);
	for (const entry of harness.errors as { event: string; error: string }[]) {
		expect(entry.event).toBe("agent_before_settle");
		expect(entry.error.startsWith("Invalid boundary entries")).toBe(true);
	}
	expect(postedItems(bus)).toBe(1);

	harness.faux.setResponses([
		fauxAssistantMessage([fauxText("history summary")], { stopReason: "stop" }),
		fauxAssistantMessage([fauxText("turn prefix summary")], { stopReason: "stop" }),
	]);
	await harness.session.compact();

	expect(harness.errors).toHaveLength(2);
	expect(postedItems(bus)).toBe(0);
});

test("a recall turn re-posts the decision indicator, running with its ids and then idle", async () => {
	const bus = newBus();
	const probe: RecallProbe = { before: [], after: [] };
	const { errors, faux, session } = await sessionHarness(
		{ workDirectory, agentDirectory },
		{ beforeTaiknr: [beforeProbe(probe)], afterTaiknr: [afterProbe(probe), busListener(bus)] },
	);
	probe.api?.setActiveTools(["big_out"]);
	queueToolRun(faux);
	await session.prompt("run it");
	probe.api?.setActiveTools(["big_out", "noop"]);
	guard.answer((ids) => Object.fromEntries(ids.map((id) => [id, 0.9])));
	const posted = bus.updates.length;
	queueNoopRun(faux);

	await session.prompt("what did you see?");

	const turn = bus.updates.slice(posted);
	const running = turn.findIndex(({ field, value }) => field === "recallRunning" && value === true);
	expect(errors).toEqual([]);
	expect(running).toBeGreaterThanOrEqual(0);
	// The ids follow their own flag within one push, and the turn ends with the scoring not running.
	const ids = turn.slice(running).find(({ field }) => field === "recallIds");
	expect(Number(ids?.value)).toBeGreaterThan(0);
	expect(turn.filter(({ field }) => field === "recallRunning").at(-1)?.value).toBe(false);
});

test("with the instruments switch off nothing crosses the bus, and recall still runs", async () => {
	writeClassifierAgentConfig(agentDirectory, { jeffersonInstruments: false });
	const bus = newBus();
	const probe: RecallProbe = { before: [], after: [] };
	const { errors, faux, session } = await sessionHarness(
		{ workDirectory, agentDirectory },
		{ beforeTaiknr: [beforeProbe(probe)], afterTaiknr: [afterProbe(probe), busListener(bus)] },
	);
	probe.api?.setActiveTools(["big_out"]);
	queueToolRun(faux);
	await session.prompt("run it");
	probe.api?.setActiveTools(["big_out", "noop"]);
	guard.answer((ids) => Object.fromEntries(ids.map((id) => [id, 0.9])));
	const calls = guard.requests.length;
	queueNoopRun(faux);

	await session.prompt("what did you see?");

	expect(errors).toEqual([]);
	expect(guard.requests.length).toBeGreaterThan(calls);
	expect(bus.registrations).toEqual([]);
	expect(bus.updates).toEqual([]);
});

test("publishing on and off archive, hydrate, and recall the same item with equal measurement metadata", async () => {
	const metadata: unknown[] = [];
	for (const jeffersonInstruments of [true, false]) {
		writeClassifierAgentConfig(agentDirectory, { jeffersonInstruments, disabledModels: ["faux/listed"] });
		const probe: RecallProbe = { before: [], after: [] };
		const { errors, faux, session } = await sessionHarness(
			{ workDirectory, agentDirectory },
			{ beforeTaiknr: [beforeProbe(probe)], afterTaiknr: [afterProbe(probe)] },
		);
		queueToolRun(faux);
		await session.prompt("archive");
		const id = latestToolResultEntryId(session);
		const batch = sideStoreBatches(session).flat();
		expect(batch).toHaveLength(1);
		expect(batch[0].id).toBe(id);
		expect(contextEdits(session).map(({ targetId }) => targetId)).toEqual([id]);
		expect(roundRecords(session)).toHaveLength(1);
		const { outputSize, stubSize, measured, cacheWriteCost, stubbedAtTurn } = batch[0];
		metadata.push({ outputSize, stubSize, measured, cacheWriteCost, stubbedAtTurn });
		await session.setModel(fauxModel(faux, "listed"));
		await session.setModel(fauxModel(faux, "active"));
		guard.answer((ids) => Object.fromEntries(ids.map((itemId) => [itemId, 0.9])));
		const calls = guard.requests.length;
		probe.before.length = 0;
		probe.after.length = 0;
		faux.setResponses([fauxAssistantMessage([fauxText("done")], { stopReason: "stop" })]);
		await session.prompt("recall");
		expect(errors).toEqual([]);
		expect(guard.requests).toHaveLength(calls + 1);
		expect(recallBlockOf(snapshot(probe.before[0]), snapshot(probe.after[0]))).toContain(id);
		expect(
			readArchiveBatchesFromBranch(session.sessionManager.getBranch())
				.flat()
				.map((entry) => entry.id),
		).toEqual([id]);
	}
	expect(metadata[1]).toEqual(metadata[0]);
});

test("the same flow with the switch on publishes the registration and the recall ids", async () => {
	writeClassifierAgentConfig(agentDirectory, { jeffersonInstruments: true });
	const bus = newBus();
	const probe: RecallProbe = { before: [], after: [] };
	const { errors, faux, session } = await sessionHarness(
		{ workDirectory, agentDirectory },
		{ beforeTaiknr: [beforeProbe(probe)], afterTaiknr: [afterProbe(probe), busListener(bus)] },
	);
	probe.api?.setActiveTools(["big_out"]);
	queueToolRun(faux);
	await session.prompt("run it");
	probe.api?.setActiveTools(["big_out", "noop"]);
	guard.answer((ids) => Object.fromEntries(ids.map((id) => [id, 0.9])));
	const calls = guard.requests.length;
	queueNoopRun(faux);

	await session.prompt("what did you see?");

	expect(errors).toEqual([]);
	expect(guard.requests.length).toBeGreaterThan(calls);
	expect(bus.registrations).toHaveLength(1);
	expect(postedValues(bus, "recallIds").some((value) => Number(value) > 0)).toBe(true);
});

// --- the context figure across a compaction ---------------------------------------------------------

test("a manual compaction after a settlement pushes pi's estimate, then holds it until the reply", async () => {
	const { bus, session } = busSession({ settings: { compaction: { enabled: false, keepRecentTokens: 0 } } });
	const { errors, faux, session: agent } = await session;
	const compactions = watchCompactions(agent);
	queueToolRun(faux);

	await agent.prompt("run it");

	expect(errors).toEqual([]);
	const [[output]] = readArchiveBatchesFromBranch(agent.sessionManager.getBranch());
	const stored = output === undefined ? undefined : asArchivedItem(output);
	if (stored === undefined) throw new Error("expected the settled run's item in the side store");
	const held = stored.outputSize - stored.stubSize;
	expect(held).toBeGreaterThan(0);
	expect(lastPush(bus)?.pendingArchive).toBe(held);

	faux.setResponses([
		fauxAssistantMessage([fauxText("history summary")], { stopReason: "stop" }),
		fauxAssistantMessage([fauxText("turn prefix summary")], { stopReason: "stop" }),
	]);
	const result = await agent.compact();

	// The precondition this fixture depends on: pi reported its own estimate for the cut it made.
	expect(typeof result.estimatedTokensAfter).toBe("number");
	expect(compactions).toHaveLength(1);
	const pushed = pushAfter(bus, "session_compact");
	expect(pushed?.contextTokens).toBe(result.estimatedTokensAfter);
	// The item's stub edit sits before the compaction, so nothing is left to drop from the figure.
	expect(pushed?.pendingArchive).toBe(0);

	// The next request's push holds the estimate: no valid reply has landed yet.
	const before = pushesIn(bus).length;
	faux.setResponses([fauxAssistantMessage([fauxText("done 2")], { stopReason: "stop" })]);
	await agent.prompt("one more");

	const after = pushesIn(bus).slice(before);
	expect(after.length).toBeGreaterThan(0);
	expect(after[0]?.contextTokens).toBe(result.estimatedTokensAfter);
	// The reply's own settled count is what the last push carries.
	expect(lastPush(bus)?.contextTokens).toBe(piCount(agent.sessionManager.getBranch()));
});

test("a threshold compaction mid-run pushes pi's estimate and keeps the output it left in place", async () => {
	const { bus, session } = busSession({
		settings: { compaction: { enabled: true, reserveTokens: 126_000, keepRecentTokens: 0 } },
	});
	const { errors, faux, session: agent } = await session;
	const results = watchCompactions(agent);

	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("big_out", {}, { id: "call-1" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("turn prefix summary")], { stopReason: "stop" }),
		fauxAssistantMessage([fauxText("done")], { stopReason: "stop" }),
	]);
	await agent.prompt("run it");

	expect(errors).toEqual([]);
	// The preconditions this fixture depends on: one cut, keeping the run's tool result after its boundary.
	const branch = agent.sessionManager.getBranch();
	const compactions = compactionsOf(branch);
	expect(compactions).toHaveLength(1);
	expect(results).toHaveLength(1);
	const firstKept = compactions[0]?.firstKeptEntryId ?? null;
	expect(positionOf(branch, firstKept)).toBeLessThan(positionOf(branch, latestToolResultEntryId(agent)));
	const estimate = results[0]?.estimatedTokensAfter;
	expect(typeof estimate).toBe("number");

	// The compaction's own push carries pi's estimate, and the next request's push holds it.
	const [, requestPush] = pushesAfter(bus, "session_compact");
	expect(pushAfter(bus, "session_compact")?.contextTokens).toBe(estimate);
	expect(requestPush?.contextTokens).toBe(estimate);
	// The reply's own settled count replaces it at that reply's turn_end push.
	expect(pushAfterMarker(bus, "turn_end", "session_compact")?.contextTokens).toBe(piCount(branch));

	// The output this compaction kept still counts, at every push from before the cut onward.
	const beforeCut = pushBefore(bus, "session_compact")?.pendingArchive;
	expect(Number(beforeCut)).toBeGreaterThan(0);
	expect(pushAfter(bus, "session_compact")?.pendingArchive).toBe(beforeCut);
	expect(pushAfterMarker(bus, "turn_end", "session_compact")?.pendingArchive).toBe(beforeCut);
	expect(lastPush(bus)?.pendingArchive).toBe(beforeCut);
});

test("a pre-settle compaction that summarizes a pending output drops it from the figure and commits it", async () => {
	const { bus, session } = busSession({
		settings: { compaction: { enabled: true, reserveTokens: 123_000, keepRecentTokens: 0 } },
	});
	const { errors, faux, session: agent } = await session;
	const results = watchCompactions(agent);

	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("big_out", {}, { id: "call-1" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("z".repeat(40_000))], { stopReason: "stop" }),
		fauxAssistantMessage([fauxText("history summary")], { stopReason: "stop" }),
		fauxAssistantMessage([fauxText("spare")], { stopReason: "stop" }),
	]);
	await agent.prompt("run it");

	expect(errors).toEqual([]);
	// The preconditions this fixture depends on: one cut, and it summarized the run's own tool result.
	const branch = agent.sessionManager.getBranch();
	const compactions = compactionsOf(branch);
	expect(compactions).toHaveLength(1);
	expect(results).toHaveLength(1);
	const toolResultId = latestToolResultEntryId(agent);
	const firstKept = compactions[0]?.firstKeptEntryId ?? null;
	expect(positionOf(branch, toolResultId)).toBeLessThan(positionOf(branch, firstKept));
	expect(typeof results[0]?.estimatedTokensAfter).toBe("number");

	// The count resets to pi's estimate at the cut, and the summarized output stops counting there.
	expect(pushAfter(bus, "session_compact")?.contextTokens).toBe(results[0]?.estimatedTokensAfter);
	expect(pushAfter(bus, "session_compact")?.pendingArchive).toBe(0);
	expect(lastPush(bus)?.pendingArchive).toBe(0);

	// The item still commits: it was summarized, not dropped.
	expect(sideStoreBatches(agent).map((batch) => batch.map(({ id }) => id))).toEqual([[toolResultId]]);
});

test("two compactions before settlement drop the figure to nothing and commit only what survived", async () => {
	const { bus, session } = busSession({
		settings: { compaction: { enabled: true, reserveTokens: 124_500, keepRecentTokens: 0 } },
	});
	const { errors, faux, session: agent } = await session;
	const results = watchCompactions(agent);

	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("big_out", {}, { id: "call-1" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("w".repeat(8_000)), fauxToolCall("big_out", {}, { id: "call-2" })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage([fauxText("first summary")], { stopReason: "stop" }),
		// A factory, not a prebuilt message: pi stamps a prebuilt reply when it is built and then skips a
		// reply stamped at or before the latest compaction, so the second cut would never fire.
		async () => {
			await new Promise((resolve) => setTimeout(resolve, 10));
			return fauxAssistantMessage([fauxText("q".repeat(40_000))], { stopReason: "stop" });
		},
		fauxAssistantMessage([fauxText("second summary")], { stopReason: "stop" }),
		fauxAssistantMessage([fauxText("spare")], { stopReason: "stop" }),
	]);
	await agent.prompt("run it");

	expect(errors).toEqual([]);
	const branch = agent.sessionManager.getBranch();
	const compactions = compactionsOf(branch);
	const toolResults = branch.flatMap((entry) =>
		entry.type === "message" && entry.message.role === "toolResult" ? [entry.id] : [],
	);
	// The preconditions this fixture depends on: two cuts, and each tool result's position against them.
	expect(compactions).toHaveLength(2);
	expect(results).toHaveLength(2);
	expect(toolResults).toHaveLength(2);
	const [firstResult, secondResult] = toolResults;
	expect(positionOf(branch, firstResult)).toBeLessThan(positionOf(branch, compactions[0]?.firstKeptEntryId ?? null));
	expect(positionOf(branch, compactions[0]?.firstKeptEntryId ?? null)).toBeLessThan(positionOf(branch, secondResult));
	expect(positionOf(branch, secondResult)).toBeLessThan(positionOf(branch, compactions[1]?.firstKeptEntryId ?? null));

	// Each cut's own push carries its own estimate.
	expect(pushAfter(bus, "session_compact", 1)?.contextTokens).toBe(results[0]?.estimatedTokensAfter);
	expect(pushAfter(bus, "session_compact", 2)?.contextTokens).toBe(results[1]?.estimatedTokensAfter);

	// The first cut dropped exactly one of the two staged outputs, and the second dropped the other.
	const afterFirst = Number(pushAfter(bus, "turn_end", 1)?.pendingArchive);
	const afterSecond = Number(pushAfter(bus, "turn_end", 2)?.pendingArchive);
	expect(afterSecond).toBeGreaterThan(afterFirst);
	expect(pushAfter(bus, "session_compact", 1)?.pendingArchive).toBe(afterSecond - afterFirst);
	expect(pushAfter(bus, "session_compact", 2)?.pendingArchive).toBe(0);
	expect(lastPush(bus)?.pendingArchive).toBe(0);

	// Only the output the second cut kept was still pending when the run settled.
	expect(sideStoreBatches(agent).flatMap((batch) => batch.map(({ id }) => id))).toEqual([secondResult]);
});

test("a compaction another extension proposes at the boundary still moves the context figure", async () => {
	const { bus, session } = busSession({ afterTaiknr: [boundaryCompactor()] });
	const { errors, faux, session: agent } = await session;
	queueToolRun(faux);

	await agent.prompt("run it");

	expect(errors).toEqual([]);
	const branch = agent.sessionManager.getBranch();
	const compactions = compactionsOf(branch);
	expect(compactions).toHaveLength(1);
	// No `session_compact` ever fired: the entry was proposed at the boundary, not cut by pi.
	expect(logOf(bus).some((entry) => entry.kind === "marker" && entry.event === "session_compact")).toBe(false);

	const settled = pushAfter(bus, "agent_settled");
	expect(settled?.contextTokens).toBe(piEstimateAt(branch, compactions[0].id));
	// taiknr's own stub edit was among the drafts the compaction followed, so nothing is left to drop.
	expect(settled?.pendingArchive).toBe(0);
});

test("a compaction proposed before taiknr's drafts counts the just-committed item until a reply", async () => {
	const { bus, session } = busSession({ beforeTaiknr: [boundaryCompactor()] });
	const { errors, faux, session: agent } = await session;
	queueToolRun(faux);

	await agent.prompt("run it");

	expect(errors).toEqual([]);
	const branch = agent.sessionManager.getBranch();
	const compactions = compactionsOf(branch);
	expect(compactions).toHaveLength(1);
	const settled = pushAfter(bus, "agent_settled");
	expect(settled?.contextTokens).toBe(piEstimateAt(branch, compactions[0].id));
	// The known limit: the compaction landed before the stub edit, so the item counts until a reply.
	expect(Number(settled?.pendingArchive)).toBeGreaterThan(0);

	const before = pushesIn(bus).length;
	faux.setResponses([fauxAssistantMessage([fauxText("done 2")], { stopReason: "stop" })]);
	await agent.prompt("one more");

	expect(errors).toEqual([]);
	expect(pushesIn(bus).length).toBeGreaterThan(before);
	expect(lastPush(bus)?.pendingArchive).toBe(0);
});

test("listed session opens the bus, freezes it through a prompt, and refreshes on activation", async () => {
	writeClassifierAgentConfig(agentDirectory, { disabledModels: ["faux/listed"] });
	const { bus, session } = busSession({ initialModel: "listed" });
	const { errors, faux, session: agent } = await session;
	expect(bus.registrations).toHaveLength(1);
	expect(bus.order).toEqual(["registration", ...Array(19).fill("update")]);
	const opening = [...bus.updates];
	queueToolRun(faux);
	await agent.prompt("run while listed");
	expect(bus.updates).toEqual(opening);
	expect(sideStoreBatches(agent)).toEqual([]);
	expect(contextEdits(agent)).toEqual([]);
	await agent.setModel(fauxModel(faux, "active"));
	expect(bus.registrations).toHaveLength(1);
	expect(bus.updates).toHaveLength(38);
	expect(errors).toEqual([]);
});

test("listed gap preserves live accrual and pending image through resume", async () => {
	writeClassifierAgentConfig(agentDirectory, { disabledModels: ["faux/listed"] });
	let provider: FauxProviderHandle;
	const seed: InlineExtension = (pi) => {
		pi.on("session_start", () =>
			pi.appendEntry(TAIKNR_ROUND_RECORD_TYPE, {
				deltas: { ...emptyState().round, heldBack: 300 },
				path: { turnOrdinal: 0, recalledTurns: {} },
			}),
		);
	};
	const switchAfterTool: InlineExtension = (pi) => {
		pi.on("turn_end", async (event) => {
			if (event.toolResults.some(({ toolCallId }) => toolCallId === "second-tool"))
				await pi.setModel(fauxModel(provider, "listed"));
		});
	};
	const { bus, session } = busSession({ initialModel: "listed", beforeTaiknr: [seed], afterTaiknr: [switchAfterTool] });
	const { errors, faux, session: agent, state } = await session;
	provider = faux;
	expect(lastField(bus, "tokensHeldBack")).toBe(300);
	await agent.setModel(fauxModel(faux, "active"));
	expect(lastField(bus, "tokensHeldBack")).toBe(300);
	queueToolRun(faux);
	await agent.prompt("first tool");
	const first = sideStoreBatches(agent)[0][0];
	const held = first.outputSize - first.stubSize;
	expect(held).toBeGreaterThan(0);
	const rounds = roundRecords(agent).length;
	const batches = sideStoreBatches(agent).length;
	state.abortInTool = true;
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("big_out", {}, { id: "second-tool" })], { stopReason: "toolUse" }),
	]);
	await agent.prompt("second tool");
	const pending = latestToolResultEntryId(agent);
	expect(roundRecords(agent)).toHaveLength(rounds);
	expect(sideStoreBatches(agent)).toHaveLength(batches);
	await agent.setModel(fauxModel(faux, "active"));
	expect(lastField(bus, "tokensHeldBack")).toBe(300 + held);
	expect(Number(lastField(bus, "pendingArchive"))).toBeGreaterThan(0);
	state.abortInTool = false;
	faux.setResponses([fauxAssistantMessage([fauxText("done")], { stopReason: "stop" })]);
	await agent.prompt("settle pending");
	const last = roundRecords(agent).at(-1);
	if (!isValidRoundRecord(last)) throw new Error("invalid final round");
	expect(last.deltas.heldBack).toBe(2 * held);
	expect(lastField(bus, "tokensHeldBack")).toBe(300 + 2 * held);
	expect(
		sideStoreBatches(agent)
			.flat()
			.filter(({ id }) => id === pending),
	).toHaveLength(1);
	expect(contextEdits(agent).find(({ targetId }) => targetId === pending)?.replacement?.content).toContainEqual(IMAGE);
	expect(errors).toEqual([]);
});

test("fresh provider lifetimes isolate failed eligible and listed starts", async () => {
	writeClassifierAgentConfig(agentDirectory, { disabledModels: ["faux/listed"] });
	const prior = busSession();
	expect((await prior.session).errors).toEqual([]);
	expect(prior.bus.registrations).toHaveLength(1);
	const cause = new Error("initial branch failed");
	let restore: (() => void) | undefined;
	const fail: InlineExtension = (pi) => {
		pi.on("session_start", (_event, ctx) => {
			const manager = ctx.sessionManager;
			const original = manager.getBranch;
			let failed = false;
			manager.getBranch = () => {
				if (!failed) {
					failed = true;
					throw cause;
				}
				return original.call(manager);
			};
			restore = () => {
				manager.getBranch = original;
			};
		});
	};
	const recover: InlineExtension = (pi) => {
		pi.on("session_start", () => restore?.());
	};
	const failed = busSession({ beforeTaiknr: [fail], afterTaiknr: [recover] });
	const broken = await failed.session;
	expect(failed.bus.registrations).toEqual([]);
	expect(failed.bus.updates).toEqual([]);
	expect(broken.errors).toHaveLength(1);
	expect(broken.errors[0]).toMatchObject({
		event: "session_start",
		error: expect.stringContaining("Conversation activation restore failed at session_start for faux/active"),
	});
	const fresh = busSession({ initialModel: "listed" });
	expect((await fresh.session).errors).toEqual([]);
	expect(fresh.bus.registrations).toHaveLength(1);
	expect(fresh.bus.updates).toHaveLength(19);
});
