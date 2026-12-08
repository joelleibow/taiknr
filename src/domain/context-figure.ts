/**
 * The context figure and the internal miss, as design §4.8 states them: one published count and its
 * percent over the window, and the estimate less the settled count. This module names no host type.
 */

/** A published context figure: the count in tokens and its percent of the window. */
export interface ContextFigure {
	tokens: number;
	percent: number;
}

/** A window taiknr can divide by, or undefined when the host gave none or gave nothing usable. */
function usableWindow(window: number | null): number | undefined {
	if (window === null || !Number.isFinite(window) || window <= 0) return undefined;
	return window;
}

/**
 * The count and its percent. A null count is the one case with nothing behind it — no settled count, no
 * compaction and no host estimate — published as 0 tokens and 0 percent; an unknown or unusable window
 * leaves the percent at 0 and the count, settled or estimated, as it stands.
 */
export function contextFigure(count: number | null, window: number | null): ContextFigure {
	if (count === null) return { tokens: 0, percent: 0 };
	const divisor = usableWindow(window);
	return { tokens: count, percent: divisor === undefined ? 0 : (count / divisor) * 100 };
}

/** The request's estimate less the settled count, and absent when the request recorded no estimate. */
export function contextMiss(estimate: number | undefined, contextTokens: number): number | undefined {
	if (estimate === undefined) return undefined;
	return estimate - contextTokens;
}
