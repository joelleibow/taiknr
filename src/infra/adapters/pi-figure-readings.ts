import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { FigureReadings } from "../../use-cases/ports.js";
import { readEligibleArchivedIds, readStubbedInCountIds, readToolResultIds } from "./pi-archive-adapter.js";
import { readContextAnchor, readContextUsage } from "./pi-context-usage-adapter.js";
import { readPiTotal } from "./pi-session-totals-adapter.js";

/**
 * The host readings one figure push or one report reads, from that event's own context: the eligible
 * set, the ids of the tool results on the branch, the context reading, the stubs the context count's own
 * anchor already carries, and pi's total. This is the one place they are read, so a registrar hands
 * `publishFigures` a deferred call to this and never five reads of its own (design §3.10(a)). The branch
 * and its anchor are each read once, and the same anchor decides both the count and the stub set.
 */
export function readFigureReadings(ctx: ExtensionContext): FigureReadings {
	return readFigureReadingsFromEntries(ctx, ctx.sessionManager.getBranch(), ctx.sessionManager.getEntries());
}

export function readFigureReadingsFromEntries(
	ctx: ExtensionContext,
	branch: SessionEntry[],
	entries: SessionEntry[],
): FigureReadings {
	const anchor = readContextAnchor(branch);
	return {
		eligibleIds: readEligibleArchivedIds(branch),
		pathToolResultIds: readToolResultIds(branch),
		context: readContextUsage(ctx, branch, anchor),
		stubbedInCount: readStubbedInCountIds(branch, anchor.position),
		piTotal: readPiTotal(entries),
	};
}
