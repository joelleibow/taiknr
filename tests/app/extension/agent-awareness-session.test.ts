import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
	type FauxProviderHandle,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	getCurrentSystemMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { type AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AGENT_AWARENESS } from "../../../src/domain/agent-awareness.js";
import { TAIKNR_ROUND_RECORD_TYPE } from "../../../src/domain/conversation-record.js";
import {
	type ClassifierGuard,
	installClassifierGuard,
	writeClassifierAgentConfig,
} from "../../support/classifier-guard.js";
import { sessionHarness } from "../../support/session-harness.js";

const section = `<taiknr>\n${AGENT_AWARENESS}\n</taiknr>`;
let workDirectory: string;
let agentDirectory: string;
let originalAgentDirectory: string | undefined;
let originalCwd: string;
let guard: ClassifierGuard;

beforeEach(() => {
	originalAgentDirectory = process.env.PI_CODING_AGENT_DIR;
	originalCwd = process.cwd();
	const scratch = join(originalCwd, ".pi/marbleization/tell-agents-about-taiknr");
	mkdirSync(scratch, { recursive: true });
	workDirectory = mkdtempSync(join(scratch, "awareness-work-"));
	agentDirectory = mkdtempSync(join(scratch, "awareness-agent-"));
	process.env.PI_CODING_AGENT_DIR = agentDirectory;
	guard = installClassifierGuard();
	writeClassifierAgentConfig(agentDirectory);
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	process.chdir(originalCwd);
	if (originalAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDirectory;
	rmSync(workDirectory, { recursive: true, force: true });
	rmSync(agentDirectory, { recursive: true, force: true });
});

function patches(session: AgentSession) {
	return session.sessionManager.getBranch().flatMap((entry) => {
		if (entry.type !== "message" || entry.message.role !== "system") return [];
		const value = entry.message.sections?.taiknr;
		return value === undefined ? [] : [value];
	});
}

function branchSection(session: AgentSession) {
	return getCurrentSystemMessage(session.sessionManager.buildSessionProjection().messages)?.sections?.taiknr;
}

function requestSection(context: TranscriptContext) {
	return getCurrentSystemMessage(context.messages)?.sections?.taiknr;
}

const stop = () => fauxAssistantMessage([fauxText("done")], { stopReason: "stop" });

function model(faux: FauxProviderHandle, id: "active" | "listed") {
	const value = faux.getModel(id);
	if (value === undefined) throw new Error(`missing faux model ${id}`);
	return value;
}

function rounds(session: AgentSession) {
	return session.sessionManager
		.getBranch()
		.filter((entry) => entry.type === "custom" && entry.customType === TAIKNR_ROUND_RECORD_TYPE).length;
}

test("an active empty archive contributes one host-wrapped section to the branch and request", async () => {
	const { errors, faux, session } = await sessionHarness({ workDirectory, agentDirectory });
	const requests: TranscriptContext[] = [];
	faux.setResponses([
		(context) => {
			requests.push(context);
			return stop();
		},
	]);
	await session.prompt("first request");
	expect(AGENT_AWARENESS.trim()).not.toBe("");
	expect(AGENT_AWARENESS.startsWith("<taiknr>")).toBe(false);
	expect(AGENT_AWARENESS.endsWith("</taiknr>")).toBe(false);
	expect(patches(session)).toEqual([section]);
	expect(branchSection(session)).toBe(section);
	expect(requests.map(requestSection)).toEqual([section]);
	expect(requests[0].messages.filter(({ role }) => role === "user").map(({ content }) => content)).toEqual([
		[{ type: "text", text: "first request" }],
	]);
	expect(guard.requests).toEqual([]);
	expect(errors).toEqual([]);
});

test("listed preparations remove once and active preparation adds the section again", async () => {
	writeClassifierAgentConfig(agentDirectory, { disabledModels: ["faux/listed"] });
	const { errors, faux, session } = await sessionHarness({ workDirectory, agentDirectory });
	const requests: TranscriptContext[] = [];
	const states: (string | null | undefined)[] = [];
	for (const id of ["active", "listed", "listed", "active"] as const) {
		await session.setModel(model(faux, id));
		faux.setResponses([
			(context) => {
				requests.push(context);
				return stop();
			},
		]);
		await session.prompt(`run ${states.length}`);
		states.push(branchSection(session));
	}
	expect(patches(session)).toEqual([section, null, section]);
	expect(states).toEqual([section, undefined, undefined, section]);
	expect(requests.map(requestSection)).toEqual([section, undefined, undefined, section]);
	expect(errors).toEqual([]);
});

test("pending preparation omits a prior section while the first turn activates", async () => {
	writeClassifierAgentConfig(agentDirectory, { disabledModels: ["faux/listed"] });
	let session: AgentSession;
	let faux: FauxProviderHandle;
	let switched = false;
	const selected: string[] = [];
	const harness = await sessionHarness(
		{ workDirectory, agentDirectory },
		{
			beforeTaiknr: [
				(pi) => {
					pi.on("model_select", (event) => {
						selected.push(event.model.id);
					});
					pi.on("turn_end", async () => {
						if (switched) return;
						switched = true;
						await session.setModel(model(faux, "listed"));
						await session.setModel(model(faux, "active"));
					});
				},
			],
		},
	);
	({ session, faux } = harness);
	const requests: TranscriptContext[] = [];
	const states: (string | null | undefined)[] = [];
	for (let i = 0; i < 3; i++) {
		const before = rounds(session);
		faux.setResponses([
			(context) => {
				requests.push(context);
				return stop();
			},
		]);
		await session.prompt(`run ${i}`);
		states.push(branchSection(session));
		if (i === 1) expect(rounds(session)).toBeGreaterThan(before);
	}
	expect(selected).toEqual(["listed", "active"]);
	expect(patches(session)).toEqual([section, null, section]);
	expect(states).toEqual([section, undefined, section]);
	expect(requests.map(requestSection)).toEqual([section, undefined, section]);
	expect(harness.errors).toEqual([]);
});

test("a reopened session replays its section before the next preparation", async () => {
	const manager = SessionManager.create(workDirectory, workDirectory);
	const first = await sessionHarness({ workDirectory, agentDirectory }, { sessionManager: manager });
	first.faux.setResponses([stop()]);
	await first.session.prompt("first");
	const file = manager.getSessionFile();
	if (file === undefined) throw new Error("expected a session file");
	const reopened = SessionManager.open(file);
	expect(getCurrentSystemMessage(reopened.buildSessionProjection().messages)?.sections?.taiknr).toBe(section);
	const second = await sessionHarness({ workDirectory, agentDirectory }, { sessionManager: reopened });
	const requests: TranscriptContext[] = [];
	second.faux.setResponses([
		(context) => {
			requests.push(context);
			return stop();
		},
	]);
	await second.session.prompt("second");
	expect(patches(second.session)).toEqual([section]);
	expect(requests.map(requestSection)).toEqual([section]);
	expect(first.errors).toEqual([]);
	expect(second.errors).toEqual([]);
});

test("different active preparations preserve peer text without another unchanged patch", async () => {
	const { errors, faux, session } = await sessionHarness(
		{ workDirectory, agentDirectory },
		{
			beforeTaiknr: [
				(pi) =>
					pi.on("before_agent_start", (event) => {
						event.systemPromptOptions.sections.peer = "peer";
					}),
			],
		},
	);
	const requests: TranscriptContext[] = [];
	for (const message of ["first question", "another question"]) {
		faux.setResponses([
			(context) => {
				requests.push(context);
				return stop();
			},
		]);
		await session.prompt(message);
	}
	expect(requests.map(requestSection)).toEqual([section, section]);
	expect(patches(session)).toEqual([section]);
	expect(getCurrentSystemMessage(session.sessionManager.buildSessionProjection().messages)?.sections?.peer).toBe(
		"<peer>\npeer\n</peer>",
	);
	expect(errors).toEqual([]);
});

for (const initial of ["active", "listed"] as const) {
	test(`a steer retains the ${initial} preparation across a model switch`, async () => {
		writeClassifierAgentConfig(agentDirectory, { disabledModels: ["faux/listed"] });
		let session: AgentSession;
		let faux: FauxProviderHandle;
		const selected: string[] = [];
		let preparations = 0;
		const target = initial === "active" ? "listed" : "active";
		const harness = await sessionHarness(
			{ workDirectory, agentDirectory },
			{
				initialModel: initial,
				beforeTaiknr: [
					(pi) => {
						pi.on("before_agent_start", () => {
							preparations++;
						});
						pi.on("model_select", (event) => {
							selected.push(event.model.id);
						});
						pi.on("turn_end", async (event) => {
							if (!event.toolResults.some((result) => result.toolCallId === "switch")) return;
							await pi.setModel(model(faux, target));
							await session.steer("steer");
						});
					},
				],
			},
		);
		({ session, faux } = harness);
		const requests: TranscriptContext[] = [];
		const before = rounds(session);
		faux.setResponses([
			(context) => {
				requests.push(context);
				return fauxAssistantMessage([fauxToolCall("big_out", {}, { id: "switch" })], { stopReason: "toolUse" });
			},
			(context) => {
				requests.push(context);
				return stop();
			},
		]);
		await session.prompt("first");
		expect(selected).toEqual([target]);
		expect(preparations).toBe(1);
		expect(requests).toHaveLength(2);
		expect(requests[1].messages.filter(({ role }) => role === "user").map(({ content }) => content)).toContainEqual([
			{ type: "text", text: "steer" },
		]);
		const expected = initial === "active" ? section : undefined;
		expect(requests.map(requestSection)).toEqual([expected, expected]);
		if (initial === "listed") {
			expect(rounds(session)).toBeGreaterThan(before);
			expect(branchSection(session)).toBeUndefined();
			faux.setResponses([
				(context) => {
					requests.push(context);
					return stop();
				},
			]);
			await session.prompt("next eligible");
			expect(requestSection(requests[2])).toBe(section);
		}
		expect(harness.errors).toEqual([]);
	});
}

test("a tool continuation retains the prepared section", async () => {
	const { errors, faux, session } = await sessionHarness({ workDirectory, agentDirectory });
	const requests: TranscriptContext[] = [];
	faux.setResponses([
		(context) => {
			requests.push(context);
			return fauxAssistantMessage([fauxToolCall("big_out", {}, { id: "continuation" })], { stopReason: "toolUse" });
		},
		(context) => {
			requests.push(context);
			return stop();
		},
	]);
	await session.prompt("run the tool");
	expect(requests.map(requestSection)).toEqual([section, section]);
	expect(branchSection(session)).toBe(section);
	expect(errors).toEqual([]);
});

test("compaction checkpoints the section without a subsequent patch", async () => {
	const { errors, faux, session } = await sessionHarness(
		{ workDirectory, agentDirectory },
		{ settings: { compaction: { enabled: false, keepRecentTokens: 0 } } },
	);
	for (const prompt of ["one", "two"]) {
		faux.setResponses([stop()]);
		await session.prompt(prompt);
	}
	faux.setResponses([
		fauxAssistantMessage([fauxText("history summary")], { stopReason: "stop" }),
		fauxAssistantMessage([fauxText("turn summary")], { stopReason: "stop" }),
	]);
	await session.compact();
	const branch = session.sessionManager.getBranch();
	const index = branch.findIndex((entry) => entry.type === "compaction");
	const checkpoint = branch[index];
	if (checkpoint?.type !== "compaction") throw new Error("missing compaction checkpoint");
	expect(checkpoint.systemMessage?.sections?.taiknr).toBe(section);
	const requests: TranscriptContext[] = [];
	faux.setResponses([
		(context) => {
			requests.push(context);
			return stop();
		},
	]);
	await session.prompt("after compaction");
	const after = session.sessionManager.getBranch().slice(index + 1);
	expect(
		after.filter(
			(entry) =>
				entry.type === "message" && entry.message.role === "system" && entry.message.sections?.taiknr !== undefined,
		),
	).toEqual([]);
	expect(branchSection(session)).toBe(section);
	expect(requests.map(requestSection)).toEqual([section]);
	expect(errors).toEqual([]);
});

test("tree navigation to an earlier listed branch adds the section on the next active run", async () => {
	writeClassifierAgentConfig(agentDirectory, { disabledModels: ["faux/listed"] });
	const { errors, faux, session } = await sessionHarness({ workDirectory, agentDirectory }, { initialModel: "listed" });
	faux.setResponses([stop()]);
	await session.prompt("listed");
	const target = session.sessionManager
		.getBranch()
		.find((entry) => entry.type === "message" && entry.message.role === "assistant");
	if (target === undefined) throw new Error("missing assistant entry");
	await session.setModel(model(faux, "active"));
	faux.setResponses([stop()]);
	await session.prompt("other branch");
	await session.navigateTree(target.id, { summarize: false });
	expect(branchSection(session)).toBeUndefined();
	const requests: TranscriptContext[] = [];
	faux.setResponses([
		(context) => {
			requests.push(context);
			return stop();
		},
	]);
	await session.prompt("after navigation");
	expect(patches(session)).toEqual([section]);
	expect(requests.map(requestSection)).toEqual([section]);
	expect(errors).toEqual([]);
});

test("reload compares against the unchanged section", async () => {
	const { errors, faux, session } = await sessionHarness({ workDirectory, agentDirectory });
	faux.setResponses([stop()]);
	await session.prompt("before reload");
	await session.reload();
	const requests: TranscriptContext[] = [];
	faux.setResponses([
		(context) => {
			requests.push(context);
			return stop();
		},
	]);
	await session.prompt("after reload");
	expect(patches(session)).toEqual([section]);
	expect(requests.map(requestSection)).toEqual([section]);
	expect(errors).toEqual([]);
});

test("a custom message triggering a turn contributes the section", async () => {
	const { errors, faux, session } = await sessionHarness({ workDirectory, agentDirectory });
	const requests: TranscriptContext[] = [];
	faux.setResponses([
		(context) => {
			requests.push(context);
			return stop();
		},
	]);
	await session.sendCustomMessage(
		{ customType: "test-message", content: "custom content", display: false },
		{ triggerTurn: true },
	);
	expect(branchSection(session)).toBe(section);
	expect(requests.map(requestSection)).toEqual([section]);
	expect(errors).toEqual([]);
});

test("a retry keeps its single preparation's section", async () => {
	let preparations = 0;
	const { errors, faux, session } = await sessionHarness(
		{ workDirectory, agentDirectory },
		{
			settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 0 } },
			afterTaiknr: [
				(pi) =>
					pi.on("before_agent_start", () => {
						preparations++;
					}),
			],
		},
	);
	const requests: TranscriptContext[] = [];
	faux.setResponses([
		(context) => {
			requests.push(context);
			return fauxAssistantMessage([fauxText("")], { stopReason: "error", errorMessage: "overloaded" });
		},
		(context) => {
			requests.push(context);
			return stop();
		},
	]);
	await session.prompt("retry");
	expect(preparations).toBe(1);
	expect(requests.map(requestSection)).toEqual([section, section]);
	expect(errors).toEqual([]);
});

