import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { FigureReadings } from "../../use-cases/ports.js";
import { readEligibleArchivedIds, readToolResultIds } from "./pi-archive-adapter.js";
import { readContextUsage } from "./pi-context-usage-adapter.js";
import { readPiTotal } from "./pi-session-totals-adapter.js";

/**
 * The host readings one figure push or one report reads, from that event's own context: the eligible
 * set, the ids of the tool results on the branch, the context reading and pi's total. This is the one
 * place they are read, so a registrar hands `publishFigures` a deferred call to this and never three
 * reads of its own (design §3.10(a)).
 */
export function readFigureReadings(ctx: ExtensionContext): FigureReadings {
	const branch = ctx.sessionManager.getBranch();
	return {
		eligibleIds: readEligibleArchivedIds(branch),
		pathToolResultIds: readToolResultIds(branch),
		context: readContextUsage(ctx),
		piTotal: readPiTotal(ctx),
	};
}
