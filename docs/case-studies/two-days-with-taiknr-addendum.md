# Addendum: the savings figures were too high

[Two days with taiknr](two-days-with-taiknr.md) reported $182.06 saved. I have not re-run that two-day window, so I still cannot give a corrected version of that number. What I can show is what went wrong, what I saw on my Gemini API bill, and what happened when every taiknr session was replayed through the old and corrected rules.

The short version is that the old receipts were too kind. The replay lowers reported saving by $111.75 across its corpus, but four sessions move the other way. On the Gemini spend that triggered the audit, most of the cache-miss penalty was not taiknr's fault. The part taiknr did cause was larger than its receipts admitted.

## The Gemini bill that started it

On December 8, I saw my Gemini API spend climbing faster than expected and asked whether taiknr was causing it. My specific worry was that cache misses under taiknr cost more than running without it, and that taiknr was not tracking those misses correctly.

The audit read every pi session file that called Google's Gemini API directly, with `provider: google`. At the audit cutoff, 2026-12-09 00:55 UTC (December 8 at 4:55 PM Pacific), those files held **$89.28** of direct Google API spend, all from December 7 and December 8 UTC. Reproducing the read on December 9 gave the same figure.

Five completed sessions under `~/Projects/` accounted for **$84.81** of that spend:

| Session | Direct Google API spend |
|---|---:|
| `upbuild-dev/products` | $50.16 |
| `taiknr` | $25.31 |
| `taiknr` | $1.74 |
| `rex-wterm-poc` | $5.04 |
| `upbuild-dev` | $2.57 |
| **Total** | **$84.81** |

### What the cache misses cost

Within that $84.81, **$56.68** was the extra cost of cache misses. Gemini 4 billed those tokens at its full input rate. A warm cache would have billed them at the read rate, which is one twentieth of input.

| Cause of the miss | Penalty |
|---|---:|
| Idle gaps over five minutes, where the cache expired while I was away | $29.15 |
| Mid-round misses, mostly right after subagent validate or reply calls | $13.89 |
| taiknr's own edits, landing inside five minutes of the previous response | $12.20 |
| **Total** | **$56.68** |

Taiknr caused about a fifth of the miss penalty: $12.20 of $56.68. Most of it came from idle time and subagent calls, which taiknr does not cause. It would be wrong to put the whole Gemini bill on taiknr.

### What taiknr admitted

Against the **$12.20** of real rebuilds its edits caused, taiknr charged itself only **$5.99**. It missed **28 of 49** such rebuilds.

The reason was the old liveness rule. Pi declares no cache lifetime for any Google model, so taiknr judged a Gemini cache alive only when the request itself read above the session's midpoint threshold. If a taiknr edit dropped the read below that threshold, taiknr booked no rewrite. It also credited the stubs at the full uncached rate, twenty times Gemini 4's read rate.

The same flaw reached every model for which pi declares no lifetime: OpenAI, Codex, OpenRouter, Bedrock (Claude included), Vertex and Google. My ruling was explicit: "This is a must fix for everything, not just Google models." And: "Yes. if we cause a rewrite we payfor it, always."

## What Google actually promises

