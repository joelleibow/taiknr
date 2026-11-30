import { expect, test } from "vitest";
import { createJeffersonBusAdapter, declareVariables } from "../../../src/infra/adapters/jefferson-bus-adapter.js";
import { TAIKNR_FIELDS, TAIKNR_REGISTRATION } from "../../../src/infra/adapters/jefferson-instruments-declaration.js";
import type { FigureSet } from "../../../src/use-cases/ports.js";
import { createFakePi } from "../../support/fake-pi.js";

/** A figure set at a distinct finite value per member, so a report can be traced to its field. */
function figures(): FigureSet {
	const names = Object.keys(TAIKNR_FIELDS).filter((name) => name !== "recallRunning" && name !== "recallIds");
	return Object.fromEntries(names.map((name, index) => [name, index + 1])) as unknown as FigureSet;
}

test("the declaration goes out on its own channel, as the registration", () => {
	const fake = createFakePi();

	declareVariables(fake.pi);

	expect(fake.emitted).toEqual([{ channel: "jefferson:registration", data: TAIKNR_REGISTRATION }]);
});

test("a figure push emits one update per figure, each carrying its value", () => {
	const fake = createFakePi();

	createJeffersonBusAdapter(fake.pi).pushFigures(figures());

	const pushed = figures();
	expect(fake.emitted.map(({ channel }) => channel)).toEqual(Array.from({ length: 17 }, () => "jefferson:update"));
	expect(fake.emitted.map(({ data }) => data)).toEqual(
		Object.entries(pushed).map(([field, value]) => ({ extension: "taiknr", field, value })),
	);
});

test("an indicator push carries the flag as a boolean and the count as a number", () => {
	const fake = createFakePi();

	createJeffersonBusAdapter(fake.pi).pushIndicator({ running: true, ids: 7 });

	expect(fake.emitted.map(({ channel }) => channel)).toEqual(["jefferson:update", "jefferson:update"]);
	expect(fake.emitted.map(({ data }) => data)).toEqual([
		{ extension: "taiknr", field: "recallRunning", value: true },
		{ extension: "taiknr", field: "recallIds", value: 7 },
	]);
});

test("a throwing emit leaves its caller intact and skips no later report", () => {
	const fake = createFakePi({ emitThrows: true });
	const display = createJeffersonBusAdapter(fake.pi);

	expect(() => display.pushFigures(figures())).not.toThrow();

	// The fake records before it throws, so seventeen arrivals are seventeen attempts and none was skipped.
	expect(fake.emitted).toHaveLength(17);
});

test("an indicator pushed on a stale bus is silenced the same way", () => {
	const fake = createFakePi({ emitThrows: true });

	expect(() => createJeffersonBusAdapter(fake.pi).pushIndicator({ running: false, ids: 0 })).not.toThrow();

	expect(fake.emitted.map(({ data }) => data)).toEqual([
		{ extension: "taiknr", field: "recallRunning", value: false },
		{ extension: "taiknr", field: "recallIds", value: 0 },
	]);
});

test("a registration on a stale bus is silenced the same way", () => {
	const fake = createFakePi({ emitThrows: true });

	expect(() => declareVariables(fake.pi)).not.toThrow();

	expect(fake.emitted).toHaveLength(1);
});
