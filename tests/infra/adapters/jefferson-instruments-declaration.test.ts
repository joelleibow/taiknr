import type { ReadingsView, Report, VariableDeclaration } from "pi-jefferson/instruments";
import { expect, test } from "vitest";
import {
	figureReports,
	indicatorReports,
	TAIKNR_FIELDS,
	TAIKNR_REGISTRATION,
} from "../../../src/infra/adapters/jefferson-instruments-declaration.js";
import type { FigureSet } from "../../../src/use-cases/ports.js";

/** `design.md` §3.9's closed table, copied here so the declaration is asserted against the design. */
const TABLE = {
	contextTokens: "number",
	contextPercent: "number",
	tokensHeldBackTurn: "number",
	tokensHeldBack: "number",
	pendingArchive: "number",
	recallRunning: "boolean",
	recallIds: "number",
	sizesMeasured: "number",
	sizesEstimated: "number",
	stubActiveTurns: "number",
	stubSavingDollars: "number",
	rewriteDollars: "number",
	recallDollars: "number",
	savingDollars: "number",
	spendDollars: "number",
	trueTotalDollars: "number",
	taiknrLessTotalDollars: "number",
	unreportedCalls: "number",
	unpricedCalls: "number",
} as const;

const NAMES = Object.keys(TABLE) as (keyof typeof TABLE)[];

/** The two names the decision indicator carries, which no figure set holds (§3.10(a)). */
const INDICATOR = ["recallRunning", "recallIds"];

/** The seventeen names a figure push carries. */
const FIGURES = NAMES.filter((name) => !INDICATOR.includes(name));

/** Every declared field at a value of its declared type. */
function everyField(): ReadingsView {
	return Object.fromEntries(NAMES.map((name) => [name, TABLE[name] === "boolean" ? true : 1]));
}

/** One declared variable, which the registration must carry. */
function variable(name: string): VariableDeclaration {
	const found = TAIKNR_REGISTRATION.variables?.[name];
	if (found === undefined) throw new Error(`no variable named ${name}`);
	return found;
}

/** One variable's rendered text for a set of readings. */
function render(name: string, readings: ReadingsView): string | undefined {
	return variable(name).text?.(readings);
}

/** One variable's numeric reading, the number a `$bar()` draws. */
function reading(name: string, readings: ReadingsView): number | null | undefined {
	return variable(name).number?.(readings);
}

/** A figure set at a finite value per member, in the order `composeFigures` builds it. */
function everyFigure(): FigureSet {
	return Object.fromEntries(FIGURES.map((name) => [name, 1])) as unknown as FigureSet;
}

test("the closed table declares nineteen fields, one per figure and the indicator's two", () => {
	expect(TAIKNR_FIELDS).toEqual(TABLE);
	expect(FIGURES).toHaveLength(17);
});

test("the variables are declared once for the extension, and no instrument is declared", () => {
	expect(TAIKNR_REGISTRATION.extension).toBe("taiknr");
	expect(TAIKNR_REGISTRATION.instruments).toEqual([]);
	expect(Object.keys(TAIKNR_REGISTRATION.variables ?? {})).toEqual(NAMES);
	for (const name of NAMES) expect(variable(name).composed, name).toBeUndefined();
});

test("every field and variable name is one a format can spell, one namespace level deep", () => {
	const declared = [...Object.keys(TAIKNR_FIELDS), ...Object.keys(TAIKNR_REGISTRATION.variables ?? {})];
	expect(declared).toEqual([...NAMES, ...NAMES]);
	for (const name of declared) {
		expect(name, name).toMatch(/^[A-Za-z0-9_]+$/);
		// Jefferson prefixes the extension: `$taiknr.<name>`, with no second dot and no `pi` namespace.
		expect(`taiknr.${name}`, name).toMatch(/^taiknr\.[A-Za-z0-9_]+$/);
	}
});

test("the token figures are named in the conversation's words", () => {
	expect(TAIKNR_FIELDS).toHaveProperty("tokensHeldBack");
	expect(TAIKNR_FIELDS).toHaveProperty("tokensHeldBackTurn");
	for (const name of NAMES) {
		expect(name, name).not.toContain("withheld");
		expect(name, name).not.toContain("saved");
	}
});

