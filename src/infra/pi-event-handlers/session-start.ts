import { resolve } from "node:path";
import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import type { ActivationActions, ModelSelection, SessionConfig } from "../../config/session-config.js";
import { CONFIG_FILE_NAME, loadTaiknrConfig, TaiknrConfigError } from "../../config/taiknr-config.js";
import type {
	ArchiveStore,
	ConversationStateHolder,
	ConversationSummaryState,
	FigureSet,
} from "../../use-cases/ports.js";
import { composeFigures } from "../../use-cases/publish-figures.js";
import { deriveStart } from "../../use-cases/restore-conversation.js";
import { createActivationActions } from "../adapters/activation-actions.js";
import { readFigureReadingsFromEntries } from "../adapters/pi-figure-readings.js";
import { createPiRecordReader } from "../adapters/pi-records-adapter.js";
import { createPiBranchReader } from "../adapters/pi-session-totals-adapter.js";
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
		initialize(ctx: ExtensionContext, opening?: () => FigureSet): void;
		revoke(): void;
		beginSession(): void;
	},
): void {
	pi.on("session_start", (_event, ctx) => {
		const actions = createActivationActions(pi, ctx, deps);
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
		const decision = deps.session.decision;
		if (decision.status === "model-listed") {
			try {
				deps.initialize(ctx, () => {
					const branch = ctx.sessionManager.getBranch();
					const entries = ctx.sessionManager.getEntries();
					const derived = deriveStart({
						records: createPiRecordReader(
							() => branch,
							() => entries,
						),
						sessionReader: createPiBranchReader(() => branch),
						estimator: createPiSizeEstimatorAdapter(),
					});
					return composeFigures(readFigureReadingsFromEntries(ctx, branch, entries), derived.state, derived.items);
				});
			} catch (error) {
				const modelLabel = `${decision.selection.provider}/${decision.selection.id}`;
				const detail = error instanceof Error ? error.message : String(error);
				throw new Error(
					`taiknr display publication failed at session_start for ${modelLabel}: ${detail}; figures may be missing or stale; switch to an eligible model or run /reload when idle`,
					{ cause: error },
				);
			}
		}
	});
}