test("an independent forced prompt masks delivery but not the contributed branch section", async () => {
	const { errors, faux, session } = await sessionHarness(
		{ workDirectory, agentDirectory },
		{
			afterTaiknr: [(pi) => pi.on("before_agent_start", () => ({ systemPrompt: "independent force" }))],
		},
	);
	const requests: TranscriptContext[] = [];
	faux.setResponses([
		(context) => {
			requests.push(context);
			return stop();
		},
	]);
	await session.prompt("masked");
	expect(branchSection(session)).toBe(section);
	expect(requests[0]?.messages[0]?.content).toBe("independent force");
	expect(errors).toEqual([]);
});

test("a force derived after taiknr carries the section and suffix", async () => {
	const { errors, faux, session } = await sessionHarness(
		{ workDirectory, agentDirectory },
		{
			beforeTaiknr: [
				(pi) =>
					pi.on("before_agent_start", (event) => {
						event.systemPromptOptions.sections.taiknr = "old";
					}),
			],
			afterTaiknr: [
				(pi) => pi.on("before_agent_start", (event) => ({ systemPrompt: `${event.systemPrompt}\nforced` })),
			],
		},
	);
	const requests: TranscriptContext[] = [];
	faux.setResponses([
		(context) => {
			requests.push(context);
			return stop();
		},
	]);
	await session.prompt("derived");
	expect(branchSection(session)).toBe(section);
	const head = requests[0]?.messages[0]?.content;
	expect(typeof head).toBe("string");
	if (typeof head !== "string") throw new Error("expected a text system head");
	expect(head).toContain(section);
	expect(head.endsWith("\nforced")).toBe(true);
	expect(errors).toEqual([]);
});

