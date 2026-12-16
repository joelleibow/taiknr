import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TaiknrConfig } from "../../config/taiknr-config.js";
import type { RelevanceScore } from "../../domain/recall.js";
import type { UnreportedCall } from "../../domain/request-facts.js";
import { callAccounting } from "../../domain/usage.js";
import type { Metrics, RelevanceScorer } from "../../use-cases/ports.js";
import { type JevScoringChunk, packChunks, taskText } from "./jev-scoring-request.js";
import { createPiSizeEstimatorAdapter } from "./pi-size-estimator-adapter.js";
import { toDomainUsage } from "./pi-usage.js";

const NO_MODEL = "the classifier model is not in pi's model catalog";
const NO_MESSAGE = "the classifier call failed with no error message";
const DEADLINE = "the scoring's deadline passed before every chunk was sent";

/** At most this many chunk calls in flight at once (decision 6). */
const CAP = 8;

/** The finished notice the caller shows the user: the reason, what was asked for, and the field to fix. */
function notice(config: TaiknrConfig, reason: string, field: string): string {
	return `taiknr: recall did not score this prompt — ${reason}. provider=${config.defaultDecisionModelProvider} model=${config.defaultDecisionModel} field=${field}. Fix that field in pi-taiknr.json, then run /reload or start a new session.`;
}

/** The reason a chunk's answer cannot be used, or `undefined` when it can. */
function answerProblem(answer: unknown, id: string): string | undefined {
	if (answer === undefined) return `the classifier returned no answer for ${id}`;
	const { type, probability } = answer as { type?: unknown; probability?: unknown };
	if (type !== "bool") return `the classifier's answer for ${id} is not a bool`;
	if (typeof probability !== "number" || !Number.isFinite(probability) || probability < 0 || probability > 1) {
		return `the classifier's probability for ${id} is not a number from 0 to 1`;
	}
	return undefined;
}

/**
 * Translate a plain-data scoring request into Pi classifier calls: one chunk per request under the
 * byte budget, at most eight in flight, one deadline, and the answers merged by id. The metrics port
 * hears one start, and one structured end from a `finally` so a throw reports it too.
 */
export function createPiJevScorerAdapter(
	ctx: ExtensionContext,
	config: TaiknrConfig,
	observer?: Metrics,
): RelevanceScorer {
	const estimator = createPiSizeEstimatorAdapter();
	return {
		async score(request, callerSignal?: AbortSignal): Promise<RelevanceScore[] | undefined> {
			const piSignal = ctx.signal;
			if (callerSignal?.aborted === true || piSignal?.aborted === true) return undefined;
			// The catalog lookup is the one place the configured pair is resolved: no other model is asked.
			const model = ctx.modelRegistry.findOfType(
				"classifier",
				config.defaultDecisionModelProvider,
				config.defaultDecisionModel,
			);
			if (model === undefined) {
				throw new Error(notice(config, NO_MODEL, "defaultDecisionModelProvider/defaultDecisionModel"));
			}

			const { chunks } = packChunks(taskText(request.promptText, request.summary), request.items);
			if (chunks.length === 0) return [];

			const ids = request.items.map(({ id }) => id);
			const started = Date.now();
			const controller = new AbortController();
			const signal = AbortSignal.any([
				controller.signal,
				...(piSignal === undefined ? [] : [piSignal]),
				...(callerSignal === undefined ? [] : [callerSignal]),
			]);
			const cancelled = () => piSignal?.aborted === true || callerSignal?.aborted === true;
			const probabilities = new Map<string, number>();
			let spend = 0;
			let unpricedCalls = 0;
			const unreportedCalls: UnreportedCall[] = [];
			let failure: string | undefined;
			let thrown: { cause: unknown } | undefined;

			observer?.started(ids.length);

			const runChunk = async (chunk: JevScoringChunk): Promise<void> => {
				const remaining = config.classifierTimeoutMs - (Date.now() - started);
				if (remaining <= 0) {
					failure ??= notice(config, DEADLINE, "classifierTimeoutMs");
					return;
				}
				// An attempted call is unreported until its result says otherwise.
				let accounting = callAccounting(undefined);
				try {
					const result = await ctx.modelRegistry.classify(model, chunk, {
						signal,
						timeoutMs: remaining,
						maxRetries: 0,
					});
					accounting = callAccounting(result.usage === undefined ? undefined : toDomainUsage(result.usage));
					// An external cancel and the adapter's own abort both arrive as an aborted result; external
					// cancellation is read from the captured Pi and caller signals after started calls settle.
					if (result.stopReason === "aborted") return;
					if (result.stopReason !== "stop") {
						const reason =
							result.errorMessage === undefined || result.errorMessage.length === 0 ? NO_MESSAGE : result.errorMessage;
						const elapsed = Date.now() - started;
						const field =
							elapsed >= config.classifierTimeoutMs - 1 ? "classifierTimeoutMs" : "defaultDecisionModelProvider";
						failure ??= notice(config, reason, field);
						controller.abort();
						return;
					}
					const asked = Object.keys(chunk.questions);
					for (const id of asked) {
						const problem = answerProblem(result.answers[id], id);
						if (problem !== undefined) {
							failure ??= notice(config, problem, "defaultDecisionModel");
							controller.abort();
							return;
						}
					}
					for (const id of asked) {
						probabilities.set(id, (result.answers[id] as { probability: number }).probability);
					}
				} finally {
					if (accounting.kind === "reported") spend += accounting.costDollars;
					else if (accounting.kind === "unpriced") unpricedCalls += 1;
					else {
						unreportedCalls.push({
							sentSize: estimator.estimate(JSON.stringify(chunk)),
							provider: config.defaultDecisionModelProvider,
							model: config.defaultDecisionModel,
							kind: "classifier",
						});
					}
				}
			};

			let next = 0;
			const worker = async (): Promise<void> => {
				while (failure === undefined && thrown === undefined && !cancelled() && next < chunks.length) {
					const chunk = chunks[next];
					next += 1;
					try {
						await runChunk(chunk);
					} catch (cause) {
						if (failure === undefined) thrown ??= { cause };
						controller.abort();
						return;
					}
				}
			};
			try {
				await Promise.all(Array.from({ length: Math.min(CAP, chunks.length) }, worker));
			} finally {
				// One point covers every exit, a throw included: the indicator stops and the end is reported.
				observer?.ended({ costDollars: spend, unreportedCalls, unpricedCalls });
			}

			// A caller's cancel wins: nothing recalled, no notice, and no partial merge.
			if (cancelled()) return undefined;
			if (thrown !== undefined) throw thrown.cause;
			if (failure !== undefined) throw new Error(failure);

			return ids.flatMap((id) => {
				const probability = probabilities.get(id);
				return probability === undefined ? [] : [{ id, probability }];
			});
		},
	};
}
