import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { RecordStore } from "../../use-cases/ports.js";

/** The data a custom entry of `customType` carries, or nothing when the entry is another type. */
function dataOf(entry: SessionEntry, customType: string): { data: unknown } | undefined {
	if (entry.type !== "custom" || entry.customType !== customType) return undefined;
	return { data: entry.data };
}

export function createPiRecordReader(
	branch: () => SessionEntry[],
	entries: () => SessionEntry[],
): Pick<RecordStore, "readPath" | "readFile"> {
	return {
		readFile: (customType) =>
			entries().flatMap((entry) => {
				const found = dataOf(entry, customType);
				return found === undefined ? [] : [found.data];
			}),
		readPath: (customType) =>
			branch().flatMap((entry) => {
				const found = dataOf(entry, customType);
				return found === undefined ? [] : [{ entryId: entry.id, data: found.data }];
			}),
	};
}

/**
 * The record-store port over pi's own custom entries: one append, the file's entries of a type and
 * the path's entries of a type with each entry's id. It reads the leaf id before the append, so a
 * failed write names the type and the leaf and swallows nothing. Its caller names the type, so the
 * adapter imports neither of the two custom-type constants.
 */
export function createPiRecordsAdapter(pi: ExtensionAPI, ctx: ExtensionContext): RecordStore {
	return {
		append(customType: string, data: unknown): void {
			const leafId = ctx.sessionManager.getLeafId();
			try {
				pi.appendEntry(customType, data);
			} catch (cause) {
				throw new Error(`${customType} write failed at leaf ${leafId}`, { cause });
			}
		},
		...createPiRecordReader(
			() => ctx.sessionManager.getBranch(),
			() => ctx.sessionManager.getEntries(),
		),
	};
}
