import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SessionConfig } from "../../config/session-config.js";
import { stagePending } from "../../domain/conversation-state.js";
import type { ConversationStateHolder } from "../../use-cases/ports.js";
import { stageToolOutputs } from "../../use-cases/stage-tool-outputs.js";
import { toToolOutputCandidates } from "../adapters/pi-archive-adapter.js";
import { createPiSizeEstimatorAdapter } from "../adapters/pi-size-estimator-adapter.js";

export function registerTurnEndHandler(
	pi: ExtensionAPI,
	deps: {
		config: SessionConfig;
		argsByCallId: ReadonlyMap<string, string>;
		conversation: ConversationStateHolder;
		originalContentByEntryId: Map<string, unknown[]>;
	},
): void {
	pi.on("turn_end", (event) => {
		const state = deps.config.state;
		// The gate at the composition root already holds this handler while the session is inactive.
		if (state.status !== "ready") return;

		const candidates = toToolOutputCandidates(event, deps.argsByCallId);
		const staged = stageToolOutputs({
			candidates,
			minCharsToArchive: state.config.minCharsToArchive,
			estimator: createPiSizeEstimatorAdapter(),
		});

		// Every read and every value is built before the first mutation: the state's pending items and
		// the recorded content are the only two things written.
		const recorded = staged.map((item) => {
			const candidate = candidates.findLast(({ entryId }) => entryId === item.id);
			const content = event.toolResults.findLast(({ toolCallId }) => toolCallId === candidate?.toolCallId)?.content;
			return [item.id, content ?? []] as const;
		});

		deps.conversation.update((current) => stagePending(current, staged));
		for (const [id, content] of recorded) deps.originalContentByEntryId.set(id, content);
	});
}
