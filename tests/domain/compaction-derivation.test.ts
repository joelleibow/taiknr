import { expect, test } from "vitest";
import { derive } from "../../src/domain/compaction-derivation.js";
import type { RoundRecord } from "../../src/domain/conversation-record.js";
import type { PathEntry } from "../../src/domain/path-entry.js";

/** The derivation's input, as the module's one export takes it. */
type DerivationInput = Parameters<typeof derive>[0];

/** A tool result's entry. */
function toolResult(id: string): PathEntry {
	return { kind: "toolResult", id, timestampMs: 0, omitted: false, hasNonTextBlock: false };
}

/** A user message entry. */
function user(id: string): PathEntry {
	return { kind: "user", id, timestampMs: 0, omitted: false };
}

/** An assistant entry, whose position a record's entry id names. */
function assistant(id: string): PathEntry {
	return {
		kind: "assistant",
		id,
		timestampMs: 0,
		omitted: false,
		provider: "anthropic",
		model: "opus",
		stopReason: "tool_use",
		contextTokens: 0,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costTotal: 0 },
	};
}

/** A compaction entry whose kept boundary names an entry. */
function compaction(id: string, firstKeptEntryId: string): PathEntry {
	return { kind: "compaction", id, firstKeptEntryId };
}

/** A round record whose path state a case reads. */
function round(turnOrdinal: number, recalledTurns: Record<string, number>): RoundRecord {
	return {
		deltas: {
			heldBack: 0,
			stubSavingDollars: 0,
			rewriteDollars: 0,
			recallDollars: 0,
			spendDollars: 0,
			cancelledSummaries: 0,
			unreportedCalls: [],
			unpricedCalls: 0,
		},
		path: { turnOrdinal, recalledTurns },
	};
}

/** The path two compactions walk: t1, t2, t3, t4 and t5 with the boundaries after t2 and after t4. */
const PATH: readonly PathEntry[] = [
	user("u1"),
	toolResult("t1"),
	assistant("a1"),
	toolResult("t2"),
	compaction("c1", "t2"),
	toolResult("t3"),
	assistant("a2"),
	toolResult("t4"),
	compaction("c2", "t4"),
	toolResult("t5"),
];

/** The path's two records, the second carrying the turn and tally a mark reads. */
const RECORDS: DerivationInput["records"] = [
	{ entryId: "a1", record: round(5, { t1: 1 }) },
	{ entryId: "a2", record: round(12, { t2: 2 }) },
];

test("CD4 no compaction on the path leaves every item alone", () => {
	const path = PATH.filter((entry) => entry.kind !== "compaction");
	const derived = derive({ path, itemIds: ["t1", "t2", "t3", "t4", "t5"], records: RECORDS });

	expect([...derived.pruned]).toEqual([]);
	expect(derived.marks.size).toBe(0);
});

test("CD5 one compaction marks what falls before its kept boundary and prunes nothing", () => {
	const path = PATH.slice(0, 6);
	const derived = derive({ path, itemIds: ["t1", "t2", "t3"], records: RECORDS });

	expect([...derived.pruned]).toEqual([]);
	expect([...derived.marks.keys()]).toEqual(["t1"]);
	expect(derived.marks.get("t1")).toEqual({ turn: 5, recalledTurns: 1 });
});

test("CD1 an item before the previous compaction's kept boundary is pruned", () => {
	const derived = derive({ path: PATH, itemIds: ["t1", "t2", "t3", "t4", "t5"], records: RECORDS });

	expect([...derived.pruned]).toEqual(["t1"]);
});

test("CD2 an item before the latest boundary and not pruned is marked with that compaction's turn and its own recalled count", () => {
	const derived = derive({ path: PATH, itemIds: ["t1", "t2", "t3"], records: RECORDS });

	expect(derived.marks.get("t2")).toEqual({ turn: 12, recalledTurns: 2 });
	expect(derived.marks.get("t3")).toEqual({ turn: 12, recalledTurns: 0 });
});

test("CD3 an item after the latest boundary is neither pruned nor marked", () => {
	const derived = derive({ path: PATH, itemIds: ["t4", "t5"], records: RECORDS });

	expect([...derived.pruned]).toEqual([]);
	expect(derived.marks.size).toBe(0);
});

test("a compaction whose kept boundary is the first entry marks and prunes nothing", () => {
	const path: readonly PathEntry[] = [user("u1"), toolResult("t1"), compaction("c1", "u1")];
	const derived = derive({ path, itemIds: ["t1"], records: RECORDS });

	expect([...derived.pruned]).toEqual([]);
	expect(derived.marks.size).toBe(0);
});

test("an item whose tool result is off the path is neither pruned nor marked", () => {
	const derived = derive({ path: PATH, itemIds: ["t9"], records: RECORDS });

	expect([...derived.pruned]).toEqual([]);
	expect(derived.marks.size).toBe(0);
});

test("a compaction with no round record before it marks at turn 0", () => {
	const path: readonly PathEntry[] = [user("u1"), toolResult("t1"), toolResult("t2"), compaction("c1", "t2")];
	const derived = derive({ path, itemIds: ["t1"], records: [] });

	expect(derived.marks.get("t1")).toEqual({ turn: 0, recalledTurns: 0 });
});
