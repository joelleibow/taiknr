# 0021. Publish an Opening Snapshot on a Listed-Model Start

## Status

Accepted. Narrows [0020](0020-revoke-model-scoped-activation-and-unfinished-work.md)'s display-initialization rule. ADR 0020 remains Accepted with its body unchanged, and [0012](0012-publish-figures-through-a-display-port.md) still governs the display port and closed variable table.

## Context

ADR 0020 tied display initialization to the first successful operational activation so that restoring the current branch preceded every published figure. A session that starts on a model in `disabledModels` has no successful activation at session start. Taiknr therefore declares none of its variables, and an existing Jefferson row warns or shows a placeholder even though its format is valid and the session may hold saved figures.

Model exclusion closes operational admission; it does not invalidate the user's footer configuration. With valid configuration, `enabled` true and publishing on, the variables need values from session start. Blanket zeroes would make a resumed conversation's saved work disappear from the display. Activating or installing operational state merely to produce those values would break the exclusion that keeps stubbing, recall, records and provider calls closed.

Deferring declaration until activation was rejected because it leaves the namespace missing for the whole listed period. Publishing fabricated zeroes was rejected because the ordinary calculation already supplies truthful opening values. Reusing an operational restore was rejected because it would mutate the archive and conversation state that the listed period must leave untouched, and a later activation would have to reconcile or repeat that work. Redeclaring on activation was also rejected because Jefferson fixes an extension's variables at its first accepted registration.

## Decision

**A valid, enabled listed-model start publishes once.** With `jeffersonInstruments` on, taiknr declares the existing nineteen shared variables once per Jefferson provider lifetime at session start and immediately pushes the complete opening figure set, followed by the idle decision indicator. The declaration keeps `instruments: []`; the rows remain the user's Jefferson configuration. Unresolved or rejected configuration, global off and the publishing opt-out still send nothing and evaluate no display-only read.

**The opening shares the active start's rules without sharing its mutations.** Current-path figures use the event's raw branch, and cumulative figures use the whole session file, including saved round and summary contributions and records on abandoned paths. Archive resolution, compaction marks and pruning, the context anchor, predecessor matching, sizing and figure composition follow the same rules as an operational start. A fresh read-only derivation supplies the state and items from that event's branch and file. It installs no operational archive or conversation state, grants no admission, restores no summary into live state and appends no record. Live accrual and pending work are empty for this derivation; saved history still contributes, and a value is zero only when the ordinary calculation yields zero. The derived values are discarded after publication, so the first operational activation independently restores the then-current branch and folds saved totals once.

**Inactivity freezes the opening, and activation refreshes the same installation.** Prompts, responses, navigation, compaction, listed-to-listed switches and a pending next-turn activation send no further updates. The only exception remains ADR 0020's ordered clear when an active-to-listed switch revokes running scoring. A successful activation restores and commits before refreshing every value through updates, without another declaration; a mid-turn return still waits for the next turn. An eligible start with no installed display still restores before declaring. A failed eligible restore sends no activation publication and leaves any display installed by listed startup at its last values.

**Publication failure stays outside the restore-failure boundary.** A display-only read, derivation or composition failure after installation sends no figures or idle pair; a failure during a push can leave partial values. Taiknr retains the installation and sound operational state, substitutes no values and attempts no repeat declaration or retry while listed. A later successful activation refreshes the display. Reloading while idle is the recovery when the registration itself was not delivered. Bus emission attempts do not prove that Jefferson accepted or rendered a report.

This narrows only ADR 0020's rule that display initialization waits for the first successful activation. Operational restore still precedes admission and every activation-time refresh, and all of ADR 0020's revocation, ownership and inactive-operation rules remain in force.

## Consequences

**Easier:**

- Existing Jefferson rows have declared variables and truthful values on fresh and resumed listed-model starts, while `/taiknr session` continues to report the session as inactive.
- Saved history contributes to the opening and is folded once into operational state after activation, rather than being zeroed, cached or folded twice.
- Opening and active figures share the archive, path, context and whole-file rules, so a second display-only calculation cannot drift into a different accounting.
- One declaration serves the opening and every later activation, preserving Jefferson's fixed-registration contract without changing any user configuration.

**More difficult:**

- A listed start synchronously reads its branch and file and resolves archived items for publication even though no operational work is admitted. That work is bounded to the opening rather than added to every inactive event.
- Published values can become stale while the model stays listed, by design. `/taiknr session`, not the frozen footer, is the current activation check.
- The bus has no delivery acknowledgement. A registration or update that never reaches Jefferson can leave missing or partial values until a successful activation or an idle reload, and only a real Jefferson session establishes what rendered.
