import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { createPiSizeEstimatorAdapter } from "../../../src/infra/adapters/pi-size-estimator-adapter.js";

/** pi's own estimate over a tool-result message carrying one text block. */
function piEstimate(text: string): number {
	return estimateTokens({
		role: "toolResult",
		content: [{ type: "text", text }],
	} as Parameters<typeof estimateTokens>[0]);
}

const estimator = createPiSizeEstimatorAdapter();

test("an empty text is zero and agrees with pi's own estimate", () => {
	expect(estimator.estimate("")).toBe(0);
	expect(estimator.estimate("")).toBe(piEstimate(""));
});

test("a text's estimate is pi's own over a one-text-block tool result", () => {
	const text = "x".repeat(13);
	expect(estimator.estimate(text)).toBe(piEstimate(text));
	expect(estimator.estimate(text)).toBe(4);
});

test("a surrogate pair at the cut is never split and agrees with pi's own estimate", () => {
	const text = "🙂".repeat(3);
	expect(text.length).toBe(6);
	expect(estimator.estimate(text)).toBe(piEstimate(text));
	expect(estimator.estimate(text)).toBe(2);
});

test("a text whose length is not its byte count is sized by code units", () => {
	const text = "é".repeat(13);
	expect(text.length).toBe(13);
	expect(Buffer.byteLength(text, "utf8")).toBe(26);
	expect(estimator.estimate(text)).toBe(piEstimate(text));
	expect(estimator.estimate(text)).toBe(4);
});
