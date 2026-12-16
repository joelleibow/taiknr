import { expect, test, vi } from "vitest";
import { createConversationStateHolder } from "../../../src/app/extension/conversation-state-holder.js";
import { createGatedPi } from "../../../src/app/extension/handler-gate.js";
import { createSessionConfig } from "../../../src/config/session-config.js";
import { DEFAULT_TAIKNR_CONFIG } from "../../../src/config/taiknr-config.js";
import {
	type RoundRecord,
	TAIKNR_PREVIOUS_REQUEST_TYPE,
	TAIKNR_ROUND_RECORD_TYPE,
} from "../../../src/domain/conversation-record.js";
import { emptyState } from "../../../src/domain/conversation-state.js";
import type { PreviousRequest } from "../../../src/domain/request-facts.js";
import { registerRoundRecordSettledHandler } from "../../../src/infra/pi-event-handlers/round-record-settled.js";
import { createContextStub, createFakePi } from "../../support/fake-pi.js";

const ACCRUED: RoundRecord = {
	deltas: {
		heldBack: 1_480,
		stubSavingDollars: 0.000444,
		rewriteDollars: -0.1,
		recallDollars: -0.2,
		spendDollars: 0.0031,
		cancelledSummaries: 0,
		unreportedCalls: [],
		unpricedCalls: 0,
	},
	path: { turnOrdinal: 3, recalledTurns: { aaaa1111: 1 } },
};

/** The handler wired as the composition root wires it, on a seeded holder and a fake host. */
function harness(options: { enabled?: boolean; state?: typeof ACCRUED; previousRequest?: PreviousRequest } = {}) {
	const fake = createFakePi();
	const session = createSessionConfig();
	session.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	if (options.enabled === false) session.setEnabled(false);
	const conversation = createConversationStateHolder();
	const accrued = options.state ?? ACCRUED;
	conversation.update(() => ({
		...emptyState(),
		round: accrued.deltas,
		turnOrdinal: accrued.path.turnOrdinal,
		recalledTurns: accrued.path.recalledTurns,
		previousRequest: options.previousRequest,
	}));

	registerRoundRecordSettledHandler(createGatedPi(fake.pi, session), { conversation });

	const fire = (aborted = false) => {
		session.openTurn();
		session.closeTurn();
		const delivery = { type: "agent_settled", aborted };
		session.claimSettled(delivery);
		return fake.registered[0].handler(delivery, createContextStub({ cwd: "/work", trusted: false }));
	};

	return { fake, session, conversation, fire };
}

/** The round-record entries the fake host was handed, in call order. */
function records(fake: ReturnType<typeof createFakePi>) {
	return fake.appended.filter((entry) => entry.customType === TAIKNR_ROUND_RECORD_TYPE);
}

test("a settled run appends one record carrying the accrual and resets it", () => {
	const { fake, conversation, fire } = harness();

	fire();

	expect(records(fake)).toEqual([{ customType: TAIKNR_ROUND_RECORD_TYPE, data: ACCRUED }]);
	expect(conversation.current().round).toEqual(emptyState().round);
	expect(conversation.current().fileTotals.heldBack).toBe(ACCRUED.deltas.heldBack);
	expect(conversation.current().fileTotals.stubSavingDollars).toBe(ACCRUED.deltas.stubSavingDollars);
	expect(conversation.current().fileTotals.spendDollars).toBe(ACCRUED.deltas.spendDollars);
});

test("an aborted run still appends its record", () => {
	const { fake, conversation, fire } = harness();

	fire(true);

	expect(records(fake)).toEqual([{ customType: TAIKNR_ROUND_RECORD_TYPE, data: ACCRUED }]);
	expect(conversation.current().round).toEqual(emptyState().round);
});

test("a run whose opening key is undefined still appends one record", () => {
	const { fake, fire } = harness();

	expect(emptyState().openingKey).toBeUndefined();
	fire();

	expect(records(fake)).toHaveLength(1);
});

test("a session that is not active appends nothing", () => {
	const { fake, conversation, fire } = harness({ enabled: false });
	const before = conversation.current();

	fire();

	expect(records(fake)).toEqual([]);
	expect(conversation.current()).toBe(before);
});

test("a failed append reaches the caller and leaves the accrual standing", () => {
	const { fake, conversation, fire } = harness();
	vi.spyOn(fake.pi, "appendEntry").mockImplementation(() => {
		throw new Error("the session file is read-only");
	});

	let thrown: unknown;
	try {
		fire();
	} catch (error) {
		thrown = error;
	}

	expect(thrown).toBeInstanceOf(Error);
	expect((thrown as Error).message).toContain(TAIKNR_ROUND_RECORD_TYPE);
	expect(conversation.current().round).toEqual(ACCRUED.deltas);
});

test("A23 the handler hands the host the record and then the predecessor entry", () => {
	const previousRequest: PreviousRequest = {
		entryId: "r2",
		provider: "anthropic",
		model: "claude",
		timestampMs: 1_000,
		usage: { input: 10, output: 20, cacheRead: 1_000, cacheWrite: 0, costTotal: 0.001 },
		valid: true,
		heldBack: -20,
		blockState: null,
		recalledIds: ["aaaa1111"],
		origin: "observed",
		thinkingLevel: "off",
		sigma: undefined,
	};
	const { fake, fire } = harness({ previousRequest });

	fire();

	expect(fake.appended.map(({ customType }) => customType)).toEqual([
		TAIKNR_ROUND_RECORD_TYPE,
		TAIKNR_PREVIOUS_REQUEST_TYPE,
	]);
	expect(fake.appended[1]?.data).toEqual({
		assistantEntryId: "r2",
		recalledIds: ["aaaa1111"],
		blockState: null,
		heldBack: -20,
	});
});
