import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { calculateContextTokens, getLastAssistantUsage } from "@earendil-works/pi-coding-agent";
import type { ContextReading } from "../../use-cases/ports.js";

/**
 * The context reading, implementing no port: the last settled count the model reported, read from
 * the branch so it survives a compaction, and pi's own estimate only when the branch holds no valid
 * response — where `getContextUsage()` returns `null` exactly. The window comes from the same call.
 */
export function readContextUsage(ctx: ExtensionContext): ContextReading {
	const usage = getLastAssistantUsage(ctx.sessionManager.getBranch());
	const report = ctx.getContextUsage();
	return {
		tokens: usage === undefined ? (report?.tokens ?? null) : calculateContextTokens(usage),
		window: report?.contextWindow ?? null,
	};
}
