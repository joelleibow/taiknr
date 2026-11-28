import { estimateTokens } from "@earendil-works/pi-coding-agent";
import type { SizeEstimator } from "../../use-cases/ports.js";

/** The message pi's estimate reads: a tool result carrying one text block. */
function textMessage(text: string): Parameters<typeof estimateTokens>[0] {
	return { role: "toolResult", content: [{ type: "text", text }] } as Parameters<typeof estimateTokens>[0];
}

/**
 * The size-estimator port over pi's own `estimateTokens`: one text in, pi's estimate over a
 * tool-result message carrying that text as its one block. It sizes a stub, a staged output's raw
 * text, an old item's raw text and an unreported call's sent text, and never sees a host message.
 */
export function createPiSizeEstimatorAdapter(): SizeEstimator {
	return {
		estimate: (text: string): number => estimateTokens(textMessage(text)),
	};
}
