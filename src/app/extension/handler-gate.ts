import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SessionConfig } from "../../config/session-config.js";

// Module-local, not exported: the loose signature Pi's overloaded `on` is cast to.
type LooseOn = (event: string, handler: (eventArg: unknown, ctx: unknown) => unknown) => () => void;

/**
 * The operational registrars' gated `pi`: entry follows the session authority and run-tail provenance,
 * while every non-registration member is the host's own.
 */
export function createGatedPi(
	pi: ExtensionAPI,
	session: SessionConfig,
	role: "ordinary" | "settled-producer" | "request-figures" = "ordinary",
	permitsRequestFigures?: (context: object) => boolean,
): ExtensionAPI {
	return new Proxy(pi, {
		get(target, property, receiver) {
			if (property !== "on") return Reflect.get(target, property, receiver);
			return (event: string, handler: (eventArg: unknown, ctx: unknown) => unknown) => {
				const wrapper = (eventArg: unknown, ctx: unknown) => {
					if (!session.isActive()) return undefined;
					if (
						role === "request-figures" &&
						(ctx === null || typeof ctx !== "object" || permitsRequestFigures?.(ctx) !== true)
					)
						return undefined;
					if (event === "agent_before_settle" && !session.permitsBeforeSettle()) return undefined;
					if (event === "agent_settled") {
						if (eventArg === null || typeof eventArg !== "object") return undefined;
						if (role === "settled-producer" ? !session.permitsSettledProducer() : !session.permitsSettled(eventArg))
							return undefined;
					}
					return handler(eventArg, ctx);
				};
				return (target.on as unknown as LooseOn)(event, wrapper);
			};
		},
	});
}
