import { expect, test } from "vitest";
import { createConversationSummaryState } from "../../../src/app/extension/conversation-summary-state.js";
import { createSessionActivation } from "../../../src/app/extension/session-activation.js";
import { createSessionConfig } from "../../../src/config/session-config.js";
import { DEFAULT_TAIKNR_CONFIG } from "../../../src/config/taiknr-config.js";

test("relisting keeps the first anchor and does not revoke a second time", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/one", "p/two"] } });
	const active = { provider: "p", id: "active" };
	const one = { provider: "p", id: "one" };
	const two = { provider: "p", id: "two" };
	const events: string[] = [];
	let leaf = "first-leaf";
	const activation = createSessionActivation(
		session,
		() => {},
		() => {},
	);
	const actions = {
		readLeafId: () => {
			events.push("read");
			return leaf;
		},
		restore: () => {
			events.push("restore");
		},
		initialize: () => {
			events.push("initialize");
		},
		revoke: () => {
			events.push("revoke");
		},
	};
	activation.select(active, active, undefined, actions);
	activation.select(one, one, active, actions);
	leaf = "later-leaf";
	activation.select(two, two, one, actions);
	expect(session.anchorLeafId).toBe("first-leaf");
	expect(session.decision).toEqual({ status: "model-listed", selection: two });
	expect(events).toEqual(["read", "revoke"]);
});

test("leaving a listed model while idle restores before opening admission and initializing", () => {
	const session = createSessionConfig();
	session.freshStart();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const listed = { provider: "p", id: "listed" };
	const next = { provider: "p", id: "next" };
	const events: string[] = [];
	const activation = createSessionActivation(
		session,
		() => {},
		() => {},
	);
	const actions = {
		readLeafId: () => "leaf",
		restore: (kind: "first" | "resume") => {
			events.push(`restore:${kind}:${session.isActive()}`);
		},
		initialize: () => {
			events.push(`initialize:${session.isActive()}`);
		},
		revoke: () => {
			events.push("revoke");
		},
	};
	activation.select(listed, listed, undefined, actions);
	activation.select(next, next, listed, actions);

	expect(events).toEqual(["restore:first:false", "initialize:true"]);
});

test("an unlisted selection during a turn waits until the next opening to restore", () => {
	const session = createSessionConfig();
	session.freshStart();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const listed = { provider: "p", id: "listed" };
	const next = { provider: "p", id: "next" };
	const events: string[] = [];
	const activation = createSessionActivation(
		session,
		() => {},
		() => {},
	);
	const actions = {
		readLeafId: () => "leaf",
		restore: (kind: "first" | "resume") => {
			events.push(`restore:${kind}`);
		},
		initialize: () => {
			events.push("initialize");
		},
		revoke: () => {
			events.push("revoke");
		},
	};
	activation.select(listed, listed, undefined, actions);
	activation.openTurn(listed, actions);
	activation.select(next, next, listed, actions);
	activation.closeTurn();
	expect(events).toEqual([]);
	expect(session.isActive()).toBe(false);
	activation.openTurn(next, actions);

	expect(events).toEqual(["restore:first", "initialize"]);
	expect(session.isActive()).toBe(true);
});

test("relisting while waiting cancels the pending activation without restoration", () => {
	const session = createSessionConfig();
	session.freshStart();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const listed = { provider: "p", id: "listed" };
	const next = { provider: "p", id: "next" };
	const events: string[] = [];
	const activation = createSessionActivation(
		session,
		() => {},
		() => {},
	);
	const actions = {
		readLeafId: () => "leaf",
		restore: () => {
			events.push("restore");
		},
		initialize: () => {
			events.push("initialize");
		},
		revoke: () => {
			events.push("revoke");
		},
	};
	activation.select(listed, listed, undefined, actions);
	activation.openTurn(listed, actions);
	activation.select(next, next, listed, actions);
	activation.select(listed, listed, next, actions);
	activation.closeTurn();
	expect(session.decision).toEqual({ status: "model-listed", selection: listed });
	expect(events).toEqual([]);
	activation.select(next, next, listed, actions);
	expect(events).toEqual(["restore", "initialize"]);
	expect(session.isActive()).toBe(true);
});

test("pending activation commits its turn admission before display initialization", () => {
	const session = createSessionConfig();
	session.freshStart();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const activation = createSessionActivation(
		session,
		() => {},
		() => {},
	);
	const listed = { provider: "p", id: "listed" };
	const active = { provider: "p", id: "active" };
	const admitted: boolean[] = [];
	const actions = {
		readLeafId: () => undefined,
		restore: () => {},
		initialize: () => {
			session.closeTurn();
			admitted.push(session.permitsBeforeSettle());
		},
		revoke: () => {},
	};
	activation.select(listed, listed, undefined, actions);
	activation.openTurn(listed, actions);
	activation.select(active, active, listed, actions);
	activation.closeTurn();
	activation.openTurn(active, actions);

	expect(admitted).toEqual([true]);
});

