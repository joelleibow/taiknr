import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { applyModelResponse } from "../../use-cases/apply-model-response.js";
import type { PayloadCacheState } from "../../use-cases/payload-cache.js";
import type { ArchiveStore, ConversationStateHolder } from "../../use-cases/ports.js";
import { readEligibleArchivedIds } from "../adapters/pi-archive-adapter.js";
import { createPiCacheWarmingAdapter } from "../adapters/pi-cache-warming-adapter.js";
import { createOncePerSessionNotifier } from "../adapters/pi-notifier-adapter.js";
import { createPiPricingAdapter } from "../adapters/pi-pricing-adapter.js";
import { createSessionReader } from "../adapters/pi-session-totals-adapter.js";

/**
 * The response's facts bridge: at `turn_end` it hands `apply-model-response.ts` the response's entry
 * id, the store's snapshot, the eligible ids and the placement `payload-cache-commit.ts` copied, and
 * replaces nothing. The pending item's replacement happens only inside that use case's one `update`
 * (design §3.0 steps 1–2, §2.4). Registered second of the three `turn_end` handlers.
 */
export function registerTurnEndFactsHandler(
	pi: ExtensionAPI,
	deps: {
		conversation: ConversationStateHolder;
		store: ArchiveStore;
		payloadCache: PayloadCacheState;
	},
): void {
	// One cell and two notifiers per registration, so one per session, each reading the event's ctx.
	let current: ExtensionContext;
	const invalidFact = createOncePerSessionNotifier(() => current);
	const unresolvedModel = createOncePerSessionNotifier(() => current);

	pi.on("turn_end", (event, ctx) => {
		// The cell carries this event's ctx, so a notice reaches the request that failed.
		current = ctx;
		applyModelResponse(
			{
				entryId: event.messageEntryId,
				items: deps.store.getAll(),
				eligibleIds: readEligibleArchivedIds(ctx.sessionManager.getBranch()),
				placement: deps.payloadCache.responsePlacement,
			},
			{
				conversation: deps.conversation,
				sessionReader: createSessionReader(ctx),
				cacheWarming: createPiCacheWarmingAdapter(pi),
				pricing: createPiPricingAdapter(ctx),
				invalidFact,
				unresolvedModel,
			},
		);
	});
}
