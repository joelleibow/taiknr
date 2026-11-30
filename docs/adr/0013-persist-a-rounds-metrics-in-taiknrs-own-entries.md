# 0013. Persist a Round's Metrics in Taiknr's Own Session Entries

## Status

Accepted. Supersedes [0010](0010-widen-the-disclosure-split-for-excerpts-and-the-summary.md)'s decision that the conversation summary is state and not a record.

## Context

Every figure taiknr shows that covers more than one round has to survive a resume, a `/tree` jump and a reload. ADR 0008's answer was to keep the totals in memory and label them *since start*; that is what made taiknr's dollars impossible to compare with pi's `/session`, which sums the whole file. Joel ruled the other way: "the operating state at that turn can be written … The start of each round reads that, idempotent updates it, writes it back", on taiknr's own record entry, because taiknr has no tool result to hang details on. He also ruled that nobody pays twice for a decision already made.

Two forces bound the shape. ADR 0004 makes an entry the unit of validity and a shape break a new custom type, so an on-disk contract has to be fixed before the first entry is written. And a record that carried archived text would re-carry it on every write, which is the quadratic growth the archive already pays for once.

## Decision

**One round record per settled run, and nothing rewritten.** Taiknr appends one entry of its own custom type after each settled run, carrying two things: that run's *deltas* — held back, the three money terms, decision spend, the cancelled-summary count, each unreported call and the unpriced count — and the *path state* as it stands, which is the conversation's turn ordinal and the recalled-turn tally for every item the archive still holds. A cumulative total in memory is the sum of the entries before it plus the round in progress, so the record stores facts and never a figure that could drift from them. There is no saving field: the saving is the three terms added, so it has nowhere to go stale.

**The summary gets its own entry, written only when the summary is stored.** That entry carries the text, the assistant entry id it was written for and exactly one of the three accounting shapes, so a summary call's spend can never be counted twice: a stored call's facts enter the entry, and every other outcome's facts enter the round's accrual instead. The summary keeps ADR 0010's match rule — a request uses a summary only when its own newest assistant message is the one the summary was written for — and it stays excluded from model context. This supersedes 0010's "the summary is state and not a record": the text is persisted so a resumed session can use it, and it carries no conversation text the session file does not already hold.

**Pruning and the compaction mark are derived, never written.** At each hydration taiknr reads the path's compaction entries, prunes what fell before the previous compaction's kept boundary, and marks what fell before the latest one. A mark is a turn ordinal and an item's recalled-turn count, both read from the round record that precedes the compaction. So no entry is repeated, an old session needs no shim, and a cancelled or failed compaction appends nothing and changes nothing.

**The in-memory state is authoritative until a write succeeds.** A failed append is loud, naming the custom type and the leaf entry it was aimed at, and the next successful write carries the round that failed. The cost is named rather than hidden: a reload before that next write loses the round.

**Neither entry carries archived text, and neither enters model context.** The side-store entry stays the only place an archived output's text is copied to.

## Consequences

**Easier:**

- Taiknr's dollars and tokens now sum the whole file the way `/session` does, so the two can be compared and the difference, taiknr's own spend, is the only explanation for a gap.
- A resumed session, a `/tree` jump and a reload all rebuild the same figures from the path, and the compaction that keeps a branch small no longer leaves the archive holding what the model cannot see.
- The round record is Joel read-read: a session file's rounds are each one entry, so a wrong figure can be traced to the run that produced it.

**More difficult:**

- Two more custom types are on-disk contracts with no version field, so their keys are frozen by this record: `heldBack`, `stubSavingDollars`, `rewriteDollars`, `recallDollars`, `spendDollars`, `cancelledSummaries`, `unreportedCalls`, `unpricedCalls`, `turnOrdinal`, `recalledTurns`; and `assistantEntryId`, `text`, `spendDollars`, `unreportedCall`, `unpriced`. A break needs a new custom type, as ADR 0004 says.
- A malformed entry is skipped whole, so a bad write costs a round silently from the reader's side; the writer's throw is the only signal.
- A run that never settles — a quit, a crash — loses the round in progress, and a reload before the next successful write loses the last one too.
- Taiknr's session files now hold entries no older taiknr reads. Reverting taiknr is safe on disk and loses the figures, because rounds written under the reverted code carry no records.