test("a later same-key peer wins", async () => {
	const { errors, faux, session } = await sessionHarness(
		{ workDirectory, agentDirectory },
		{
			afterTaiknr: [
				(pi) =>
					pi.on("before_agent_start", (event) => {
						event.systemPromptOptions.sections.taiknr = "peer";
					}),
			],
		},
	);
	const requests: TranscriptContext[] = [];
	faux.setResponses([
		(context) => {
			requests.push(context);
			return stop();
		},
	]);
	await session.prompt("peer wins");
	expect(branchSection(session)).toBe("<taiknr>\npeer\n</taiknr>");
	expect(requests.map(requestSection)).toEqual(["<taiknr>\npeer\n</taiknr>"]);
	expect(errors).toEqual([]);
});

test("a later active preparation replaces an older same-key section", async () => {
	writeClassifierAgentConfig(agentDirectory, { disabledModels: ["faux/listed"] });
	let older = true;
	const { errors, faux, session } = await sessionHarness(
		{ workDirectory, agentDirectory },
		{
			initialModel: "listed",
			beforeTaiknr: [
				(pi) =>
					pi.on("before_agent_start", (event) => {
						if (older) event.systemPromptOptions.sections.taiknr = "old";
					}),
			],
		},
	);
	faux.setResponses([stop()]);
	await session.prompt("old section");
	older = false;
	await session.setModel(model(faux, "active"));
	const requests: TranscriptContext[] = [];
	faux.setResponses([
		(context) => {
			requests.push(context);
			return stop();
		},
	]);
	await session.prompt("replace");
	expect(patches(session)).toEqual(["<taiknr>\nold\n</taiknr>", section]);
	expect(branchSection(session)).toBe(section);
	expect(requests.map(requestSection)).toEqual([section]);
	expect(errors).toEqual([]);
});

test("custom prompt, addendum, and peer survive alongside the section", async () => {
	const { errors, faux, session } = await sessionHarness(
		{ workDirectory, agentDirectory },
		{
			beforeTaiknr: [
				(pi) =>
					pi.on("before_agent_start", (event) => {
						event.systemPromptOptions.customPrompt = "custom";
						event.systemPromptOptions.appendSystemPrompt = "addendum";
						event.systemPromptOptions.sections.peer = "peer";
					}),
			],
		},
	);
	const requests: TranscriptContext[] = [];
	faux.setResponses([
		(context) => {
			requests.push(context);
			return stop();
		},
	]);
	await session.prompt("custom composition");
	const composed = getCurrentSystemMessage(requests[0].messages);
	expect(composed?.sections?.preamble).toBe("custom");
	expect(composed?.sections?.addendum).toBe("<addendum>\naddendum\n</addendum>");
	expect(composed?.sections?.peer).toBe("<peer>\npeer\n</peer>");
	expect(composed?.sections?.taiknr).toBe(section);
	expect(errors).toEqual([]);
});
