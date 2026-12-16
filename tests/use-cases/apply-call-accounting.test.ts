import { expect, test } from "vitest";
import { createConversationStateHolder } from "../../src/app/extension/conversation-state-holder.js";
import { createDisplayHolder } from "../../src/app/extension/display-holder.js";
import { emptyState } from "../../src/domain/conversation-state.js";
import type { ScoringEnd } from "../../src/domain/request-facts.js";
import { createMetrics } from "../../src/use-cases/apply-call-accounting.js";
import type { FailureNotifier } from "../../src/use-cases/ports.js";
import { indicatorPush } from "../../src/use-cases/publish-figures.js";

/** A notifier that records every message it is asked to emit. */
function recordingNotifier() {
	const messages: string[] = [];
	const notifier: FailureNotifier = {
		notifyOnce: (message) => {
			messages.push(message);
		},
	};
	return { notifier, messages };
}

/** A scoring end carrying one unreported call and nothing else. */
function endWith(costDollars: number): ScoringEnd {
	return {
		costDollars,
		unreportedCalls: [{ sentSize: 1_000, provider: "anthropic", model: "claude-opus-5-5", kind: "classifier" }],
		unpricedCalls: 0,
	};
}

test("a revoked scoring completion accounts its spend but does not finish the indicator", () => {
	const conversation = createConversationStateHolder();
	const pushed: { running: boolean; ids: number }[] = [];
	let active = true;
	const metrics = createMetrics({
		conversation,
		indicator: (running, ids) => {
			pushed.push({ running, ids });
		},
		invalidFact: recordingNotifier().notifier,
		authorized: () => active,
	});
	metrics.started(3);
	active = false;
	metrics.ended(endWith(0.5));

	expect(pushed).toEqual([{ running: true, ids: 3 }]);
	expect(conversation.current().round.spendDollars).toBe(0.5);
});

test("a revoked invalid fact does not consume a successor's notice", () => {
	const conversation = createConversationStateHolder();
	const messages: string[] = [];
	let notified = false;
	const notifier: FailureNotifier = {
		notifyOnce: (message) => {
			if (!notified) {
				notified = true;
				messages.push(message);
			}
		},
	};
	let oldAuthorized = true;
	const old = createMetrics({
		conversation,
		indicator: () => {},
		invalidFact: notifier,
		authorized: () => oldAuthorized,
	});
	const successor = createMetrics({ conversation, indicator: () => {}, invalidFact: notifier, authorized: () => true });
	oldAuthorized = false;
	old.ended(endWith(-1));
	successor.requestFacts({ recalledIds: [], estimatedTokens: -1, thinkingLevel: "off" });

	expect(messages).toHaveLength(1);
	expect(messages[0]).toContain("estimatedTokens");
});

test("revoked request facts cannot change request or round state", () => {
	const conversation = createConversationStateHolder();
	const metrics = createMetrics({
		conversation,
		indicator: () => {},
		invalidFact: recordingNotifier().notifier,
		authorized: () => false,
	});
	metrics.requestFacts({ recalledIds: ["a1"], estimatedTokens: 100, thinkingLevel: "high" });

	expect(conversation.current()).toEqual(emptyState());
});

test("a scoring completion applies its dispatched facts at most once", () => {
	const conversation = createConversationStateHolder();
	const effects: { running: boolean; ids: number }[] = [];
	const metrics = createMetrics({
		conversation,
		indicator: (running, ids) => effects.push({ running, ids }),
		invalidFact: recordingNotifier().notifier,
		authorized: () => true,
	});
	metrics.started(2);
	metrics.ended(endWith(0.25));
	metrics.ended(endWith(0.25));

	expect(conversation.current().round.spendDollars).toBe(0.25);
	expect(conversation.current().round.unreportedCalls).toHaveLength(1);
	expect(effects).toEqual([
		{ running: true, ids: 2 },
		{ running: false, ids: 0 },
	]);
});

test("the indicator reports the scoring's start and its end, and no figure set", () => {
	const displays = createDisplayHolder();
	const pushed: { running: boolean; ids: number }[] = [];
	const figures: unknown[] = [];
	displays.install({
		pushFigures: (pushedFigures) => {
			figures.push(pushedFigures);
		},
		pushIndicator: (indicator) => {
			pushed.push(indicator);
		},
	});
	const conversation = createConversationStateHolder();
	const metrics = createMetrics({
		conversation,
		indicator: indicatorPush(displays),
		invalidFact: recordingNotifier().notifier,
		authorized: () => true,
	});

	metrics.started(3);
	metrics.ended(endWith(0.5));

	expect(pushed).toEqual([
		{ running: true, ids: 3 },
		{ running: false, ids: 0 },
	]);
	expect(figures).toEqual([]);
});

