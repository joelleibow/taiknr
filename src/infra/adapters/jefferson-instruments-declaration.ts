import type { Registration, Report, VariableDeclaration } from "pi-jefferson/instruments";
import type { FigureSet } from "../../use-cases/ports.js";

/**
 * `design.md` §3.9's closed table as Jefferson's contract: the nineteen names taiknr declares, the
 * type each is posted as, the text each renders and the number a `$bar()` draws of it. The table is
 * closed because Jefferson fixes an extension's variables at its first accepted registration, so this
 * is the only file where the contract's types appear.
 */

/** A figure the figure set carries, and the field its value is posted under. */
type FigureName = keyof FigureSet;

/** The decision indicator's two fields, which the figure set does not carry. */
type IndicatorName = "recallRunning" | "recallIds";

/** Every field taiknr declares: the figure set's seventeen, and the indicator's two. */
type FieldName = FigureName | IndicatorName;

/** The declared fields other than the indicator's flag, whose value is a number. */
type NumberFieldName = Exclude<FieldName, "recallRunning">;

/**
 * §3.9's table as Jefferson's `fields` map: each name with the type it is posted as. It is total over
 * the figure set and the indicator, so a figure added without a field, or a field no figure posts, is
 * a compile error rather than an update Jefferson refuses at runtime.
 */
export const TAIKNR_FIELDS = {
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
} as const satisfies Record<FieldName, "number" | "boolean">;

/** A token, item, call or id count as the integer it is (design §3.9's rendering rule). */
const count = (value: number): string => String(value);

/** Dollars to four decimals, so a negative net keeps its sign. */
const dollars = (value: number): string => value.toFixed(4);

/** The percent of the window, and the stub-lifetime mean, to one decimal. */
const oneDecimal = (value: number): string => value.toFixed(1);

/**
 * One numeric variable: its own field's value as §3.9's unit renders it, and the same value as the
 * number a bar draws. A field with no value renders nothing, which Jefferson reads as no value yet.
 */
function numericVariable(name: NumberFieldName, text: (value: number) => string): VariableDeclaration {
	return {
		text: (readings) => {
			const value = readings[name];
			return typeof value === "number" ? text(value) : undefined;
		},
		number: (readings) => {
			const value = readings[name];
			return typeof value === "number" ? value : undefined;
		},
	};
}

/**
 * §3.9's table as Jefferson's `variables` map, in the table's order: seventeen figures and the decision
 * indicator, each reading its own field and nothing else, declared once for the whole extension.
 */
const TAIKNR_VARIABLES = {
	contextTokens: numericVariable("contextTokens", count),
	contextPercent: numericVariable("contextPercent", oneDecimal),
	tokensHeldBackTurn: numericVariable("tokensHeldBackTurn", count),
	tokensHeldBack: numericVariable("tokensHeldBack", count),
	pendingArchive: numericVariable("pendingArchive", count),
	// The one flag: its two words are the indicator's, and a bar draws 1 while a scoring runs.
	recallRunning: {
		text: (readings) => {
			const value = readings.recallRunning;
			return value === true ? "deciding" : value === false ? "idle" : undefined;
		},
		number: (readings) => {
			const value = readings.recallRunning;
			return value === true ? 1 : value === false ? 0 : undefined;
		},
	},
	recallIds: numericVariable("recallIds", count),
	sizesMeasured: numericVariable("sizesMeasured", count),
	sizesEstimated: numericVariable("sizesEstimated", count),
	stubActiveTurns: numericVariable("stubActiveTurns", oneDecimal),
	stubSavingDollars: numericVariable("stubSavingDollars", dollars),
	rewriteDollars: numericVariable("rewriteDollars", dollars),
	recallDollars: numericVariable("recallDollars", dollars),
	savingDollars: numericVariable("savingDollars", dollars),
	spendDollars: numericVariable("spendDollars", dollars),
	trueTotalDollars: numericVariable("trueTotalDollars", dollars),
	taiknrLessTotalDollars: numericVariable("taiknrLessTotalDollars", dollars),
	unreportedCalls: numericVariable("unreportedCalls", count),
	unpricedCalls: numericVariable("unpricedCalls", count),
} as const satisfies Record<FieldName, VariableDeclaration>;

/**
 * What taiknr declares to Jefferson: its fields, its variables once for the whole extension, and no
 * instrument, because a user places taiknr's variables in a row of their own (`jefferson-instruments`,
 * "No instrument is declared").
 */
export const TAIKNR_REGISTRATION: Registration<"taiknr"> = {
	extension: "taiknr",
	fields: TAIKNR_FIELDS,
	variables: TAIKNR_VARIABLES,
	instruments: [],
};

/** One update per value this push carries, each field named as the table names it. */
function reports(values: readonly (readonly [string, number | boolean])[]): Report[] {
	return values.map(([field, value]) => ({ extension: TAIKNR_REGISTRATION.extension, field, value }));
}

/** The figure set as its seventeen updates. Every one is built before the first emit (design §3.5). */
export function figureReports(figures: FigureSet): Report[] {
	return reports(Object.entries(figures));
}

/** The decision indicator as its two updates: the flag as a boolean, and how many ids it asks about. */
export function indicatorReports(indicator: { running: boolean; ids: number }): Report[] {
	return reports([
		["recallRunning", indicator.running],
		["recallIds", indicator.ids],
	]);
}
