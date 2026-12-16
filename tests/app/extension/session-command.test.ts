import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { createConversationStateHolder } from "../../../src/app/extension/conversation-state-holder.js";
import { registerSessionCommand } from "../../../src/app/extension/session-command.js";
import { createSessionConfig } from "../../../src/config/session-config.js";
import { DEFAULT_TAIKNR_CONFIG, loadTaiknrConfig, TaiknrConfigError } from "../../../src/config/taiknr-config.js";
import type { ArchivedItem } from "../../../src/domain/archived-output.js";
import { InMemoryArchiveStore } from "../../../src/infra/adapters/pi-archive-adapter.js";
import { createContextStub, createFakePi } from "../../support/fake-pi.js";

/** One notify call as the command made it. */
interface Notified {
	message: string;
	type: string | undefined;
}

/** The command's handler as the fake's recorded registration holds it. */
type CommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;

const SESSION = "ready" as const;

/** A session holder in one of the four states the command answers. */
function sessionOf(kind: "ready" | "off" | "rejected" | "unresolved") {
	const session = createSessionConfig();
	if (kind === "ready") session.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	if (kind === "off") session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, enabled: false } });
	if (kind === "rejected") {
		session.assign({
			status: "rejected",
			error: new TaiknrConfigError("/home/pi/pi-taiknr.json", "enabled", "must be a boolean"),
		});
	}
	return session;
}

/** An assistant branch entry whose reported total cost is the one a case seeds. */
function assistantEntry(id: string, costTotal: number): SessionEntry {
	return {
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		type: "message",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-opus-5-5",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: costTotal },
			},
			stopReason: "stop",
			timestamp: 0,
		},
	};
}

/** A branch's tool-result message entry, whose id is an archived item's own id. */
function toolResultEntry(id: string): SessionEntry {
	return {
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		type: "message",
		message: {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "bash",
			content: [{ type: "text", text: "out" }],
			isError: false,
			timestamp: 0,
		},
	};
}

/** One archived item at the two sizes a figure reads. */
function archivedItem(id: string, outputSize: number, stubSize: number): ArchivedItem {
	return {
		id,
		toolName: "bash",
		argsSummary: "",
		isError: false,
		stub: `[archived ${id}]`,
		rawText: "x",
		stubSize,
		outputSize,
		measured: false,
	};
}

/**
 * The command registered over a fake host, with the state a case seeds. `notified` records every
 * notify call, so a case can assert the count, the channel and the text.
 */
function harness(
	options: {
		kind?: "ready" | "off" | "rejected" | "unresolved";
		round?: { heldBack?: number };
		branch?: SessionEntry[];
	} = {},
) {
	const fake = createFakePi();
	const session = sessionOf(options.kind ?? SESSION);
	const conversation = createConversationStateHolder();
	if (options.round !== undefined) {
		conversation.update((state) => ({ ...state, round: { ...state.round, heldBack: options.round?.heldBack ?? 0 } }));
	}
	const store = new InMemoryArchiveStore();
	const notified: Notified[] = [];
	registerSessionCommand(fake.pi, { session, conversation, store });
	const ctx = createContextStub({
		cwd: "/work",
		trusted: false,
		branch: options.branch,
		notify: (message, type) => notified.push({ message, type }),
	}) as unknown as ExtensionCommandContext;
	const handler = (fake.commands[0]?.options as { handler: CommandHandler } | undefined)?.handler;
	const run = async (args: string) => {
		if (handler === undefined) throw new Error("the command was not registered");
		await handler(args, ctx);
	};
	return { fake, session, conversation, store, notified, ctx, run };
}

test("the command is registered once, under the name taiknr", () => {
	const { fake } = harness();

	expect(fake.commands.map((command) => command.name)).toEqual(["taiknr"]);
});

test("session answers with the report, as one notify call on the info channel", async () => {
	const { notified, run } = harness();

	await run("session");

	expect(notified).toHaveLength(1);
	expect(notified[0]?.type).toBe("info");
	expect(notified[0]?.message.split("\n")).toEqual([
		"taiknr session",
		"pi's total: $0.0000",
		"taiknr's own spend: $0.0000",
		"true total: $0.0000",
		"taiknr-less total: $0.0000",
		"saving: $0.0000 (stubs $0.0000, rewrites $0.0000, recalls $0.0000)",
		"tokens held back over the conversation: 0",
		"tokens held back this turn: 0",
		"tokens pending archive: 0",
		"context: 0 tokens, 0.0%",
		"sizes measured / estimated: 0 / 0",
		"average turns a stub stays in use: 0.0",
		"If this session were taiknr-less it would of totalled $0.0000. That's right, despite taiknr's decision model usage (and maybe even conversation summaries) costing $0.0000, the additional costs proved valuable by saving $0.0000.",
		"Estimated total costs include estimates for 0 requests, 0 did not include the cost.",
	]);
});

