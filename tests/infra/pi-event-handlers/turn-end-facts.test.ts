import type { Usage as PiUsage } from "@earendil-works/pi-ai";
import type {
	SessionMessageEntry as Entry,
	ExtensionAPI,
	SessionEntry,
	SessionMessageEntry,
	TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createConversationStateHolder } from "../../../src/app/extension/conversation-state-holder.js";
import { createGatedPi } from "../../../src/app/extension/handler-gate.js";
import { createSessionConfig } from "../../../src/config/session-config.js";
import { DEFAULT_TAIKNR_CONFIG } from "../../../src/config/taiknr-config.js";
import type { ArchivedItem } from "../../../src/domain/archived-output.js";
import { type ConversationState, emptyState } from "../../../src/domain/conversation-state.js";
import { InMemoryArchiveStore, TAIKNR_SIDE_STORE_TYPE } from "../../../src/infra/adapters/pi-archive-adapter.js";
import { readPiTotal } from "../../../src/infra/adapters/pi-session-totals-adapter.js";
import { registerTurnEndFactsHandler } from "../../../src/infra/pi-event-handlers/turn-end-facts.js";
import type { AppliedPlacement, PayloadCacheState } from "../../../src/use-cases/payload-cache.js";
import { createContextStub, createFakePi } from "../../support/fake-pi.js";

const STAMP = "2026-01-01T00:00:00.000Z";
const PROVIDER = "anthropic";
const MODEL_ID = "claude-opus-5-5";

type AssistantMessage = Extract<SessionMessageEntry["message"], { role: "assistant" }>;

/** The fields every catalog entry carries, so a case states only the rates it prices. */
const catalogFields = {
	api: "anthropic-messages",
	provider: PROVIDER,
	id: MODEL_ID,
	name: MODEL_ID,
	baseUrl: "https://example.invalid",
	input: ["text"] as ("text" | "image")[],
	reasoning: false,
	contextWindow: 200_000,
	maxTokens: 8_192,
	promptCache: { short: 300 },
};

/** The one chat model the scripted catalog resolves, at the base four rates. */
const MODEL = { ...catalogFields, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } };

