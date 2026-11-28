import { type ArchivedItem, census, itemViews } from "../domain/archived-output.js";
import { contextFigure } from "../domain/context-figure.js";
import type { ConversationState } from "../domain/conversation-state.js";
import { conversationHeldBack, turnHeldBack } from "../domain/held-back.js";
import { netOf } from "../domain/money-terms.js";
import { meanActiveTurns } from "../domain/stub-lifetime.js";
import type { ArchiveStore, ConversationStateHolder, DisplayHolder, FigureReadings, FigureSet } from "./ports.js";

/**
 * The figure set's one composition, which the report calls too: every figure §3.9 lists, built from
 * the readings a publishing registrar hands over unevaluated and the state's own terms. The turn
 * figure is the previous request's held-back figure when the group is observed, and the carried
 * items' sum with no recall when it is not; it is never recomputed from the accrual's recalled ids.
 */
export function composeFigures(
	readings: FigureReadings,
	state: ConversationState,
	items: readonly ArchivedItem[],
): FigureSet {
	const views = itemViews(items, readings.eligibleIds, state.marks);
	const counted = census(views);
	const context = contextFigure(readings.context.tokens, readings.context.window);
	const x = state.fileTotals.stubSavingDollars + state.round.stubSavingDollars;
	const y = state.fileTotals.rewriteDollars + state.round.rewriteDollars;
	const z = state.fileTotals.recallDollars + state.round.recallDollars;
	const saving = netOf({ x, y, z });
	const spend = state.fileTotals.spendDollars + state.round.spendDollars;
	return {
		contextTokens: context.tokens,
		contextPercent: context.percent,
		tokensHeldBackTurn: state.previousRequest?.heldBack ?? turnHeldBack(views, []),
		tokensHeldBack: conversationHeldBack(state.fileTotals.heldBack, state.round.heldBack),
		sizesMeasured: counted.measured,
		sizesEstimated: counted.estimated,
		stubActiveTurns: meanActiveTurns(views, state.turnOrdinal, state.recalledTurns),
		stubSavingDollars: x,
		rewriteDollars: y,
		recallDollars: z,
		savingDollars: saving,
		spendDollars: spend,
		trueTotalDollars: readings.piTotal.costDollars + spend,
		taiknrLessTotalDollars: readings.piTotal.costDollars + saving,
		unreportedCalls: state.fileTotals.unreportedCalls.length + state.round.unreportedCalls.length,
		unpricedCalls: state.fileTotals.unpricedCalls + state.round.unpricedCalls,
	};
}

/** Push one figure set to every installed display, evaluating the reading only when one is installed. */
export function publishFigures(
	read: () => FigureReadings,
	deps: { displays: DisplayHolder; conversation: ConversationStateHolder; store: ArchiveStore },
): void {
	if (!deps.displays.hasDisplay()) return;
	deps.displays.pushFigures(composeFigures(read(), deps.conversation.current(), deps.store.getAll()));
}

/** The decision indicator's push: the scoring's running flag and its id count, carrying no figure set. */
export function indicatorPush(displays: DisplayHolder): (running: boolean, ids: number) => void {
	return (running, ids) => displays.pushIndicator({ running, ids });
}
