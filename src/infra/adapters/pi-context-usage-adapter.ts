import type { Usage as PiUsage } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	buildSessionProjection,
	calculateContextTokens,
	estimateTokens,
	getLastAssistantUsage,
	getLatestCompactionEntry,
} from "@earendil-works/pi-coding-agent";
import type { ContextReading } from "../../use-cases/ports.js";

/**
 * Where the context count's window sits, as a 0-based index in `branch` (`branch.length` for a leaf).
 * The response variant carries the usage it found there, so the count is worked out once.
 */
export type ContextAnchor =
	| { kind: "response"; position: number; usage: PiUsage }
	| { kind: "compaction"; position: number }
	| { kind: "leaf"; position: number };

/** No compaction on the branch: the walk then reaches the branch's first entry. */
const NO_COMPACTION = -1;

/**
 * The anchor the context count is read at, from the branch alone (design decision 1): the latest
 * compaction on the branch decides where the walk stops (`getLatestCompactionEntry`), the first valid
 * response after it decides the count, and with neither the compaction's own projection or the leaf's
 * host count does. Every position is a 0-based index in `branch`, the index space the pre-anchor stub
 * set and the pending archive read as well.
 */
export function readContextAnchor(branch: SessionEntry[]): ContextAnchor {
	// The host types the miss as `null`; an empty branch answers the same.
	const latest = getLatestCompactionEntry(branch);
	const compactionIndex = latest === null ? NO_COMPACTION : branch.lastIndexOf(latest);
	for (let position = branch.length - 1; position > compactionIndex; position -= 1) {
		const usage = getLastAssistantUsage([branch[position]]);
		if (usage !== undefined) return { kind: "response", position, usage };
	}
	if (compactionIndex === NO_COMPACTION) return { kind: "leaf", position: branch.length };
	return { kind: "compaction", position: compactionIndex };
}

/**
 * One message list's size in pi's units. pi's own post-compaction estimate is this same sum over the
 * projection at the compaction entry.
 */
export function estimateMessagesTokens(messages: readonly Parameters<typeof estimateTokens>[0][]): number {
	// shortcut: pi keeps this summation private (`dist/core/agent-session.js:82-88` in 1.5.2 and 1.8.0),
	// so the rule is repeated here; retire it once pi exports one.
	let tokens = 0;
	for (const message of messages) tokens += estimateTokens(message);
	return tokens;
}

/**
 * The context reading, implementing no port: the anchor's own settled count when one sits after the
 * latest compaction, pi's post-compaction estimate at that compaction when none does, and pi's own
 * `getContextUsage().tokens` when the branch holds no compaction at all. The window is whatever the
 * host reported, unnormalized, and the same call answers it.
 */
export function readContextUsage(ctx: ExtensionContext, branch: SessionEntry[], anchor: ContextAnchor): ContextReading {
	const report = ctx.getContextUsage();
	const window = report?.contextWindow ?? null;
	if (anchor.kind === "response") return { tokens: calculateContextTokens(anchor.usage), window };
	if (anchor.kind === "compaction") {
		// The free function, at the compaction entry: the leaf's own projection moves with every append.
		const projection = buildSessionProjection(branch, branch[anchor.position].id);
		return { tokens: estimateMessagesTokens(projection.messages), window };
	}
	return { tokens: report?.tokens ?? null, window };
}
