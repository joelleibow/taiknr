import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { TaiknrConfig } from "../../config/taiknr-config.js";
import type { SummaryCallFacts } from "../../domain/conversation-record.js";
import { type ConversationPart, isUsableSummary, renderConversation } from "../../domain/conversation-summary.js";
import { type CallAccounting, callAccounting } from "../../domain/usage.js";
import type { FailureNotifier } from "../../use-cases/ports.js";
import { createPiSizeEstimatorAdapter } from "./pi-size-estimator-adapter.js";
import { toDomainUsage } from "./pi-usage.js";

/** The summarizer's fixed system prompt, quoted by the `conversation-summary` delta's first scenario. */
const SYSTEM_PROMPT =
	"Summarize this conversation between a user and an AI assistant for a classifier that will judge which earlier tool results are needed for the user's next message. Start with one line `Goal:` stating what the user is trying to accomplish overall. Then `Now:` stating what is being worked on at the end of the conversation. Then up to 5 short bullets of key facts, decisions, files or names in play. At most 120 words. No preamble.";

/** One summarizer call's result: the summary text, and the accounting facts the call reports. */
export interface SummarizerResult {
	text: string | undefined;
	facts: SummaryCallFacts | undefined;
}

/** One message's text: its string content, or its text blocks joined with a newline. */
function textOf(message: { content: string | readonly { type: string; text?: string }[] }): string {
	if (typeof message.content === "string") return message.content;
	return message.content
		.flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
		.join("\n");
}

/**
 * The branch's message entries as the summarizer reads them: user and assistant text, and each
 * assistant tool call's arguments, in branch order (design decision 11).
 */
function conversationParts(entries: readonly SessionEntry[]): ConversationPart[] {
	const parts: ConversationPart[] = [];
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role !== "user" && message.role !== "assistant") continue;
		const text = textOf(message);
		if (text.trim().length > 0) parts.push({ role: message.role, text });
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type === "toolCall") {
				parts.push({ toolName: block.name, argumentsJson: JSON.stringify(block.arguments ?? {}) });
			}
		}
	}
	return parts;
}

/** The one warning a summarizer failure shows, naming both settings the user has to fix. */
function warning(config: TaiknrConfig): string {
	return `taiknr could not write a conversation summary. provider=${config.conversationSummaryProvider ?? "unset"} model=${config.conversationSummaryModel ?? "unset"} field=conversationSummaryProvider,conversationSummaryModel`;
}

/** The one accounting shape a call's facts take, from the call's own usage and its sent size. */
function factsOf(
	accounting: CallAccounting,
	call: { sentSize: number; provider: string; model: string },
): SummaryCallFacts {
	if (accounting.kind === "reported") return { spendDollars: accounting.costDollars };
	if (accounting.kind === "unpriced") return { unpriced: true };
	return { unreportedCall: { sentSize: call.sentSize, provider: call.provider, model: call.model, kind: "chat" } };
}

/**
 * The summarizer's provider boundary. It renders the branch's entries, asks the configured chat model
 * once, and returns its text with the call's accounting facts, so the facts leave the adapter only
 * through that return value and cannot be counted twice. A call whose model does not resolve makes no
 * request and reports no facts. Every failure is an absent text plus at most one warning; nothing
 * throws out of here.
 */
export function createPiSummarizerAdapter(
	ctx: ExtensionContext,
	config: TaiknrConfig,
	notifier: FailureNotifier,
): { summarize(entries: readonly SessionEntry[], signal: AbortSignal): Promise<SummarizerResult> } {
	const estimator = createPiSizeEstimatorAdapter();
	return {
		async summarize(entries, signal) {
			if (signal.aborted) return { text: undefined, facts: undefined };
			const provider = config.conversationSummaryProvider;
			const modelId = config.conversationSummaryModel;
			if (provider === undefined || modelId === undefined) {
				notifier.notifyOnce(warning(config));
				return { text: undefined, facts: undefined };
			}
			const model = ctx.modelRegistry.find(provider, modelId);
			if (model === undefined) {
				notifier.notifyOnce(warning(config));
				return { text: undefined, facts: undefined };
			}
			const rendered = renderConversation(conversationParts(entries));
			const level = config.conversationSummaryThinkingLevel;
			const options = level === "off" ? { temperature: 0, signal } : { temperature: 0, reasoning: level, signal };
			const result = await ctx.modelRegistry
				.streamSimple(
					model,
					{
						systemPrompt: SYSTEM_PROMPT,
						messages: [{ role: "user", content: rendered, timestamp: Date.now() }],
					},
					options,
				)
				.result();
			const facts = factsOf(callAccounting(result.usage === undefined ? undefined : toDomainUsage(result.usage)), {
				sentSize: estimator.estimate(SYSTEM_PROMPT) + estimator.estimate(rendered),
				provider,
				model: modelId,
			});
			// taiknr's own abort yields no summary and no warning, whatever the result says.
			if (signal.aborted) return { text: undefined, facts };
			if (result.stopReason !== "stop") {
				notifier.notifyOnce(warning(config));
				return { text: undefined, facts };
			}
			const text = result.content
				.flatMap((block) => (block.type === "text" ? [block.text] : []))
				.join("")
				.trim();
			return { text: isUsableSummary(text) ? text : undefined, facts };
		},
	};
}
