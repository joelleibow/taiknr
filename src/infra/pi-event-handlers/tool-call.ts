import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { summarizeArguments } from "../../domain/archived-output.js";

export function registerToolCallHandler(pi: ExtensionAPI, argsByCallId: Map<string, string>): void {
	pi.on("tool_call", (event) => {
		// A nested call never appears in the transcript as a tool result, so no stub can join its id.
		if (event.parentToolCallId !== undefined) return;
		let serialized = "";
		try {
			// `event.input` is mutable by earlier handlers, and a throw here would block the user's call.
			serialized = JSON.stringify(event.input) ?? "";
		} catch {
			serialized = "";
		}
		// shortcut: summaries accumulate while continuously active; release at settlement if it owns this map.
		argsByCallId.set(event.toolCallId, summarizeArguments(serialized));
	});
}
