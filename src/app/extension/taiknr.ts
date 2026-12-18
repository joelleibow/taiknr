import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createSessionConfig } from "../../config/session-config.js";
import { resetTransientRequest } from "../../domain/conversation-state.js";
import { createJeffersonActivation } from "../../infra/adapters/jefferson-activation.js";
import { InMemoryArchiveStore } from "../../infra/adapters/pi-archive-adapter.js";
import { registerActivationAgentEndHandler } from "../../infra/pi-event-handlers/activation-agent-end.js";
import { registerActivationTurnEndHandler } from "../../infra/pi-event-handlers/activation-turn-end.js";
import { registerActivationTurnStartHandler } from "../../infra/pi-event-handlers/activation-turn-start.js";
import { registerAgentBeforeSettleHandler } from "../../infra/pi-event-handlers/agent-before-settle.js";
import { registerBeforeAgentStartHandler } from "../../infra/pi-event-handlers/before-agent-start.js";
import { registerBeforeProviderRequestHandler } from "../../infra/pi-event-handlers/before-provider-request.js";
import { registerContextHandler } from "../../infra/pi-event-handlers/context.js";
import { registerConversationSummarySettledHandler } from "../../infra/pi-event-handlers/conversation-summary-settled.js";
import { registerConversationSummaryShutdownHandler } from "../../infra/pi-event-handlers/conversation-summary-shutdown.js";
import { registerFiguresCompactHandler } from "../../infra/pi-event-handlers/figures-compact.js";
import { registerFiguresRequestHandler } from "../../infra/pi-event-handlers/figures-request.js";
import { registerFiguresSettledHandler } from "../../infra/pi-event-handlers/figures-settled.js";
import { registerFiguresTreeHandler } from "../../infra/pi-event-handlers/figures-tree.js";
import { registerFiguresTurnHandler } from "../../infra/pi-event-handlers/figures-turn.js";
import { registerModelSelectHandler } from "../../infra/pi-event-handlers/model-select.js";
import { registerPayloadCacheCommitHandler } from "../../infra/pi-event-handlers/payload-cache-commit.js";
import { registerRoundOpenHandler } from "../../infra/pi-event-handlers/round-open.js";
import { registerRoundRecordSettledHandler } from "../../infra/pi-event-handlers/round-record-settled.js";
import { registerSessionCompactHandler } from "../../infra/pi-event-handlers/session-compact.js";
import { registerSessionStartHandler } from "../../infra/pi-event-handlers/session-start.js";
import { registerSessionTreeHandler } from "../../infra/pi-event-handlers/session-tree.js";
import { registerToolCallHandler } from "../../infra/pi-event-handlers/tool-call.js";
import { registerTurnEndHandler } from "../../infra/pi-event-handlers/turn-end.js";
import { registerTurnEndFactsHandler } from "../../infra/pi-event-handlers/turn-end-facts.js";
import { type PayloadCacheState, resetPayloadCache } from "../../use-cases/payload-cache.js";
import type { ConversationStateHolder, FigureSet } from "../../use-cases/ports.js";
import { indicatorPush } from "../../use-cases/publish-figures.js";
import type { RecallCache } from "../../use-cases/recall-relevant-context.js";
import { createConversationStateHolder } from "./conversation-state-holder.js";
import { createConversationSummaryState } from "./conversation-summary-state.js";
import { createDisplayHolder } from "./display-holder.js";
import { createGatedPi } from "./handler-gate.js";
import { createSessionActivation } from "./session-activation.js";
import { registerSessionCommand } from "./session-command.js";

/**
 * Taiknr Pi extension entry point.
 * Wires config, session state, adapters, use cases, and Pi lifecycle handlers.
 */
