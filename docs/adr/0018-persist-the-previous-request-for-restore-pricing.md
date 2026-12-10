# 0018. Persist the Previous Request for Restore Pricing

## Status

Accepted. Adds the predecessor entry beside [0013](0013-persist-a-rounds-metrics-in-taiknrs-own-entries.md)'s records and narrows [0007](0007-recall-on-the-whole-request-inside-its-own-bound.md)'s "Recall persists nothing" consequence to the recall block itself. Both earlier records remain Accepted with their bodies unchanged.

## Context

Rewrite and recall-block pricing compare a response with the previous request that carried usage. The previous request's assistant entry supplies its usage, provider, model, timestamp and validity, but three pricing facts live nowhere else: its ordered recalled ids, where its recall block sat relative to the cache markers, and its signed held-back token count. Before this record, those facts lived only in process memory, so a resume, reload or `/tree` jump cleared the predecessor and left the first request after the restore with no rewrite charge.

The round record cannot supply the missing facts. Its recalled-turn tallies do not invert to one request's ordered ids and it records no block placement. Recomputing held-back tokens during restore is also wrong because settlement changes the archive after the response whose count is needed. Those facts therefore need their own persisted entry, while the recall block itself remains ephemeral.

The entry's key must bind it to one response on one restored path. A file-wide match could rebuild a response while the settlement that supplies its turn ordinal sits off the path. Scanning backward past the latest usage-bearing response could pair facts across runs. A fabricated thinking level would also let a rebuilt predecessor claim a hypothetical warmer replay that the process never observed.

## Decision

**Persist `taiknr-previous-request` after a settled run that holds a previous request.** Its data has four frozen keys and no version field:

| Key | Contract |
|---|---|
| `assistantEntryId` | The non-empty session entry id of the previous request's assistant response. |
| `recalledIds` | The ordered, non-empty archived-item ids the request recalled; an empty array is valid. |
| `blockState` | `"cached"`, `"uncached"`, or explicit `null` when no placement was recorded. |
| `heldBack` | The request's finite, signed held-back token count. Negative values are valid and never clamped. |

A reader tolerates properties it does not know, consistent with ADR 0004 and ADR 0013, but rejects a missing or malformed required field by skipping that entry whole. A shape break needs a new custom type rather than a version field. A settle with no newly applied response may append an identical duplicate of the predecessor it still holds.

**Write the round record before the predecessor entry, with no transaction or rollback.** Settlement builds both values first, appends the round record, commits the settled accrual, and then appends the predecessor entry. If the round-record append throws, no predecessor is written and the accrual stays authoritative for the next successful record. If the predecessor append throws, the round record and settled accrual stay committed so their facts cannot be counted twice, the throw reaches pi's extension error channel, and only a later restore's rebuild is lost.

**Rebuild only from an exact match on the restored path.** On session start and `/tree`, taiknr selects the path's last assistant entry that carries usage with no refused count or cost, regardless of whether that response finished, aborted or errored. It reads `taiknr-previous-request` entries on that path, skips malformed entries, and uses `findLast` to take the newest well-formed entry whose `assistantEntryId` exactly matches the selected response's id. It never searches the whole file and never scans back to an older response when that match is absent.

The assistant entry supplies the rebuilt request's id, provider, model, timestamp, usage and validity. The matched entry supplies its recalled ids, block placement and held-back count. Its cache-liveness threshold comes from the path through that assistant entry in its own compaction epoch, and its turn ordinal still comes from the latest valid round record on the restored path. The previous request's origin is `rebuilt`, and it carries no thinking level.

**Price the first request after that restore without inventing a warmer replay.** A rebuilt predecessor is eligible for the normal model, compaction and cache-liveness rules and for recall-block pricing. It earns no hypothetical warmer rescue or avoided-refresh credit because there is no observed thinking level to replay. Persisted cache-warm entries on the path still price as they do in a live stretch. Until another response lands, the restored request's stored held-back count also supplies the turn's held-back figure.

**Accept a silent under-charge when no well-formed on-path match exists.** The first post-restore request then keeps the no-predecessor fallback and charges no rewrite. This covers sessions written before the entry existed, runs that never settled, a `/tree` jump onto the previous response itself or a non-final response of a settled run, a failed entry write, a fork or clone that changed entry ids, and entries that all fail validation. A malformed newer duplicate does not hide an earlier well-formed match. The predecessor write's throw is the loud half; a missing or malformed entry on restore adds no warning and no counter.

A predecessor write before the round record was rejected because a subsequent round-record failure would leave a predecessor without its settlement's turn ordinal. A file-wide read was rejected because it reintroduces that stale ordinal on `/tree`. Reconstructing the entry from round-record tallies was rejected because those tallies do not contain the request's ordered ids or block placement. Rebuilt predecessors do not receive a filler thinking level, and their persisted cache-warm entries are not disabled.

## Consequences

**Easier:**

- The first request after a normal resume, reload or `/tree` jump can pay the rewrite and recall-block costs that an uninterrupted process would pay.
- The persisted schema stays small, carries no archived text or conversation text, and leaves the round-record and summary-entry contracts untouched.
- Negative held-back counts and unknown block placement survive a restore without being clamped or replaced with guesses.
- On-path matching keeps a branch self-contained and prevents a response from borrowing a predecessor written below the restored leaf.
- Sessions written before this entry existed restore through the no-predecessor fallback without migration. Older taiknr versions ignore the unknown custom type, so rolling back needs no session-file rewrite.

**More difficult:**

- Settlement now has two independently failing appends. The ordering protects financial totals from double-counting, but a successful round followed by a failed predecessor write leaves the next restore under-charged.
- Missing or malformed predecessor entries make the first post-restore rewrite charge zero without a notice. This is an accepted accounting loss, not proof that no rewrite happened.
- A zero-usage settle can write a duplicate predecessor entry. Restore tolerates the duplicate and takes the newest well-formed match rather than adding deduplication state.
- A rebuilt predecessor cannot claim warmer rescue or avoided-refresh credit. The credit for a warmer that pi continues across `/reload` without persisting an entry is an accepted loss; only persisted cache-warm entries retain their refresh pricing.
- The four keys are an on-disk contract. Changing their meaning or shape requires another custom entry type and readers for both forms.
