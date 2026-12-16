import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SessionConfig } from "../../config/session-config.js";
import type { SummaryCallFacts } from "../../domain/conversation-record.js";
import type { ConversationStateHolder, ConversationSummaryState } from "../../use-cases/ports.js";
import { recordSummary } from "../../use-cases/record-summary.js";
import { newestAssistantEntryId } from "../adapters/pi-context-adapter.js";
import { createOncePerSessionNotifier } from "../adapters/pi-notifier-adapter.js";
import { createPiRecordsAdapter } from "../adapters/pi-records-adapter.js";
import { createPiSummarizerAdapter } from "../adapters/pi-summarizer-adapter.js";

/**
 * Writes the session's summary when a run settles. The write is started and not awaited, because pi
 * awaits every `agent_settled` handler and the summary must not hold the settle open. The producer
 * captures the call's text and facts, and the completion hands them to `record-summary.ts` with
 * `write`'s outcome, so the facts are counted once and no figure is pushed here. One notifier per
 * registration, so one warning per session for each notice.
 */
export function registerConversationSummarySettledHandler(
	pi: ExtensionAPI,
	deps: { config: SessionConfig; summary: ConversationSummaryState; conversation: ConversationStateHolder },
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
		const entries = ctx.sessionManager.getBranch();
		const key = newestAssistantEntryId(entries);
		if (key === undefined) return;
		const summarizer = createPiSummarizerAdapter(ctx, state.config, summarizerNotice);
		const records = createPiRecordsAdapter(pi, ctx);
		let text: string | undefined;
		let facts: SummaryCallFacts | undefined;
		void deps.summary
			.write(key, async (signal) => {
				const result = await summarizer.summarize(entries, signal);
				text = result.text;
				facts = result.facts;
				return result.text;
			})
			.then((outcome) => {
				recordSummary(
					{ assistantEntryId: key, text, facts, outcome },
					{ conversation: deps.conversation, records, invalidFact, writeFailed },
				);
			})
			.catch(() => undefined);
	});
}
