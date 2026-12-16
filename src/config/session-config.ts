import type { TaiknrConfig, TaiknrConfigError } from "./taiknr-config.js";

export type ResolvedSessionConfig =
	| { readonly status: "ready"; readonly config: TaiknrConfig }
	| { readonly status: "rejected"; readonly error: TaiknrConfigError };

export type SessionConfigState = { readonly status: "unresolved" } | ResolvedSessionConfig;

export interface ModelSelection {
	readonly provider: string;
	readonly id: string;
}

export interface ActivationActions {
	readLeafId(): string | undefined;
	restore(kind: "first" | "resume", anchorLeafId: string | undefined): void;
	initialize(): void;
	revoke(): void;
}

export interface ActivationLease {
	readonly signal: AbortSignal;
	isAuthorized(): boolean;
	cancel(): void;
}

export interface ActivationFailure {
	readonly transition: "first" | "resume";
	readonly event: string;
	readonly selection: ModelSelection | undefined;
	readonly cause: unknown;
}

export type ActivationDecision =
	| { readonly status: "active" }
	| { readonly status: "unresolved" }
	| { readonly status: "rejected"; readonly error: TaiknrConfigError }
	| { readonly status: "global-off" }
	| {
			readonly status: "restore-failed";
			readonly failure: ActivationFailure;
			readonly selection: ModelSelection | undefined;
			readonly listed: boolean;
	  }
	| { readonly status: "model-listed"; readonly selection: ModelSelection }
	| { readonly status: "awaiting-next-turn"; readonly selection: ModelSelection | undefined };

export interface SessionConfig {
	readonly state: SessionConfigState;
	readonly decision: ActivationDecision;
	readonly status: { readonly decision: ActivationDecision; readonly active: boolean };
	readonly selection: ModelSelection | undefined;
	readonly activationCandidate: object;
	readonly hasActivated: boolean;
	readonly anchorLeafId: string | undefined;
	readonly terminal: boolean;
	captureActivation(): ActivationLease | undefined;
	assessSelection(
		model: ModelSelection | undefined,
		live: ModelSelection | undefined,
		previous?: ModelSelection,
	): "stale" | "capture-anchor" | "other";
	select(
		model: ModelSelection | undefined,
		live: ModelSelection | undefined,
		previous?: ModelSelection,
		leafId?: string,
	): void;
	openTurn(): void;
	closeTurn(): void;
	permitsBeforeSettle(): boolean;
	permitsSettledProducer(): boolean;
	permitsSettled(delivery: object): boolean;
	claimSettled(delivery: object): void;
	commitActivation(candidate: object): void;
	failActivation(failure: ActivationFailure): void;
	freshStart(): void;
	closeForShutdown(): () => void;
	assign(next: ResolvedSessionConfig): void;
	isActive(): boolean;
	setEnabled(enabled: boolean): boolean;
}

