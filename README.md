# taiknr

`taiknr` is a Pi coding-agent extension: it keeps large tool outputs out of the active prompt by replacing them with deterministic one-line stubs, and recalls a raw output at the tail of the user's message when a turn needs it back. Stubbing, recall, the opt-in conversation summary, the figures and `/taiknr session` work end to end. The status readout, `/taiknr on` and `/taiknr off` are still being built.

The config file is `pi-taiknr.json`, and the npm package is `pi-taiknr`.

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
- Eighteen figures are kept current from the session start and pushed to a footer through pi-jefferson, and `jeffersonInstruments` stops the sending without touching anything else. Every figure is derived from pi's own numbers.
- `/taiknr session` reports this session's figures on demand: pi's total, taiknr's own spend, the true total and the taiknr-less total, the tokens held back, the context use, and the sizes measured against the sizes still estimated.

Not built yet: the status readout and the `/taiknr on` and `/taiknr off` commands. The [figures](#figures) cover part of what those were meant to show: `$taiknr.recallRunning` says whether a classifier scoring is running, `$taiknr.spendDollars` is what the classifier and, when it is on, the summarizer have cost, and [`/taiknr session`](#taiknr-session) has the whole report.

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
- **The summarizer provider** (`conversationSummaryProvider`), only when you have enabled the summary, gets the conversation text: your messages and the assistant's, plus one line for each tool call naming the tool and its arguments. It does not get tool results. See [Conversation summary](#conversation-summary).
- **The main model's provider** gets the full raw text of every output recall picks, inside the request that carries the block.

A stub does not keep an output off the network. It keeps the output out of the conversation; recall puts the body back in front of a provider on the one request that needs it.

The excerpt is not optional. It was measured as part of the set that ships, so an upgrade sends the first 600 characters of each archived output to the classifier provider from the first scored message onward. Turning recall off is the only way to stop that. `docs/adr/0010-widen-the-disclosure-split-for-excerpts-and-the-summary.md` records the decision.

### What recall costs, and where you can see it

A call carrying stubs alone costs about $0.0002 at today's archive size, which is around thirty archived outputs, and less when the archive is smaller (about $0.00004 at five). A call now also carries each item's excerpt, which measured about 1.8 to 1.9 times the bytes of the stub-only payload, and it carries the summary when you turn that on; expect a call's price to be higher than that figure. The cost grows with the archive, because each call carries one stub and one excerpt per candidate.

A new user message is one scoring, however many calls it takes. A large archive on a long message can take dozens of calls, so the spend per message is not the price of one call.

pi's footer and `/session` do not show that spend. pi totals the usage it records against a message or a tool result, and a classifier call an extension makes records nothing there, so the cost is real and invisible to pi.

taiknr's own figures do show it. `$taiknr.spendDollars` is every classifier call and, when the summary is on, every summarizer call taiknr has paid for, and `$taiknr.trueTotalDollars` adds that spend to pi's total. What the stubs saved is `$taiknr.savingDollars`: the stub saving, less the rewrites taiknr caused, less what recall's block cost. The [figures](#figures) section has the details.

### A message too long to split

The 30 KB budget is taiknr's own choice about accuracy, not a limit the classifier imposes. When a message is long enough that even one archived output cannot sit beside it under the budget — a subagent brief of around 30 KB, for instance — the scoring goes out as a single request carrying every candidate, in the same shape, under the same deadline. Nothing is skipped and nothing is trimmed. Fourteen of the 151 measured requests took that path. It is the one case where a single request can be very large; the largest measured 607 KB, and every one of the fourteen was answered. What such a request recalls was never scored, so no figure here describes it.

### How far recall may grow, and one consequence

Recall keeps the request it builds under pi's compaction threshold, measured with pi's own estimate. That is a bound on one request, not on pi's next check: pi's check counts the provider usage of the request it last sent, the recall block included, plus whatever the step after it added. So a recall that fills most of its room can make pi compact a session at that check, where it would not have compacted otherwise. After such a compaction the block may no longer fit, and the rest of that turn runs without it, silently; the next user message is scored again.

No taiknr setting removes this while recall is on. Raising `decisionThreshold` can only shrink the block. Raising `reserveTokens` lowers pi's threshold and recall's budget by the same amount, so it moves the case rather than avoiding it, and pi's own compactions start earlier. Turning pi's global compaction off (its own `compaction.enabled` setting) does remove the case, and it also turns off pi's overflow recovery, so taiknr does not recommend it. `docs/adr/0007-recall-on-the-whole-request-inside-its-own-bound.md` has the measurements.

### When the classifier cannot answer

Recall fails open: the request goes out without a block, and stubbing carries on. A missing model, an error answer or a scoring that runs past `classifierTimeoutMs` shows one warning in the session, naming the provider, the model and the field to fix, and later failures in that session are silent. A classifier that hangs adds up to the timeout to each new user message after that. Cancelling the run reports nothing. Print and JSON modes keep working and print nothing, because the warning has no surface there.

Splitting a request into calls multiplies that exposure, because every call is attempted once and none is retried. At a one-percent failure rate per call, a request that needs 75 calls fails about half the time, and a request that needs one call almost never does. No call failed across the 10,062 attempts measured, so the risk is arithmetic rather than observed. `minCharsToArchive` is the setting that changes how many candidates a request asks about, and so how many calls it needs: raise it and fewer outputs are archived, at the cost of keeping more of them whole in context. `decisionThreshold` does not change the call count, because the threshold is applied to the answers after every call has returned.

## Conversation summary

Off by default. A summary can make recall choose better, and it costs money on every response and sends your conversation to a second provider. Turning it on is a choice about both.

What it changes, at the shipped defaults, measured with a summary written after each response:

| | Recalled per request | Irrelevant | Related | Precision | Per top-level message | Top-level precision |
|---|---:|---:|---:|---:|---:|---:|
| No summary (default) | 9.36 | 2.39 | 6.97 | 0.74 | 1.91 | 0.86 |
| Summary on | 9.61 | 1.94 | 7.67 | 0.80 | 3.19 | 0.94 |
| Summary on, thinking off | 8.17 | 2.70 | 5.48 | 0.67 | 1.33 | 0.79 |

Read those rows as single measurements, not as tight bounds. How well the summary ranks top-level results is the steadiest gain: on two runs, a related top-level item outranked an unrelated one about 0.85 and 0.88 of the time, against about 0.70 without a summary. The extra top-level volume rests on one labelled item in the measured set; without it, the summary brings back fewer top-level related items than no summary does at 0.50 and at 0.55, and its precision on all requests stays within 0.02 of no summary's.

Two things to know before you turn it on:

- **It costs $0.0017 a response and about three seconds of a background call**, at the default thinking level, and you pay that on every settled run whether or not the next message uses the summary.
- **You never wait for it.** It is written after the response has reached you, so a slow summarizer delays nothing, and a new user message cancels one still in flight. A summary is used only by a request whose newest assistant message is the one it was written for; a summary that is late, or one written for another branch, falls back to scoring without one. It is kept in the session file, so a resume or a `/tree` jump picks up the last one that still matches.

To turn it on, set the flag and the pair. The example names the provider and model the measurements were made with:

```json
{
  "conversationSummaryEnabled": true,
  "conversationSummaryProvider": "openrouter",
  "conversationSummaryModel": "deepseek/deepseek-v4.1-flash-1017",
  "conversationSummaryThinkingLevel": "high"
}
```

The provider must be one pi can already call: log in to it, or put its key in the environment, before turning this on. taiknr uses pi's credentials and stores none of its own.

`conversationSummaryThinkingLevel` takes `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`, and defaults to `high`. Two caveats:

- `off` was measured as worse than no summary at all, so turning thinking off is not a cheap version of the feature; it is a way to spend the same money for a worse recall.
- A level your model does not offer runs at whatever level pi picks for that model, which can be higher than the one you set. On the example pair, `medium` runs as `high`, because that model offers no medium level.

If the summarizer cannot be used — the model does not resolve, the provider has no credentials, or the call returns an error — taiknr shows one warning for the session, naming the settings to fix. That warning is separate from recall's, so a later classifier failure still warns. A summary in the wrong format is dropped without a warning.

## Figures

taiknr keeps nineteen figures current and renders none of them. Each one is a variable named `$taiknr.<name>`, so it goes in any pi-jefferson instrument's format: `"format": "$taiknr.tokensHeldBack tok held back"`, or `$bar(taiknr.contextPercent)` to draw one as a bar. taiknr declares no instrument of its own, so which instrument carries a figure, where the row sits, its label and its colour are your configuration in `~/.pi/agent/pi-jefferson.json`.

This needs pi-jefferson 0.17.0 or later, the first release carrying shared variables and custom instruments, and pi 1.5.2 or later. That release was unreleased when this was written, so the development dependency in this repository is pinned to commit `8b8903f`, whose package reports itself as 0.1.1, until it lands. With pi-jefferson absent the posts reach no listener: no row appears, nothing throws, and nothing else changes. With one older than that release, the registration is refused with one warning, and the footer shows nothing from taiknr.

Publishing is on by default. `jeffersonInstruments` stops the sending and leaves stubbing, settlement, hydration, recall and the records exactly as they are.

The four instruments an earlier version registered are gone, and the names below replace them:

| Retired instrument | What to use instead |
|---|---|
| `taiknr.context` | `$taiknr.contextTokens` and `$taiknr.contextPercent`, with Jefferson's own `$contextWindow` for the window. `contextInTurn`, `historyBefore`, `totalContext` and the uncalibrated `~` flag have no successor. |
| `taiknr.archive` | `$taiknr.sizesMeasured` and `$taiknr.sizesEstimated`. The old item and archive totals (`archiveItems`, `archiveWithheld`, `archiveStubbed`) have no successor. |
| `taiknr.savings` | `$taiknr.tokensHeldBackTurn`, `$taiknr.tokensHeldBack`, `$taiknr.stubSavingDollars`, `$taiknr.rewriteDollars`, `$taiknr.recallDollars`, `$taiknr.savingDollars`, `$taiknr.spendDollars`, `$taiknr.trueTotalDollars`, `$taiknr.taiknrLessTotalDollars`, `$taiknr.unreportedCalls`, `$taiknr.unpricedCalls` and `$taiknr.stubActiveTurns`. |
| `taiknr.recall` | `$taiknr.recallRunning` and `$taiknr.recallIds`. |

Nothing in them is a ratio between two estimators any more, and there is no flag for how well calibrated a figure is: every one is derived from pi's own numbers (ADR 0014).

### What pi's context figure does mid-round

taiknr edits the conversation after every settled run, and pi stops trusting the provider's usage the moment an edit is newer than the last reply: it estimates the whole context at characters ÷ 4 instead, and keeps doing that until the next reply lands. So mid-flight, pi's own context figure jumps once taiknr has edited the conversation, and settles back when the response arrives. That is pi's rule, not a taiknr setting, and nothing in taiknr changes it.

The estimate pi falls back to is low, and how low depends on the model. On Anthropic models it landed 38–41% below the next request's real prompt, measured at 33 consecutive settlements in one session; on the one deepseek session measured it is a few percent. Three consequences matter beyond the size of the gap:

- pi's pre-run compaction check runs on the same estimate, so after a settled run and until a reply arrives, pi checks against a number that is low by that much.
- Right after a compaction, pi's figure is `null`.
- A recall block counts in a request's usage and never in the persisted history, so the two measurements part company on a recalling turn.

`$taiknr.contextTokens` is taiknr's reading for these: the last context count the model itself reported for this branch, which does not move between responses. `$taiknr.contextPercent` is that count over the model's window, and a format that names `$bar(taiknr.contextPercent)` draws it. Where the branch holds no valid response yet, the figure falls back to pi's own estimate; where a compaction sits on the branch and no valid response follows it, it reads 0 tokens and 0 percent, which is the one case with no count behind it.

`$taiknr.pendingArchive` is the drop in advance. It shows up as soon as a round's tool result comes in and reads 0 again in the same update where `$taiknr.contextTokens` drops, so a high context beside a high `$taiknr.pendingArchive` means the next reply will read smaller.

### What each figure means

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

### An example row

Copy this into `~/.pi/agent/pi-jefferson.json`. taiknr declares variables and no instrument, so each entry here is one of Jefferson's own instruments configured to show taiknr's figures; how the rows land is your choice.

```json
{
  "rows": [
    [
      { "instrument": "context" },
      { "instrument": "cost", "align": "right" }
    ],
    [
      { "instrument": "tokens" },
      { "instrument": "status", "align": "right" }
    ]
  ],
  "instruments": {
    "context": {
      "label": "🗜️",
      "format": "$taiknr.contextPercent% of window $bar(taiknr.contextPercent)"
    },
    "cost": {
      "label": "💵",
      "format": "$taiknr.trueTotalDollars true, $taiknr.savingDollars saved"
    },
    "tokens": {
      "label": "🪣",
      "format": "$taiknr.tokensHeldBackTurn this turn, $taiknr.tokensHeldBack in all"
    },
    "status": {
      "label": "recall",
      "format": "$taiknr.recallRunning $taiknr.recallIds"
    }
  }
}
```

`$bar(taiknr.contextPercent)` draws taiknr's percent as the bar, makes `context` fill the spare columns of its row, and takes the default warning and error colours at 70% and 90%. Every other rule is Jefferson's own:

- A row entry takes `instrument` and `align` and nothing else.
- Format, label and style go in the `instruments` block, keyed by the same name the row uses.
- A format may name any shared variable, taiknr's and Jefferson's alike, so `$model` and `$taiknr.spendDollars` in one format is legal.
- A misspelt variable, an option the instrument cannot take, or a format Jefferson cannot parse refuses what it can name, with one warning; pi-jefferson's configuration page lists every one of those warnings.

These settings follow pi-jefferson's documented configuration for the release carrying shared variables. They have not been run through that release's reader, because the release is not out yet; the first live check is a TUI session.

### Turning publishing off

`"jeffersonInstruments": false` stops the sending and nothing else. No variable is declared and no figure is pushed, while staging, settlement, hydration, recall and the round records carry on as they do with it on, and `/taiknr session` reports the same figures it would report with it on. `"enabled": false` still stops everything, publishing included.

The switch is read once, at session start, so turning publishing off today means editing the file and running `/reload`.

A switch turned off in a session that has already pushed values cannot clear them: Jefferson clears a field only when the session shuts down. The last figures stay on the row and go stale from then on. Nothing in taiknr reads a pushed figure back, so a frozen row is only ever stale to the person reading it.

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

## Loading it

Nothing is packaged yet: `package.json` has no `version`, `license` or `files`, so `npm pack` fails. Pi loads the extension from a local checkout named under `packages` in `~/.pi/agent/settings.json`. `ARCHITECTURE.md` §6 has that entry and the path rules around it.

## Configuration

taiknr reads two optional files, both named `pi-taiknr.json`:

| Level | Where taiknr looks |
|---|---|
| Agent | `~/.pi/agent/pi-taiknr.json` by default, or the directory `PI_CODING_AGENT_DIR` names |
| Project | `<cwd>/.pi/pi-taiknr.json`: `pi-taiknr.json` in Pi's project config directory at the session's working directory, `.pi` in a standard install |

The project file counts only in a project Pi reports as trusted. taiknr looks in the session's working directory and searches no parent.

### Fields

| Field | Takes | Default |
|---|---|---|
| `decisionThreshold` | a number from 0 to 1: an output comes back when the classifier's answer for it is at or above this | `0.55` |
| `minCharsToArchive` | an integer of 0 or more: the minimum length at which an output is stubbed, with `0` stubbing every result that carries any text | `600` |
| `defaultDecisionModel` | a non-empty string, the classifier model | `typesafe/jev-1.14` |
| `defaultDecisionModelProvider` | a non-empty string, the provider serving that model | `openrouter` |
| `classifierTimeoutMs` | an integer from 1 to 2147483647: how long one scoring may take, in milliseconds, across every call it makes | `5000` |
| `enabled` | `true` or `false` | `true` |
| `jeffersonInstruments` | `true` or `false`: whether taiknr sends its figures to pi-jefferson | `true` |
| `conversationSummaryEnabled` | `true` or `false`: whether a summary is written after each response and carried in the scoring | `false` |
| `conversationSummaryProvider` | a non-empty string, the provider that serves the summarizer model; required once the summary is on | none |
| `conversationSummaryModel` | a non-empty string, the summarizer model; required once the summary is on | none |
| `conversationSummaryThinkingLevel` | one of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` | `high` |

A file states only the fields that differ. Every other case is a config error rather than something to ignore: a key outside the table, a value of the wrong type, a number out of range, a root that is not a JSON object.

One rule spans fields: turning the summary on without both a provider and a model rejects the config. The check runs on the config as resolved, after the two files are layered, so one file may enable the summary while another supplies the pair. The report names the missing key and the file that turned the summary on, and taiknr then does nothing for that session.

`decisionThreshold` is yours to set. The [measured table](#what-the-default-does-measured) shows what 0.50, 0.55 and 0.60 do, so a change is an informed one; 0.55 is the default because it is where junk falls and useful items hold.

`minCharsToArchive` also decides how many candidates a request asks about, and so how many calls a scoring needs: raise it and fewer outputs are archived, at the cost of keeping more of them whole in context.

Set `minCharsToArchive` well below about 400 and a stub can be longer than the text it replaced, which grows the context it was meant to shrink. The stub's framing costs a few hundred characters.

`classifierTimeoutMs` bounds one scoring, across every call it makes: each call gets the time remaining, and a scoring whose calls have not all answered by then goes out without recall. `5000` is about fourteen times the slowest of the ten single calls measured before requests were split, and the slowest split request measured took 4,037 ms across 62 calls. That margin is there because the archive grows with the branch: too low a value turns a large archive into a recall outage that looks like recall not working, and a huge one makes a classifier that is down add that wait to every new user message, silently after the first warning. The range stops at 2147483647 because Node warns above it and fires the timer after 1 ms, which would make every call fail.

`jeffersonInstruments` turns the sending off and nothing else: staging, settlement, hydration, recall and the round records carry on, and only the declaration and the pushed figures go away. `enabled` still stops every one of those. The [figures](#figures) section says what each figure means and what the switch does to a figure already on screen.

The four `conversationSummary*` fields are covered under [Conversation summary](#conversation-summary), including what the summary costs and what it sends.

### Which value wins

Each field resolves on its own: the built-in default, then the agent file's value, then the project file's value. The nearest file that sets a field wins, and the files behind it still supply what it leaves out. A trusted project file holding `{"enabled": false}` turns taiknr off for that project and keeps the agent file's other values.

### When the files are read

At every session start: a new `pi` process, `/new`, `/resume`, `/fork` or `/reload`. An edit made mid-session takes effect at the next start and not before. Nothing watches the files.

### Upgrading, and rolling back

The figures change moves taiknr to pi-jefferson's shared variables, replaces the four `taiknr.*` instruments, and starts recording the metrics in the session file. Four things follow, and none of them is a setting:

- The config files need no edit: `jeffersonInstruments` keeps its name, and no field was added or removed.
- pi-jefferson must be 0.17.0 or later. An older Jefferson refuses taiknr's registration with one warning, and its footer shows nothing from taiknr.
- The figures cover the rounds recorded since the upgrade. A session recorded before it has no round records, so its totals begin there, and an archived item from before it is sized from the text it carries and counted as estimated.
- The summary's text is now kept in the session file, so a resumed session can score its first message with one.

An earlier upgrade changed three things no setting asked for: the default classifier model became `typesafe/jev-1.14`, the default threshold became `0.55`, and the classifier started receiving the first 600 characters of each archived output. A `decisionThreshold` or `defaultDecisionModel` you set yourself keeps applying.

To roll back, remove the four `conversationSummary*` fields from both config files **before** installing the version before that upgrade. The older loader rejects a key it does not know, and a rejected load turns taiknr off for the session. Nothing else needs undoing: stubs settled before the upgrade keep the argument summaries they were settled with, because a settled stub is never rewritten. Going back from the figures change needs no edit at all: the config files are identical, the older taiknr reads the session file without seeing its entries, and the figures lose the rounds recorded under it.

### Turning it off

`"enabled": false` makes taiknr do nothing for that session: no staging, no settlement, no hydration, no recall, no classifier calls, no summary and no figures sent. Anything stubbed before you turned it off stays stubbed until it is back on. A valid off is silent, because a switch you set yourself needs no announcement.

To flip it today, edit the file and run `/reload`. `/taiknr on` and `/taiknr off` arrive with the status command.

`/reload` starts the session again, so the archive is rebuilt when taiknr comes back on. A flip made without one would not rebuild it: a `/tree` jump taken while taiknr was off leaves an archive that no longer matches the branch, and the next `/tree` or `/compact` repairs it. That gap belongs to the status card.

### A broken file stops taiknr for the session

A file that cannot be read or parsed, or that fails a field's rule, is reported once at session start, and taiknr then does nothing until the file is fixed. Nothing falls back to the defaults, and nothing falls back to the other file. The report names the file, the field where one applies and the reason, then the recovery step:

```text
/Users/you/.pi/agent/pi-taiknr.json: decisionThreshold: must be <= 1; fix the file, then run /reload or start a new session
```

Two cases are not errors: a file that is not there is silent, and so is a project config directory that turned out to be a regular file. An entry that exists and cannot be read is an error, not a missing file: a dangling symlink, a directory where the file belongs, a permission denial.

A UTF-8 byte-order mark before the JSON is fine. A file holding only whitespace is not.

## Where to read more

`ARCHITECTURE.md` is the system's shape. `docs/adr/` holds the decisions behind it, one per file. `AGENTS.md` carries the commands, conventions and traps for working on the code.
