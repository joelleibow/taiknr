import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isValidResponse } from "../../domain/usage.js";
import type { PayloadCacheState } from "../../use-cases/payload-cache.js";
import { toDomainUsage } from "../adapters/pi-usage.js";

/**
 * The other half of the payload edit (design §5.1): the next record becomes the committed one only
 * at a valid assistant response, so an errored, aborted or replayed attempt never commits. The
 * placement the answered request carried is copied at every assistant response, valid or not,
 * because a streaming-phase refresh re-runs the payload handler through that request's own options,
 * so the copy taken here is always the answered request's own. It reads nothing the figures
 * registrars write, which keeps the two `message_end` handlers independent.
 */
export function registerPayloadCacheCommitHandler(pi: ExtensionAPI, state: PayloadCacheState): void {
	pi.on("message_end", (event) => {
		const { message } = event;
		if (message.role !== "assistant") return;
		const valid = isValidResponse({ stopReason: message.stopReason, usage: toDomainUsage(message.usage) });
		state.responsePlacement = state.applied;
		if (!valid) return;
		state.carrier = state.nextCarrier;
	});
}
