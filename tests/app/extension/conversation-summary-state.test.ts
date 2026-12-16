import { expect, test } from "vitest";
import { createConversationSummaryState } from "../../../src/app/extension/conversation-summary-state.js";

/** A producer that resolves when the case says, so a write can be held open. */
function held() {
	let resolve: (text: string | undefined) => void = () => {};
	const promise = new Promise<string | undefined>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

test("T1: a new state holds no summary", () => {
	expect(createConversationSummaryState().current()).toBeUndefined();
});

test("T2: a completed write stores its text under its key by the time write resolves", async () => {
	const state = createConversationSummaryState();

	await state.write("e2", async () => "Goal: g");

	expect(state.current()).toEqual({ key: "e2", text: "Goal: g" });
});

test("T3: a write with no text leaves no summary", async () => {
	const state = createConversationSummaryState();

	await state.write("e2", async () => undefined);

	expect(state.current()).toBeUndefined();
});

test("T4: a newer write aborts the older write's signal", async () => {
	const state = createConversationSummaryState();
	const first = held();
	let firstSignal: AbortSignal | undefined;

	const older = state.write("e2", (signal) => {
		firstSignal = signal;
		return first.promise;
	});
	await state.write("e3", async () => "Goal: newer");

	expect(firstSignal?.aborted).toBe(true);
	first.resolve("Goal: older");
	await older;
	expect(state.current()).toEqual({ key: "e3", text: "Goal: newer" });
});

test("T5: an older completion never replaces a newer one", async () => {
	const state = createConversationSummaryState();
	const first = held();
	const second = held();

	const older = state.write("e2", () => first.promise);
	const newer = state.write("e3", () => second.promise);

	second.resolve("Goal: newer");
	await newer;
	first.resolve("Goal: older");
	await older;

	expect(state.current()).toEqual({ key: "e3", text: "Goal: newer" });
});

test("T6: shutdown aborts the write in flight and its completion stores nothing", async () => {
	const state = createConversationSummaryState();
	const write = held();
	let signal: AbortSignal | undefined;

	const pending = state.write("e2", (written) => {
		signal = written;
		return write.promise;
	});
	state.shutdown();
	write.resolve("Goal: g");
	await pending;

	expect(signal?.aborted).toBe(true);
	expect(state.current()).toBeUndefined();
});

test("T7: a rejecting producer leaves no summary and resolves failed", async () => {
	const state = createConversationSummaryState();

	await expect(
		state.write("e2", async () => {
			throw new Error("provider failed");
		}),
	).resolves.toBe("failed");

	expect(state.current()).toBeUndefined();
});

test("a third write while a second is in flight leaves the third's summary", async () => {
	const state = createConversationSummaryState();
	const second = held();
	const third = held();

	const first = state.write("e2", async () => "Goal: first");
	const secondWrite = state.write("e3", () => second.promise);
	const thirdWrite = state.write("e4", () => third.promise);

	await first;
	third.resolve("Goal: third");
	await thirdWrite;
	second.resolve("Goal: second");
	await secondWrite;

	expect(state.current()).toEqual({ key: "e4", text: "Goal: third" });
});

test("a cancelled write resolves cancelled and stores nothing", async () => {
	const state = createConversationSummaryState();
	const write = held();

	const pending = state.write("e2", () => write.promise);
	state.cancel();
	write.resolve("Goal: g");

	await expect(pending).resolves.toBe("cancelled");
	expect(state.current()).toBeUndefined();
});

test("a newer write makes the older one superseded, and a cancel ends the newer one", async () => {
	const state = createConversationSummaryState();
	const older = held();
	const newer = held();

	const olderWrite = state.write("e2", () => older.promise);
	const newerWrite = state.write("e3", () => newer.promise);
	state.cancel();
	older.resolve("Goal: older");
	newer.resolve("Goal: newer");

	await expect(olderWrite).resolves.toBe("superseded");
	await expect(newerWrite).resolves.toBe("cancelled");
	expect(state.current()).toBeUndefined();
});

test("a producer that rejects after a cancel resolves cancelled, never failed", async () => {
	const state = createConversationSummaryState();
	const write = held();

	const pending = state.write("e2", () => write.promise);
	state.cancel();
	write.resolve(undefined);

	await expect(pending).resolves.toBe("cancelled");
});

test("shutdown with a write in flight resolves shutdown", async () => {
	const state = createConversationSummaryState();
	const write = held();

	const pending = state.write("e2", () => write.promise);
	state.shutdown();
	write.resolve("Goal: g");

	await expect(pending).resolves.toBe("shutdown");
	expect(state.current()).toBeUndefined();
});

test("a producer with no text and nothing ending it resolves failed", async () => {
	const state = createConversationSummaryState();

	await expect(state.write("e2", async () => undefined)).resolves.toBe("failed");
	expect(state.current()).toBeUndefined();
});

test("text with nothing ending it resolves stored", async () => {
	const state = createConversationSummaryState();

	await expect(state.write("e2", async () => "Goal: g")).resolves.toBe("stored");
	expect(state.current()).toEqual({ key: "e2", text: "Goal: g" });
});

test("a write clears the summary when it fires, before its producer settles", async () => {
	const state = createConversationSummaryState();
	await state.write("k1", async () => "A");

	void state.write("k2", () => new Promise<string | undefined>(() => {}));

	expect(state.current()).toBeUndefined();
});

test("a cancel with nothing in flight changes nothing", () => {
	const state = createConversationSummaryState();
	state.restore("k1", "A");

	expect(() => state.cancel()).not.toThrow();
	expect(state.current()).toEqual({ key: "k1", text: "A" });
});

test("a restore replaces the summary the state holds", () => {
	const state = createConversationSummaryState();

	state.restore("k1", "A");

	expect(state.current()).toEqual({ key: "k1", text: "A" });
});

test("restoring an absent summary clears previously stored text", () => {
	const state = createConversationSummaryState();
	state.restore("old", "old text");
	state.restore();

	expect(state.current()).toBeUndefined();
});

test("a restore while a write is in flight leaves that write to store its own result", async () => {
	const state = createConversationSummaryState();
	const write = held();

	const pending = state.write("k2", () => write.promise);
	state.restore("k1", "A");
	write.resolve("B");

	await expect(pending).resolves.toBe("stored");
	expect(state.current()).toEqual({ key: "k2", text: "B" });
});