test("turn opening admits before display when live selection changed without a prior delivery", () => {
	const session = createSessionConfig();
	session.freshStart();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const activation = createSessionActivation(
		session,
		() => {},
		() => {},
	);
	const listed = { provider: "p", id: "listed" };
	const active = { provider: "p", id: "active" };
	const admitted: boolean[] = [];
	const actions = {
		readLeafId: () => undefined,
		restore: () => {},
		initialize: () => {
			session.closeTurn();
			admitted.push(session.permitsBeforeSettle());
		},
		revoke: () => {},
	};
	activation.select(listed, listed, undefined, actions);
	activation.openTurn(active, actions);

	expect(admitted).toEqual([true]);
});

test("a first successful restore resets session buffers before opening and publication", () => {
	const session = createSessionConfig();
	session.freshStart();
	session.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	const events: string[] = [];
	const activation = createSessionActivation(
		session,
		() => events.push(`reset:${session.isActive()}`),
		() => {},
	);
	activation.start(undefined, {
		readLeafId: () => undefined,
		restore: () => {
			events.push("restore");
		},
		initialize: () => {
			events.push(`display:${session.isActive()}`);
		},
		revoke: () => {},
	});

	expect(events).toEqual(["restore", "reset:false", "display:true"]);
});

test("a failed first restore leaves session buffers untouched", () => {
	const session = createSessionConfig();
	session.freshStart();
	session.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	const events: string[] = [];
	const activation = createSessionActivation(
		session,
		() => events.push("reset"),
		() => {},
	);
	const actions = {
		readLeafId: () => undefined,
		restore: () => {
			throw new Error("branch failure");
		},
		initialize: () => {
			events.push("display");
		},
		revoke: () => {},
	};
	expect(() => activation.start(undefined, actions)).toThrow("session_start");
	expect(events).toEqual([]);
});

test("revoking running scoring finishes its indicator once before a late completion", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const events: { running: boolean; ids: number }[] = [];
	const activation = createSessionActivation(
		session,
		() => {},
		(running, ids) => events.push({ running, ids }),
	);
	const lease = session.captureActivation();
	if (lease === undefined) throw new Error("expected active lease");
	const indicator = activation.scoringIndicator(lease);
	indicator(true, 5);
	const listed = { provider: "p", id: "listed" };
	activation.select(listed, listed, undefined, {
		readLeafId: () => undefined,
		restore: () => {},
		initialize: () => {},
		revoke: () => {},
	});
	expect(events).toEqual([
		{ running: true, ids: 5 },
		{ running: false, ids: 0 },
	]);
	indicator(false, 0);

	expect(events).toEqual([
		{ running: true, ids: 5 },
		{ running: false, ids: 0 },
	]);
});

test("a late old scoring cannot clear a running successor", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const events: { running: boolean; ids: number }[] = [];
	const activation = createSessionActivation(
		session,
		() => {},
		(running, ids) => events.push({ running, ids }),
	);
	const previous = session.captureActivation();
	if (previous === undefined) throw new Error("expected active lease");
	const oldIndicator = activation.scoringIndicator(previous);
	const actions = { readLeafId: () => undefined, restore: () => {}, initialize: () => {}, revoke: () => {} };
	oldIndicator(true, 5);
	const listed = { provider: "p", id: "listed" };
	const active = { provider: "p", id: "active" };
	activation.select(listed, listed, undefined, actions);
	activation.select(active, active, listed, actions);
	const current = session.captureActivation();
	if (current === undefined) throw new Error("expected successor lease");
	const newIndicator = activation.scoringIndicator(current);
	newIndicator(true, 2);
	oldIndicator(false, 0);

	expect(events).toEqual([
		{ running: true, ids: 5 },
		{ running: false, ids: 0 },
		{ running: true, ids: 2 },
	]);
	newIndicator(false, 0);
	expect(events.at(-1)).toEqual({ running: false, ids: 0 });
});

test("terminal shutdown prevents later selections from restoring or publishing", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	const events: string[] = [];
	const activation = createSessionActivation(
		session,
		() => {},
		() => {
			events.push("indicator");
		},
	);
	const summary = createConversationSummaryState();
	activation.shutdown(summary);
	const selected = { provider: "p", id: "model" };
	activation.select(selected, selected, undefined, {
		readLeafId: () => {
			events.push("leaf");
			return undefined;
		},
		restore: () => {
			events.push("restore");
		},
		initialize: () => {
			events.push("display");
		},
		revoke: () => {
			events.push("revoke");
		},
	});

	expect(session.isActive()).toBe(false);
	expect(events).toEqual([]);
});

