import type { ExtensionCommandContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { createConversationStateHolder } from "../../../src/app/extension/conversation-state-holder.js";
import { registerSessionCommand } from "../../../src/app/extension/session-command.js";
import { createSessionConfig } from "../../../src/config/session-config.js";
import { DEFAULT_TAIKNR_CONFIG, TaiknrConfigError } from "../../../src/config/taiknr-config.js";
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
	return { fake, session, conversation, store, notified, run };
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