test("the end says it stopped before it replaces the accrual", () => {
	const conversation = createConversationStateHolder();
	const seen: string[] = [];
	const metrics = createMetrics({
		conversation,
		indicator: (running, ids) => {
			seen.push(`${running}:${ids}:${conversation.current().round.spendDollars}`);
		},
		invalidFact: recordingNotifier().notifier,
		authorized: () => true,
	});

	metrics.started(2);
	metrics.ended(endWith(0.25));

	expect(seen).toEqual(["true:2:0", "false:0:0"]);
	expect(conversation.current().round.spendDollars).toBe(0.25);
});

test("the end records the spend, the unreported calls and the zero-priced count", () => {
	const conversation = createConversationStateHolder();
	const metrics = createMetrics({
		conversation,
		indicator: () => {},
		invalidFact: recordingNotifier().notifier,
		authorized: () => true,
	});

	metrics.ended({ costDollars: 0.75, unreportedCalls: endWith(0).unreportedCalls, unpricedCalls: 2 });

	const round = conversation.current().round;
	expect(round.spendDollars).toBe(0.75);
	expect(round.unreportedCalls).toHaveLength(1);
	expect(round.unpricedCalls).toBe(2);
});

test("the request's facts reach the accrual, its thinking level included", () => {
	const conversation = createConversationStateHolder();
	const metrics = createMetrics({
		conversation,
		indicator: () => {},
		invalidFact: recordingNotifier().notifier,
		authorized: () => true,
	});

	metrics.requestFacts({ recalledIds: ["a1", "b2"], estimatedTokens: 1_386, thinkingLevel: "high" });

	const state = conversation.current();
	expect(state.requestRecalledIds).toEqual(["a1", "b2"]);
	expect(state.roundRecalledIds).toEqual(["a1", "b2"]);
	expect(state.estimatedTokens).toBe(1_386);
	expect(state.requestThinkingLevel).toBe("high");
});

test("an end whose cost is negative is refused, reported and not applied", () => {
	const conversation = createConversationStateHolder();
	const { notifier, messages } = recordingNotifier();
	const metrics = createMetrics({ conversation, indicator: () => {}, invalidFact: notifier, authorized: () => true });

	expect(() => metrics.ended(endWith(-0.5))).not.toThrow();

	expect(conversation.current().round.spendDollars).toBe(0);
	expect(conversation.current().round.unreportedCalls).toEqual([]);
	expect(messages).toHaveLength(1);
	expect(messages[0]).toContain("costDollars");
});

test("an end whose cost is not finite is refused", () => {
	const conversation = createConversationStateHolder();
	const { notifier, messages } = recordingNotifier();
	const metrics = createMetrics({ conversation, indicator: () => {}, invalidFact: notifier, authorized: () => true });

	metrics.ended(endWith(Number.POSITIVE_INFINITY));

	expect(conversation.current().round.spendDollars).toBe(0);
	expect(messages).toHaveLength(1);
});

test("a request's estimate that is negative is refused", () => {
	const conversation = createConversationStateHolder();
	const { notifier, messages } = recordingNotifier();
	const metrics = createMetrics({ conversation, indicator: () => {}, invalidFact: notifier, authorized: () => true });

	metrics.requestFacts({ recalledIds: ["a1"], estimatedTokens: -1, thinkingLevel: "off" });

	expect(conversation.current().estimatedTokens).toBeUndefined();
	expect(conversation.current().requestRecalledIds).toEqual([]);
	expect(messages).toHaveLength(1);
	expect(messages[0]).toContain("estimatedTokens");
});

test("a refused end leaves the state exactly as it stood", () => {
	const conversation = createConversationStateHolder();
	conversation.update(() => ({ ...emptyState(), round: { ...emptyState().round, spendDollars: 1 } }));
	const metrics = createMetrics({
		conversation,
		indicator: () => {},
		invalidFact: recordingNotifier().notifier,
		authorized: () => true,
	});

	metrics.ended(endWith(-1));

	expect(conversation.current().round.spendDollars).toBe(1);
});

test("an invalid request fact leaves the block's own facts alone", () => {
	const conversation = createConversationStateHolder();
	const metrics = createMetrics({
		conversation,
		indicator: () => {},
		invalidFact: recordingNotifier().notifier,
		authorized: () => true,
	});
	metrics.requestFacts({ recalledIds: ["a1"], estimatedTokens: 900, thinkingLevel: "off" });

	metrics.requestFacts({ recalledIds: ["b2"], estimatedTokens: Number.NaN, thinkingLevel: "high" });

	const state = conversation.current();
	expect(state.requestRecalledIds).toEqual(["a1"]);
	expect(state.estimatedTokens).toBe(900);
	expect(state.requestThinkingLevel).toBe("off");
});
