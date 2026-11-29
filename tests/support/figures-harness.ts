import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";
import { createConversationStateHolder } from "../../src/app/extension/conversation-state-holder.js";
import { createDisplayHolder } from "../../src/app/extension/display-holder.js";
import type { ArchivedItem } from "../../src/domain/archived-output.js";
import type { ConversationState } from "../../src/domain/conversation-state.js";
import { InMemoryArchiveStore, TAIKNR_SIDE_STORE_TYPE } from "../../src/infra/adapters/pi-archive-adapter.js";
import type {
	ArchiveStore,
	ConversationStateHolder,
	Display,
	DisplayHolder,
	FigureSet,
} from "../../src/use-cases/ports.js";
import { createContextStub, createFakePi } from "./fake-pi.js";

/** One publishing registrar's signature, as `design.md` §3.10(c) declares it. */
export type FiguresRegistrar = (
	pi: ExtensionAPI,
	deps: { displays: DisplayHolder; conversation: ConversationStateHolder; store: ArchiveStore },
) => void;

const STAMP = "2026-01-01T00:00:00.000Z";

/** An archived item with the sizes a figure push reads. */
export function item(id: string, outputSize: number, stubSize: number): ArchivedItem {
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

/** A branch entry's shared fields. */
function base(id: string, parentId: string | null): Pick<SessionEntry, "id" | "parentId" | "timestamp"> {
	return { id, parentId, timestamp: STAMP };
}

/**
 * A branch carrying `item` as a carried item: the tool-result message whose id it takes, the edit
 * taiknr's settlement wrote over it, and the side-store entry that persists it. Its three entries are
 * what `readEligibleArchivedIds` needs to call the item eligible.
 */
export function branchWithCarriedItem(carried: ArchivedItem): SessionEntry[] {
	return [
		{
			...base(carried.id, null),
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: carried.toolName,
				content: [{ type: "text", text: "out" }],
				isError: false,
				timestamp: 0,
			},
		} as SessionEntry,
		{
			...base("edit-1", carried.id),
			type: "context_edit",
			targetId: carried.id,
			replacement: { content: [{ type: "text", text: carried.stub }] },
		} as unknown as SessionEntry,
		{
			...base("store-1", "edit-1"),
			type: "custom",
			customType: TAIKNR_SIDE_STORE_TYPE,
			data: [carried],
		} as unknown as SessionEntry,
	];
}

/** A branch carrying one assistant response that reported `tokens` at `costDollars`. */
export function branchWithResponse(tokens: number, costDollars: number): SessionEntry[] {
	return [
		{
			...base("response-1", null),
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-opus-5-5",
				usage: {
					input: tokens,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: tokens,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: costDollars },
				},
				stopReason: "stop",
				timestamp: 0,
			},
		} as unknown as SessionEntry,
	];
}

export interface FiguresHarnessOptions {
	/** Whether the case installs a display before the event. */
	installed?: boolean;
	/** The stub's branch. */
	branch?: SessionEntry[];
	/** The stub's window, and the count `getContextUsage()` reports with it. */
	contextWindow?: number;
	tokens?: number | null;
	/** The store's items. */
	items?: readonly ArchivedItem[];
	/** The state the holder starts with, over the empty one. */
	state?: Partial<ConversationState>;
	/** A host whose reads all throw, so a case sees that nothing catches the reading's throw. */
	hostReadsThrow?: true;
}

/**
 * One publishing registrar wired against a real store, a real display holder and a fake host. The
 * context stub's `getContextUsage` is spied so a case can see whether the deferred reading ran.
 */
export function figuresHarness(register: FiguresRegistrar, options: FiguresHarnessOptions = {}) {
	const fake = createFakePi();
	const displays = createDisplayHolder();
	const pushed: FigureSet[] = [];
	const display: Display = {
		pushFigures: (figures) => {
			pushed.push(figures);
		},
		pushIndicator: () => {},
	};
	if (options.installed === true) displays.install(display);

	const store = new InMemoryArchiveStore();
	if (options.items !== undefined && options.items.length > 0) store.addBatch([...options.items]);
	const conversation = createConversationStateHolder();
	if (options.state !== undefined) conversation.update((state) => ({ ...state, ...options.state }));

	register(fake.pi, { displays, conversation, store });

	const ctx = createContextStub({
		cwd: "/tmp",
		trusted: false,
		branch: options.branch ?? [],
		contextWindow: options.contextWindow,
		tokens: options.tokens,
		hostReadsThrow: options.hostReadsThrow,
	});
	const contextReads = vi.spyOn(ctx, "getContextUsage");
	const fire = () => fake.registered[0]?.handler({}, ctx);

	return { fake, displays, pushed, store, conversation, contextReads, fire };
}
