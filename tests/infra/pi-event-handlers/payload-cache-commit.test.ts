import { expect, test } from "vitest";
import { createGatedPi } from "../../../src/app/extension/handler-gate.js";
import { createSessionConfig } from "../../../src/config/session-config.js";
import { DEFAULT_TAIKNR_CONFIG } from "../../../src/config/taiknr-config.js";
import type { RouteModel } from "../../../src/infra/adapters/anthropic-cache-payload.js";
import { registerBeforeProviderRequestHandler } from "../../../src/infra/pi-event-handlers/before-provider-request.js";
import { registerPayloadCacheCommitHandler } from "../../../src/infra/pi-event-handlers/payload-cache-commit.js";
import type { CarrierRecord, PayloadCacheState } from "../../../src/use-cases/payload-cache.js";
import { createContextStub, createFakePi } from "../../support/fake-pi.js";

const PI = { type: "ephemeral", ttl: "1h" };

const COVERED: RouteModel = {
	provider: "anthropic",
	api: "anthropic-messages",
	id: "claude-haiku-4-5",
	baseUrl: "https://api.anthropic.com",
};

const USAGE = {
	input: 70,
	output: 5,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 75,
	cost: { input: 0.00105, output: 0.000075, cacheRead: 0, cacheWrite: 0, total: 0.001125 },
};

type Block = Record<string, unknown>;

function text(value: string, mark?: Block): Block {
	return mark === undefined ? { type: "text", text: value } : { type: "text", text: value, cache_control: { ...mark } };
}

/** A handoff request: the recorded carrier lost recall's block, and a new prompt follows it. */
const HANDOFF = {
	model: "claude-haiku-4-5",
	max_tokens: 32_000,
	system: [text("identity", PI), text("rules")],
	tools: [{ name: "bash", description: "bash tool", input_schema: { type: "object" } }],
	messages: [
		{ role: "user", content: [text("first")] },
		{ role: "assistant", content: [text("reply")] },
		{ role: "user", content: [text("next prompt", PI)] },
	],
};

const RECORD: CarrierRecord = { index: 0, fingerprint: "first", block: "previous" };

const assistant = (overrides: Record<string, unknown> = {}) =>
	({
		role: "assistant",
		content: [{ type: "text", text: "reply" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-haiku-4-5",
		usage: USAGE,
		stopReason: "stop",
		timestamp: 2,
		...overrides,
	}) as unknown;

const user = () => ({ role: "user", content: "why?", timestamp: 1 }) as unknown;

/** The commit handler's tests also need the payload handler's record, so both register as composed. */
function harness(options: { state?: PayloadCacheState } = {}) {
	const fake = createFakePi();
	const session = createSessionConfig();
	const state = options.state ?? {
		recallBlock: null,
		carrier: RECORD,
		nextCarrier: null,
		applied: null,
		responsePlacement: null,
	};
	const gated = createGatedPi(fake.pi, session);
	registerPayloadCacheCommitHandler(gated, state);
	registerBeforeProviderRequestHandler(gated, state);
	session.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });

	const context = () => createContextStub({ cwd: "/work", trusted: false, model: COVERED });
	/** Fire the section's one handler by its event, as pi's runner does. */
	const fire = (event: "before_provider_request" | "message_end", payload: unknown) => {
		const registered = fake.registered.find((entry) => entry.event === event);
		if (registered === undefined) throw new Error(`nothing registered for ${event}`);
		return registered.handler(
			event === "message_end"
				? { type: event, message: payload }
				: { type: event, payload: payload as Record<string, unknown> },
			context(),
		);
	};

	return { fake, state, session, fire };
}

test("the commit handler registers message_end and nothing else", () => {
	const { fake } = harness();

	expect(fake.registered.map(({ event }) => event)).toEqual(["message_end", "before_provider_request"]);
});

