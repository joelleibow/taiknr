import { expect, test } from "vitest";
import { type PayloadCacheState, resetPayloadCache } from "../../src/use-cases/payload-cache.js";

test("resetting placement clears all five cells", () => {
	const placement = { carrierRead: "carrier", block: "cached" as const };
	const carrier = { index: 1, fingerprint: "fingerprint", block: "text" };
	const state: PayloadCacheState = {
		recallBlock: "text",
		carrier,
		nextCarrier: carrier,
		applied: placement,
		responsePlacement: placement,
	};

	resetPayloadCache(state);

	expect(state).toEqual({
		recallBlock: null,
		carrier: null,
		nextCarrier: null,
		applied: null,
		responsePlacement: null,
	});
});