export default function taiknr(pi: ExtensionAPI): void {
	const session = createSessionConfig();
	const gatedPi = createGatedPi(pi, session);
	const store = new InMemoryArchiveStore();
	const argsByCallId = new Map<string, string>();
	const originalContentByEntryId = new Map<string, unknown[]>();
	const recallCache: RecallCache = { lastPromptKey: "", lastScoredIds: [], lastRecalledIds: [] };
	let currentConversation = createConversationStateHolder();
	const conversation: ConversationStateHolder = {
		current: () => currentConversation.current(),
		update: (fn) => currentConversation.update(fn),
	};
	const captureConversation = () => currentConversation;
	const beginSession = () => {
		const previous = currentConversation.current();
		currentConversation = createConversationStateHolder();
		currentConversation.update(() => previous);
	};
	const summary = createConversationSummaryState();
	const payloadCache: PayloadCacheState = {
		recallBlock: null,
		carrier: null,
		nextCarrier: null,
		applied: null,
		responsePlacement: null,
	};
	const displays = createDisplayHolder();
	const activation = createSessionActivation(
		session,
		() => {
			argsByCallId.clear();
			originalContentByEntryId.clear();
			recallCache.lastPromptKey = "";
			recallCache.lastScoredIds = [];
			recallCache.lastRecalledIds = [];
			resetPayloadCache(payloadCache);
		},
		indicatorPush(displays),
	);
	const initializeJefferson = createJeffersonActivation({ config: session, displays, conversation, store });
	const initialize = (ctx: ExtensionContext, opening?: () => FigureSet) => initializeJefferson(pi, ctx, opening);
	const revoke = () => {
		argsByCallId.clear();
		resetPayloadCache(payloadCache);
		conversation.update(resetTransientRequest);
		summary.cancel();
	};

	// Handlers stay thin Pi event bridges; adapters translate Pi DTOs to domain contracts. Each
	// publishing registrar follows the registrar whose outcome it reads, because pi runs one event's
	// handlers in registration order.
	registerSessionStartHandler(pi, {
		store,
		session,
		conversation,
		summary,
		activation,
		initialize,
		revoke,
		beginSession,
	});
	registerModelSelectHandler(pi, { store, conversation, summary, activation, initialize, revoke });
	registerActivationTurnStartHandler(pi, { store, conversation, summary, activation, initialize, revoke });
	registerBeforeAgentStartHandler(gatedPi);
	registerSessionTreeHandler(gatedPi, store, conversation, summary);
	registerFiguresTreeHandler(gatedPi, { displays, conversation, store });
	registerSessionCompactHandler(gatedPi, store, conversation);
	registerFiguresCompactHandler(gatedPi, { displays, conversation, store });
	registerToolCallHandler(gatedPi, argsByCallId);
	registerTurnEndHandler(gatedPi, {
		config: session,
		argsByCallId,
		conversation,
		originalContentByEntryId,
	});
	registerTurnEndFactsHandler(gatedPi, { conversation, store, payloadCache });
	registerFiguresTurnHandler(gatedPi, { displays, conversation, store });
	registerActivationTurnEndHandler(pi, { activation });
	registerActivationAgentEndHandler(pi, { activation });
	registerAgentBeforeSettleHandler(gatedPi, {
		store,
		conversation,
		originalContentByEntryId,
	});
	registerRoundOpenHandler(gatedPi, { conversation, summary });
	registerContextHandler(gatedPi, {
		config: session,
		activation,
		captureConversation,
		store,
		recallCache,
		payloadCache,
		summary,
	});
	registerFiguresRequestHandler(createGatedPi(pi, session, "request-figures", activation.permitsRequestFigures), {
		displays,
		conversation,
		store,
	});
	registerBeforeProviderRequestHandler(gatedPi, payloadCache);
	registerPayloadCacheCommitHandler(gatedPi, payloadCache);
	registerConversationSummarySettledHandler(createGatedPi(pi, session, "settled-producer"), {
		config: session,
		summary,
		captureConversation,
	});
	registerRoundRecordSettledHandler(gatedPi, { conversation });
	registerFiguresSettledHandler(gatedPi, { displays, conversation, store });
	registerConversationSummaryShutdownHandler(pi, { summary, activation });
	registerSessionCommand(pi, { session, conversation, store });
}
