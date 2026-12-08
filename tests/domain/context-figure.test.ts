import { expect, test } from "vitest";
import { contextFigure, contextMiss } from "../../src/domain/context-figure.js";

test("CF1 the figure is the settled count and its percent over the window", () => {
	expect(contextFigure(15_000, 200_000)).toEqual({ tokens: 15_000, percent: 7.5 });
});

test("CF2 with no settled count and no compaction, the figure is pi's estimate", () => {
	expect(contextFigure(11_399, 200_000)).toEqual({ tokens: 11_399, percent: 5.6995 });
});

test("CF3 no settled count, no compaction and no host estimate is 0 tokens and 0 percent", () => {
	expect(contextFigure(null, 200_000)).toEqual({ tokens: 0, percent: 0 });
});

test("CF3 no settled count, no compaction, no host estimate and no window is 0 tokens and 0 percent", () => {
	expect(contextFigure(null, null)).toEqual({ tokens: 0, percent: 0 });
});

test("CF4 an unknown window leaves the percent at 0 and the count as it stands", () => {
	expect(contextFigure(15_000, null)).toEqual({ tokens: 15_000, percent: 0 });
	expect(contextFigure(15_000, 0)).toEqual({ tokens: 15_000, percent: 0 });
});

test("CF4 an estimated count beside an unusable window keeps the count and reads 0 percent", () => {
	const unusable = [null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY];

	expect(unusable.map((window) => contextFigure(13, window))).toEqual(unusable.map(() => ({ tokens: 13, percent: 0 })));
});

test("CF4 a count of 0 is a number, never absent", () => {
	expect(contextFigure(0, 200_000)).toEqual({ tokens: 0, percent: 0 });
});

test("CF5 the internal miss is the estimate less the settled count", () => {
	expect(contextMiss(1_500, 1_200)).toBe(300);
});

test("CF5 the internal miss is absent without an estimate", () => {
	expect(contextMiss(undefined, 1_200)).toBeUndefined();
});
