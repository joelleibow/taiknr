# How taiknr works

The reference: what runs today, how stubbing and recall behave, what goes to which provider, and how every figure is worked out. The settings that change any of it are in [Advanced configuration](configuration.md), and the two days of numbers are in the [case study](case-studies/two-days-with-taiknr.md).

## What runs today

- Both config files are read and validated at every session start, and one config is resolved for the session.
- `enabled` turns taiknr off for a whole session, or for one project.
- A broken config file is reported, and taiknr then does nothing for that session.
- A tool result whose text reaches `minCharsToArchive` is replaced with a one-line stub once the run that produced it settles.
- Every stubbed output is recorded in the session file, so a resumed session, a `/tree` jump and a `/compact` all keep what was archived before them.
- A new user message is scored against the archive once, and the outputs the classifier picks come back in full at the end of that message for that turn's requests only. That turn's later tool-loop steps reuse the answer instead of asking again.
- The question goes out in as many calls as it takes: candidates are packed into requests of at most 30 KB each, up to eight calls run at once, and one `classifierTimeoutMs` deadline covers them all.
- Opted in, a small model writes a summary of the conversation after each response, and the next message's scoring carries it.
- Recall leaves out an output another extension has edited or that the active branch no longer carries, and it writes nothing to the session file.
- Nineteen figures are kept current from the session start and pushed to a footer through pi-jefferson, and `jeffersonInstruments` stops the sending without touching anything else. Every figure is derived from pi's own numbers.
- `/taiknr session` reports this session's figures on demand: pi's total, taiknr's own spend, the true total and the taiknr-less total, the tokens held back, the context use, and the sizes measured against the sizes still estimated.