/** One session's config state, created per extension factory call so no two sessions share it. */
export function createSessionConfig(): SessionConfig {
	let state: SessionConfigState = { status: "unresolved" };
	let selection: ModelSelection | undefined;
	let turnUnderway = false;
	let pending = false;
	let pendingEligible = false;
	let failure: ActivationFailure | undefined;
	let generation = 0;
	let candidateVersion: object = {};
	let candidateClosed = false;
	let terminal = false;
	let hasActivated = false;
	let anchorLeafId: string | undefined;
	let cancellation = new AbortController();
	let finalTurn: { generation: number; closed: boolean; delivery: object | undefined } | undefined;

	function isListed(model: ModelSelection | undefined): boolean {
		return (
			state.status === "ready" &&
			model !== undefined &&
			state.config.disabledModels.includes(`${model.provider}/${model.id}`)
		);
	}

	function assessSelection(
		model: ModelSelection | undefined,
		live: ModelSelection | undefined,
		previous?: ModelSelection,
	): "stale" | "capture-anchor" | "other" {
		if (model?.provider !== live?.provider || model?.id !== live?.id) return "stale";
		return decision().status === "active" && !candidateClosed && isListed(model) && !isListed(previous)
			? "capture-anchor"
			: "other";
	}

	function closedAdmission(): typeof finalTurn {
		if (
			finalTurn?.closed !== true ||
			finalTurn.generation !== generation ||
			candidateClosed ||
			decision().status !== "active"
		)
			return undefined;
		return finalTurn;
	}

	function decision(): ActivationDecision {
		if (state.status === "unresolved") return { status: "unresolved" };
		if (state.status === "rejected") return { status: "rejected", error: state.error };
		if (!state.config.enabled) return { status: "global-off" };
		if (failure !== undefined) return { status: "restore-failed", failure, selection, listed: isListed(selection) };
		if (selection !== undefined && isListed(selection)) return { status: "model-listed", selection };
		if (pending) return { status: "awaiting-next-turn", selection };
		return { status: "active" };
	}

	return {
		get state() {
			return state;
		},
		get decision() {
			return decision();
		},
		get status() {
			const current = decision();
			return { decision: current, active: current.status === "active" && !candidateClosed };
		},
		get selection() {
			return selection;
		},
		get activationCandidate() {
			return candidateVersion;
		},
		get hasActivated() {
			return hasActivated;
		},
		get anchorLeafId() {
			return anchorLeafId;
		},
		get terminal() {
			return terminal;
		},
		captureActivation() {
			if (decision().status !== "active" || candidateClosed) return undefined;
			const capturedGeneration = generation;
			const capturedCancellation = cancellation;
			return {
				signal: capturedCancellation.signal,
				isAuthorized: () => generation === capturedGeneration && decision().status === "active" && !candidateClosed,
				cancel: () => capturedCancellation.abort(),
			};
		},
		assign(next) {
			state = next;
		},
		assessSelection,
		select(model, live, previous, leafId) {
			const assessment = assessSelection(model, live, previous);
			if (assessment === "stale") return;
			if (selection?.provider !== model?.provider || selection?.id !== model?.id) candidateVersion = {};
			const wasListed = isListed(selection) || isListed(previous);
			const nextListed = isListed(model);
			if ((nextListed || isListed(previous)) && !candidateClosed) {
				anchorLeafId = assessment === "capture-anchor" ? leafId : undefined;
				generation++;
				candidateClosed = true;
			}
			selection = model;
			if (nextListed) {
				pending = false;
				pendingEligible = false;
			} else if (wasListed && turnUnderway) {
				pending = true;
				pendingEligible = false;
			}
		},
		openTurn() {
			turnUnderway = true;
			finalTurn =
				decision().status === "active" && !candidateClosed
					? { generation, closed: false, delivery: undefined }
					: undefined;
			if (pending) pendingEligible = true;
		},
		closeTurn() {
			if (turnUnderway && finalTurn !== undefined) finalTurn.closed = true;
			turnUnderway = false;
		},
		permitsBeforeSettle() {
			const admission = closedAdmission();
			return admission !== undefined && admission.delivery === undefined;
		},
		permitsSettledProducer() {
			const admission = closedAdmission();
			return admission !== undefined && admission.delivery === undefined;
		},
		permitsSettled(delivery) {
			return closedAdmission()?.delivery === delivery;
		},
		claimSettled(delivery) {
			const admission = closedAdmission();
			if (admission !== undefined && admission.delivery === undefined) admission.delivery = delivery;
		},
		commitActivation(candidate) {
			if (terminal || candidate !== candidateVersion || !candidateClosed) return;
			if (state.status !== "ready" || !state.config.enabled || failure !== undefined || isListed(selection)) return;
			if (pending && !pendingEligible) return;
			pending = false;
			pendingEligible = false;
			candidateClosed = false;
			cancellation = new AbortController();
			if (turnUnderway) finalTurn = { generation, closed: false, delivery: undefined };
			hasActivated = true;
		},
		failActivation(next) {
			candidateVersion = {};
			generation++;
			candidateClosed = true;
			failure = next;
		},
		freshStart() {
			terminal = false;
			candidateVersion = {};
			generation++;
			candidateClosed = true;
			cancellation = new AbortController();
			hasActivated = false;
			state = { status: "unresolved" };
			selection = undefined;
			turnUnderway = false;
			finalTurn = undefined;
			anchorLeafId = undefined;
			pending = false;
			pendingEligible = false;
			failure = undefined;
		},
		closeForShutdown() {
			terminal = true;
			generation++;
			candidateVersion = {};
			candidateClosed = true;
			finalTurn = undefined;
			const closed = cancellation;
			return () => closed.abort();
		},
		isActive() {
			return decision().status === "active" && !candidateClosed;
		},
		setEnabled(enabled) {
			if (state.status !== "ready") return false;
			state = { status: "ready", config: { ...state.config, enabled } };
			return true;
		},
	};
}