test.each(["ready", "off"] as const)("a %s session answers only through one notification", async (kind) => {
	const { fake, notified, run } = harness({ kind });
	const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	try {
		await run("session");
		expect(notified).toHaveLength(1);
		expect(fake.appended).toEqual([]);
		expect(fake.emitted).toEqual([]);
		expect(stdout).not.toHaveBeenCalled();
		expect(log).not.toHaveBeenCalled();
	} finally {
		stdout.mockRestore();
		log.mockRestore();
	}
});

test.each(["", "   ", "session now", "unknown"])("the argument %j answers with the usage line", async (args) => {
	const { notified, run } = harness();

	await run(args);

	expect(notified).toEqual([{ message: "Usage: /taiknr session", type: "info" }]);
});

test.each([
	["off", "enabled"],
	["rejected", "pi-taiknr.json"],
	["unresolved", "not loaded"],
] as const)("a %s session answers with a warning naming %s", async (kind, named) => {
	const { notified, run } = harness({ kind });

	await run("session");

	expect(notified).toHaveLength(1);
	expect(notified[0]?.type).toBe("warning");
	expect(notified[0]?.message).toContain(named);
});

test.each(["off", "rejected", "unresolved"] as const)("a %s status does not read report data", async (kind) => {
	const { notified, ctx, run } = harness({ kind });
	let reads = 0;
	Object.assign(ctx.sessionManager, {
		getBranch: () => {
			reads++;
			return [];
		},
	});
	await run("session");

	expect(notified).toHaveLength(1);
	expect(notified[0].type).toBe("warning");
	expect(reads).toBe(0);
});

test("global off reports the effective setting and idle reload guidance", async () => {
	const { notified, run } = harness({ kind: "off" });
	await run("session");

	expect(notified).toEqual([
		{
			type: "warning",
			message:
				"taiknr is not active: enabled is false. Check the effective enabled setting in pi-taiknr.json and run /reload when idle.",
		},
	]);
});

test("a manual off flip reports the same line as resolved global off", async () => {
	const resolved = harness({ kind: "off" });
	const manual = harness();
	manual.session.setEnabled(false);
	await resolved.run("session");
	await manual.run("session");

	expect(manual.notified).toEqual(resolved.notified);
});

