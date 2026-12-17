import { expect, test } from "vitest";
import type { ArchivedItem, ArchivedToolOutput } from "../../src/domain/archived-output.js";
import { hydrateArchiveStore, resolveArchivedItems } from "../../src/use-cases/hydrate-archive-store.js";
import type { ArchiveStore } from "../../src/use-cases/ports.js";

/** A size estimator that counts characters, so a case can state a size as its text's length. */
const estimator = { estimate: (text: string) => text.length };

/** A complete item with just the id and stub this file asserts on. */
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
 * the real one, so a case can assert both the call and the resulting contents.
 */
function recordingStore() {
	const calls: string[] = [];
	const received: ArchivedItem[][] = [];
	const items = new Map<string, ArchivedItem>();
	const store: ArchiveStore = {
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
	};
	return { store, calls, received, items };
}

test("replacement receives one item per id in first-occurrence order with the newest value", () => {
	const { store, calls, received } = recordingStore();
	const newer = { ...item("a"), stub: "newer" };

	hydrateArchiveStore([[item("a"), item("b")], [newer]], store, estimator);

	expect(calls).toEqual(["replaceAll"]);
	expect(received).toEqual([[newer, item("b")]]);
});

test("resolved legacy and complete duplicates use latest metadata in first occurrence order", () => {
	const legacy: ArchivedToolOutput = {
		id: "legacy",
		toolName: "bash",
		argsSummary: "",
		isError: false,
		stub: "old",
		rawText: "old text",
	};
	const latestLegacy = { ...legacy, stub: "new", rawText: "new text" };
	const latestComplete = { ...item("complete"), stub: "complete new", outputSize: 42, measured: true };

	expect(
		resolveArchivedItems(
			[
				[legacy, item("complete")],
				[latestComplete, latestLegacy],
			],
			estimator,
		),
	).toEqual([{ ...latestLegacy, stubSize: 3, outputSize: 8, measured: false }, latestComplete]);
});

test("every batch's items reach one whole replacement in branch order", () => {
	const { store, calls, received } = recordingStore();
	const batches = [[item("a"), item("b")], [item("c")], [item("d")]];

	hydrateArchiveStore(batches, store, estimator);

	expect(calls).toEqual(["replaceAll"]);
	expect(received).toHaveLength(1);
	expect(received[0].map((entry) => entry.id)).toEqual(["a", "b", "c", "d"]);
});

test("no batches replace the contents with nothing", () => {
	const { store, calls, received, items } = recordingStore();
	items.set("stale", item("stale"));

	hydrateArchiveStore([], store, estimator);

	expect(calls).toEqual(["replaceAll"]);
	expect(received).toEqual([[]]);
	expect(store.getAll()).toEqual([]);
});

test("an empty batch beside a full one contributes nothing", () => {
	const { store, received } = recordingStore();

	hydrateArchiveStore([[item("a")], []], store, estimator);

	expect(received[0].map((entry) => entry.id)).toEqual(["a"]);
});

test("hydrating twice over the same batches leaves the same contents", () => {
	const { store } = recordingStore();
	const batches = [[item("a")], [item("b"), item("c")]];

	hydrateArchiveStore(batches, store, estimator);
	const once = store.getAll();
	hydrateArchiveStore(batches, store, estimator);

	expect(store.getAll()).toEqual(once);
});

test("an item the branch does not carry is dropped by the whole replacement", () => {
	const { store } = recordingStore();
	store.addBatch([item("stale")]);

	hydrateArchiveStore([[item("a")]], store, estimator);

	expect(store.getAll().map((entry) => entry.id)).toEqual(["a"]);
});

test("a repeated id keeps the occurrence carried by the later batch", () => {
	const { store } = recordingStore();
	const later = { ...item("a"), stub: "[archived a] later" };

	hydrateArchiveStore([[item("a")], [later]], store, estimator);

	expect(store.getAll()).toEqual([later]);
});

test("one item reaches the store", () => {
	const { store } = recordingStore();

	hydrateArchiveStore([[item("a")]], store, estimator);

	expect(store.getAll().map((entry) => entry.id)).toEqual(["a"]);
});

test("an old entry is sized from its text and measured false", () => {
	const { store } = recordingStore();
	const old: ArchivedToolOutput = {
		id: "aaaa1111",
		toolName: "bash",
		argsSummary: "",
		isError: false,
		stub: "stub text",
		rawText: "raw text",
	};

	hydrateArchiveStore([[old]], store, estimator);

	expect(store.getAll()).toEqual([
		{ ...old, stubSize: "stub text".length, outputSize: "raw text".length, measured: false },
	]);
});

test("an entry with incomplete metrics loads as an old item", () => {
	const { store } = recordingStore();
	const incomplete = { ...item("aaaa1111"), stubSize: undefined, outputSize: undefined, measured: undefined };

	hydrateArchiveStore([[incomplete as unknown as ArchivedToolOutput]], store, estimator);

	expect(store.getAll()).toEqual([
		{
			id: "aaaa1111",
			toolName: "bash",
			argsSummary: "",
			isError: false,
			stub: "[archived aaaa1111]",
			rawText: "x",
			stubSize: "[archived aaaa1111]".length,
			outputSize: 1,
			measured: false,
		},
	]);
});

test("an entry refused for a bad optional field loads as an old item, carrying neither field", () => {
	const { store } = recordingStore();
	const refused = {
		...item("aaaa1111"),
		stubSize: 9,
		outputSize: 9,
		measured: true,
		cacheWriteCost: "x",
		stubbedAtTurn: -1,
	} as unknown as ArchivedToolOutput;

	hydrateArchiveStore([[refused]], store, estimator);

	expect(store.getAll()).toEqual([
		{ ...item("aaaa1111"), stubSize: "[archived aaaa1111]".length, outputSize: 1, measured: false },
	]);
});

test("a complete entry is carried untouched, its committed turn included", () => {
	const { store } = recordingStore();
	const complete = { ...item("aaaa1111"), stubSize: 9, outputSize: 9, measured: true, stubbedAtTurn: 4 };

	hydrateArchiveStore([[complete]], store, estimator);

	expect(store.getAll()).toEqual([complete]);
});

test("a committed turn of zero is a real turn and is carried", () => {
	const { store } = recordingStore();
	const complete = { ...item("aaaa1111"), stubSize: 9, outputSize: 9, measured: true, stubbedAtTurn: 0 };

	hydrateArchiveStore([[complete]], store, estimator);

	expect(store.getAll()[0].stubbedAtTurn).toBe(0);
});
