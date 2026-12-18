import { join } from "node:path";
import { type FauxProviderHandle, fauxProvider } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionAPI,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import taiknr from "../../src/app/extension/taiknr.js";
import { classifierProviderExtension } from "./classifier-guard.js";

/** The text a stubbed tool returns, so a stub's text is a small fraction of it. */
export const BIG_TEXT = "x".repeat(700);

/** The binary block a tool result carries beside its text. */
export const IMAGE = { type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" };

/** An extension the harness loads beside taiknr. */
export type InlineExtension = (pi: ExtensionAPI) => void;

/** The two directories a session needs. The caller owns their lifecycle. */
export interface HarnessDirectories {
	workDirectory: string;
	agentDirectory: string;
}

/** What one harness run hands its case. */
export interface Harness {
	errors: unknown[];
	faux: FauxProviderHandle;
	session: AgentSession;
	state: { session?: AgentSession; abortInTool: boolean };
}

/** The tool whose output is archived, carrying the image block that must survive. */
function helperExtension(state: { session?: AgentSession; abortInTool: boolean }): InlineExtension {
	return (pi) => {
		pi.registerTool({
			name: "big_out",
			label: "Big Out",
			description: "Returns big output",
			parameters: { type: "object", properties: {} } as never,
			execute: async () => {
				// Un-awaited on purpose: `abort()` waits for idle, which from inside the tool is this run.
				if (state.abortInTool) void state.session?.abort();
				return { content: [{ type: "text" as const, text: BIG_TEXT }, IMAGE], details: undefined };
			},
		});
	};
}

/** A real session over a supplied or in-memory branch and a faux model, with no network and no real agent dir. */
export async function sessionHarness(
	directories: HarnessDirectories,
	options: {
		abortInTool?: boolean;
		beforeTaiknr?: InlineExtension[];
		afterTaiknr?: InlineExtension[];
		settings?: Parameters<typeof SettingsManager.inMemory>[0];
		projectTrusted?: boolean;
		initialModel?: "active" | "listed";
		sessionManager?: SessionManager;
	} = {},
): Promise<Harness> {
	const state: { session?: AgentSession; abortInTool: boolean } = { abortInTool: options.abortInTool ?? false };
	const faux = fauxProvider({ models: [{ id: "active" }, { id: "listed" }] });
	const modelRuntime = await ModelRuntime.create({
		authPath: join(directories.agentDirectory, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const settingsManager = SettingsManager.inMemory(options.settings, {
		projectTrusted: options.projectTrusted ?? false,
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd: directories.workDirectory,
		agentDir: directories.agentDirectory,
		settingsManager,
		extensionFactories: [
			classifierProviderExtension,
			...(options.beforeTaiknr ?? []),
			taiknr,
			...(options.afterTaiknr ?? []),
			helperExtension(state),
		],
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await resourceLoader.reload();
	const errors: unknown[] = [];
	const { session } = await createAgentSession({
		cwd: directories.workDirectory,
		agentDir: directories.agentDirectory,
		modelRuntime,
		model: faux.getModel(options.initialModel ?? "active"),
		settingsManager,
		resourceLoader,
		sessionManager: options.sessionManager ?? SessionManager.inMemory(directories.workDirectory),
	});
	state.session = session;
	// This is what fires `session_start` and what collects extension and boundary errors.
	await session.bindExtensions({ onError: (error) => errors.push(error) });

	return { errors, faux, session, state };
}
