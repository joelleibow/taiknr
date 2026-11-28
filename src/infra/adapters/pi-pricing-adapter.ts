import type { AnyModel, Usage as PiUsage } from "@earendil-works/pi-ai";
import { calculateCost } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Rates } from "../../domain/money-terms.js";
import type { Usage } from "../../domain/usage.js";
import type { ModelHandle, Pricing, PricingLookup } from "../../use-cases/ports.js";

/** A model's base four catalog rates, per million tokens, without its optional tiers. */
function baseRates(model: AnyModel): Rates {
	const { input, output, cacheRead, cacheWrite } = model.cost;
	return { input, output, cacheRead, cacheWrite };
}

/** A resolved model's handle: the catalog model itself, branded so only an adapter can produce one. */
function handleOf(model: AnyModel): ModelHandle {
	return model as unknown as ModelHandle;
}

/** The catalog model a handle stands for. */
function modelOf(handle: ModelHandle): AnyModel {
	return handle as unknown as AnyModel;
}

/** A resolved model is priced when any of its four base rates is non-zero. */
function isPriced(rates: Rates): boolean {
	return rates.input !== 0 || rates.output !== 0 || rates.cacheRead !== 0 || rates.cacheWrite !== 0;
}

/**
 * The domain's usage in pi's shape, so `calculateCost` can price it: the six counts as they stand,
 * pi's own `totalTokens` sum, and a zeroed cost the call writes into. The argument is never touched,
 * and the copy's `totalTokens` is never read, because `calculateCost` reads only the four counts.
 */
function toPiUsage(usage: Usage): PiUsage {
	return {
		input: usage.input,
		output: usage.output,
		cacheRead: usage.cacheRead,
		cacheWrite: usage.cacheWrite,
		cacheWrite1h: usage.cacheWrite1h,
		reasoning: usage.reasoning,
		totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/**
 * The pricing port over pi's catalog: a named model's base four rates, a usage's price at a bound
 * model, and a lookup that tells an unresolved model from a resolved one with no listed price. A
 * chat call's model comes through `find`, a classifier's through `findOfType`, and the two are pi's
 * own members. The persisted cost stays the usage's own `costTotal`, so nothing here bills a total.
 */
export function createPiPricingAdapter(ctx: ExtensionContext): Pricing {
	const registry = ctx.modelRegistry;
	return {
		find: (kind, provider, model): PricingLookup => {
			const found =
				kind === "classifier" ? registry.findOfType("classifier", provider, model) : registry.find(provider, model);
			if (found === undefined) return { kind: "unresolved" };
			const rates = baseRates(found);
			return { kind: "resolved", model: handleOf(found), rates, priced: isPriced(rates) };
		},
		price: (usage, model): number => calculateCost(modelOf(model), toPiUsage(usage)).total,
		rates: (model): Rates => baseRates(modelOf(model)),
	};
}