The [Gemini caching guide](https://aistudio.google.com/docs/caching) and [changelog](https://ai.google.dev/gemini-api/docs/changelog) do not promise a warm cache:

- Gemini 4 supports implicit caching only. Explicit `cachedContents` caching is unavailable.
- Implicit caching is opportunistic. Google offers no guaranteed retention window or cost savings.
- The best-effort in-memory lifetime is up to 24 hours. Capacity and request routing can evict an entry earlier, and priming or keep-alive requests do not guarantee retention.
- Since December 4, Gemini 4 may keep evicted prefixes in encrypted SSD storage for up to 12 hours at no storage fee, with the same 95% read discount. Entries can still evict earlier. ZDR-exception projects remain RAM-only.
- Gemini 4 cache reads are 95% off, or twenty times cheaper than input. Implicit caching has no cache-write charge or storage fee.

Google publishes no minimum or typical retention. The forum thread about Neon had no follow-up measurement after SSD spillover when the research was read, so it does not tell us whether the reported 5-to-15-minute misses persisted.

Pi declares no cache tier for Gemini, so the corrected rule gives Gemini the five-minute survival window, not a twelve-hour one. Past five minutes, a Gemini cache counts as alive only when the request's own read shows it. This is still an estimate. [ADR 0017](../adr/0017-price-cache-rewrites-with-a-survival-window.md) measured the five-minute window on 68 direct-Google boundaries: **6 charged while the cache was cold and 4 were left uncharged while it was alive**.

## What the corrected rule does

The accounting now has four parts that bear on the replay:

- At a prompt-shaping boundary on a route that has reported cache activity, taiknr uses the longest cache tier pi declares, or five minutes when pi declares neither. It measures that window from the previous response's entry to the current response's entry. A read above the liveness threshold still wins at any gap. [ADR 0017](../adr/0017-price-cache-rewrites-with-a-survival-window.md) records the decision and its measured errors.
- A non-empty recall block moved onto a newer user message counts as prompt shaping even when its ordered ids are unchanged.
- Settlement persists the previous request's recalled ids, block placement and signed held-back count. A session start or `/tree` can rebuild that predecessor from an exact match on the restored path, making the first post-restore request eligible for pricing. A rebuilt predecessor gets no hypothetical warmer rescue or avoided-refresh credit; a missing or malformed match still leaves no predecessor. [ADR 0018](../adr/0018-persist-the-previous-request-for-restore-pricing.md) records that contract and its accepted loss.
- A read of 0 inside the window does not count as cache-alive when no stub was committed since the previous response and only recall changed that prompt's tail. Stub boundaries and recall edits behind a later message stay charged. [ADR 0019](../adr/0019-book-a-tail-recall-only-zero-read-as-cold.md) records that guard.

Stubbing, recall, payload cache points, the round-record shape and the published figures keep their existing behavior. What changes is how the counterfactual prices them.

## The live check that caught an over-charge

The survival window needed its own correction. In the cooking session at 11:06 AM Pacific on December 9 (19:06 UTC), response `d2d4768a` read **0 cached tokens from a 46,913-token prompt**, about sixty seconds after response `62264558` had read **43,727 from a 46,949-token prompt**. Taiknr booked a **$0.133 rewrite charge**.

The previous request recalled `1fae051b`; this one recalled nothing. No stub or other `context_edit` sat between them. Taiknr's only edit was the 352-token recall block it removed from the tail of the previous user message. Every token before that block was byte-identical, and the previous response still showed a live cache. Gemini had already dropped that cache, so the taiknr-less request would have read 0 too. The right rewrite charge was $0, and the stub saving belonged at the input rate rather than the read rate.

The guard now books that exact shape as cold: a zero read, no stub committed since the previous response, and only a recall edit at the previous prompt's tail. It does not turn every zero read into a provider miss. Stub boundaries and recall edits behind a later response, custom message or other message stay charged, and a real read or warmer rescue still counts independently of the guard.

## Where conversation summaries fit

The original case study contains no conversation summaries. Its window closed on December 1 at 8:37 PM Pacific. The first `taiknr-summary-entry` in any session file came later, at **2026-12-03 01:15 UTC**, or December 2 at 5:15 PM Pacific. Since then, **881 summary entries** were written across **27 session files** between December 3 and December 9 UTC.

A summary goes out with recall's scoring request and changes which outputs recall brings back. It does not change how a response is priced. Its effect is on the contents of the recall block, not on the cache-liveness rule described above.

Priced summary spend is **$0.19**. **759 of the 881 summaries** were written by a local model, provider `omlx` and model `caveling-2-mini`, which has no price. The $0.19 is therefore the priced spend, not a price assigned to the local summaries.

The accounting measures are different too. The replay's saving is **X + Y + Z only**: stub credit, rewrite and recall. It subtracts neither classifier spend nor summary spend. The case study's **$182.06 does subtract classifier spend of $0.73**. It has no summary spend to subtract because summaries began after its window closed.

## The replay across every taiknr session

The replay covers **2,433 files** under `~/.pi/agent/sessions/` that hold taiknr's own entries. Transcript files are excluded; subagent `run-*/session.jsonl` files are included. It priced **127,626 responses** in each build, including **8,164** carrying a recall block reconstructed from the round records.

The before build was `main` at `3a96f6f`. The after build was the branch's HEAD at `54c48d2`, with the tail zero-read guard included. Both ran over pi 1.8.0 and my actual settings, with no model calls and no writes to any checkout. The replay re-prices recorded requests; it did not run the work again or change the provider bill.

| | Stub credit *X* | Rewrite *Y* | Recall *Z* | **Saving (X+Y+Z)** | Rewrite charge | Rewrite credit |
|---|---:|---:|---:|---:|---:|---:|
| Before (`3a96f6f`) | $1,776.01 | −$121.54 | −$206.89 | **$1,447.59** | $309.42 | $189.83 |
| After (`54c48d2`) | $1,712.04 | −$169.31 | −$206.89 | **$1,335.84** | $357.18 | $189.83 |
| Difference | −$63.98 | −$47.77 | $0.00 | **−$111.75** | +$47.77 | $0.00 |

Reported saving falls **$111.75**, or **7.7%**. The stub credit falls $63.98 because more requests count as cache-alive and price their withheld tokens at the read rate. The rewrite charge rises $47.77. Recall's own dollars do not move.

Of the 2,433 sessions, **2,408 are unchanged to the cent, 21 fall and 4 rise**. A session moves only where it carries archived outputs and its requests cross a cache lifetime.

These are not the two days from the original case study. They are every taiknr session in the replay corpus, including subagent files and sessions outside that window. The $1,447.59 and $1,335.84 are not alternative values for $182.06.

### Where the saving moved

Three provider and model-family rows moved. Sessions spanning two families count in both, and *Z* is the recall block's own dollars.

| Family | Sessions | Responses | *Z* | Saving before | Saving after | Difference | *X* before → after | Charge before → after |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| anthropic | 781 | 52,554 | −$198.75 | $1,245.88 | $1,153.32 | **−$92.56** | $1,543.28 → $1,490.30 | $286.52 → $326.10 |
| google (direct) | 10 | 1,068 | −$5.61 | $60.69 | $44.30 | **−$16.39** | $72.43 → $63.32 | $6.14 → $13.42 |
| openrouter:~google | 104 | 2,978 | −$2.16 | $27.75 | $24.95 | −$2.80 | $45.41 → $43.52 | $15.50 → $16.41 |

Anthropic carries 83% of the move and direct Google 15%. Direct Google is also where the rewrite charge more than doubles, from $6.14 to $13.42, while its stub credit falls from $72.43 to $63.32. That is the Gemini defect in the accounting: a withheld token the provider really read belongs at the read rate, one twentieth of input.

The ten direct-Google sessions in this replay are a different cut from the five completed `~/Projects/` sessions in the $84.81 spend audit. The replay's $44.30 saving is not a corrected bill or saving figure for that audit snapshot.

### What drove the rewrite change

Every rewrite charge is attributed to the first cause that holds: restore, moved block, surviving read, then the response gap. Credits are excluded.

| Cause | Before | After | Difference |
|---|---:|---:|---:|
| Gap past five minutes, model declares a longer tier | 0 charges, $0.00 | **118 charges, $131.46** | **+$131.46** |
| Gap past five minutes, no longer tier declared | 78 charges, $92.18 | 0 charges, $0.00 | **−$92.18** |
| Recall block moved by a new user message | 6 charges, $1.25 | 12 charges, $1.53 | +$0.29 |
| First request after a restore | 0 charges, $0.00 | 0 charges, $0.00 | $0.00 |
| Shaping boundary inside five minutes | 15 charges, $20.14 | 53 charges, $28.33 | +$8.19 |
| A surviving read above σ | 949 charges, $195.86 | 949 charges, $195.86 | $0.00 |
| *Memo: the guard's own row — a recall-only boundary that read nothing* | *7 charges, $10.03* | *0 charges, $0.00* | *−$10.03* |
| **Total** | **1,048 charges, $309.42** | **1,132 charges, $357.18** | **+$47.77** |

The first two rows are the whole argument for the survival window. The old rule was silent on 118 boundaries after pi's short tier ran out; the corrected rule charges $131.46 for them. It also removes $92.18 across 78 boundaries where the old trigger gap sat inside five minutes but the actual response gap was hours.

The moved-block row is measured now: 12 charges totaling $1.53 where a new user message carried the same block forward and the request did not read it from cache.

The restore row is a lower bound, not evidence that restores are free. Mid-file resumes are invisible on disk, so the restore charges this fix can recover do not appear in this replay at all.

The guard's memo row is a subset of the no-longer-tier gap row, not another charge to add. Of **2,870 responses that read no cached token**, the guard's condition held on **529**. It silenced **7 charges worth $10.03**, all window charges that had survived only because the trigger gap sat inside five minutes. That is 3% of the rewrite charge and 0.7% of the saving this change gives back. Another **27 of the 529** stayed charged because a warmer rescue or surviving read kept the counterfactual alive independently of the guard.

Zero-read responses still carried **74 charges worth $57.19** after the guard. **44 of them, worth $22.91, sat on stub boundaries**, where the read of nothing was the stub's own doing. The other 30, worth $34.28, were kept by a surviving read or restore rather than a boundary. Stub boundaries are the larger half of the zero-read charge and are left alone, by design.

### The ten sessions that moved most

| Session (family) | Responses | Saving before → after | Difference | Main cause (charge Δ) |
|---|---:|---:|---:|---|
| `2026-12-05T22-37-13-793Z…` (openrouter:~google) | 728 | $74.62 → $47.40 | **−$27.22** | Gap past 5 min on a long tier, +$10.96 |
| `fe437b8e…/session.jsonl` (anthropic) | 917 | $33.00 → $16.59 | **−$16.41** | Gap past 5 min on a long tier, +$7.31 |
| `2d52a585…/session.jsonl` (anthropic) | 957 | $12.58 → −$1.96 | **−$14.55** | Gap past 5 min on a long tier, +$7.05 |
| `4640a828…/session.jsonl` (anthropic) | 1,104 | $78.06 → $63.72 | **−$14.34** | Gap past 5 min on a long tier, +$8.08 |
| `2026-12-07T18-31-43-256Z…` (google) | 473 | $33.41 → $20.81 | **−$12.59** | Shaping inside five minutes, +$5.68 |
| `2b14c7f8…/session.jsonl` (anthropic) | 647 | $15.33 → $4.56 | **−$10.77** | Gap past 5 min on a long tier, +$6.36 |
| `cf79b0f7…/session.jsonl` (anthropic) | 726 | $51.01 → $42.82 | −$8.19 | Gap past 5 min on a long tier, +$3.82 |
| `2026-11-30T02-14-23-198Z…` (anthropic) | 661 | $31.08 → $25.91 | −$5.17 | Gap past 5 min on a long tier, +$2.45 |
| `2026-12-01T23-58-29-185Z…` (anthropic) | 1,011 | $62.46 → $64.89 | **+$2.44** | Charge lost to the response-gap rule, −$8.57 |
| `2026-12-07T18-26-46-760Z…` (google) | 303 | $15.93 → $13.67 | −$2.27 | Shaping inside five minutes, +$0.96 |

Eight of the ten moved for the survival window's own reason. The two that rose did so because the response gap outran the window where the trigger gap had not. That is the correction removing charges as well as adding them.

### Three sessions flip from saving to cost

No session flips from a cost to a saving. These three go the other way:

| Session | Before | After | Family |
|---|---:|---:|---|
| `2d52a585…/session.jsonl` | $12.58 | −$1.96 | anthropic |
| `2026-12-05T01-15-48-794Z…` | $0.21 | −$0.09 | openrouter:~google |
| `2026-12-02T20-40-06-967Z…` | $0.01 | −$0.12 | anthropic |

A negative saving is the figure working. It means recall and rewrites cost more than the stubs saved under the same accounting, not that the total was clamped to a more comfortable answer.

## How the replay was verified

The replay used a fake host context over a branch that grew as it walked each file. It drove taiknr's real session-reader, pricing, cache-warming and size-estimator adapters, and the real response, settlement and restore use cases. The catalogue came from pi 1.8.0, and cache warming used my actual `idle` setting. The after build's in-memory record store received the same predecessor entries settlement writes in live code.

For the guard, the after build's `shaping` receives `committedSince` and its `liveness` receives both `committedSince` and `userMessageBetween`. The harness passes both builds' input shapes and pairs every zero-read position across the builds, so a charge present in one and absent in the other is the guard's effect rather than an unmatched response.

The before build completed with `rows=2433 considered=2433 failed=0 in 28.0s`; the after build completed with `rows=2433 considered=2433 failed=0 in 28.4s`.

### Reconstructing recall

The round records do not store each request's recalled list directly. They store cumulative recalled-turn counts, so the replay reconstructed the lists from those deltas.

Of **2,553 on-path rounds**, **737 recalled at least one id**, covering **9,202 ids over 8,164 requests**; **1,816 recalled nothing**. Five rounds broke the usual "same count for every id" rule. The replay kept each id for that round's first per-id delta of requests instead of forcing one shared count. Sorting the reconstructed lists kept two equal sets equal for the moved-block comparison.

The replay puts a round's recall block on its first requests. Sessions written since this change record which items each round's last request carried, so that placement can be checked: it held in 67 of 69 rounds. In the other 2, the cooking session above among them, the block arrived later in the round. Placing the block from those records instead moves both builds' totals by $0.29 and the difference not at all. On the cooking session it reproduces the live $0.1328 charge to the cent on the branch before the guard, and $0 with it.

**983 files have on-path round records and 1,450 do not.** Those 1,450 files, plus the **73,409 responses** in trailing unsettled rounds, carry no reconstructed block and are priced as the first pass priced them.

### Checks against the replay itself

| Check | Result |
|---|---|
| Per-response deltas summed back to each file's folded totals | 0 mismatches |
| Rewrite credit and charge recomputed from the same warming answers | Reproduced the observed change on 127,619 of 127,626 responses |
| Remaining rewrite-split differences | 7 responses where a warmer decision's `warmCost` is absent, 4 in the after build |
| Responses on models the catalogue does not price | 84, all `omlx`, priced as the use case prices them |
| Responses carrying an invalid stop reason | 101, priced as the use case prices them |
| Zero-read positions paired across the two builds | 0 unmatched |
| Replay tally compared with every round record | 78 of 2,553 settlements differ, all downstream of a leaf move; the tally feeds no money term |

## Why I trust the difference more than the levels

The replay is a comparison between two builds, not a reconstruction of what live taiknr booked. That distinction matters.

On the **983 files carrying 2,580 round records**, the records and the before replay give different levels:

| Basis | Stub credit *X* | Rewrite *Y* | Recall *Z* |
|---|---:|---:|---:|
| Recorded round entries | $897.48 | −$92.62 | −$224.14 |
| Before replay on the same files | $1,024.62 (1.14× the records) | −$171.63 | −$206.89 (0.92× the records) |

The replay overstates the rewrite level. The comparison between the two builds is still valid, and the largest branch of that level, 949 surviving-read charges totaling $195.86, is identical in both builds and cancels out of the difference. The absolute levels are not a rebuilt ledger; the before-and-after difference is the useful result.

There is also duplication in the corpus. **2,353 of the 2,433 files are subagent sessions**, and some carry a copied path, so the same responses can be priced in more than one file. That inflates the corpus totals against any sum of records and applies equally to both builds. The records themselves were written by the builds of the day, not by either build compared here.

## What the replay still cannot see

- Recall-block placement was not persisted in these files. The replay uses `blockState: null`, which the pricing rule takes as cached.
- The request's token estimate is absent. Nothing is staged or measured, items keep pi's estimate, and the measurement gate never fires.
- A response carrying no usage is applied to nothing, as in live code, so a round's recall can land on a request whose response counted for nothing.
- Mid-file resumes are invisible on disk. The zero-dollar restore row cannot show what those resumes would charge.
- The original two-day window was never replayed on its own. Nothing here supplies a corrected $182.06.

## What I can say now

I cannot replace "$182.06 saved" with another honest single dollar figure. I can say that the old receipts missed real costs, the direct-Gemini audit caught the miss, and the corrected rule lowers reported saving on the full replay corpus while leaving most sessions unchanged.

I can also say what was not taiknr's fault. Idle gaps and subagent calls caused most of the Gemini miss penalty. Taiknr's share of that penalty was $12.20, and its own books admitted only $5.99 of it. That is the defect the corrected rule is meant to expose, on Gemini and everywhere else.
