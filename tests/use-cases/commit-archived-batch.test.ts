import { expect, test } from "vitest";
import type { ArchivedItem } from "../../src/domain/archived-output.js";
import { commitArchivedBatch } from "../../src/use-cases/commit-archived-batch.js";
import type { ArchiveStore } from "../../src/use-cases/ports.js";

/** An item with just the id this file asserts on, and complete metrics. */
function item(id: string): ArchivedItem {
	return {
		id,
		toolName: "bash",
		argsSummary: "",
		isError: false,
		stub: `[archived ${id}]`,
		rawText: "x",
		stubSize: 0,
		outputSize: 0,
		measured: false,
	};
}

/**
 * A store that records every method called and every batch handed to it, and keeps its items like
 * the real one, so a case can assert both the calls and the contents.
 */
function recordingStore() {
	const calls: string[] = [];
	const received: ArchivedItem[][] = [];
	const items = new Map<string, ArchivedItem>();
	const store: ArchiveStore = {
		size: () => {
			calls.push("size");
			return items.size;
		},
		get: (id) => {
			calls.push("get");
			return items.get(id);
		},
		getAll: () => {
			calls.push("getAll");
			return [...items.values()];
		},
		addBatch: (batch) => {
			calls.push("addBatch");
			received.push([...batch]);
			for (const entry of batch) items.set(entry.id, entry);
		},
		replaceAll: (batch) => {
			calls.push("replaceAll");
			received.push([...batch]);
			items.clear();
			for (const entry of batch) items.set(entry.id, entry);
		},
		clear: () => {
			calls.push("clear");
			items.clear();
		},
	};
	return { store, calls, received, items };
}

test("a settled batch lands in the store once, in order", () => {
	const { store, calls, received } = recordingStore();
	const batch = [item("a"), item("b")];

	commitArchivedBatch(batch, store);

	expect(calls).toEqual(["addBatch"]);
	expect(received).toHaveLength(1);
	expect(received[0].map((entry) => entry.id)).toEqual(["a", "b"]);
});

test("nothing pending commits nothing and never writes", () => {
	const { store, calls } = recordingStore();

	commitArchivedBatch([], store);

	expect(calls).toEqual([]);
});

test("committing one item calls nothing but addBatch", () => {
	const { store, calls } = recordingStore();

	commitArchivedBatch([item("a")], store);

	expect(calls).toEqual(["addBatch"]);
});

test("several items commit as one batch", () => {
	const { store, received } = recordingStore();

	commitArchivedBatch([item("a"), item("b"), item("c")], store);

	expect(received).toHaveLength(1);
	expect(received[0]).toHaveLength(3);
});

test("the batch handed in is neither mutated nor reordered", () => {
	const { store } = recordingStore();
	const batch = [item("a"), item("b")];

	commitArchivedBatch(batch, store);

	expect(batch.map(({ id }) => id)).toEqual(["a", "b"]);
});