/** A pi usage whose four counts are the case's and whose persisted cost is `cost`. */
function piUsage(counts: { input: number; output: number; cacheRead: number; cacheWrite: number }, cost = 0): PiUsage {
	return {
		...counts,
		totalTokens: counts.input + counts.output + counts.cacheRead + counts.cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

/** A branch entry's shared fields. */
function base(id: string): SessionEntryBase {
	return { id, parentId: null, timestamp: STAMP };
}

type SessionEntryBase = Pick<SessionEntry, "id" | "parentId" | "timestamp">;

function userEntry(id: string): SessionMessageEntry {
	return {
		...base(id),
		type: "message",
		message: { role: "user", content: "hi", timestamp: 0 },
	} as SessionMessageEntry;
}

function assistantEntry(
	id: string,
	usage: PiUsage,
	overrides: { stopReason?: AssistantMessage["stopReason"]; provider?: string; model?: string } = {},
): SessionMessageEntry {
	return {
		...base(id),
		type: "message",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: "anthropic-messages",
			provider: overrides.provider ?? PROVIDER,
			model: overrides.model ?? MODEL_ID,
			usage,
			stopReason: overrides.stopReason ?? "stop",
			timestamp: 0,
		},
	} as SessionMessageEntry;
}

function toolResultEntry(id: string): SessionMessageEntry {
	const message = {
		role: "toolResult" as const,
		toolCallId: "call-1",
		toolName: "big_out",
		content: [{ type: "text" as const, text: "x".repeat(600) }],
		isError: false,
		timestamp: 0,
	};
	return { ...base(id), type: "message", message: message as Entry["message"] } as SessionMessageEntry;
}

/** The side-store batch entry that makes an item's size and stub readable from the branch. */
function sideStoreEntry(id: string, items: readonly ArchivedItem[]): SessionEntry {
	return { ...base(id), type: "custom", customType: TAIKNR_SIDE_STORE_TYPE, data: items } as SessionEntry;
}

/** One `context_edit` replacing a tool result's text with taiknr's stub. */
function stubEntry(id: string, targetId: string, stub: string): SessionEntry {
	return {
		...base(id),
		type: "context_edit",
		targetId,
		replacement: { content: [{ type: "text", text: stub }] },
	} as SessionEntry;
}

/** One `context_edit` that omits its target, so the entry carries no stub and is not eligible. */
function omitEntry(id: string, targetId: string): SessionEntry {
	return { ...base(id), type: "context_edit", targetId, replacement: null } as SessionEntry;
}

/** An archived item with the sizes a case reads. */
function item(id: string, overrides: Partial<ArchivedItem> = {}): ArchivedItem {
	return {
		id,
		toolName: "big_out",
		argsSummary: "{}",
		isError: false,
		stub: `[archived ${id}]`,
		rawText: "x".repeat(600),
		stubSize: 20,
		outputSize: 1_500,
		measured: false,
		...overrides,
	};
}

/** One `turn_end` as the handler receives it; only `messageEntryId` and `turnIndex` are read. */
function turnEndEvent(messageEntryId: string, turnIndex = 0): TurnEndEvent {
	return {
		type: "turn_end",
		turnIndex,
		messageEntryId,
		toolResults: [],
		toolResultEntryIds: [],
		outcome: "completed",
		entries: [],
	} as unknown as TurnEndEvent;
}

/** The handler wired as the composition root wires it, over a branch and a store the case gives. */
function harness(
	options: {
		branch?: SessionEntry[];
		items?: ArchivedItem[];
		state?: Partial<ConversationState>;
		applied?: AppliedPlacement | null;
		placement?: AppliedPlacement | null;
		resolved?: boolean;
	} = {},
) {
	const notified: { message: string; type: string | undefined }[] = [];
	const settings = { cacheWarming: "off" } as ReturnType<ExtensionAPI["getSettings"]>;
	const fake = createFakePi({ settings });
	const session = createSessionConfig();
	session.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });

	const store = new InMemoryArchiveStore();
	store.addBatch(options.items ?? []);
	const conversation = createConversationStateHolder();
	conversation.update(() => ({ ...emptyState(), ...options.state }));
	const payloadCache: PayloadCacheState = {
		recallBlock: null,
		carrier: null,
		nextCarrier: null,
		applied: options.applied ?? null,
		responsePlacement: options.placement ?? null,
	};

	registerTurnEndFactsHandler(createGatedPi(fake.pi, session), { conversation, store, payloadCache });

	const ctx = createContextStub({
		cwd: "/tmp",
		trusted: false,
		branch: options.branch ?? [],
		modelRegistry: {
			find: () => (options.resolved === false ? undefined : MODEL),
			findOfType: () => undefined,
		},
		notify: (message, type) => {
			notified.push({ message, type });
		},
	});

	/** Fire the one registration by its event, as pi's runner does. */
	function fire(entryId: string, turnIndex = 0) {
		return fake.registered[0].handler(turnEndEvent(entryId, turnIndex), ctx);
	}

	return { conversation, ctx, fire, notified, payloadCache, session, store };
}

test.each([
	["usage", piUsage({ input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }), "stop"],
	["zero", piUsage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }), "stop"],
	["aborted", piUsage({ input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }), "aborted"],
	["error", piUsage({ input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }), "error"],
] as const)("a listed selection does not read or apply a %s response", (_label, usage, stopReason) => {
	const test_ = harness({ branch: [assistantEntry("r1", usage, { stopReason })] });
	test_.session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const listed = { provider: "p", id: "listed" };
	test_.session.select(listed, listed);
	const read = vi.spyOn(test_.ctx.sessionManager, "getBranch");
	const before = test_.conversation.current();
	test_.fire("r1");

	expect(test_.conversation.current()).toBe(before);
	expect(read).not.toHaveBeenCalled();
	expect(test_.notified).toEqual([]);
});

