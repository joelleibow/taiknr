import { expect, test } from "vitest";
import { createConversationStateHolder } from "../../src/app/extension/conversation-state-holder.js";
import { createConversationSummaryState } from "../../src/app/extension/conversation-summary-state.js";
import { openRound } from "../../src/use-cases/open-round.js";

/** A producer that rejects when its signal aborts, as a request in flight does. */
function abortable(): (signal: AbortSignal) => Promise<string | undefined> {
	return (signal) =>
		new Promise<string | undefined>((_, reject) => {
			signal.addEventListener("abort", () => reject(new Error("aborted")));
		});
}

/** A state holder and a summary state at the start of a session. */
function deps() {
	return { conversation: createConversationStateHolder(), summary: createConversationSummaryState() };
}

test("a new key opens the round and takes the key into the path state", () => {
	const { conversation, summary } = deps();

	openRound({ promptKey: "k1" }, { conversation, summary });

	expect(conversation.current().openingKey).toBe("k1");
});

test("a new key empties the round's recalled ids", () => {
	const { conversation, summary } = deps();
	conversation.update((state) => ({ ...state, openingKey: "k0", roundRecalledIds: ["a1", "b2"] }));

	openRound({ promptKey: "k1" }, { conversation, summary });

	expect(conversation.current().roundRecalledIds).toEqual([]);
});

test("a new key cancels the summary in flight", async () => {
	const { conversation, summary } = deps();
	const pending = summary.write("r1", abortable(), () => true);

	openRound({ promptKey: "k1" }, { conversation, summary });

	await expect(pending).resolves.toMatchObject({ outcome: "cancelled" });
	expect(summary.current()).toBeUndefined();
});

test("the same key changes nothing and leaves the summary in flight alone", async () => {
	const { conversation, summary } = deps();
	conversation.update((state) => ({ ...state, openingKey: "k1", roundRecalledIds: ["a1"] }));
	let outcome: string | undefined;
	const pending = summary
		.write(
			"r1",
			async () => "the summary",
			() => true,
		)
		.then((result) => {
			outcome = result.outcome;
			result.complete(true);
		});

	openRound({ promptKey: "k1" }, { conversation, summary });

	expect(conversation.current().openingKey).toBe("k1");
	expect(conversation.current().roundRecalledIds).toEqual(["a1"]);
	await pending;
	expect(outcome).toBe("stored");
	expect(summary.current()).toEqual({ key: "r1", text: "the summary" });
});

test("the same prompt text with a newly visible timestamp opens a new round", () => {
	const { conversation, summary } = deps();
	conversation.update((state) => ({ ...state, openingKey: "1000|same", roundRecalledIds: ["a1"] }));
	openRound({ promptKey: "2000|same" }, { conversation, summary });

	expect(conversation.current().openingKey).toBe("2000|same");
	expect(conversation.current().roundRecalledIds).toEqual([]);
});

test("a steer mid-round opens a new round", () => {
	const { conversation, summary } = deps();
	openRound({ promptKey: "k1" }, { conversation, summary });

	openRound({ promptKey: "k2" }, { conversation, summary });

	expect(conversation.current().openingKey).toBe("k2");
});

test("a follow-up that becomes the latest user message opens a new round", async () => {
	const { conversation, summary } = deps();
	openRound({ promptKey: "k1" }, { conversation, summary });
	const pending = summary.write("r1", abortable(), () => true);

	openRound({ promptKey: "k2" }, { conversation, summary });

	expect(conversation.current().openingKey).toBe("k2");
	await expect(pending).resolves.toMatchObject({ outcome: "cancelled" });
	expect(summary.current()).toBeUndefined();
});

test("a cancel with no summary in flight does nothing", () => {
	const { conversation, summary } = deps();
	openRound({ promptKey: "k1" }, { conversation, summary });

	expect(() => openRound({ promptKey: "k2" }, { conversation, summary })).not.toThrow();
	expect(conversation.current().openingKey).toBe("k2");
});