test.each(["active", "listed", "pending", "failed"] as const)(
	"an idle replay on a %s session follows effective activation without committing placement",
	(kind) => {
		const placement = { carrierRead: "answered", block: "cached" as const };
		const { session, state, fire } = harness({
			state: { recallBlock: null, carrier: RECORD, nextCarrier: null, applied: null, responsePlacement: placement },
		});
		session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
		const listed = { provider: "p", id: "listed" };
		const active = { provider: "p", id: "active" };
		if (kind === "listed" || kind === "pending") session.select(listed, listed);
		session.openTurn();
		if (kind === "pending") session.select(active, active, listed);
		session.closeTurn();
		if (kind === "failed") {
			session.failActivation({
				transition: "resume",
				event: "turn_start",
				selection: active,
				cause: new Error("failed"),
			});
		}
		const payload = { ...HANDOFF, system: [text("identity", PI), text("rules", PI)] };
		const first = fire("before_provider_request", payload) as Block | undefined;
		const second = fire("before_provider_request", payload) as Block | undefined;
		if (kind === "active") {
			expect(first).toEqual(second);
			const system = first?.system as Block[];
			expect(system).toEqual([text("identity"), text("rules", PI)]);
			const messages = first?.messages as Block[];
			expect((messages[0].content as Block[])[0].cache_control).toEqual(PI);
		} else {
			expect(first).toBeUndefined();
			expect(second).toBeUndefined();
		}
		expect(state.carrier).toEqual(RECORD);
		expect(state.responsePlacement).toEqual(placement);
	},
);

test("an uninterrupted unlisted switch keeps the matching carrier", () => {
	const { session, state, fire } = harness();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const first = { provider: "p", id: "first" };
	const second = { provider: "p", id: "second" };
	session.select(first, first);
	const before = fire("before_provider_request", HANDOFF) as Block;
	session.select(second, second, first);
	const after = fire("before_provider_request", HANDOFF) as Block;

	expect(before).toBeDefined();
	expect(after).toBeDefined();
	for (const output of [before, after]) {
		const messages = output.messages as Block[];
		const content = (messages[0] as Block).content as Block[];
		expect(content[0]?.cache_control).toEqual(PI);
	}
	expect(state.carrier).toEqual(RECORD);
});

test("two handoff calls with no message_end between them carry the carry both times", () => {
	const { state, fire } = harness();

	const first = fire("before_provider_request", HANDOFF) as Block;
	const second = fire("before_provider_request", HANDOFF) as Block;

	for (const output of [first, second]) {
		const messages = output.messages as Block[];
		const carried = (messages[0] as Block).content as Block[];
		expect(carried[0]?.cache_control).toEqual(PI);
	}
	expect(state.carrier).toEqual(RECORD);
});

/** A recalling request: recall's block is the last block of the newest user message, after its own text. */
const RECALLING = { ...HANDOFF, messages: [{ role: "user", content: [text("own"), text("block", PI)] }] };

test("a listed switch between edit and response prevents placement commit", () => {
	const { session, state, fire } = harness({
		state: { recallBlock: "block", carrier: null, nextCarrier: null, applied: null, responsePlacement: null },
	});
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	fire("before_provider_request", RECALLING);
	expect(state.nextCarrier).toEqual({ index: 0, fingerprint: "own", block: "block" });
	const listed = { provider: "p", id: "listed" };
	session.select(listed, listed);
	fire("message_end", assistant());

	expect(state.carrier).toBeNull();
	expect(state.responsePlacement).toBeNull();
});

test("a valid assistant response commits the record the payload call computed", () => {
	const { state, fire } = harness({
		state: { recallBlock: "block", carrier: null, nextCarrier: null, applied: null, responsePlacement: null },
	});
	const computed: CarrierRecord = { index: 0, fingerprint: "own", block: "block" };

	fire("before_provider_request", RECALLING);
	expect(state.nextCarrier).toEqual(computed);
	expect(state.carrier).toBeNull();

	fire("message_end", assistant());
	expect(state.carrier).toEqual(computed);

	// A handoff carries no block, so the record it computes and commits is empty.
	state.recallBlock = null;
	fire("before_provider_request", HANDOFF);
	fire("message_end", assistant());
	expect(state.carrier).toBeNull();
});