test("a failed selection restore latches the cause and refuses later retries", () => {
	const session = createSessionConfig();
	session.freshStart();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const listed = { provider: "p", id: "listed" };
	const next = { provider: "p", id: "next" };
	const activation = createSessionActivation(
		session,
		() => {},
		() => {},
	);
	const cause = new Error("branch failed");
	let attempts = 0;
	const actions = {
		readLeafId: () => undefined,
		restore: () => {
			attempts++;
			throw cause;
		},
		initialize: () => {
			throw new Error("unexpected initialization");
		},
		revoke: () => {},
	};
	activation.select(listed, listed, undefined, actions);
	let caught: unknown;
	try {
		activation.select(next, next, listed, actions);
	} catch (error) {
		caught = error;
	}

	expect(caught).toBeInstanceOf(Error);
	expect((caught as Error).message).toContain("model_select");
	expect((caught as Error).message).toContain("p/next");
	expect((caught as Error).message).toContain("/reload");
	expect((caught as Error).cause).toBe(cause);
	expect(session.decision).toEqual({
		status: "restore-failed",
		selection: next,
		listed: false,
		failure: { transition: "first", event: "model_select", selection: next, cause },
	});
	activation.select(next, next, undefined, actions);
	activation.openTurn(next, actions);
	expect(attempts).toBe(1);
});

test("a publication failure after restore does not latch a restore failure", () => {
	const session = createSessionConfig();
	session.freshStart();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const listed = { provider: "p", id: "listed" };
	const next = { provider: "p", id: "next" };
	const activation = createSessionActivation(
		session,
		() => {},
		() => {},
	);
	const error = new Error("display read failed");
	const actions = {
		readLeafId: () => undefined,
		restore: () => {},
		initialize: () => {
			throw error;
		},
		revoke: () => {},
	};
	activation.select(listed, listed, undefined, actions);

	expect(() => activation.select(next, next, listed, actions)).toThrow(error);
	expect(session.decision).toEqual({ status: "active" });
	expect(session.isActive()).toBe(true);
});

test("a stale selection performs no host read, revocation or restore", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const active = { provider: "p", id: "active" };
	const listed = { provider: "p", id: "listed" };
	session.select(active, active);
	const activation = createSessionActivation(
		session,
		() => {},
		() => {},
	);
	const events: string[] = [];
	activation.select(listed, active, undefined, {
		readLeafId: () => {
			events.push("read");
			return "leaf";
		},
		restore: () => {
			events.push("restore");
		},
		initialize: () => {
			events.push("initialize");
		},
		revoke: () => {
			events.push("revoke");
		},
	});

	expect(events).toEqual([]);
	expect(session.selection).toEqual(active);
	expect(session.isActive()).toBe(true);
});

test("a startup restore error identifies the startup event and stays latched", () => {
	const session = createSessionConfig();
	session.freshStart();
	session.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	const activation = createSessionActivation(
		session,
		() => {},
		() => {},
	);
	const next = { provider: "p", id: "next" };
	const cause = new Error("read failed");
	const actions = {
		readLeafId: () => undefined,
		restore: () => {
			throw cause;
		},
		initialize: () => {},
		revoke: () => {},
	};

	expect(() => activation.start(next, actions)).toThrow("session_start");
	expect(session.decision).toEqual({
		status: "restore-failed",
		selection: next,
		listed: false,
		failure: { transition: "first", event: "session_start", selection: next, cause },
	});
});

test("a fresh start closes prior admission and cancels the prior owner", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: DEFAULT_TAIKNR_CONFIG });
	const owner = session.captureActivation();
	const activation = createSessionActivation(
		session,
		() => {},
		() => {},
	);
	const observations: boolean[] = [];
	activation.freshStart({
		readLeafId: () => undefined,
		restore: () => {},
		initialize: () => {},
		revoke: () => observations.push(session.isActive()),
	});

	expect(observations).toEqual([false]);
	expect(owner?.signal.aborted).toBe(true);
	expect(session.decision).toEqual({ status: "unresolved" });
});

test("selecting a listed model closes admission before shared cleanup", () => {
	const session = createSessionConfig();
	session.assign({ status: "ready", config: { ...DEFAULT_TAIKNR_CONFIG, disabledModels: ["p/listed"] } });
	const old = session.captureActivation();
	const activation = createSessionActivation(
		session,
		() => {},
		() => {},
	);
	const listed = { provider: "p", id: "listed" };
	const observations: boolean[] = [];

	activation.select(listed, listed, undefined, {
		readLeafId: () => "leaf",
		restore: () => {},
		initialize: () => {},
		revoke: () => observations.push(session.isActive()),
	});

	expect(observations).toEqual([false]);
	expect(old?.signal.aborted).toBe(true);
	expect(session.anchorLeafId).toBe("leaf");
});
