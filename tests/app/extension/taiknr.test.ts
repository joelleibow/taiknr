import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import taiknr from "../../../src/app/extension/taiknr.js";

/** The factory's registrations, recorded as it makes them. */
function runFactory() {
	const events: string[] = [];
	const commands: string[] = [];
	const fake = new Proxy({} as ExtensionAPI, {
		get(_target, prop) {
			if (prop === "on") return (event: string) => events.push(event);
			if (prop === "registerCommand") return (name: string) => commands.push(name);
			throw new Error(`unexpected ExtensionAPI member: ${String(prop)}`);
		},
	});
	taiknr(fake);
	return { events, commands };
}

test("registers the lifecycle controls and operations and touches nothing else", () => {
	const { events } = runFactory();

	expect(events.sort()).toEqual([
		"agent_before_settle",
		"agent_end",
		"agent_settled",
		"agent_settled",
		"agent_settled",
		"before_agent_start",
		"before_provider_request",
		"context_with_system",
		"context_with_system",
		"context_with_system",
		"message_end",
		"model_select",
		"session_compact",
		"session_compact",
		"session_shutdown",
		"session_start",
		"session_tree",
		"session_tree",
		"tool_call",
		"turn_end",
		"turn_end",
		"turn_end",
		"turn_end",
		"turn_start",
	]);
});

test("registers exactly one command, named taiknr", () => {
	const { commands } = runFactory();

	expect(commands).toEqual(["taiknr"]);
});
