import type { UnreportedCall } from "../domain/request-facts.js";
import type { Usage } from "../domain/usage.js";
import type { ArchiveStore, ConversationStateHolder, FigureReadings, Pricing, SessionReport } from "./ports.js";
import { composeFigures } from "./publish-figures.js";

export interface BuildSessionReportDeps {
	conversation: ConversationStateHolder;
	store: ArchiveStore;
	pricing: Pricing;
}

/** The synthetic usage a call's estimate is priced over: its sent size as input and nothing else. */
function sentUsage(sentSize: number): Usage {
	return { input: sentSize, output: 0, cacheRead: 0, cacheWrite: 0, costTotal: 0 };
}

/** A call's estimate at the catalog in force, or `undefined` when its model cannot be priced. */
function estimateOf(call: UnreportedCall, pricing: Pricing): number | undefined {
	const lookup = pricing.find(call.kind, call.provider, call.model);
	if (lookup.kind !== "resolved" || lookup.rates.input <= 0) return undefined;
	return pricing.price(sentUsage(call.sentSize), lookup.model);
}

/**
 * Every figure `/taiknr session` shows, worked out at that moment and writing nothing. Its figures are
 * the live composition's, with the two dollar figures raised by the estimates §4.9 makes: each of the
 * file's unreported calls and then the accrual's, priced at the catalog in force, when its model
 * resolves with an input rate above 0. The calls it cannot price join the count the footnote reports.
 */
export function buildSessionReport(readings: FigureReadings, deps: BuildSessionReportDeps): SessionReport {
	const state = deps.conversation.current();
	const figures = composeFigures(readings, state, deps.store.getAll());
	const calls = [...state.fileTotals.unreportedCalls, ...state.round.unreportedCalls];
	let estimated = 0;
	let estimatedCalls = 0;
	let notPricedCalls = figures.unpricedCalls;
	for (const call of calls) {
		const estimate = estimateOf(call, deps.pricing);
		if (estimate === undefined) {
			notPricedCalls += 1;
			continue;
		}
		estimated += estimate;
		estimatedCalls += 1;
	}
	return {
		figures: {
			...figures,
			spendDollars: figures.spendDollars + estimated,
			trueTotalDollars: figures.trueTotalDollars + estimated,
		},
		piTotalDollars: readings.piTotal.costDollars,
		estimatedCalls,
		notPricedCalls,
	};
}
