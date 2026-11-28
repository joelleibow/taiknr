import type { Usage as PiUsage } from "@earendil-works/pi-ai";
import type { Usage } from "../../domain/usage.js";

/**
 * The one mapping from pi's usage into the domain's: the six counts as pi reports them, plus the
 * cost pi persisted. The domain's `Usage` carries no `totalTokens`, because nothing reads one.
 */
export function toDomainUsage(usage: PiUsage): Usage {
	return {
		input: usage.input,
		output: usage.output,
		cacheRead: usage.cacheRead,
		cacheWrite: usage.cacheWrite,
		cacheWrite1h: usage.cacheWrite1h,
		reasoning: usage.reasoning,
		costTotal: usage.cost.total,
	};
}
