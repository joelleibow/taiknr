import { expect, test } from "vitest";
import { createSessionActivation } from "../../../src/app/extension/session-activation.js";
import { createSessionConfig } from "../../../src/config/session-config.js";
import { DEFAULT_TAIKNR_CONFIG } from "../../../src/config/taiknr-config.js";
import { registerActivationTurnEndHandler } from "../../../src/infra/pi-event-handlers/activation-turn-end.js";
import { createFakePi } from "../../support/fake-pi.js";

test("turn end closes the turn without consuming pending activation", () => {
	const fake = createFakePi();
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const listed = { provider: "p", id: "listed" };
	const next = { provider: "p", id: "next" };
	const activation = createSessionActivation(
		session,
		() => {},
		() => {},
	);
	registerActivationTurnEndHandler(fake.pi, { activation });
	expect(fake.registered.map(({ event }) => event)).toEqual(["turn_end"]);
	session.select(listed, listed);
	session.openTurn();
	session.select(next, next);
	fake.registered[0].handler({}, {});
	expect(session.decision).toEqual({ status: "awaiting-next-turn", selection: next });
	session.select(listed, listed);
	session.select(next, next);
	expect(session.decision).toEqual({ status: "active" });
});
