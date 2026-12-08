import type { Mark, RoundRecord } from "./conversation-record.js";
import type { PathEntry } from "./path-entry.js";

/**
 * Prune and mark, as design §3.6 states the rule: the path's compaction boundaries and the items' entry
 * positions, and the turn and recalled count the last round record before each compaction carries. This
 * module names no host type.
 */

/**
 * The path, the item ids the store holds — the archive's plus the run's pending items — and the path's
 * valid round records in path order.
 */
interface DerivationInput {
	path: readonly PathEntry[];
	itemIds: readonly string[];
	records: readonly { entryId: string; record: RoundRecord }[];
}

/** The items a compaction put out of reach, and the items it left behind but marked. */
interface Derivation {
	pruned: ReadonlySet<string>;
	marks: ReadonlyMap<string, Mark>;
}

/** A path's positions by entry id: the first entry carrying an id owns it. */
function positions(path: readonly PathEntry[]): ReadonlyMap<string, number> {
	const found = new Map<string, number>();
	path.forEach((entry, index) => {
		if (!found.has(entry.id)) found.set(entry.id, index);
	});
	return found;
}

/** One compaction's kept boundary as a path position, or undefined when its kept id is not on the path. */
interface Boundary {
	position: number;
	keptPosition: number;
}

function boundaries(path: readonly PathEntry[], at: ReadonlyMap<string, number>): Boundary[] {
	const found: Boundary[] = [];
	path.forEach((entry, position) => {
		if (entry.kind !== "compaction") return;
		const keptPosition = at.get(entry.firstKeptEntryId);
		if (keptPosition === undefined) return;
		found.push({ position, keptPosition });
	});
	return found;
}

/** The turn ordinal and the tally the last round record before a position carries. */
function recordBefore(
	records: DerivationInput["records"],
	at: ReadonlyMap<string, number>,
	position: number,
): RoundRecord["path"] | undefined {
	let found: { index: number; path: RoundRecord["path"] } | undefined;
	for (const candidate of records) {
		const index = at.get(candidate.entryId);
		if (index === undefined || index >= position) continue;
		if (found === undefined || index > found.index) found = { index, path: candidate.record.path };
	}
	return found?.path;
}

/** The items a compaction put out of reach, and the items it left behind but marked. */
export function derive(input: DerivationInput): Derivation {
	const at = positions(input.path);
	const found = boundaries(input.path, at);
	const pruned = new Set<string>();
	const marks = new Map<string, Mark>();
	if (found.length === 0) return { pruned, marks };

	const previous = found.length >= 2 ? found[found.length - 2] : undefined;
	const latest = found[found.length - 1];
	const before = recordBefore(input.records, at, latest.position);
	for (const id of input.itemIds) {
		const position = at.get(id);
		if (position === undefined) continue;
		if (previous !== undefined && position < previous.keptPosition) {
			pruned.add(id);
			continue;
		}
		if (position >= latest.keptPosition) continue;
		marks.set(id, { turn: before?.turnOrdinal ?? 0, recalledTurns: before?.recalledTurns[id] ?? 0 });
	}
	return { pruned, marks };
}
