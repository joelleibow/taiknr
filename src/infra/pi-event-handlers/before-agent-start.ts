import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AGENT_AWARENESS } from "../../domain/agent-awareness.js";

export function registerBeforeAgentStartHandler(pi: ExtensionAPI): void {
	pi.on("before_agent_start", (event) => {
		const sections = event?.systemPromptOptions?.sections;
		if (sections === null || typeof sections !== "object" || Array.isArray(sections)) {
			throw new Error("taiknr requires Pi before_agent_start.systemPromptOptions.sections");
		}
		sections.taiknr = AGENT_AWARENESS;
	});
}
