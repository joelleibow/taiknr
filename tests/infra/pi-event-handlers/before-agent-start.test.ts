import { expect, test } from "vitest";
import { AGENT_AWARENESS } from "../../../src/domain/agent-awareness.js";
import { registerBeforeAgentStartHandler } from "../../../src/infra/pi-event-handlers/before-agent-start.js";
import { createFakePi } from "../../support/fake-pi.js";

test("the handler contributes the explanation in place without disturbing a peer", () => {
	const fake = createFakePi();
	registerBeforeAgentStartHandler(fake.pi);
	const sections = { peer: "peer" };
	const event = { systemPromptOptions: { sections } };

	expect(fake.registered.map(({ event: name }) => name)).toEqual(["before_agent_start"]);
	const result = fake.registered[0].handler(event);

	expect(result).toBeUndefined();
	expect(event.systemPromptOptions.sections).toBe(sections);
	expect(sections).toEqual({ peer: "peer", taiknr: AGENT_AWARENESS });
});

test.each([
	["missing event", undefined],
	["missing options", {}],
	["null options", { systemPromptOptions: null }],
	["missing sections", { systemPromptOptions: {} }],
	["null sections", { systemPromptOptions: { sections: null } }],
	["array sections", { systemPromptOptions: { sections: [] } }],
	["string sections", { systemPromptOptions: { sections: "invalid" } }],
])("%s throws the host contract error without mutation", (_description, event) => {
	const fake = createFakePi();
	registerBeforeAgentStartHandler(fake.pi);
	const original = structuredClone(event);
	let error: unknown;

	try {
		fake.registered[0].handler(event);
	} catch (caught) {
		error = caught;
	}

	expect(error).toStrictEqual(new Error("taiknr requires Pi before_agent_start.systemPromptOptions.sections"));
	expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
	expect(event).toStrictEqual(original);
});