test("every variable renders its unit's text, and the same number for a bar", () => {
	// Token, item, call and id counts as integers.
	for (const name of [
		"contextTokens",
		"tokensHeldBackTurn",
		"tokensHeldBack",
		"pendingArchive",
		"recallIds",
	] as const) {
		expect(render(name, { [name]: 1050 }), name).toBe("1050");
		expect(render(name, { [name]: -699 }), name).toBe("-699");
		expect(reading(name, { [name]: 1050 }), name).toBe(1050);
	}
	expect(render("sizesMeasured", { sizesMeasured: 3 })).toBe("3");
	expect(render("sizesEstimated", { sizesEstimated: 3 })).toBe("3");
	expect(render("unreportedCalls", { unreportedCalls: 2 })).toBe("2");
	expect(render("unpricedCalls", { unpricedCalls: 0 })).toBe("0");

	// The percent and the stub-lifetime mean to one decimal.
	expect(render("contextPercent", { contextPercent: 12.3456 })).toBe("12.3");
	expect(reading("contextPercent", { contextPercent: 12.3456 })).toBe(12.3456);
	expect(render("stubActiveTurns", { stubActiveTurns: 3.14 })).toBe("3.1");

	// Dollars to four decimals, with a negative's sign kept.
	for (const name of [
		"stubSavingDollars",
		"rewriteDollars",
		"recallDollars",
		"savingDollars",
		"spendDollars",
		"trueTotalDollars",
		"taiknrLessTotalDollars",
	] as const) {
		expect(render(name, { [name]: 0 }), name).toBe("0.0000");
		expect(render(name, { [name]: 1.5 }), name).toBe("1.5000");
		expect(render(name, { [name]: -0.013125 }), name).toBe("-0.0131");
		expect(reading(name, { [name]: -0.013125 }), name).toBe(-0.013125);
	}
});

test("the indicator renders its two words, and reads 1 or 0 for a bar", () => {
	expect(render("recallRunning", { recallRunning: true })).toBe("deciding");
	expect(render("recallRunning", { recallRunning: false })).toBe("idle");
	expect(reading("recallRunning", { recallRunning: true })).toBe(1);
	expect(reading("recallRunning", { recallRunning: false })).toBe(0);
	expect(render("recallIds", { recallIds: 12 })).toBe("12");
});

test("every declared variable carries a value and a number once its field holds one", () => {
	const readings = everyField();

	for (const name of NAMES) {
		expect(render(name, readings), name).toBeTypeOf("string");
		const value = reading(name, readings);
		expect(value, name).toBeTypeOf("number");
		expect(Number.isFinite(value), name).toBe(true);
	}
});

test("a variable whose field holds no value renders nothing and reads no number", () => {
	for (const name of NAMES) {
		expect(render(name, {}), name).toBeUndefined();
		expect(reading(name, {}), name).toBeUndefined();
	}
});

test("every variable reads its own field and nothing else", () => {
	const reads = new Set<string>();
	const readings = new Proxy(everyField(), {
		get(target, property) {
			if (typeof property === "string") reads.add(property);
			return Reflect.get(target, property);
		},
	});

	for (const name of NAMES) {
		variable(name).text?.(readings);
		variable(name).number?.(readings);
	}

	expect([...reads].sort()).toEqual([...NAMES].sort());
});

test("a figure push carries one report per declared figure, of its declared type and finite", () => {
	const reports = figureReports(everyFigure());

	expect(reports.map(({ field }) => field).sort()).toEqual([...FIGURES].sort());
	for (const report of reports) {
		expect(report.extension).toBe("taiknr");
		expect(TAIKNR_FIELDS[report.field as keyof typeof TAIKNR_FIELDS], report.field).toBe("number");
		expect(typeof report.value).toBe("number");
		expect(Number.isFinite(report.value as number)).toBe(true);
	}
});

test("an indicator push carries its two reports, the flag as a boolean and the count as a number", () => {
	expect(indicatorReports({ running: true, ids: 4 })).toEqual([
		{ extension: "taiknr", field: "recallRunning", value: true },
		{ extension: "taiknr", field: "recallIds", value: 4 },
	]);
	expect(indicatorReports({ running: false, ids: 0 }).map((report: Report) => report.field)).toEqual(INDICATOR);
});
