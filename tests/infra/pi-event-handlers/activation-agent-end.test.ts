import { expect, test } from "vitest";
import { createSessionActivation } from "../../../src/app/extension/session-activation.js";
import { createSessionConfig } from "../../../src/config/session-config.js";
import { DEFAULT_TAIKNR_CONFIG } from "../../../src/config/taiknr-config.js";
import { registerActivationAgentEndHandler } from "../../../src/infra/pi-event-handlers/activation-agent-end.js";
import { createFakePi } from "../../support/fake-pi.js";

test("agent end repairs a missing turn end without consuming pending activation", () => {
	const fake = createFakePi();
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const listed = { provider: "p", id: "listed" };
	const next = { provider: "p", id: "next" };
	registerActivationAgentEndHandler(fake.pi, {
		activation: createSessionActivation(
			session,
			() => {},
			() => {},
		),
	});
	expect(fake.registered.map(({ event }) => event)).toEqual(["agent_end"]);
	session.select(listed, listed);
	session.openTurn();
	session.select(next, next);
	fake.registered[0].handler({}, {});
	expect(session.decision).toEqual({ status: "awaiting-next-turn", selection: next });
	session.select(listed, listed);
	session.select(next, next);
	expect(session.decision).toEqual({ status: "active" });
});
