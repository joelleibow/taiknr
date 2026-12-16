import type { ActivationLease, ModelSelection, SessionConfig } from "../../config/session-config.js";
import type { ConversationSummaryState } from "../../use-cases/ports.js";
import type { RequestLease } from "../../use-cases/recall-relevant-context.js";

export interface ActivationActions {
	readLeafId(): string | undefined;
	restore(kind: "first" | "resume", anchorLeafId: string | undefined): void;
	initialize(): void;
	revoke(): void;
}

export function createSessionActivation(
	session: SessionConfig,
	resetFirst: () => void,
	indicator: (running: boolean, ids: number) => void,
) {
	let scoringOwner: object | undefined;
	const requests = new WeakMap<object, { owner: ActivationLease; completed: boolean }>();

	function activate(actions: ActivationActions, event: string, atOpening = false): void {
		if (session.terminal) return;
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
			if (scoringOwner !== undefined) {
				scoringOwner = undefined;
				indicator(false, 0);
			}
			prior.cancel();
		}
		if (event !== "turn_start") activate(actions, event);
	}

	return {
		shutdown(summary: ConversationSummaryState): void {
			const cancel = session.closeForShutdown();
			scoringOwner = undefined;
			cancel();
			summary.shutdown();
		},
		admitRequest(context: object, owner: ActivationLease): RequestLease {
			const token = { owner, completed: false };
			requests.set(context, token);
			const isAuthorized = () => owner.isAuthorized() && requests.get(context) === token;
			return {
				signal: owner.signal,
				isAuthorized,
				complete: () => {
					if (isAuthorized()) token.completed = true;
				},
			};
		},
		permitsRequestFigures(context: object): boolean {
			const token = requests.get(context);
			return token?.completed === true && token.owner.isAuthorized();
		},
		scoringIndicator(owner: Pick<ActivationLease, "isAuthorized">): (running: boolean, ids: number) => void {
			const token = {};
			return (running, ids) => {
				if (running) {
					if (!owner.isAuthorized()) return;
					scoringOwner = token;
					indicator(true, ids);
				} else if (scoringOwner === token) {
					scoringOwner = undefined;
					if (owner.isAuthorized()) indicator(false, 0);
				}
			};
		},
		start(model: ModelSelection | undefined, actions: ActivationActions): void {
			select(model, model, undefined, actions, "session_start");
		},
		freshStart(actions: ActivationActions): void {
			const prior = session.captureActivation();
			session.freshStart();
			if (prior !== undefined) {
				actions.revoke();
				scoringOwner = undefined;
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
