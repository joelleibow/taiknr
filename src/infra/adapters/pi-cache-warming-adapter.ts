import {
	type Api,
	CACHE_WARMING_MAX_AGE_MS,
	CACHE_WARMING_MAX_IDLE_AGE_MS,
	evaluateCacheWarming,
	getCacheWarmingDelayMs,
	getPromptCacheTtlMs,
	isCacheWarmingReplayable,
	type Model,
} from "@earendil-works/pi-ai";
import { type ExtensionAPI, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { CacheWarmingMode } from "../../domain/cache-liveness.js";
import type { CacheWarming, ModelHandle } from "../../use-cases/ports.js";

/** A handle's model, the one conversion between the port's brand and pi's catalog type. */
function modelOf(handle: ModelHandle): Model<Api> {
	return handle as unknown as Model<Api>;
}

/**
 * The cache-warming port over pi's own policy: the mode its settings resolve, replayability at a
 * thinking level, the cache lifetime and its refresh delay, the two horizons, and its own warming
 * decision. Every number comes from pi; the adapter copies no default and no rate.
 */
export function createPiCacheWarmingAdapter(pi: ExtensionAPI): CacheWarming {
	const settings = SettingsManager.inMemory({ cacheWarming: pi.getSettings().cacheWarming });
	return {
		mode: (): CacheWarmingMode => settings.getCacheWarmingMode(),
		replayable: (model, level) =>
			isCacheWarmingReplayable(modelOf(model), { reasoning: level === "off" ? undefined : level }),
		ttlMs: (model) => getPromptCacheTtlMs(modelOf(model), undefined),
		delayMs: (ttl) => getCacheWarmingDelayMs(ttl),
		maxIdleAgeMs: CACHE_WARMING_MAX_IDLE_AGE_MS,
		maxAgeMs: CACHE_WARMING_MAX_AGE_MS,
		decide: (model, promptSize, phase) => {
			const decision = evaluateCacheWarming(modelOf(model), promptSize, phase);
			return { action: decision.action, warmCost: decision.warmCost };
		},
	};
}
