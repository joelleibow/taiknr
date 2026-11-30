# 0014. Derive Every Figure From pi's Persisted Numbers

## Status

Accepted. Supersedes nothing; it states the rule the figures now follow, where ADR 0008's calibration ratio stated the opposite.

## Context

pi records what each request and response cost, and `/session` sums those records. taiknr's first figures were built to answer pi's worst measurement — a characters ÷ 4 estimate pi falls back to after taiknr edits the conversation — so they computed six estimates times a ratio per provider and model, published a flag for whether a sample existed, and reset at every session start. Joel rejected the result: the figures "aren't doing what was asked and theyre misleading the user from what pi tracks and reports", and "Every piece of data/metric that taiknr exposes must be based on those numbers."

The difficulty is that taiknr's most interesting figure is a counterfactual: what the session would have cost without taiknr. Nobody recorded that request, so it cannot be read anywhere. It has to be priced, and pricing it from today's catalog instead of the rate the session actually paid departs from pi's own numbers on Joel's most-used route, where billed cost over catalog cost ran p10 0.47 and p90 3.67.

## Decision

**One figure is pi's own, unaltered: pi's total.** It is never stored and never scaled. It is summed from the file's assistant usage, tool-result usage, compaction entries, branch-summary entries and `usage` entries at each push and each report, exactly as `/session` sums them, and a test pins it to a real session's own total so a later pi release that adds a record kind fails rather than drifts.

**The context count is the last settled provider count.** It is pi's own `calculateContextTokens` over the last valid response on the path, so it stays still between responses instead of moving with pi's estimate. Where the path holds no valid response, taiknr falls back to pi's own estimate; where a compaction sits on the path and no valid response follows it, the count is 0, which is the one case recorded as an accepted loss.

**Every size is pi's estimator or a count the provider measured.** A staged output and its stub are sized with pi's `estimateTokens`. An item's size is replaced exactly once, when a later response's prompt growth over one tool result proves what the provider was billed for that output; from then on the item carries a measured count and is never measured again while it stays recallable. The archive counts how many items each way, so the mix is visible rather than assumed.

**The money is pi's persisted cost plus a priced counterfactual.** A response's own cost is what pi persisted, tier and one-hour write included. The three terms taiknr adds are all priced with pi's own `calculateCost` over a copy of a usage, and scaled to the response's persisted cost by the ratio of that cost to the catalog cost of the same usage, so a route that prices differently from the catalog still sums to pi's number. The stub saving asks what the withheld tokens would have cost, the rewrite term charges what taiknr's edit caused less what the host's cache warmer saved, and the recall term charges what a recall block cost beyond a request that carried none.

**Nothing is inferred, and nothing is clamped.** A rate is never back-solved from a reported cost, the saving is never forced non-negative, and no figure is capped. The sentence and the labels read the same whether the saving is positive or negative.

**Estimates live in one place: the report.** A call that reported no usage is carried as its sent size, provider, model and kind, and priced only when `/taiknr session` runs, at the catalog in force then. The live figures report the calls as they were, which is why the report's total and a live figure for the same conversation can differ.

**Four numbers stay internal.** pi's pre-request estimate, how far off that estimate was, the cache-liveness threshold taiknr infers per model, and the context window's size are computed and never published: pi already shows the window, and the rest are diagnostics for taiknr's own work.

## Consequences

**Easier:**

- A user can put taiknr's total beside `/session` and explain the difference with one figure, taiknr's own spend.
- The figures survive a resume: the totals are folded from taiknr's own entries, and the counterfactual is priced per request, so nothing depends on one process staying alive.
- Sizes stop being an estimate everywhere at once: an item either carries a measured count or says it does not.
- The liveness rule that decides the money's category and charge was measured against what requests actually read, agreeing on 39,488 of 39,500 Anthropic and 41,455 of 41,617 `~deepseek` unchanged-prefix boundaries in Joel's session files.

**More difficult:**

- The counterfactual is a model of what another program would have done. A change in pi's cache warmer, or an extension that overrides its decision, moves the saving without moving anything taiknr recorded, and a sleeping machine moves it in an unknown direction.
- A prompt whose counterfactual exceeds pi's compaction threshold is priced like any other, where a taiknr-less conversation would have compacted there, so the saving is optimistic on the largest sessions.
- The measured size is a different unit from pi's estimate, and both feed one figure, so the same file can count differently depending on how the tools were called. The census is the mitigation, not a fix.
- The saving errs conservative in three named places and high in one: the compactions taiknr makes cheaper are not counted, refreshes a model switch ended are not credited, a metadata-only cache loss at a prompt-shaping boundary is charged to taiknr, and a refresh fired in the seconds before a request is priced at the wrong request.
