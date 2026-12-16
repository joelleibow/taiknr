import { expect, test } from "vitest";
import { createConversationSummaryState } from "../../../src/app/extension/conversation-summary-state.js";
import { createSessionActivation } from "../../../src/app/extension/session-activation.js";
import { createSessionConfig } from "../../../src/config/session-config.js";
import { DEFAULT_TAIKNR_CONFIG } from "../../../src/config/taiknr-config.js";
import { registerConversationSummaryShutdownHandler } from "../../../src/infra/pi-event-handlers/conversation-summary-shutdown.js";
import { createFakePi } from "../../support/fake-pi.js";

test.each(["listed", "pending", "failed"] as const)(
	"shutdown closes and aborts outstanding work while %s",
	async (mode) => {
		const fake = createFakePi();
		const session = createSessionConfig();
		session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
		const owner = session.captureActivation();
		if (owner === undefined) throw new Error("expected active owner");
		const updates: { running: boolean; ids: number }[] = [];
		const activation = createSessionActivation(
			session,
			() => {},
			(running, ids) => updates.push({ running, ids }),
		);
		activation.scoringIndicator(owner)(true, 1);
		const summary = createConversationSummaryState();
		let summarySignal: AbortSignal | undefined;
		const write = summary.write(
			"e2",
			(signal) => {
				summarySignal = signal;
				return new Promise((resolve) => signal.addEventListener("abort", () => resolve("late"), { once: true }));
			},
			() => owner.isAuthorized(),
		);
		const observations: boolean[] = [];
		owner.signal.addEventListener("abort", () => observations.push(owner.isAuthorized()));
		const listed = { provider: "p", id: "listed" };
		const active = { provider: "p", id: "active" };
		if (mode === "failed")
			session.failActivation({
				transition: "resume",
				event: "turn_start",
				selection: active,
				cause: new Error("read"),
			});
		else {
			if (mode === "pending") session.openTurn();
			session.select(listed, listed);
			if (mode === "pending") session.select(active, active, listed);
		}
		registerConversationSummaryShutdownHandler(fake.pi, { summary, activation });
		const result = fake.registered[0].handler({ type: "session_shutdown" });
		const settled = await write;

		expect(result).toBeUndefined();
		expect(observations).toEqual([false]);
		expect(owner.signal.aborted).toBe(true);
		expect(summarySignal?.aborted).toBe(true);
		expect(settled.outcome).toBe("shutdown");
		expect(summary.current()).toBeUndefined();
		expect(updates).toEqual([{ running: true, ids: 1 }]);
		expect(fake.appended).toEqual([]);
	},
);

test("H6: session_shutdown aborts the signal of the write in flight and its completion stores nothing", async () => {
	const fake = createFakePi();
	const summary = createConversationSummaryState();
	const session = createSessionConfig();
	registerConversationSummaryShutdownHandler(fake.pi, {
		summary,
		activation: createSessionActivation(
			session,
			() => {},
			() => {},
		),
	});

	let signal: AbortSignal | undefined;
	const write = summary.write(
		"e2",
		(written) => {
			signal = written;
			return new Promise((resolve) => {
				written.addEventListener("abort", () => resolve("Goal: too late"), { once: true });
			});
		},
		() => true,
	);

	fake.registered[0].handler({ type: "session_shutdown" });
	await write;

	expect(signal?.aborted).toBe(true);
	expect(summary.current()).toBeUndefined();
});
