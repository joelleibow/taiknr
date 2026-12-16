import { expect, test } from "vitest";
import { createConversationStateHolder } from "../../../src/app/extension/conversation-state-holder.js";
import { createConversationSummaryState } from "../../../src/app/extension/conversation-summary-state.js";
import { createSessionActivation } from "../../../src/app/extension/session-activation.js";
import { createSessionConfig } from "../../../src/config/session-config.js";
import { DEFAULT_TAIKNR_CONFIG } from "../../../src/config/taiknr-config.js";
import { createActivationActions } from "../../../src/infra/adapters/activation-actions.js";
import { InMemoryArchiveStore } from "../../../src/infra/adapters/pi-archive-adapter.js";
import { createContextStub, createFakePi } from "../../support/fake-pi.js";

test.each([
	["same branch", "u1", 5],
	["sibling branch", "u2", 0],
])("returning on the %s restores the appropriate live turn ordinal", (_case, leaf, expected) => {
	const fake = createFakePi();
	const session = createSessionConfig();
	const conversation = createConversationStateHolder();
	const activation = createSessionActivation(
		session,
		() => {},
		() => {},
	);
	const deps = {
		conversation,
		summary: createConversationSummaryState(),
		store: new InMemoryArchiveStore(),
		initialize: () => {},
		revoke: () => {},
	};
	const actions = (id: string) =>
		createActivationActions(
			fake.pi,
			createContextStub({
				cwd: ".",
				trusted: false,
				branch: [
					{
						type: "message",
						id,
						parentId: null,
						timestamp: "",
						message: { role: "user", content: "hi", timestamp: 0 },
					},
				],
			}),
			deps,
		);
	const active = { provider: "p", id: "active" };
	const listed = { provider: "p", id: "listed" };

	activation.freshStart(actions("u1"));
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	activation.start(active, actions("u1"));
	conversation.update((state) => ({ ...state, turnOrdinal: 5 }));
	activation.select(listed, listed, active, actions("u1"));
	expect(session.isActive()).toBe(false);
	activation.select(active, active, listed, actions(leaf));
	expect(session.isActive()).toBe(true);
	expect(conversation.current().turnOrdinal).toBe(expected);
});