test("the same loaded global-off setting gives one warning regardless of its layer", async () => {
	const directory = mkdtempSync(join(tmpdir(), "taiknr-command-layers-"));
	try {
		const agentConfigPath = join(directory, "agent.json");
		const projectConfigPath = join(directory, "project.json");
		const notices: Notified[][] = [];
		for (const [agent, project] of [
			['{"enabled":false}', "{}"],
			["{}", '{"enabled":false}'],
		]) {
			writeFileSync(agentConfigPath, agent);
			writeFileSync(projectConfigPath, project);
			const { session, notified, ctx, run } = harness();
			session.assign({ status: "ready", config: loadTaiknrConfig({ agentConfigPath, projectConfigPath }) });
			Object.assign(ctx.sessionManager, {
				getBranch: () => {
					throw new Error("unexpected branch read");
				},
				getEntries: () => {
					throw new Error("unexpected file read");
				},
			});
			Object.assign(ctx, {
				getContextUsage: () => {
					throw new Error("unexpected usage read");
				},
			});
			await run("session");
			notices.push(notified);
		}
		expect(notices[0]).toEqual([
			{
				type: "warning",
				message:
					"taiknr is not active: enabled is false. Check the effective enabled setting in pi-taiknr.json and run /reload when idle.",
			},
		]);
		expect(notices[1]).toEqual(notices[0]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test.each(["on", "off", "inspect"])("unsupported subcommand %s only reports usage", async (argument) => {
	const { session, notified, run } = harness();
	await run(argument);
	expect(notified).toEqual([{ message: "Usage: /taiknr session", type: "info" }]);
	expect(session.isActive()).toBe(true);
});

test.each(["listed", "pending", "failed"] as const)(
	"a streaming %s session warns immediately without report reads",
	async (kind) => {
		const { session, notified, ctx, run } = harness();
		const listed = { provider: "p", id: "listed" };
		const active = { provider: "p", id: "active" };
		session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
		if (kind === "failed") {
			session.failActivation({
				transition: "resume",
				event: "turn_start",
				selection: active,
				cause: new Error("failed"),
			});
		} else {
			session.select(listed, listed);
		}
		session.openTurn();
		if (kind === "pending") session.select(active, active, listed);
		const read = () => {
			throw new Error("unexpected report read");
		};
		Object.assign(ctx.sessionManager, { getBranch: read, getEntries: read });
		Object.assign(ctx, { getContextUsage: read });

		const result = run("session");
		expect(notified).toHaveLength(1);
		expect(notified[0].type).toBe("warning");
		expect(notified[0].message).toContain(
			kind === "failed" ? "restore failed" : kind === "listed" ? "disabledModels" : "next turn",
		);
		await result;
		expect(notified).toHaveLength(1);
	},
);

test("a listed model produces one actionable status without report reads", async () => {
	const { session, notified, ctx, run } = harness();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/model"] } });
	const listed = { provider: "p", id: "model" };
	session.select(listed, listed);
	let reads = 0;
	Object.assign(ctx.sessionManager, {
		getBranch: () => {
			reads++;
			return [];
		},
	});
	await run("session");

	expect(notified).toHaveLength(1);
	expect(notified[0].type).toBe("warning");
	expect(notified[0].message).toContain("p/model");
	expect(notified[0].message).toContain("effective list");
	expect(notified[0].message).toMatch(/switch/i);
	expect(notified[0].message).toContain("/reload");
	expect(notified[0].message).not.toContain("enabled is false");
	expect(reads).toBe(0);
});

test("a listed-to-listed selection reports the newly selected identity", async () => {
	const { session, notified, run } = harness();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/one", "p/two"] } });
	const one = { provider: "p", id: "one" };
	const two = { provider: "p", id: "two" };
	session.select(one, one);
	session.select(two, two, one);
	await run("session");

	expect(notified).toHaveLength(1);
	expect(notified[0].message).toContain("p/two");
	expect(notified[0].message).not.toContain("p/one");
});

test("a trusted project replacement is described as the effective list", async () => {
	const directory = mkdtempSync(join(tmpdir(), "taiknr-command-config-"));
	try {
		const agentConfigPath = join(directory, "agent.json");
		const projectConfigPath = join(directory, "project.json");
		writeFileSync(agentConfigPath, '{"disabledModels":["p/agent"]}');
		writeFileSync(projectConfigPath, '{"disabledModels":["p/project"]}');
		const { session, notified, run } = harness();
		session.assign({ status: "ready", config: loadTaiknrConfig({ agentConfigPath, projectConfigPath }) });
		const project = { provider: "p", id: "project" };
		session.select(project, project);
		await run("session");

		expect(notified).toHaveLength(1);
		expect(notified[0].message).toContain("p/project");
		expect(notified[0].message).toContain("effective list");
		expect(notified[0].message).not.toContain("agent.json");
		expect(notified[0].message).not.toContain("project.json");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a pending selection reports the current unlisted model while streaming", async () => {
	const { session, notified, ctx, run } = harness();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const listed = { provider: "p", id: "listed" };
	const next = { provider: "p", id: "next" };
	session.select(listed, listed);
	session.openTurn();
	session.select(next, next, listed);
	let reads = 0;
	Object.assign(ctx.sessionManager, {
		getBranch: () => {
			reads++;
			return [];
		},
	});
	await run("session");

	expect(notified).toHaveLength(1);
	expect(notified[0].message).toContain("next turn");
	expect(notified[0].message).toContain("p/next");
	expect(notified[0].message).not.toContain("disabledModels");
	expect(reads).toBe(0);
});

test("the status follows unlisted pending changes and is replaced by relisting", async () => {
	const { session, notified, run } = harness();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed", "p/other"] } });
	const listed = { provider: "p", id: "listed" };
	const one = { provider: "p", id: "one" };
	const two = { provider: "p", id: "two" };
	const other = { provider: "p", id: "other" };
	session.select(listed, listed);
	session.openTurn();
	session.select(one, one, listed);
	session.select(two, two, one);
	await run("session");
	expect(notified[0].message).toContain("p/two");
	expect(notified[0].message).toContain("next turn");
	session.select(other, other, two);
	await run("session");
	expect(notified[1].message).toContain("p/other");
	expect(notified[1].message).toContain("disabledModels");
	expect(notified[1].message).not.toContain("next turn");
});

test("pending status remains readable when the selected model is unavailable", async () => {
	const { session, notified, run } = harness();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const listed = { provider: "p", id: "listed" };
	session.select(listed, listed);
	session.openTurn();
	session.select(undefined, undefined, listed);
	await run("session");

	expect(notified).toHaveLength(1);
	expect(notified[0].message).toContain("the selected model");
	expect(notified[0].message).toContain("next turn");
});

test("a failed restore remains actionable and also names a currently listed model", async () => {
	const { session, notified, ctx, run } = harness();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const active = { provider: "p", id: "active" };
	const listed = { provider: "p", id: "listed" };
	session.select(active, active);
	session.failActivation({
		transition: "resume",
		event: "model_select",
		selection: active,
		cause: new Error("failed"),
	});
	session.select(listed, listed, active);
	let reads = 0;
	Object.assign(ctx.sessionManager, {
		getBranch: () => {
			reads++;
			return [];
		},
	});
	await run("session");

	expect(notified).toHaveLength(1);
	expect(notified[0].message).toContain("restore failed");
	expect(notified[0].message).toContain("extension error");
	expect(notified[0].message).toContain("p/listed");
	expect(notified[0].message).toContain("disabledModels");
	expect(notified[0].message).toContain("/reload");
	expect(notified[0].message).toContain("new session");
	expect(reads).toBe(0);
	expect(session.decision.status).toBe("restore-failed");
});

test("a later unlisted selection keeps the restore failure actionable without branch reads", async () => {
	const { session, notified, ctx, run } = harness();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const listed = { provider: "p", id: "listed" };
	const active = { provider: "p", id: "active" };
	session.failActivation({ transition: "resume", event: "turn_start", selection: listed, cause: new Error("failed") });
	session.select(active, active, listed);
	let reads = 0;
	Object.assign(ctx.sessionManager, {
		getBranch: () => {
			reads++;
			return [];
		},
	});
	await run("session");
	await run("session");

	expect(notified).toHaveLength(2);
	for (const notice of notified) {
		expect(notice.message).toContain("restore failed");
		expect(notice.message).toContain("/reload");
		expect(notice.message).not.toContain("disabledModels");
	}
	expect(session.decision.status).toBe("restore-failed");
	expect(reads).toBe(0);
});

test("a command during an uncommitted activation reports progress without reading the branch", async () => {
	const { session, notified, ctx, run } = harness();
	session.freshStart();
	session.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	let reads = 0;
	Object.assign(ctx.sessionManager, {
		getBranch: () => {
			reads++;
			return [];
		},
	});
	await run("session");

	expect(notified).toEqual([
		{ type: "warning", message: "taiknr is not active: conversation activation is in progress." },
	]);
	expect(reads).toBe(0);
});

test("a round still streaming is read from the accrual, so its held back figure is in the report", async () => {
	const { notified, run } = harness({ round: { heldBack: 1_480 } });

	await run("session");

	expect(notified[0]?.message).toContain("tokens held back over the conversation: 1480");
});

test("the pending-archive line reads the pending items' own sizes, not this turn's held back", async () => {
	const { conversation, notified, run } = harness({ branch: [toolResultEntry("p1")] });
	conversation.update((state) => ({ ...state, pendingItems: [archivedItem("p1", 1_500, 20)] }));

	await run("session");

	expect(notified[0]?.message).toContain("tokens pending archive: 1480");
});

test("the complete nonzero session report is identical with publishing on or off", async () => {
	const notifications: Notified[][] = [];
	for (const jeffersonInstruments of [true, false]) {
		const { session, conversation, notified, run } = harness({
			branch: [assistantEntry("r1", 1)],
			round: { heldBack: 1480 },
		});
		session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, jeffersonInstruments } });
		conversation.update((state) => ({ ...state, round: { ...state.round, spendDollars: 0.25 } }));
		await run("session");
		notifications.push(notified);
	}
	expect(notifications[0]).toHaveLength(1);
	expect(notifications[0][0].type).toBe("info");
	expect(notifications[0][0].message).toContain("pi's total: $1.0000");
	expect(notifications[0][0].message).toContain("taiknr's own spend: $0.2500");
	expect(notifications[0][0].message).toContain("tokens held back over the conversation: 1480");
	expect(notifications[1]).toEqual(notifications[0]);
});

test("a pi total that cannot be read answers with one warning naming it, and no report", async () => {
	const { notified, run } = harness({ branch: [assistantEntry("r1", Number.NaN)] });

	await run("session");

	expect(notified).toEqual([
		{
			message:
				"taiknr could not build the report: taiknr cannot work out its figures: piTotal.costDollars is NaN, not a finite, non-negative number",
			type: "warning",
		},
	]);
});

test("a negative saving renders Joel's sentence word for word, with the sign after the dollar", async () => {
	const { conversation, notified, run } = harness();
	conversation.update((state) => ({ ...state, round: { ...state.round, stubSavingDollars: -0.5 } }));

	await run("session");

	expect(notified[0]?.message).toContain(
		"If this session were taiknr-less it would of totalled $-0.5000. That's right, despite taiknr's decision model usage (and maybe even conversation summaries) costing $0.0000, the additional costs proved valuable by saving $-0.5000.",
	);
});