test.each([
	["never admitted", "usage", piUsage({ input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }, 0.75), "stop"],
	["never admitted", "zero", piUsage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, 0.75), "stop"],
	["never admitted", "aborted", piUsage({ input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }, 0.75), "aborted"],
	["never admitted", "error", piUsage({ input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }, 0.75), "error"],
	["revoked", "usage", piUsage({ input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }, 0.75), "stop"],
	["revoked", "zero", piUsage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, 0.75), "stop"],
	["revoked", "aborted", piUsage({ input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }, 0.75), "aborted"],
	["revoked", "error", piUsage({ input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }, 0.75), "error"],
] as const)(
	"a %s %s response changes no taiknr facts while Pi counts its cost",
	(provenance, _label, usage, stopReason) => {
		const seeded = {
			...emptyState(),
			turnOrdinal: 4,
			recalledTurns: { kept: 2 },
			round: { ...emptyState().round, heldBack: 100, spendDollars: 0.5, rewriteDollars: 0.1 },
		};
		const placement = { carrierRead: "prior", block: "cached" as const };
		const test_ = harness({ branch: [assistantEntry("r1", usage, { stopReason })], state: seeded, placement });
		test_.session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
		const listed = { provider: "p", id: "listed" };
		if (provenance === "revoked") test_.session.openTurn();
		test_.session.select(listed, listed);
		if (provenance === "never admitted") test_.session.openTurn();
		const before = test_.conversation.current();
		const payloadBefore = structuredClone(test_.payloadCache);
		const branch = vi.spyOn(test_.ctx.sessionManager, "getBranch");
		test_.fire("r1");
		expect(test_.conversation.current()).toBe(before);
		expect(test_.conversation.current().previousRequest).toBeUndefined();
		expect(test_.payloadCache).toEqual(payloadBefore);
		expect(branch).not.toHaveBeenCalled();
		expect(test_.notified).toEqual([]);
		expect(readPiTotal(test_.ctx.sessionManager.getEntries()).costDollars).toBe(0.75);
	},
);

// pi reads the retention from the shell when the lifetime is asked without options, so a developer's
// own PI_CACHE_RETENTION would move what the gate's priced terms read.
beforeEach(() => {
	vi.stubEnv("PI_CACHE_RETENTION", "short");
});

afterEach(() => {
	vi.unstubAllEnvs();
});

test("an unresolved serving model reports once per session, naming the provider and model", () => {
	const branch = [
		userEntry("u1"),
		assistantEntry("a1", piUsage({ input: 1_000, output: 20, cacheRead: 0, cacheWrite: 0 })),
		userEntry("u2"),
		assistantEntry("a2", piUsage({ input: 1_000, output: 20, cacheRead: 0, cacheWrite: 0 })),
	];
	const { fire, notified } = harness({ branch, resolved: false });

	fire("a1");
	fire("a2");

	expect(notified).toHaveLength(1);
	expect(notified[0]?.type).toBe("warning");
	expect(notified[0]?.message).toContain(PROVIDER);
	expect(notified[0]?.message).toContain(MODEL_ID);
});

test("the response's entry id decides which response is applied, not the turn index", () => {
	const branch = [
		userEntry("u1"),
		assistantEntry("a1", piUsage({ input: 1_000, output: 20, cacheRead: 0, cacheWrite: 0 })),
		userEntry("u2"),
		assistantEntry("a2", piUsage({ input: 1_000, output: 20, cacheRead: 0, cacheWrite: 0 })),
	];
	const { conversation, fire } = harness({ branch });

	fire("a1", 0);
	fire("a2", 0);

	expect(conversation.current().turnOrdinal).toBe(2);
});

test("the placement it hands in is the response's own, not the request's live cell", () => {
	const branch = [
		userEntry("u1"),
		assistantEntry("a1", piUsage({ input: 1_000, output: 20, cacheRead: 0, cacheWrite: 0 })),
	];
	const { conversation, fire } = harness({
		branch,
		applied: { carrierRead: null, block: "cached" },
		placement: { carrierRead: null, block: "uncached" },
	});

	fire("a1");

	expect(conversation.current().previousRequest?.blockState).toBe("uncached");
});

