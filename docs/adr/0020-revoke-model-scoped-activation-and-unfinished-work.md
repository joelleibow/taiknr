# 0020. Revoke Model-Scoped Activation and Unfinished Work

## Status

Accepted. Narrows the hydration, cache-placement, display-initialization, round-record and predecessor-restore rules in [0002](0002-deterministic-settlement-stubbing-and-tail-recall.md), [0009](0009-place-cache-points-around-the-recall-block.md), [0012](0012-publish-figures-through-a-display-port.md), [0013](0013-persist-a-rounds-metrics-in-taiknrs-own-entries.md), [0015](0015-omit-raw-text-from-side-store-entries.md), [0016](0016-anchor-context-count-and-pending-archive-to-branch.md) and [0018](0018-persist-the-previous-request-for-restore-pricing.md) as described below. Every earlier record remains Accepted with its body unchanged.

## Context

On some model and cache routes, the cache rewrites caused by settlement and recall can leave little or no saving. A session-wide `enabled` setting forces a user to choose between taiknr on every model and taiknr on none. The user needs to exclude particular models without losing earlier stubs or the work already staged under another model.

An entry gate alone cannot provide that boundary. It can refuse a handler before the handler starts, but it cannot withdraw a recall already awaiting classifier calls, a summary awaiting its record commit, or a cache-point placement awaiting a later response. A simple off/on boolean makes the race worse: a completion from before the gap can apply after reactivation as though it belonged to the new work. Aborting a provider call does not fence a result that has already resolved or a transport that ignores cancellation.

Reactivation has its own hazards. Replaying only the last persisted round loses unsettled accrual and pending outputs; keeping memory without reading the branch misses a compaction or tree navigation made while inactive. A display registered at session start also publishes for a model on which taiknr should be inert, while registering again on every return violates Jefferson's fixed declaration contract.

## Decision

**Make activation a reversible, model-scoped lifetime owned in one place.** Resolved configuration stays separate from effective activation. The user's `disabledModels` list supplies exact, case-sensitive `provider/id` exclusions, and one host-free session authority exposes the resulting decision to the pure operational gate and the status command. Only the raw controls for session start, model selection, turn boundaries and terminal shutdown reconcile that authority. Operational handlers do not interpret the model list or the enabled setting themselves.

Selecting a listed model closes the current activation immediately. Returning to an unlisted model activates immediately while idle and at the next turn opening when a turn is under way. Switching between unlisted models preserves the current activation. A rejected config, global off or failed restore takes precedence over model eligibility.

**Give unfinished work revocable ownership, not a reusable boolean.** Recall, scoring, summaries and settled deliveries capture the activation that admitted them, plus request, write-generation or delivery ownership where the boundary needs it. Revocation permanently closes that activation and its descendants before requesting cancellation. It invalidates transient request and cache-placement state, suppresses late recall transformations, notices, records and figure updates, and cancels scoring and summary work without aborting Pi's own response. ADR 0009's cache-point algorithm stays unchanged within an uninterrupted active span, but no placement crosses an inactive gap. The gap joins ADR 0009's stale-carrier cases even when the old fingerprint still matches.

Work already returned to Pi is not retractable. Pending tool outputs and their original text survive an ordinary listed gap for the next eligible settlement, while outputs produced during the gap are not staged retrospectively. Valid accounting from calls already dispatched still completes once against its originating conversation, without regaining permission to publish, notify or append. A revoked scoring clears a running deciding indicator once when publishing is on; its late completion cannot clear the indicator again or move a successor's.

**Restore before reopening admission or refreshing a display.** Activation derives and installs the current raw branch synchronously. The first successful activation after each session start folds file totals and starts with empty live work. A later activation resumes with live accrual and unpruned pending work, preserving live path values only when the deactivation anchor remains on the branch; otherwise it restores the target path's snapshot. Previous-request and exact-key summary matching keep their existing rules. Activation joins the hydration triggers in ADR 0002 and ADR 0015, and ADR 0016's pending-item derivation and pruning apply to that restore too. ADR 0018's exact-match predecessor rebuild applies when activation has no matching live continuation; a continuing activation retains its observed predecessor only when it still names the path's last qualifying response.

A restore failure installs no partial state, opens no admission and latches until a fresh session start. Pi supplies no general run identifier, so settlement ownership fails closed when its evidence is missing, revoked, consumed or ambiguous. Round, predecessor and summary records belong only to admitted, unrevoked work, narrowing ADR 0013's round-record rule to eligible settled deliveries.

**Initialize displays at the first successful activation.** The publishing switch is read once there. With publishing on, taiknr declares and installs once after restore and activation commit, then pushes initial values. Later activations refresh the same installation without redeclaring it. Inactive periods retain the last reported values except for the required deciding-indicator clear. This narrows ADR 0012's initialization placement without changing its display port or closed variable contract.

A list check inside every handler was rejected because it duplicates policy and still cannot fence a continuation. Reusing `enabled` as the whole mechanism was rejected because it erases the user's separate global choice and does not revoke old ownership. Restoration inside the gate was rejected because an entry predicate must stay pure. Keeping a session-start display registrar was rejected because initialization must follow a successful activation and happen only once.

## Consequences

**Easier:**

- A user can avoid models whose cache economics make taiknr unhelpful without disabling it everywhere or rewriting existing stubs.
- A late classifier answer, summary result or placement callback cannot revive work from before a listed gap, even after a rapid return to an unlisted model.
- Pending outputs and live accrual survive a legitimate continuation, while tree navigation and compaction during the gap are reflected before work resumes.
- The gate remains a pure admission check, inner-layer policy stays host-free under ADR 0001, and display declarations follow Jefferson's one-registration contract.
- The status command and the gate read the same activation decision, so an inactive reason has one owner rather than a guess reconstructed from separate flags.

**More difficult:**

- Raw control ordering and operation ownership are architectural invariants. Moving an activation control behind the operational gate, or letting a continuation ask only whether the current session is active, breaks the boundary.
- Reactivation needs distinct first and resume semantics plus an ancestry check. Treating every activation as a fresh start loses live work; treating every one as a continuation imports another branch's state.
- Cancellation cannot guarantee that a provider stops transmitting or billing, and messages or drafts already returned to Pi cannot be withdrawn. The guarantee covers taiknr's later effects instead.
- Inactive footer values can be stale by design. `/taiknr session` is the current activation check, and a restore failure requires `/reload` while idle or a new session rather than another model switch.
- Pi's missing run identifier leaves an irreducible attribution limit for indistinguishable settled callbacks. Taiknr refuses those cases rather than promising universal provenance.
