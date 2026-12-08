# 0016. Anchor Context Count and Pending Archive to the Active Branch

## Status

Accepted (2026-12-07). Narrows [0014](0014-derive-every-figure-from-pis-persisted-numbers.md)'s post-compaction context-count clause and extends [0013](0013-persist-a-rounds-metrics-in-taiknrs-own-entries.md)'s compaction derivation to pending items. Both earlier records remain Accepted with their bodies unchanged.

## Context

Under ADR 0014 (reflecting Joel's 2026-11-27 preference), taiknr read the last settled assistant usage across the whole active branch regardless of compactions and published `0` only when no valid response existed anywhere on the path. Measuring 59 compactions across Joel's real session files with pi 1.8.0's own functions showed that keeping the pre-compaction count left the displayed context count a median 8.4 times larger than the first post-compaction reply until the user sent another message. Meanwhile pi's own `getContextUsage().tokens` returns `null` after a compaction until a valid post-compaction reply lands, and `ReadonlySessionManager.buildSessionProjection()` takes no arguments and always projects at the branch leaf, which shifts as follow-up entries append.

On 2026-12-07 Joel revised that compaction rule: context usage must reset immediately on compaction instead of waiting for the first post-compaction message.

Auditing real sessions and driving the compaction paths in the session harness also exposed two related distortions in `pendingArchive` and post-compaction metrics, with 1,116 of 1,200 post-compaction-committed items across nine audited session files fitting the unmarked-commit pattern:

- Counting committed items as pending archive by turn ordinal broke whenever an aborted or errored reply carrying usage bumped the ordinal while pi's context count stayed put, and scanning whole-branch `context_edit` positions broke whenever another extension edited a pre-compaction item after the compaction while pi's compaction projection still carried taiknr's stub.
- Compaction derivation covered only persisted archive items, so outputs still pending during an active or aborted run stayed unmarked and unpruned across compactions and `/tree` jumps, leaving live sessions and resumed sessions in disagreement.

## Decision

**One branch-derived anchor fixes both the context count and pre-anchor stub exclusion.** At each figure evaluation, the infra adapter layer reads `getBranch()` once and locates the latest compaction entry through pi's `getLatestCompactionEntry`. Walking backwards from the leaf to the entry just after that compaction (or the root when none exists), the first assistant entry that pi's `getLastAssistantUsage` accepts sets a response anchor; otherwise the latest compaction entry sets a compaction anchor; otherwise the branch tip sets a leaf anchor. Because `getLastAssistantUsage` skips aborted, errored, and zero-usage replies, stalled or failed turns move neither the context count nor `pendingArchive`.

**Post-compaction context readings use pi's free compaction-anchored projection and stay still until a valid reply.** At a response anchor, the count is `calculateContextTokens` over that response's usage. At a compaction anchor, taiknr builds the projection at that compaction entry with pi's exported free `buildSessionProjection(branch, compactionEntryId)` (never the argumentless session-manager method) and sums pi's `estimateTokens` over its messages, matching pi's own `estimatedTokensAfter`. Because that sum covers only the compaction summary and kept messages (excluding the system prompt and tool definitions), the first post-compaction reply can settle higher or lower than the estimate. Anchoring the projection at the compaction entry keeps follow-up prompts, tool results, and `context_edit` entries from shifting the estimate before that reply lands. At a leaf anchor, taiknr keeps ADR 0014's fallback to `getContextUsage().tokens` (`0` when `null`). Unknown or unusable windows publish `0` percent while keeping any non-null settled or estimated count, and non-finite or negative readings fail before publishing.

**One message-list summation shortcut lives in the infra adapter layer and retires when pi exports its helper.** Pi keeps its own message-list summation private, and pi 1.8.0's `estimateTokens` returns `0` for `excludeFromContext` messages while dev dependency 1.5.2 does not. Taiknr keeps one summation helper in `src/infra/adapters/`, shares it with recall's request-budget check in `src/infra/pi-event-handlers/`, compares tests against pi's exported functions and `estimatedTokensAfter` rather than literal constants, and will retire that shortcut once pi exports the helper.

**`pendingArchive` aligns committed-stub exclusion to the same anchor position.** In one branch scan that never inspects `toolResult` content, the infra archive adapter tracks each item's nearest-leaf stub and checks whether the latest `context_edit` strictly before the anchor position still carries that stub as its first content block. Edits at or after the anchor are ignored. The previous request's held-back figure and the conversation turn ordinal stay untouched, so per-turn held-back reporting and cache-liveness attribution stay intact.

**Compaction derivation covers pending items at both compaction and `/tree` restores, with one buffer release point at settlement.** Every hydration feeds both persisted archive item ids and active pending item ids into the domain compaction derivation while keeping recalled-turn tally filtering store-only. On both `session_compact` and `session_tree` restores, double-compacted pending items leave the pending list immediately without committing, and newly summarized pending items carry compaction marks immediately so they exit `pendingArchive` at once, commit already marked, and are excluded from the active-turns mean (`stubActiveTurns`) when their mark precedes their commit turn (`0` only when equal). `session_start` continues clearing pending items, and `agent_before_settle` clears the ephemeral original-content buffer map whole on every settlement instead of threading cleanup through restore handlers.

**Accepted boundaries and limits stand without new fields or history rewrites.** Context figures, `/taiknr session`, and Jefferson's closed nineteen-variable contract add no source or provenance cue (ADR 0012), and pre-fix `taiknr-round-record` entries remain accepted history on disk. Two rare divergences are accepted rather than duplicated:

- **Boundary-proposed compaction mark lag:** When another extension proposes a `compaction` draft at a settlement boundary, pi appends the entry without emitting `session_compact`. On the next push `getBranch()` still updates `contextTokens` and pre-anchor stub exclusion, while pending-item marks and prunes wait for the next hydration restore (`session_start`, `session_tree`, or a later `session_compact`). Until that restore, items summarized by a boundary-proposed compaction stay carried in held-back and stub-saving figures (persisted in round records), and if the compaction preceded taiknr's drafts, just-committed items stay in `pendingArchive` until a valid reply lands.
- **Post-compaction assistant reply hidden by another extension:** Scanning `getBranch()` entries with `getLastAssistantUsage` counts a valid assistant reply even if another extension later omitted it with a null `context_edit`, trusting the model's settled report over pi's footer `?` check.

## Consequences

**Easier:**

- Live compactions, `/compact` resumes, `/tree` jumps, `/taiknr session`, and boundary-proposed compactions derive identical context counts and pre-anchor stub exclusions directly from the active branch with no extra persisted entries or schema migration.
- `pendingArchive` drops in the exact figure push where `contextTokens` resets or drops across normal replies, aborted, errored, or zero-usage replies, and manual, between-turns, pre-settle, or multi-compaction runs.
- Live sessions and resumed sessions agree on compaction marks and prunes for outputs that were still pending when compactions ran.

**More difficult:**

- Computing a post-compaction estimate walks the active branch prefix per figure push until a valid reply arrives, and relies on matching pi's private summation helper until pi exports it.
- Because the post-compaction projection excludes the system prompt and tool definitions, the context count jumps down at compaction and then settles to the full prompt count on the next valid reply.
- A projection error, estimation error, or non-finite reading reaches pi's extension error channel uncaught and leaves the previously pushed bar standing rather than substituting `0`, and boundary-proposed compactions keep the mark lag described under Decision until the next restore.
