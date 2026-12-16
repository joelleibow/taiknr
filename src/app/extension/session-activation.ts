import type { ModelSelection, SessionConfig } from "../../config/session-config.js";

export interface ActivationActions {
	readLeafId(): string | undefined;
	restore(kind: "first" | "resume", anchorLeafId: string | undefined): void;
	initialize(): void;
	revoke(): void;
}

export function createSessionActivation(session: SessionConfig, resetFirst: () => void) {
	function activate(actions: ActivationActions, event: string, atOpening = false): void {
		const status = session.decision.status;
		if ((status !== "active" && !(atOpening && status === "awaiting-next-turn")) || session.isActive()) return;
		const candidate = session.activationCandidate;
		const transition = session.hasActivated ? "resume" : "first";
		const selection = session.selection;
		try {
			actions.restore(transition, session.anchorLeafId);
		} catch (cause) {
			session.failActivation({ transition, event, selection, cause });
			const model = selection === undefined ? "no selected model" : `${selection.provider}/${selection.id}`;
			throw new Error(
				`Conversation activation restore failed at ${event} for ${model}; check the extension error, then run /reload when idle or start a new session`,
				{ cause },
			);
		}
		const current = session.decision.status;
		if (
			candidate !== session.activationCandidate ||
			(current !== "active" && !(atOpening && current === "awaiting-next-turn"))
		)
			return;
		if (transition === "first") resetFirst();
		session.commitActivation(candidate);
		if (session.isActive()) actions.initialize();
	}

	function select(
		model: ModelSelection | undefined,
		live: ModelSelection | undefined,
		previous: ModelSelection | undefined,
		actions: ActivationActions,
		event: string,
	): void {
		const assessment = session.assessSelection(model, live, previous);
		if (assessment === "stale") return;
		const prior = session.captureActivation();
		const leafId = assessment === "capture-anchor" ? actions.readLeafId() : undefined;
		session.select(model, live, previous, leafId);
		if (prior !== undefined && !prior.isAuthorized()) {
			actions.revoke();
			prior.cancel();
		}
		if (event !== "turn_start") activate(actions, event);
	}

	return {
		start(model: ModelSelection | undefined, actions: ActivationActions): void {
			select(model, model, undefined, actions, "session_start");
		},
		freshStart(actions: ActivationActions): void {
			const prior = session.captureActivation();
			session.freshStart();
			if (prior !== undefined) {
				actions.revoke();
				prior.cancel();
			}
		},
		openTurn(live: ModelSelection | undefined, actions: ActivationActions): void {
			select(live, live, undefined, actions, "turn_start");
			session.openTurn();
			activate(actions, "turn_start", true);
		},
		closeTurn(): void {
			session.closeTurn();
		},
		select(
			model: ModelSelection | undefined,
			live: ModelSelection | undefined,
			previous: ModelSelection | undefined,
			actions: ActivationActions,
		): void {
			select(model, live, previous, actions, "model_select");
		},
	};
}