Not built yet: the status readout and the `/taiknr on` and `/taiknr off` commands. The [figures](#what-each-figure-means) cover part of what those were meant to show: `$taiknr.recallRunning` says whether a classifier scoring is running, `$taiknr.spendDollars` is what the classifier and, when it is on, the summarizer have cost, and [`/taiknr session`](#taiknr-session) has the whole report.

## Stubbing

A run that settles replaces each of its own tool results at or above the threshold with one line:

```text
[archived 9f3c1a2b] bash({"command":"npm test"}) status=ok (4204 chars, 118 lines) preview: RUN v5.1.0 | Test Files 16 passed (16) | Tests 220 passed (220)
```

The stub names the output and previews it: the tool, its arguments cut to 120 characters, its status, the size of the raw text, and its first three lines cut to 180 characters. A long argument list keeps its start and its end, so a path's file name still shows: the first 40 characters, an ellipsis, then the last 79. That line is all the model sees in place of the output from then on.

A turn that fails or is interrupted stages its outputs too. They wait for the next run that settles, which stubs them then. What waits lives in the running extension only, so `/reload`, a new session or a session replacement loses anything still waiting, and the output stays raw.

### What a stub does not do

A stub hides an output from the model and nothing else. It is not redaction and it is not deletion: the raw text stays in the session's JSONL file, in the terminal UI and in exports, and a second copy of it goes into a `taiknr-side-store` entry that the model never sees. Navigating to a branch from before the stub puts the raw output back in front of the model, so the original is never lost and never hidden from you.

### What stubbing costs

Every stubbed output sits on disk twice, once as the tool result and once in its side-store record, so a session file roughly doubles the bytes of what it archived. The archive is pruned at each compaction, when an item whose output fell before the previous compaction's kept boundary leaves it (ADR 0013). Between compactions it grows with the branch and has no other ceiling.

## Recall

When a new user message arrives, taiknr asks the configured classifier which archived outputs bear on it. Items are packed in archive order into requests of at most 30 KB each, at most eight calls are in flight, and one deadline covers the whole scoring. The outputs the classifier picks go back in full at the end of the newest user message, inside a `<recalled_context>` block that marks them as reference data rather than instructions. That block exists for that turn's requests only: the session file is untouched, and the stub stays where it was.

What the block costs depends on the route. On Anthropic direct — an API key or OAuth — and on an Anthropic model through OpenRouter on its `anthropic-messages` api, taiknr also places cache points in the request: one on the block just before recall's block, and, on the first request after a turn that recalled, one on the last block of the message that carried recall's block. Nothing the model reads changes; only cache markers move. So the next turn reads the recalling turn's prefix from cache instead of writing it again. The block's own price follows where it lands: billed as input on a request that has to give up pi's own cache point for it, written on the next request, read after that.

On every other route taiknr sends the request as it built it, and the cost is unchanged: the next user message's request writes the recalling turn to its cache again from its user message onward, once, at the write rate. Bedrock, the other Anthropic-format gateways, OpenRouter's `openai-completions` path and a proxy host are that case. `docs/adr/0009-place-cache-points-around-the-recall-block.md` records the decision and the measurements.

Outputs are recalled whole and in order of relevance, until the next one would take the request past pi's compaction threshold. Recall never cuts an output in half, never skips a large one for a smaller one behind it, and never removes anything from the archive.

An output is a candidate only while its tool result is still on the active branch and the newest edit to it is taiknr's own stub. So a redaction another extension persisted keeps that output out, and an output left behind on a branch you navigated away from never comes back.

### What the default does, measured

The defaults were measured on 151 labelled requests from real sessions, holding 18,535 archived outputs. An item counts as related when it actually bore on the message, as the labelling judged it; precision is the share of what came back that was related. A top-level message is the user message a turn starts from, which is where recall's block matters most.

| | Recalled per request | Irrelevant | Related | Precision | Per top-level message | Top-level precision |
|---|---:|---:|---:|---:|---:|---:|
| Before this version | 9.20 | 3.00 | 6.20 | 0.67 | 3.18 | 0.55 |
| The new default | 9.36 | 2.39 | 6.97 | 0.74 | 1.91 | 0.86 |

So a request carries about as many items as before, but more of them are related and fewer are junk, and a user's own message pulls far fewer items at a much higher precision. The share of related items recall actually brings back rose from 0.15 to 0.17. That share counts 14 requests too long to split as recalling nothing, and it is low because most archived outputs are never needed at all.

The default `decisionThreshold` is 0.55. Raising it or lowering it moves how much comes back:

| Threshold | Recalled per request | Irrelevant | Related | Precision | Per top-level message | Top-level precision |
|---|---:|---:|---:|---:|---:|---:|
| 0.50 | 12.60 | 3.33 | 9.27 | 0.74 | 2.51 | 0.86 |
| 0.55 (default) | 9.36 | 2.39 | 6.97 | 0.74 | 1.91 | 0.86 |
| 0.60 | 8.65 | 2.28 | 6.37 | 0.74 | 1.47 | 0.82 |

Lowering the threshold to 0.50 buys about three more related items per request, and a third more junk along with them. Raising it to 0.60 removes almost no junk and loses useful items, which is why 0.55 is the default: it is the point where junk falls and useful items hold.

These figures belong to this exact set of settings — the scoring text, the stub, the request's budget, the excerpt, the summary and the pinned model. Change one of them and the numbers describe a request nobody sent, so they are measured again rather than reused. `docs/adr/0011-the-recall-set-is-one-calibration.md` records that, and what a change has to re-run.

### What recall sends, and where

Three destinations, and they are not the same:

- **The classifier provider** (`defaultDecisionModelProvider`, `openrouter` by default) gets the new message's text, and, for each candidate, that output's stub and the first 600 characters of the output itself. When you have enabled the summary, it gets the summary too. It never gets more of an output than those 600 characters, and never an image.
- **The summarizer provider** (`conversationSummaryProvider`), only when you have enabled the summary, gets the conversation text: your messages and the assistant's, plus one line for each tool call naming the tool and its arguments. It does not get tool results. See [Conversation summary](configuration.md#conversation-summary).
- **The main model's provider** gets the full raw text of every output recall picks, inside the request that carries the block.

A stub does not keep an output off the network. It keeps the output out of the conversation; recall puts the body back in front of a provider on the one request that needs it.

The excerpt is not optional. It was measured as part of the set that ships, so an upgrade sends the first 600 characters of each archived output to the classifier provider from the first scored message onward. Turning recall off is the only way to stop that. `docs/adr/0010-widen-the-disclosure-split-for-excerpts-and-the-summary.md` records the decision.

### What recall costs, and where you can see it

A call carrying stubs alone costs about $0.0002 at today's archive size, which is around thirty archived outputs, and less when the archive is smaller (about $0.00004 at five). A call now also carries each item's excerpt, which measured about 1.8 to 1.9 times the bytes of the stub-only payload, and it carries the summary when you turn that on; expect a call's price to be higher than that figure. The cost grows with the archive, because each call carries one stub and one excerpt per candidate.

A new user message is one scoring, however many calls it takes. A large archive on a long message can take dozens of calls, so the spend per message is not the price of one call.

pi's footer and `/session` do not show that spend. pi totals the usage it records against a message or a tool result, and a classifier call an extension makes records nothing there, so the cost is real and invisible to pi.

taiknr's own figures do show it. `$taiknr.spendDollars` is every classifier call and, when the summary is on, every summarizer call taiknr has paid for, and `$taiknr.trueTotalDollars` adds that spend to pi's total. What the stubs saved is `$taiknr.savingDollars`: the stub saving, less the rewrites taiknr caused, less what recall's block cost. [What each figure means](#what-each-figure-means) has the details.

### A message too long to split

The 30 KB budget is taiknr's own choice about accuracy, not a limit the classifier imposes. When a message is long enough that even one archived output cannot sit beside it under the budget — a subagent brief of around 30 KB, for instance — the scoring goes out as a single request carrying every candidate, in the same shape, under the same deadline. Nothing is skipped and nothing is trimmed. Fourteen of the 151 measured requests took that path. It is the one case where a single request can be very large; the largest measured 607 KB, and every one of the fourteen was answered. What such a request recalls was never scored, so no figure here describes it.

### How far recall may grow, and one consequence

Recall keeps the request it builds under pi's compaction threshold, measured with pi's own estimate. That is a bound on one request, not on pi's next check: pi's check counts the provider usage of the request it last sent, the recall block included, plus whatever the step after it added. So a recall that fills most of its room can make pi compact a session at that check, where it would not have compacted otherwise. After such a compaction the block may no longer fit, and the rest of that turn runs without it, silently; the next user message is scored again.

No taiknr setting removes this while recall is on. Raising `decisionThreshold` can only shrink the block. Raising `reserveTokens` lowers pi's threshold and recall's budget by the same amount, so it moves the case rather than avoiding it, and pi's own compactions start earlier. Turning pi's global compaction off (its own `compaction.enabled` setting) does remove the case, and it also turns off pi's overflow recovery, so taiknr does not recommend it. `docs/adr/0007-recall-on-the-whole-request-inside-its-own-bound.md` has the measurements.

### When the classifier cannot answer

Recall fails open: the request goes out without a block, and stubbing carries on. A missing model, an error answer or a scoring that runs past `classifierTimeoutMs` shows one warning in the session, naming the provider, the model and the field to fix, and later failures in that session are silent. A classifier that hangs adds up to the timeout to each new user message after that. Cancelling the run reports nothing. Print and JSON modes keep working and print nothing, because the warning has no surface there.

Splitting a request into calls multiplies that exposure, because every call is attempted once and none is retried. At a one-percent failure rate per call, a request that needs 75 calls fails about half the time, and a request that needs one call almost never does. No call failed across the 10,062 attempts measured, so the risk is arithmetic rather than observed. `minCharsToArchive` is the setting that changes how many candidates a request asks about, and so how many calls it needs: raise it and fewer outputs are archived, at the cost of keeping more of them whole in context. `decisionThreshold` does not change the call count, because the threshold is applied to the answers after every call has returned.

## What pi's context figure does mid-round

taiknr edits the conversation after every settled run, and pi stops trusting the provider's usage the moment an edit is newer than the last reply: it estimates the whole context at characters ÷ 4 instead, and keeps doing that until the next reply lands. So mid-flight, pi's own context figure jumps once taiknr has edited the conversation, and settles back when the response arrives. That is pi's rule, not a taiknr setting, and nothing in taiknr changes it.

The estimate pi falls back to is low, and how low depends on the model. On Anthropic models it landed 38–41% below the next request's real prompt, measured at 33 consecutive settlements in one session; on the one deepseek session measured it is a few percent. Three consequences matter beyond the size of the gap:

- pi's pre-run compaction check runs on the same estimate, so after a settled run and until a reply arrives, pi checks against a number that is low by that much.
- Right after a compaction, pi's figure is `null`.
- A recall block counts in a request's usage and never in the persisted history, so the two measurements part company on a recalling turn.

`$taiknr.contextTokens` is taiknr's reading for these: the last context count the model itself reported for this branch, which does not move between responses. `$taiknr.contextPercent` is that count over the model's window, and a format that names `$bar(taiknr.contextPercent)` draws it. Where the branch holds no valid response yet, the figure falls back to pi's own estimate; where a compaction sits on the branch and no valid response follows it, it reads 0 tokens and 0 percent, which is the one case with no count behind it.

`$taiknr.pendingArchive` is the drop in advance. It shows up as soon as a round's tool result comes in and reads 0 again in the same update where `$taiknr.contextTokens` drops, so a high context beside a high `$taiknr.pendingArchive` means the next reply will read smaller.

## What each figure means

Every figure is derived from pi's own persisted numbers, and none is a tokenizer's guess: the totals are pi's own, every size is pi's own estimator or a count a provider's numbers measured, and the money is the cost pi persisted plus a counterfactual priced with pi's own cost function (ADR 0014).

- `contextTokens`: the last context count the model reported for this branch. It does not move between responses.
- `contextPercent`: that count over the model's window, as a percentage.
- `tokensHeldBackTurn`: this turn's held back, which is room in the context now.
- `tokensHeldBack`: the conversation's held back, summed over its turns. A stub carried by ten turns counts ten times, so this figure can pass the size of the window, and that is not a fault.
- `pendingArchive`: the tokens the next reply stops sending once this round's tool results are stubbed: each pending result still on the branch, plus each item committed since the last reply, at its output's size less its stub's. It appears once a round's tool results come in, holds after the round ends, and clears in the update where `contextTokens` drops.
- `recallRunning`: `deciding` while a classifier scoring runs, `idle` otherwise. A summary never moves it.
- `recallIds`: how many archived items that scoring is asking about, and 0 while none runs.
- `sizesMeasured`: how many archived items carry an output size a provider's own numbers measured.
- `sizesEstimated`: how many still carry pi's estimate.
- `stubActiveTurns`: the average number of turns a committed stub stays in use before a compaction ends it.
- `stubSavingDollars`: what the stubs saved, at the rate each request really paid.
- `rewriteDollars`: the cache writes taiknr caused, less the cache refreshes its stubs spared. It is signed.
- `recallDollars`: what recall's block cost beyond a request that carried none. It is at most 0.
- `savingDollars`: the three added: the stub saving, less rewrites caused, less recall's cost.
- `spendDollars`: taiknr's own decision and summary calls, as the providers reported them.
- `trueTotalDollars`: pi's total plus taiknr's spend.
- `taiknrLessTotalDollars`: pi's total plus the saving, which is what the session would have cost without taiknr.
- `unreportedCalls`: calls that came back with no usage, so each one carries a size and no cost.
- `unpricedCalls`: calls that came back with tokens at $0, which is a model with no listed price.

The figures overlap, so they are never added together: `tokensHeldBackTurn` and `pendingArchive` are inside the context in use, and `tokensHeldBack` is a sum over turns rather than the context in use.

Four numbers are computed and never published: pi's pre-request estimate, how far off that estimate was, the cache-liveness threshold taiknr infers for each model, and the context window's size. The first three are taiknr's own diagnostics, and the window is pi's to show.

The totals are not since-start any more. They are folded from taiknr's own entries in the session file, so a `/resume`, a `/fork` or a `/reload` continues them, and `/new` is the only thing that begins again at zero. A session that predates this version has no such entries, so its figures cover the rounds recorded since the upgrade.

Nothing is clamped, so `savingDollars` reads negative whenever recall and the rewrites cost more than the stubs saved. The terms that make it negative are recall's block billed as input or written at the write rate, the recalling turn's rewrite, the classifier calls and, with the summary on, the summarizer's calls, all set against withheld text priced at the rate the request paid. A negative reading is the figure working rather than a fault, and no session is promised a non-negative one. `decisionThreshold` is the lever: raising it recalls fewer outputs, which shrinks the block.

The dollars are a counterfactual, priced per request: the text a stub kept off a request is priced at that request's own rate, scaled to the cost pi persisted for it, and what a taiknr-less pi would have paid to refresh its cache is credited. So the figure says what that one request would have cost without taiknr, not what the whole conversation would have cost: a request whose counterfactual prompt is above pi's compaction threshold is priced like any other, where a taiknr-less conversation would have compacted there. A provider outside the catalog's rates, a cost tier the smaller request avoided, or a cache read that covered only part of the prefix bias them, in directions that are known and sizes that are not.

The saving errs in four named places, and none of them is corrected. It runs conservative because a compaction request taiknr makes cheaper is not counted, because refreshes a model switch ended are not credited, and because a round start whose prefix taiknr left unchanged can still read less than the whole previous prompt. It runs high where a metadata-only cache loss at a prompt-shaping boundary is charged to taiknr.

`$taiknr.recallRunning` reads `deciding` with `$taiknr.recallIds` beside it while a scoring runs, and `idle` with 0 once it ends. The pair is pushed as a scoring starts and as it ends, so it flashes rather than ticks: it moves for as long as the scoring runs, up to `classifierTimeoutMs`, and no elapsed time is published. A summary never moves it.

## /taiknr session

`/taiknr session` prints this session's figures, worked out at that moment, and writes nothing. It is the only subcommand so far.

```text
taiknr session
pi's total: $<piTotalDollars>
taiknr's own spend: $<spendDollars>
true total: $<trueTotalDollars>
taiknr-less total: $<taiknrLessTotalDollars>
saving: $<savingDollars> (stubs $<stubSavingDollars>, rewrites $<rewriteDollars>, recalls $<recallDollars>)
tokens held back over the conversation: <tokensHeldBack>
tokens held back this turn: <tokensHeldBackTurn>
tokens pending archive: <pendingArchive>
context: <contextTokens> tokens, <contextPercent>%
sizes measured / estimated: <sizesMeasured> / <sizesEstimated>
average turns a stub stays in use: <stubActiveTurns>
If this session were taiknr-less it would of totalled $<taiknrLessTotalDollars>. That's right, despite taiknr's decision model usage (and maybe even conversation summaries) costing $<spendDollars>, the additional costs proved valuable by saving $<savingDollars>.
Estimated total costs include estimates for <estimatedCalls> requests, <notPricedCalls> did not include the cost.
```

Dollars show four decimals with a negative's sign after the `$`, the percent and the average carry one decimal, and every count is an integer.

The lines, in order. pi's total is every entry `/session` counts, branches you have left included. taiknr's own spend is the classifier's calls and, with the summary on, the summarizer's. The true total is pi's total plus that spend. The taiknr-less total is pi's total plus the saving, which is what the session would have cost without taiknr. The saving is split into what the stubs saved, what the rewrites cost and what recall cost. Then come the two held-back figures, the tokens pending archive, the context count and its percent, how many archived items carry a measured size against how many still carry pi's estimate, and the average turns a stub stays in use.

The last two lines are Joel's sentence and its footnote. The sentence reads the same whether the saving is positive or negative, and its three figures are the taiknr-less total, taiknr's own spend, and the difference between the taiknr-less and true totals. The footnote counts the calls the total includes as estimates — calls that reported no usage, priced at today's catalog when the report runs — and the calls it leaves out, which reported tokens at $0 or whose model has no listed price.

The report's money is higher than a live figure for the same session by the estimates it fills in, because the report is the one place they are.

What it does in the cases worth knowing:

- taiknr off, or its config rejected: one line naming the file to fix.
- `/taiknr` with no argument, or any argument but `session`: one usage line.
- A run still streaming: it does not wait, and the figures include the round in progress.
- Print (`-p`) and JSON modes: nothing, because a notification is its only channel.

The lines are asserted by tests. How a terminal renders a multi-line notification is unverified, and taiknr is not released yet, so the report is there for Joel's own visibility: a working figure, not a promise.
