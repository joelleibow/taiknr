# 0012. Publish Figures Through a Display Port and a Closed Variable Table

## Status

Accepted. Supersedes [0008](0008-publish-figures-through-the-hosts-instrument-contract.md).

## Context

ADR 0008 gave taiknr's figures one home: four instruments on pi-jefferson's contract, one publisher per session, every token figure a character estimate times a calibration ratio per provider and model, and totals that reset at each session start. Three things made that shape wrong.

**Jefferson was the wrong dependency for the numbers.** Joel ruled that metrics and Jefferson must come apart: "Anything referring to instruments that's not directly correlated to Jefferson is a smell we need to address … Our metrics must be decoupled so they can be passed along or displayed by anything, not just a Jefferson instrument. e.g. zentui is likely a target coming shortly." By then Jefferson's four-instrument shape had reached recall's path, the publisher and the session start.

**Jefferson retired the shape.** Its next release gives every extension one shared variable space, declared once at the registration level and written `$<extension>.<name>`, and fixes those variables at the first accepted registration; a declaration that carries variables or a bar is refused. Taiknr cannot lead that change, because today's Jefferson refuses a registration of the new shape and the new one refuses the old (its release note orders taiknr's merge last).

**The figures themselves were answering pi's measurement instead of reproducing it.** The ratio was the answer to pi's characters ÷ 4 estimate, and measurements over Joel's session files showed pi's own reported prompt to be the only ground truth a session has. Joel ruled pi the source of truth: every figure taiknr shows is based on pi's numbers, and the books taiknr keeps are derived from them.

## Decision

**One display port, and taiknr renders nothing.** A display is anything that accepts the whole figure set and the decision indicator; Jefferson is one implementation, behind a holder that keeps the session's installed displays in install order. The figure set is composed in one place from the state and from host readings passed in unevaluated, and pushed whole from a publishing registration of its own per event. A push never throws: each implementation catches its own failure. Nothing in `src/use-cases/` names Jefferson, an instrument or pi-jefferson, and no host type enters the inner layers (ADR 0001).

**The variable catalog is closed and lives in one file.** Eighteen variables, each with a declared type, a text rendering and the number a bar draws; no instrument is declared, because a user builds a row from the variables. Jefferson fixes an extension's variables at its first accepted registration, so the table is the contract and a change to it is a change to what users can write. The internal figures Joel named stay out of it: pi's pre-request estimate, that estimate's miss, the cache-liveness threshold, and the context window's size.

**The switch keeps its name and stops the sending only.** `jeffersonInstruments` is read in one place, its registrar. With it off no display is installed, so no reading is evaluated and the switch still costs no host read; staging, settlement, hydration, recall, the measurement and the round records run unaffected.

**`pi-jefferson` stays a development dependency, pinned, and its imports stay type-only.** The version is the first release carrying shared variables, and until that release lands the pin is a commit rather than a version. The package ships source for the compiler alone; the Jefferson that runs is the user's own. A caret range would let a minor bump move a member under a green check, and a value import would put it in the runtime bundle.

## Consequences

**Easier:**

- A second display costs one adapter. The figures, the state and the report do not know which display, if any, is attached, and `/taiknr session` works with publishing off.
- The numbers reproduce pi's: pi's total is summed from the file's entries at each push, the context count is the last settled provider count, and every size is pi's own estimator or a measured count.
- What a user may write in a format is fixed in one table, so a figure cannot reach Jefferson without passing the declaration test's name, type and finiteness checks.

**More difficult:**

- Jefferson's own configuration is now the user's only path to a row: taiknr ships no instrument, so a user marks up an existing instrument's format with `$taiknr.*` variables. Its docs say a shared variable may appear in any instrument's format; a user who expects an instrument named `taiknr.savings` to exist does not get one.
- The pin is a commit until Jefferson releases, so an install needs access to the repository, and the drift between the two packages shows up only when someone builds.
- The display contract is taiknr's own, so a display that misbehaves is caught by taiknr's adapters and not by a shared type.
- Jefferson's verdict on the registration and on each update is still unreadable from taiknr: the declaration test and one live session are the only checks.
