import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { ActivationDecision, SessionConfig } from "../../config/session-config.js";
import { CONFIG_FILE_NAME } from "../../config/taiknr-config.js";
import { readFigureReadings } from "../../infra/adapters/pi-figure-readings.js";
import { createPiPricingAdapter } from "../../infra/adapters/pi-pricing-adapter.js";
import { buildSessionReport } from "../../use-cases/build-session-report.js";
import type { ArchiveStore, ConversationStateHolder, SessionReport } from "../../use-cases/ports.js";

/** The one argument the command answers. */
const SESSION_ARGUMENT = "session";

/** The one line the command shows for anything else it is handed. */
const USAGE = "Usage: /taiknr session";

/** Dollars: `$` then the value to four decimals, a negative's sign after the `$`. */
function dollars(value: number): string {
	return `$${value.toFixed(4)}`;
}

/** A count: its integer. */
function count(value: number): string {
	return Math.round(value).toString();
}

/** A percentage or a mean: its value to one decimal. */
function oneDecimal(value: number): string {
	return value.toFixed(1);
}

/**
 * The report's lines, in design §3.8's order and labels, joined into the one string a notify carries.
 * Joel's sentence is his, verbatim, and only its three figures are filled in.
 */
function renderReport(report: SessionReport): string {
	const f = report.figures;
	const taiknrLess = f.taiknrLessTotalDollars;
	const saved = taiknrLess - f.trueTotalDollars;
	return [
		"taiknr session",
		`pi's total: ${dollars(report.piTotalDollars)}`,
		`taiknr's own spend: ${dollars(f.spendDollars)}`,
		`true total: ${dollars(f.trueTotalDollars)}`,
		`taiknr-less total: ${dollars(taiknrLess)}`,
		`saving: ${dollars(f.savingDollars)} (stubs ${dollars(f.stubSavingDollars)}, rewrites ${dollars(f.rewriteDollars)}, recalls ${dollars(f.recallDollars)})`,
		`tokens held back over the conversation: ${count(f.tokensHeldBack)}`,
		`tokens held back this turn: ${count(f.tokensHeldBackTurn)}`,
		`tokens pending archive: ${count(f.pendingArchive)}`,
		`context: ${count(f.contextTokens)} tokens, ${oneDecimal(f.contextPercent)}%`,
		`sizes measured / estimated: ${count(f.sizesMeasured)} / ${count(f.sizesEstimated)}`,
		`average turns a stub stays in use: ${oneDecimal(f.stubActiveTurns)}`,
		`If this session were taiknr-less it would of totalled ${dollars(taiknrLess)}. That's right, despite taiknr's decision model usage (and maybe even conversation summaries) costing ${dollars(f.spendDollars)}, the additional costs proved valuable by saving ${dollars(saved)}.`,
		`Estimated total costs include estimates for ${count(report.estimatedCalls)} requests, ${count(report.notPricedCalls)} did not include the cost.`,
	].join("\n");
}

/** The status line for a session that cannot currently enter operational work. */
function inactiveLine(decision: ActivationDecision): string {
	switch (decision.status) {
		case "unresolved":
			return "taiknr is not active: its configuration has not loaded yet. Start a session and run /taiknr session again.";
		case "rejected":
			return `taiknr is not active: ${decision.error.message}. Fix ${CONFIG_FILE_NAME} and start a new session.`;
		case "global-off":
			return `taiknr is not active: enabled is false. Check the effective enabled setting in ${CONFIG_FILE_NAME} and run /reload when idle.`;
		case "restore-failed": {
			const listed =
				decision.listed && decision.selection !== undefined
					? ` ${decision.selection.provider}/${decision.selection.id} is also listed in disabledModels.`
					: "";
			return `taiknr is not active: conversation restore failed.${listed} Check the extension error and run /reload when idle or start a new session.`;
		}
		case "model-listed": {
			const model = `${decision.selection.provider}/${decision.selection.id}`;
			return `taiknr is not active: ${model} is listed in disabledModels. Switch models, or remove it from the effective list and run /reload.`;
		}
		case "awaiting-next-turn": {
			const model =
				decision.selection === undefined
					? "the selected model"
					: `${decision.selection.provider}/${decision.selection.id}`;
			return `taiknr is waiting for the next turn to activate on ${model}.`;
		}
		case "active":
			return "taiknr is not active: conversation activation is in progress.";
	}
}

/**
 * The `/taiknr` command's one handler: the report on `session`, the usage line on anything else, and a
 * warning naming what to fix while the session's config is not ready. It reads its figures from the
 * command's own context each time and makes one notify call, so the lines stay one status block.
 */
export function registerSessionCommand(
	pi: ExtensionAPI,
	deps: { session: SessionConfig; conversation: ConversationStateHolder; store: ArchiveStore },
): void {
	pi.registerCommand("taiknr", {
		description: "taiknr's figures for this session: /taiknr session",
		handler: async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
			const argument = args.trim();
			if (argument !== SESSION_ARGUMENT) {
				ctx.ui.notify(USAGE, "info");
				return;
			}
			const status = deps.session.status;
			if (!status.active) {
				ctx.ui.notify(inactiveLine(status.decision), "warning");
				return;
			}
			let report: SessionReport;
			try {
				report = buildSessionReport(readFigureReadings(ctx), {
					conversation: deps.conversation,
					store: deps.store,
					pricing: createPiPricingAdapter(ctx),
				});
			} catch (cause) {
				const message = cause instanceof Error ? cause.message : String(cause);
				ctx.ui.notify(`taiknr could not build the report: ${message}`, "warning");
				return;
			}
			ctx.ui.notify(renderReport(report), "info");
		},
	});
}