test.each(["error", "aborted"])("a response whose stop reason is %s commits nothing", (stopReason) => {
	const { state, fire } = harness();
	fire("before_provider_request", HANDOFF);

	fire("message_end", assistant({ stopReason }));

	expect(state.carrier).toEqual(RECORD);
});

test("an assistant response with an invalid usage commits nothing", () => {
	const { state, fire } = harness();
	fire("before_provider_request", HANDOFF);

	fire("message_end", assistant({ usage: { ...USAGE, input: 0, cacheRead: 0, cacheWrite: 0 } }));

	expect(state.carrier).toEqual(RECORD);
});

test("an invalid response still copies the placement the request it answered carried", () => {
	const placement = { carrierRead: null, block: "cached" as const };
	const { state, fire } = harness({
		state: {
			recallBlock: "block",
			carrier: RECORD,
			nextCarrier: { index: 1, fingerprint: "next", block: "block" },
			applied: placement,
			responsePlacement: null,
		},
	});

	fire("message_end", assistant({ stopReason: "aborted" }));

	expect(state.responsePlacement).toEqual(placement);
	expect(state.carrier).toEqual(RECORD);
});

test("a valid response copies the placement and commits the record", () => {
	const placement = { carrierRead: "fingerprint", block: "uncached" as const };
	const { state, fire } = harness({
		state: {
			recallBlock: "block",
			carrier: RECORD,
			nextCarrier: { index: 1, fingerprint: "next", block: "block" },
			applied: placement,
			responsePlacement: null,
		},
	});

	fire("message_end", assistant());

	expect(state.responsePlacement).toEqual(placement);
	expect(state.carrier).toEqual({ index: 1, fingerprint: "next", block: "block" });
});

test("a message with no placement copies null", () => {
	const { state, fire } = harness({
		state: {
			recallBlock: null,
			carrier: RECORD,
			nextCarrier: null,
			applied: null,
			responsePlacement: { carrierRead: null, block: "cached" },
		},
	});

	fire("message_end", assistant());

	expect(state.responsePlacement).toBeNull();
});

test("a payload call with no message_end after it commits nothing", () => {
	const { state, fire } = harness();

	fire("before_provider_request", HANDOFF);

	expect(state.carrier).toEqual(RECORD);
});

test("a user message and a tool result commit nothing", () => {
	const { state, fire } = harness();
	fire("before_provider_request", HANDOFF);

	fire("message_end", user());
	fire("message_end", { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [], isError: false });

	expect(state.carrier).toEqual(RECORD);
});

test("a commit with no payload call before it invents no record, so the next handoff carries nothing", () => {
	const { state, fire } = harness({
		state: { recallBlock: null, carrier: null, nextCarrier: null, applied: null, responsePlacement: null },
	});

	fire("message_end", assistant());

	expect(state.carrier).toBeNull();
	expect(fire("before_provider_request", HANDOFF)).toBeUndefined();
});

test("two valid commits in a row promote the record each payload call computed", () => {
	const { state, fire } = harness({
		state: { recallBlock: "block", carrier: null, nextCarrier: null, applied: null, responsePlacement: null },
	});
	const later = { ...RECALLING, messages: [{ role: "user", content: [text("later"), text("block", PI)] }] };

	fire("before_provider_request", RECALLING);
	fire("message_end", assistant());
	expect(state.carrier).toEqual({ index: 0, fingerprint: "own", block: "block" });

	fire("before_provider_request", later);
	fire("message_end", assistant());
	expect(state.carrier).toEqual({ index: 0, fingerprint: "later", block: "block" });
});
