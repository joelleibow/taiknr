import { resolve } from "node:path";
import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import type { ActivationActions, ModelSelection, SessionConfig } from "../../config/session-config.js";
import { CONFIG_FILE_NAME, loadTaiknrConfig, TaiknrConfigError } from "../../config/taiknr-config.js";
import type { ArchiveStore, ConversationStateHolder, ConversationSummaryState } from "../../use-cases/ports.js";
import { restoreConversation } from "../../use-cases/restore-conversation.js";
import { createPiRecordsAdapter } from "../adapters/pi-records-adapter.js";
import { createSessionReader } from "../adapters/pi-session-totals-adapter.js";
import { createPiSizeEstimatorAdapter } from "../adapters/pi-size-estimator-adapter.js";

/**
 * Resolve this session's config at `session_start` (design D5): build both paths from the event's
 * context and the host's helpers, load, record the outcome on the holder, and report a rejection by
 * throwing after the holder carries it.
 */
export function registerSessionStartHandler(
	pi: ExtensionAPI,
	deps: {
		store: ArchiveStore;
		session: SessionConfig;
		conversation: ConversationStateHolder;
		summary: ConversationSummaryState;
		activation: {
			freshStart(actions: ActivationActions): void;
			start(model: ModelSelection | undefined, actions: ActivationActions): void;
		};
		initialize(ctx: ExtensionContext): void;
		revoke(): void;
		beginSession(): void;
	},
): void {
	pi.on("session_start", (_event, ctx) => {
		const actions = {
			readLeafId: () => ctx.sessionManager.getLeafId() ?? undefined,
			restore: (kind: "first" | "resume", anchorLeafId: string | undefined) =>
				restoreConversation(
					kind === "first"
						? { kind: "start", summary: deps.summary }
						: { kind: "resume", anchorLeafId, summary: deps.summary },
					{
						conversation: deps.conversation,
						store: deps.store,
						records: createPiRecordsAdapter(pi, ctx),
						sessionReader: createSessionReader(ctx),
						estimator: createPiSizeEstimatorAdapter(),
					},
				),
			initialize: () => deps.initialize(ctx),
			revoke: deps.revoke,
		};
		deps.activation.freshStart(actions);
		deps.beginSession();
		const agentConfigPath = resolve(getAgentDir(), CONFIG_FILE_NAME);
		const projectConfigPath = ctx.isProjectTrusted() ? resolve(ctx.cwd, CONFIG_DIR_NAME, CONFIG_FILE_NAME) : undefined;

		try {
			const config = loadTaiknrConfig({ agentConfigPath, projectConfigPath });
			deps.session.assign({ status: "ready", config });
		} catch (error) {
			// The loader converts every read and parse failure, so anything else is a defect and escapes.
			if (!(error instanceof TaiknrConfigError)) throw error;
			deps.session.assign({ status: "rejected", error });
			throw new Error(`${error.message}; fix the file, then run /reload or start a new session`, { cause: error });
		}

		const model = ctx.model;
		const selection = model === undefined ? undefined : { provider: model.provider, id: model.id };
		deps.activation.start(selection, actions);
	});
}
