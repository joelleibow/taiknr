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
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CONFIG_FILE_NAME } from "../../../src/config/taiknr-config.js";
import { type ArchivedItem, asArchivedItem } from "../../../src/domain/archived-output.js";
import { isValidRoundRecord, TAIKNR_ROUND_RECORD_TYPE } from "../../../src/domain/conversation-record.js";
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

/** Queue the two responses a settled tool run needs: the call, then the turn that settles it. */
function queueToolRun(faux: FauxProviderHandle): void {
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("big_out", {}, { id: "call-1" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("done")], { stopReason: "stop" }),
	]);
}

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

	expect(errors).toEqual([]);
	expect(JSON.stringify(transcript)).not.toContain("<recalled_context>");
	expect(guard.requests).toHaveLength(calls + 1);

	queueToolRun(faux);
	await session.prompt("run it again");

	expect(errors).toEqual([]);
	expect(sideStoreBatches(session)).toHaveLength(2);
});

/** One field report as it crossed the Jefferson bus, by the field name the registration declares. */
type BusUpdate = { extension: string; field: string; value: unknown };

/** What crossed the Jefferson bus, in the order it arrived. */
type BusRecord = { registrations: unknown[]; updates: BusUpdate[]; order: string[] };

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
			state.order.push("update");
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
	options: { afterTaiknr?: InlineExtension[]; settings?: Parameters<typeof SettingsManager.inMemory>[0] } = {},
) {
	const bus: BusRecord = { registrations: [], updates: [], order: [] };
	return {
		bus,
		session: sessionHarness(
			{ workDirectory, agentDirectory },
			{ ...options, afterTaiknr: [...(options.afterTaiknr ?? []), busListener(bus)] },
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
	const bus: BusRecord = { registrations: [], updates: [], order: [] };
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
	const bus: BusRecord = { registrations: [], updates: [], order: [] };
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

test("the same flow with the switch on publishes the registration and the recall ids", async () => {
	writeClassifierAgentConfig(agentDirectory, { jeffersonInstruments: true });
	const bus: BusRecord = { registrations: [], updates: [], order: [] };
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
