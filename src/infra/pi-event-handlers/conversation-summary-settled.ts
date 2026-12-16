import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SessionConfig } from "../../config/session-config.js";
import type { SummaryCallFacts } from "../../domain/conversation-record.js";
import type { ConversationStateHolder, ConversationSummaryState, SummaryPreparation } from "../../use-cases/ports.js";
import { recordSummary } from "../../use-cases/record-summary.js";
import { newestAssistantEntryId } from "../adapters/pi-context-adapter.js";
import { createOncePerSessionNotifier } from "../adapters/pi-notifier-adapter.js";
import { createPiRecordsAdapter } from "../adapters/pi-records-adapter.js";
import { createPiSummarizerAdapter } from "../adapters/pi-summarizer-adapter.js";

/**
 * Writes the session's summary when a run settles. The write is started and not awaited, because pi
 * awaits every `agent_settled` handler and the summary must not hold the settle open. The producer
 * captures the call's facts, and the completion commits its prepared outcome before exposing text,
 * so the facts are counted once and no figure is pushed here. One notifier per
 * registration, so one warning per session for each notice.
 */
export function registerConversationSummarySettledHandler(
	pi: ExtensionAPI,
	deps: { config: SessionConfig; summary: ConversationSummaryState; captureConversation(): ConversationStateHolder },
): void {
	let current: ExtensionContext;
	const summarizerNotice = createOncePerSessionNotifier(() => current);
	const invalidFact = createOncePerSessionNotifier(() => current);
	const writeFailed = createOncePerSessionNotifier(() => current);

	pi.on("agent_settled", (event, ctx) => {
		deps.config.claimSettled(event);
		current = ctx;
		const state = deps.config.state;
		if (state.status !== "ready" || !state.config.conversationSummaryEnabled) return;
		const owner = deps.config.captureActivation();
		if (owner === undefined) return;
		const conversation = deps.captureConversation();
		const entries = ctx.sessionManager.getBranch();
		const key = newestAssistantEntryId(entries);
		if (key === undefined) return;
		const records = createPiRecordsAdapter(pi, ctx);
		let facts: SummaryCallFacts | undefined;
		let preparation: SummaryPreparation | undefined;
		void deps.summary
			.write(
				key,
				async (signal) => {
					const notifier = {
						notifyOnce: (message: string) => {
							if (owner.isAuthorized() && !signal.aborted) summarizerNotice.notifyOnce(message);
						},
					};
					const summarizer = createPiSummarizerAdapter(ctx, state.config, notifier);
					const result = await summarizer.summarize(entries, signal);
					facts = result.facts;
					return result.text;
				},
				() => owner.isAuthorized(),
			)
			.then((result) => {
				preparation = result;
				const accepted = recordSummary(
					{ assistantEntryId: key, text: result.text, facts, outcome: result.outcome },
					{
						conversation,
						records,
						invalidFact,
						writeFailed,
						authorized: () => owner.isAuthorized() && result.canCommit(),
					},
				);
				result.complete(accepted);
			})
			.catch((cause: unknown) => {
				if (owner.isAuthorized() && (preparation === undefined || preparation.canCommit())) {
					const message = cause instanceof Error ? cause.message : String(cause);
					writeFailed.notifyOnce(`taiknr could not complete a summary record commit. cause=${message}`);
				}
			});
	});
}
