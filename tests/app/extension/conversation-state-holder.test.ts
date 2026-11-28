import { expect, test } from "vitest";
import { createConversationStateHolder } from "../../../src/app/extension/conversation-state-holder.js";
import { emptyState } from "../../../src/domain/conversation-state.js";

test("a fresh holder holds the empty state", () => {
	const holder = createConversationStateHolder();
	expect(holder.current()).toEqual(emptyState());
});

test("an update replaces the value with what its updater returns", () => {
	const holder = createConversationStateHolder();
	const seeded = { ...emptyState(), turnOrdinal: 12 };
	holder.update(() => seeded);
	expect(holder.current()).toBe(seeded);
});

test("an async updater fails tsc", () => {
	const holder = createConversationStateHolder();
	// @ts-expect-error an updater returns the state, so a promise fails the type check
	holder.update(async () => emptyState());
});

test("two writers that run asynchronously both land", async () => {
	const holder = createConversationStateHolder();
	const bump = async () => {
		await Promise.resolve();
		holder.update((state) => ({ ...state, turnOrdinal: state.turnOrdinal + 1 }));
	};
	await Promise.all([bump(), bump()]);
	expect(holder.current().turnOrdinal).toBe(2);
});

test("a throwing updater leaves the value as it was and the throw reaches the caller", () => {
	const holder = createConversationStateHolder();
	const seeded = { ...emptyState(), turnOrdinal: 12 };
	holder.update(() => seeded);
	expect(() =>
		holder.update(() => {
			throw new Error("refused");
		}),
	).toThrow("refused");
	expect(holder.current()).toBe(seeded);
});
