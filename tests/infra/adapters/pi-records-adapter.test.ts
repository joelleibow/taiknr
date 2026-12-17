import type {
	ExtensionAPI,
	ExtensionContext,
	SessionEntry,
	SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { TAIKNR_PREVIOUS_REQUEST_TYPE } from "../../../src/domain/conversation-record.js";
import { createPiRecordReader, createPiRecordsAdapter } from "../../../src/infra/adapters/pi-records-adapter.js";

const RECORD = "taiknr-round-record";
const OTHER = "another-extension";

/** A custom entry carrying `data`, its id and type set. */
function custom(id: string, customType: string, data: unknown): SessionEntry {
	return { type: "custom", id, parentId: null, timestamp: "2026-01-01T00:00:00.000Z", customType, data };
}

/** A message entry, so a read has a non-custom entry to skip. */
const message: SessionMessageEntry = {
	type: "message",
	id: "m1",
	parentId: null,
	timestamp: "2026-01-01T00:00:00.000Z",
	message: { role: "user", content: "hello" } as SessionMessageEntry["message"],
};

/** A host that records every call it receives, in one order, and answers from its options. */
function recordingHost(options: {
	branch?: SessionEntry[];
	entries?: SessionEntry[];
	leafId?: string | null;
	appendThrows?: Error;
}) {
	const calls: string[] = [];
	const appended: { customType: string; data: unknown }[] = [];
	const ctx = {
		sessionManager: {
			getLeafId: () => {
				calls.push("getLeafId");
				return options.leafId ?? null;
			},
			getBranch: () => {
				calls.push("getBranch");
				return options.branch ?? [];
			},
			getEntries: () => {
				calls.push("getEntries");
				return options.entries ?? options.branch ?? [];
			},
		},
	} as unknown as ExtensionContext;
	const pi = {
		appendEntry(customType: string, data: unknown) {
			calls.push("appendEntry");
			if (options.appendThrows !== undefined) throw options.appendThrows;
			appended.push({ customType, data });
		},
	} as unknown as ExtensionAPI;
	return { store: createPiRecordsAdapter(pi, ctx), calls, appended };
}

test("captured readers retain branch and file data when the live host advances", () => {
	const branch = [message, custom("p1", RECORD, "invalid"), custom("other", OTHER, 3), custom("p3", RECORD, 7)];
	const entries = [...branch, custom("f1", RECORD, { offPath: true })];
	const fixedBranch = [...branch];
	const fixedEntries = [...entries];
	const fixed = createPiRecordReader(
		() => fixedBranch,
		() => fixedEntries,
	);
	const options = { branch, entries };
	const { store: live } = recordingHost(options);
	const path = [
		{ entryId: "p1", data: "invalid" },
		{ entryId: "p3", data: 7 },
	];
	const file = ["invalid", 7, { offPath: true }];
	expect(fixed.readPath(RECORD)).toEqual(live.readPath(RECORD));
	expect(fixed.readFile(RECORD)).toEqual(live.readFile(RECORD));
	expect(fixed.readFile(RECORD)).toEqual(file);
	expect(fixed.readPath("missing")).toEqual([]);
	expect(
		createPiRecordReader(
			() => [],
			() => [],
		).readFile(RECORD),
	).toEqual([]);
	options.branch = [...branch, custom("p2", RECORD, 42)];
	options.entries = [...entries, custom("p2", RECORD, 42)];
	expect(fixed.readPath(RECORD)).toEqual(path);
	expect(fixed.readFile(RECORD)).toEqual(file);
	expect(live.readPath(RECORD)).toEqual([...path, { entryId: "p2", data: 42 }]);
	expect(live.readFile(RECORD)).toEqual([...file, 42]);
});

test("readFile returns the file's entries of the type, in file order and unvalidated", () => {
	const { store } = recordingHost({
		entries: [
			custom("e1", RECORD, { a: 1 }),
			message,
			custom("e2", OTHER, { b: 2 }),
			custom("e3", RECORD, "not an object"),
		],
	});
	expect(store.readFile(RECORD)).toEqual([{ a: 1 }, "not an object"]);
});

test("readFile reads an empty file as no entries", () => {
	const { store } = recordingHost({ entries: [] });
	expect(store.readFile(RECORD)).toEqual([]);
});

test("readPath returns the path's entries of the type in path order, each with its entry id", () => {
	const { store } = recordingHost({
		branch: [custom("e1", RECORD, { a: 1 }), custom("e2", OTHER, { b: 2 }), custom("e3", RECORD, { c: 3 })],
	});
	expect(store.readPath(RECORD)).toEqual([
		{ entryId: "e1", data: { a: 1 } },
		{ entryId: "e3", data: { c: 3 } },
	]);
});

test("readPath leaves out an entry on a branch the path does not carry", () => {
	const { store } = recordingHost({
		branch: [custom("e1", RECORD, { a: 1 })],
		entries: [custom("e1", RECORD, { a: 1 }), custom("e9", RECORD, { offBranch: true })],
	});
	expect(store.readPath(RECORD)).toEqual([{ entryId: "e1", data: { a: 1 } }]);
});

test("an append reads the leaf id before it writes, and writes the type and data it was handed", () => {
	const { store, calls, appended } = recordingHost({ leafId: "leaf-1" });
	store.append(RECORD, { a: 1 });
	expect(calls).toEqual(["getLeafId", "appendEntry"]);
	expect(appended).toEqual([{ customType: RECORD, data: { a: 1 } }]);
});

test("an append that throws names the type and the leaf, and carries the original error as its cause", () => {
	const original = new Error("the session file is read-only");
	const { store } = recordingHost({ leafId: "leaf-1", appendThrows: original });
	let thrown: unknown;
	try {
		store.append(RECORD, { a: 1 });
	} catch (error) {
		thrown = error;
	}
	expect(thrown).toBeInstanceOf(Error);
	expect((thrown as Error).message).toBe(`${RECORD} write failed at leaf leaf-1`);
	expect((thrown as Error).cause).toBe(original);
});

test("an append with no leaf names null in its message", () => {
	const { store } = recordingHost({ leafId: null, appendThrows: new Error("boom") });
	expect(() => store.append(RECORD, {})).toThrow(`${RECORD} write failed at leaf null`);
});

test("A33 readPath round-trips a taiknr-previous-request entry", () => {
	const data = { assistantEntryId: "r2", recalledIds: ["a1"], blockState: null, heldBack: -20 };
	const { store } = recordingHost({ branch: [custom("e2", TAIKNR_PREVIOUS_REQUEST_TYPE, data)] });

	expect(store.readPath(TAIKNR_PREVIOUS_REQUEST_TYPE)).toEqual([{ entryId: "e2", data }]);
});
