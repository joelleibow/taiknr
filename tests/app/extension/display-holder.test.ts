import { expect, test } from "vitest";
import { createDisplayHolder } from "../../../src/app/extension/display-holder.js";
import type { Display, FigureSet } from "../../../src/use-cases/ports.js";

/** A figure set with the sixteen members, so a push can be compared whole. */
const FIGURES: FigureSet = {
	contextTokens: 1,
	contextPercent: 2,
	tokensHeldBackTurn: 3,
	tokensHeldBack: 4,
	sizesMeasured: 5,
	sizesEstimated: 6,
	stubActiveTurns: 7,
	stubSavingDollars: 8,
	rewriteDollars: 9,
	recallDollars: 10,
	savingDollars: 11,
	spendDollars: 12,
	trueTotalDollars: 13,
	taiknrLessTotalDollars: 14,
	unreportedCalls: 15,
	unpricedCalls: 16,
};

/** A display that records what it is handed, in call order. */
function recordingDisplay(name: string) {
	const calls: string[] = [];
	const figures: FigureSet[] = [];
	const indicators: { running: boolean; ids: number }[] = [];
	const display: Display = {
		pushFigures: (set) => {
			calls.push(`${name}:figures`);
			figures.push(set);
		},
		pushIndicator: (indicator) => {
			calls.push(`${name}:indicator`);
			indicators.push(indicator);
		},
	};
	return { display, calls, figures, indicators };
}

test("a holder with no display installed reports none and pushes nothing", () => {
	const holder = createDisplayHolder();
	expect(holder.hasDisplay()).toBe(false);
	expect(() => holder.pushFigures(FIGURES)).not.toThrow();
	expect(() => holder.pushIndicator({ running: true, ids: 1 })).not.toThrow();
});

test("two displays installed both receive every push, in install order", () => {
	const holder = createDisplayHolder();
	const first = recordingDisplay("first");
	const second = recordingDisplay("second");
	holder.install(first.display);
	holder.install(second.display);

	holder.pushFigures(FIGURES);

	expect(first.calls).toEqual(["first:figures"]);
	expect(second.calls).toEqual(["second:figures"]);
	expect(first.figures).toEqual([FIGURES]);
	expect(second.figures).toEqual([FIGURES]);
});

test("a display installed after a push receives the later ones", () => {
	const holder = createDisplayHolder();
	const early = recordingDisplay("early");
	holder.install(early.display);
	holder.pushFigures(FIGURES);

	const late = recordingDisplay("late");
	holder.install(late.display);
	holder.pushIndicator({ running: true, ids: 3 });

	expect(early.calls).toEqual(["early:figures", "early:indicator"]);
	expect(late.calls).toEqual(["late:indicator"]);
});

test("an indicator push reaches the same displays the figure push does", () => {
	const holder = createDisplayHolder();
	const first = recordingDisplay("first");
	const second = recordingDisplay("second");
	holder.install(first.display);
	holder.install(second.display);

	holder.pushIndicator({ running: false, ids: 0 });

	expect(first.calls).toEqual(["first:indicator"]);
	expect(second.calls).toEqual(["second:indicator"]);
	expect(first.indicators).toEqual([{ running: false, ids: 0 }]);
	expect(second.indicators).toEqual([{ running: false, ids: 0 }]);
});
