import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { readFigureReadings } from "../../../src/infra/adapters/pi-figure-readings.js";
import { createContextStub } from "../../support/fake-pi.js";
import { branchWithCarriedItem, branchWithResponse, item } from "../../support/figures-harness.js";

/** A branch's tool-result message entry, whose id is an archived item's own id. */
function toolResultEntry(id: string): SessionEntry {
	return {
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		type: "message",
		message: {
			role: "toolResult",
			toolCallId: "call-2",
			toolName: "bash",
			content: [{ type: "text", text: "out" }],
			isError: false,
			timestamp: 0,
		},
	} as SessionEntry;
}

test("one branch's entries give the eligible set, its tool-result ids, the context reading and pi's total", () => {
	const carried = item("a1", 1_500, 20);
	const branch = [...branchWithCarriedItem(carried), toolResultEntry("p1"), ...branchWithResponse(1_200, 0.25)];
	const ctx = createContextStub({ cwd: "/work", trusted: false, branch, contextWindow: 10_000 });

	const readings = readFigureReadings(ctx);

	expect([...readings.eligibleIds]).toEqual(["a1"]);
	expect([...readings.pathToolResultIds]).toEqual(["a1", "p1"]);
	expect(readings.context).toEqual({ tokens: 1_200, window: 10_000 });
	expect(readings.piTotal).toEqual({ tokens: 1_200, costDollars: 0.25 });
});