test("the store's snapshot and the eligible set are handed in, so a yielded item earns nothing", () => {
	const branch = [
		userEntry("u1"),
		assistantEntry("a1", piUsage({ input: 1_000, output: 20, cacheRead: 0, cacheWrite: 0 })),
		toolResultEntry("t1"),
		sideStoreEntry("s1", [item("t1"), item("t2")]),
		stubEntry("e1", "t1", "[archived t1]"),
		omitEntry("e2", "t2"),
		assistantEntry("a2", piUsage({ input: 0, output: 20, cacheRead: 5_000, cacheWrite: 0 })),
	];
	const { conversation, fire } = harness({ branch, items: [item("t1"), item("t2")] });

	fire("a2");

	// Only the stubbed item is eligible and carried; the omitted one is yielded and contributes nothing.
	expect(conversation.current().round.heldBack).toBe(1_480);
});

test("a response with no pending item carrying the tool result's id replaces nothing", () => {
	const branch = [
		userEntry("u1"),
		assistantEntry("a1", piUsage({ input: 1_000, output: 20, cacheRead: 0, cacheWrite: 0 })),
		toolResultEntry("t1"),
		sideStoreEntry("s1", [item("t1")]),
		stubEntry("e1", "t1", "[archived t1]"),
		assistantEntry("a2", piUsage({ input: 0, output: 20, cacheRead: 5_000, cacheWrite: 0 })),
	];
	const { conversation, fire } = harness({ branch, items: [item("t1")] });

	fire("a2");

	expect(conversation.current().pendingItems).toEqual([]);
});

test("a gate that refuses leaves the pending item's estimate and records no write", () => {
	const pending = item("t1", { outputSize: 900, measured: false });
	const branch = [
		userEntry("u1"),
		assistantEntry("a1", piUsage({ input: 1_000, output: 20, cacheRead: 0, cacheWrite: 0 })),
		toolResultEntry("t1"),
		sideStoreEntry("s1", [pending]),
		stubEntry("e1", "t1", pending.stub),
		assistantEntry("a2", piUsage({ input: 900, output: 20, cacheRead: 0, cacheWrite: 0 })),
	];
	const { conversation, fire } = harness({ branch, items: [pending], state: { pendingItems: [pending] } });

	// The asking response is observed first, so the gate reaches its size and refuses there.
	fire("a1");
	fire("a2");

	const measured = conversation.current().pendingItems[0];
	expect(measured?.outputSize).toBe(900);
	expect(measured?.measured).toBe(false);
	expect(measured?.cacheWriteCost).toBeUndefined();
});

test("a run aborted between a tool result and the next response refuses the gate there", () => {
	const pending = item("t1", { outputSize: 900, measured: false });
	const branch = [
		userEntry("u1"),
		assistantEntry("a1", piUsage({ input: 1_000, output: 20, cacheRead: 0, cacheWrite: 0 })),
		toolResultEntry("t1"),
		sideStoreEntry("s1", [pending]),
		stubEntry("e1", "t1", pending.stub),
		userEntry("u2"),
		assistantEntry("a2", piUsage({ input: 0, output: 20, cacheRead: 0, cacheWrite: 4_000 })),
	];
	const { conversation, fire } = harness({ branch, items: [pending], state: { pendingItems: [pending] } });

	// The asking response is observed first, so the gate reaches the user message and refuses there.
	fire("a1");
	fire("a2");

	expect(conversation.current().pendingItems[0]?.measured).toBe(false);
	expect(conversation.current().pendingItems[0]?.outputSize).toBe(900);
});

test("a response fact that is not a fact is refused once, naming the field and its source", () => {
	const branch = [
		userEntry("u1"),
		assistantEntry("a1", piUsage({ input: Number.NaN, output: 20, cacheRead: 0, cacheWrite: 0 })),
	];
	const state = { ...emptyState(), turnOrdinal: 7 };
	const { conversation, fire, notified } = harness({ branch, state });

	fire("a1");

	expect(conversation.current()).toEqual(state);
	expect(notified).toHaveLength(1);
	expect(notified[0]?.type).toBe("warning");
	expect(notified[0]?.message).toContain("source=turn_end");
	expect(notified[0]?.message).toContain("input");
});
