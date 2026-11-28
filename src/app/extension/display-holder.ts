import type { Display, DisplayHolder } from "../../use-cases/ports.js";

/**
 * The displays installed this session, in install order, as design §3.2 and §3.10(a) state the
 * contract. Every figure push and every indicator push goes to each installed display in that order,
 * read at event time because the factory runs before `session_start`. It catches nothing: a push
 * never throws, because each `Display` implementation catches its own failure.
 */
export function createDisplayHolder(): DisplayHolder {
	const displays: Display[] = [];
	return {
		install: (display) => {
			displays.push(display);
		},
		hasDisplay: () => displays.length > 0,
		pushFigures: (figures) => {
			for (const display of displays) display.pushFigures(figures);
		},
		pushIndicator: (indicator) => {
			for (const display of displays) display.pushIndicator(indicator);
		},
	};
}
