# How taiknr works

The reference: what runs today, how agent awareness, stubbing and recall behave, what goes to which provider, and how each figure is worked out. The settings are in [Advanced configuration](configuration.md). The numbers are in the [case study](case-studies/two-days-with-taiknr.md).

## What runs today

- Both config files are read and checked at every session start, and resolve to one config for the session.
- `enabled` turns taiknr off for a whole session, or for one project.
- `disabledModels` stops stubbing, recall and other operational work while the selected model's exact `provider/id` is listed. [Leaving one model out](configuration.md#leaving-one-model-out) has the matching and switching rules.
- A broken config file is reported, and taiknr then does nothing for that session.
- Each effectively active run preparation contributes one fixed agent-awareness section under the system prompt's `taiknr` key, even with an empty archive. Pi owns composition and delivery. [Agent awareness](#agent-awareness) has the run, replay and cost rules.
- Once an admitted run settles while taiknr is active, each of its tool results at `minCharsToArchive` characters or more becomes a one-line stub.
- Every stubbed output is recorded in the session file, so a resumed session, a `/tree` jump and a `/compact` all keep what was archived before them.
- While taiknr is active, each new user message is scored against the archive once. The outputs the classifier picks come back in full at the end of that message, for that turn's requests only. Later tool-loop steps in the turn reuse the answer instead of asking again.
- The question goes out in as many calls as it takes. Candidates are packed into requests of at most 30 KB, up to eight calls run at once, and one `classifierTimeoutMs` deadline covers them all.
- While taiknr is active and the summary is opted in, a small model writes a summary of the conversation after each admitted, unrevoked run settles, and the next message's scoring carries it when its key still matches.
- Recall skips an output another extension has edited, or one the active branch no longer carries. It writes nothing to the session file.
- With valid, enabled config and publishing on, the first display initialization declares and fills nineteen variables at a listed-model session start or after a successful eligible-start restore. A listed start publishes a read-only opening from the current branch and whole file without admitting operational work. While taiknr is active, the figures stay current and go to a footer through pi-jefferson. Inactivity freezes the last reported figures after any required deciding-indicator clear, and a successful activation refreshes the same declaration. `jeffersonInstruments` stops the sending and touches nothing else. Every figure comes from pi's own numbers.
- `/taiknr session` reports an active session's figures on demand: pi's total, taiknr's own spend, the true total and the taiknr-less total, the tokens held back, the context use, and the sizes measured against the sizes still estimated. An inactive session gets one status line instead.

Not built yet: the status readout and the `/taiknr on` and `/taiknr off` commands. The [figures](#what-each-figure-means) cover part of what those were for. `$taiknr.recallRunning` says whether a classifier scoring is running. `$taiknr.spendDollars` is what the classifier, and the summarizer when it's on, have cost. [`/taiknr session`](#taiknr-session) has the whole report.

## Agent awareness

Taiknr explains its own evidence to the agent through one fixed, session-independent system-prompt section. The authoritative wording lives in [`src/domain/agent-awareness.ts`](../src/domain/agent-awareness.ts); this page describes its delivery and accounting instead of keeping a second copy.

Every effectively active run preparation contributes that text under the `taiknr` key. An empty archive and a run whose recall later finds nothing make no difference, and a custom message that triggers a run gets the same contribution as a user message. Unresolved or rejected config, `enabled: false`, a listed model, pending activation and a failed restore all withhold it.

Presence is decided once for the prepared run. A retry, tool continuation, steer or model switch does not decide it again. If taiknr becomes active after an inactive preparation, the section waits for the next eligible preparation even when other operations resume sooner. If taiknr becomes inactive after contributing, it does not retract that prepared section, while recall and other operations follow their own revocation rules. A pending preparation can therefore omit a prior section for one run and supply it again on the next active preparation.

Pi owns composition and replay. Taiknr changes no distinct peer section and never forces a whole prompt. Pi compares each contribution with the selected branch's effective sections, including a compaction checkpoint, and records an addition, replacement or removal only when that value changes. An unchanged section after resume, reload, navigation or compaction needs no new patch, and repeated omission of an absent section records no second removal. Existing conversations gain the section at their next eligible preparation; [Upgrading, and rolling back](configuration.md#upgrading-and-rolling-back) has that path.

A contribution is not a delivery guarantee:

- Pi applies last-writer-wins to a same-key collision, so another extension writing `taiknr` later in load order replaces taiknr's value. Distinct keys survive taiknr's own write.
- An exact forced prompt that excludes the section masks it even when the branch carries it. A later force derived from the composed prompt can carry the section only while it remains visible there. Taiknr adds no second injection to defeat either decision.
- A child session that loads taiknr applies its own activation gate; a fresh child without taiknr gets no local contribution. A fork can retain parent text or move a child-only section into task text, which can then reach the classifier through the existing newest-user scoring input. No child-launcher integration adds an independent delivery promise.

### What agent awareness costs

The section is ordinary system-prompt input wherever the main model receives it. Its input or cached-read cost is already inside pi's total, even when no output is stubbed or recalled. The true total adds only the decision and summary spend to that total, and the taiknr-less total does not subtract or isolate the section's cost either. The section has no separate figure and leaves less room for recall under the existing prepared-message estimate. If a fork moves the fixed text into the classifier's task text, its cost stays inside ordinary classifier spend instead. Taiknr adds no reserve, truncation or separate size ceiling for the section.

Pi can carry an added, removed or replaced section later in the conversation or fold it into the leading system message, depending on the route. The latter can rebuild the cached head. The section's appearance, disappearance or change follows a user decision about taiknr or the prompt, so it is not a prompt-shaping boundary or a rewrite taiknr caused. `rewriteDollars` does not charge it; stub and recall transitions keep their existing accounting. [ADR 0022](adr/0022-contribute-agent-awareness-as-a-prompt-section.md) records that boundary.

Recall's prefix guarantee starts after this composition. Recall leaves system messages and every message but the latest user message unchanged relative to the same host-prepared request, with the awareness section held constant. The cache-marker edit likewise compares against the same prepared payload. Neither guarantee says independent section composition leaves every prompt prefix unchanged.

## Stubbing

An admitted run that settles while taiknr remains active replaces each of its own tool results at or above the threshold with one line:

```text
[archived 9f3c1a2b] bash({"command":"npm test"}) status=ok (4204 chars, 118 lines) preview: RUN v5.1.0 | Test Files 16 passed (16) | Tests 220 passed (220)
```

The stub names the output and previews it: the tool, its arguments cut to 120 characters, its status, the size of the raw text, and its first three lines cut to 180 characters. A long argument list keeps its start and its end, so a path's file name still shows. That's the first 40 characters, an ellipsis, then the last 79. From then on, that line is all the model sees of the output.

When its staging boundary runs while taiknr is active, an admitted turn stages its outputs even if it failed or was interrupted. They wait, and the next admitted run that settles while active stubs them. If pi compacts before settlement, a pending output before the compaction's kept boundary commits already marked; if a second compaction or a `/tree` jump places it before an earlier compaction's kept boundary, hydration drops it from the pending list without committing it. What waits lives only in the running extension. A `/reload`, a new session or a session replacement loses it, and the output stays raw.

A switch to a listed model does not clear those pending outputs or their original text. They can commit at the next admitted settlement after taiknr becomes active again. Outputs produced while taiknr is inactive are never staged, and activation does not archive them retrospectively.

### What a stub does not do

A stub hides an output from the model, and nothing else. It isn't redaction, and it isn't deletion. The raw text stays in pi's tool-result entry in the session's JSONL file, in the terminal UI and in exports. Settlement records a `taiknr-archive-batch` entry the model never sees, holding the entry id, stub and metrics without duplicating the text (older sessions keep their legacy `taiknr-side-store` entries and still load). Navigate to a branch from before the stub and the model sees the raw output again. The original is never lost, and never hidden from you.

### What stubbing costs

Each new stubbed output writes its raw text once, in pi's tool-result entry, and its `taiknr-archive-batch` record adds only the item's stub and metrics metadata (ADR 0015). Outputs archived by older builds' `taiknr-side-store` entries still sit on disk twice, and those entries are never rewritten, so historical files keep those bytes while new settlements do not. Each compaction prunes the archive: an item leaves once its output falls before the previous compaction's kept boundary (ADR 0013). Between compactions the archive grows with the branch, with no other ceiling.

## Recall

While taiknr is active, a new user message asks the configured classifier which archived outputs bear on it. Items go out in archive order, packed into requests of at most 30 KB. At most eight calls are in flight, and one deadline covers the whole scoring. The outputs the classifier picks go back in full at the end of the newest user message. They sit inside a `<recalled_context>` block, which marks them as reference data rather than instructions. The block exists for that turn's requests only. The session file is untouched, and the stub stays where it was.

Switching to a listed model revokes unfinished recall work immediately. Taiknr cancels in-flight scoring without cancelling Pi's response, discards late answers and cache hits, and invalidates request and cache-point placement state. A request still waiting for that scoring goes out without its recall block. Messages already returned to Pi are not retracted, but no later payload edit, placement commit or response-fact update crosses the inactive gap. A cancelled attempt leaves no recall decision to reuse after reactivation.

What the block costs depends on the route. Two routes get extra cache points: Anthropic direct (an API key or OAuth), and an Anthropic model through OpenRouter on its `anthropic-messages` api. On those, taiknr puts one cache point on the block just before recall's block. On the first request after a turn that recalled, it puts another on the last block of the message that carried recall's block. Relative to the same prepared payload, no message text or position changes; only cache markers move, with any awareness section held constant. So the next turn can read the recalling turn's prefix from cache instead of writing it again, as long as that cache is still alive and the prefix has not changed in the meantime. The block's own price follows where it lands. It's billed as input on a request that gives up pi's own cache point for it, written on the next request, and read after that.

On every other route, taiknr makes no cache-marker edit, so the prepared payload goes out as it arrived. The next user message's request writes the recalling turn to its cache again, from its user message onward, once, at the write rate. That covers Bedrock, the other Anthropic-format gateways, OpenRouter's `openai-completions` path and a proxy host. `docs/adr/0009-place-cache-points-around-the-recall-block.md` records the decision and the measurements.

Outputs are recalled whole and in order of relevance, until the next one would take the request past pi's compaction threshold. Recall never cuts an output in half, never skips a large one for a smaller one behind it, and never removes anything from the archive.

An output is a candidate only while its tool result is on the active branch and its newest edit is taiknr's own stub. So a redaction another extension persisted keeps that output out. An output left on a branch you navigated away from never comes back.

### What the default does, measured

The defaults were measured on 151 labelled requests from real sessions, holding 18,535 archived outputs. An item counts as related when the labelling judged that it bore on the message. Precision is the share of what came back that was related. A top-level message is the user message a turn starts from, which is where recall's block matters most.

| | Recalled per request | Irrelevant | Related | Precision | Per top-level message | Top-level precision |
|---|---:|---:|---:|---:|---:|---:|
| Before this version | 9.20 | 3.00 | 6.20 | 0.67 | 3.18 | 0.55 |
| The new default | 9.36 | 2.39 | 6.97 | 0.74 | 1.91 | 0.86 |

So a request carries about as many items as before, but more of them are related and fewer are junk. A user's own message pulls far fewer items, at a much higher precision. The share of related items recall brings back rose from 0.15 to 0.17. It's low because most archived outputs are never needed at all. It also counts 14 requests too long to split as recalling nothing.

The default `decisionThreshold` is 0.55. Raising it or lowering it moves how much comes back:

| Threshold | Recalled per request | Irrelevant | Related | Precision | Per top-level message | Top-level precision |
|---|---:|---:|---:|---:|---:|---:|
| 0.50 | 12.60 | 3.33 | 9.27 | 0.74 | 2.51 | 0.86 |
| 0.55 (default) | 9.36 | 2.39 | 6.97 | 0.74 | 1.91 | 0.86 |
| 0.60 | 8.65 | 2.28 | 6.37 | 0.74 | 1.47 | 0.82 |

Lowering the threshold to 0.50 buys about three more related items per request, and a third more junk with them. Raising it to 0.60 removes almost no junk and loses useful items. So 0.55 is the default: it's where junk falls and useful items hold.

These figures belong to this exact set of settings: the scoring text, the stub, the request's budget, the excerpt, the summary and the pinned model. Change any one and the numbers describe a request nobody sent. So they're measured again, not reused. `docs/adr/0011-the-recall-set-is-one-calibration.md` records that, and what a change has to re-run.

### What recall sends, and where

Three destinations, and they are not the same:

- **The classifier provider** (`defaultDecisionModelProvider`, `openrouter` by default) gets the new message's text. For each candidate, it gets that output's stub and the first 600 characters of the output. With the summary enabled, it gets the summary too. It never gets more of an output than those 600 characters, and never an image.
- **The summarizer provider** (`conversationSummaryProvider`) gets something only when you've enabled the summary and taiknr is active. Then it gets the conversation text: your messages and the assistant's, plus one line per tool call naming the tool and its arguments. It doesn't get tool results. See [Conversation summary](configuration.md#conversation-summary).
- **The main model's provider** gets the full raw text of every output recall picks, inside the request that carries the block.

A stub doesn't keep an output off the network. It keeps the output out of the conversation, and recall puts the body back in front of a provider on the one request that needs it.

The excerpt isn't optional. It was measured as part of the set that ships. So from the first scored message after an upgrade, the classifier provider gets the first 600 characters of each archived output. Turning recall off is the only way to stop that. `docs/adr/0010-widen-the-disclosure-split-for-excerpts-and-the-summary.md` records the decision.

### What recall costs, and where you can see it

A call carrying stubs alone costs about $0.0002 at today's archive size of around thirty outputs, and less with a smaller archive (about $0.00004 at five). A call also carries each item's excerpt, which measured about 1.8 to 1.9 times the bytes of the stubs alone, and the summary when that's on. So expect a call to cost more than that figure. The cost grows with the archive, because each call carries one stub and one excerpt per candidate.

A new user message is one scoring, however many calls it takes. A large archive on a long message can take dozens of calls, so the spend per message is not the price of one call.

pi's footer and `/session` don't show that spend. pi totals the usage it records against a message or a tool result, and an extension's classifier call records nothing there. The cost is real, and pi can't see it.

taiknr's own figures do show it. `$taiknr.spendDollars` is every classifier call taiknr has paid for, plus every summarizer call when the summary is on. `$taiknr.trueTotalDollars` adds that spend to pi's total. `$taiknr.savingDollars` is what the stubs saved, less the rewrites taiknr caused, less what recall's block cost. [What each figure means](#what-each-figure-means) has the details.

### A message too long to split

The 30 KB budget is taiknr's own choice about accuracy, not a limit the classifier imposes. Sometimes a message is so long that not even one archived output fits beside it under the budget. A subagent brief of around 30 KB is one example. Then the scoring goes out as one request carrying every candidate, in the same shape, under the same deadline. Nothing is skipped or trimmed. Fourteen of the 151 measured requests took that path. It's the one case where a single request can be very large. The largest measured 607 KB, and all fourteen were answered. What such a request recalls was never scored, so no figure here describes it.

### How far recall may grow, and one consequence

Recall keeps the request it builds under pi's compaction threshold, by pi's own estimate. That bounds one request, not pi's next check. pi's check counts the provider usage of the request it last sent, recall block included, plus whatever the next step added. So a recall that fills most of its room can make pi compact a session it otherwise wouldn't have. After that compaction the block may no longer fit. The rest of the turn then runs without it, silently, and the next user message is scored again.

No taiknr setting removes this while recall is on. Raising `decisionThreshold` can only shrink the block. Raising `reserveTokens` lowers pi's threshold and recall's budget by the same amount. That moves the case instead of avoiding it, and pi's own compactions start earlier. Turning off pi's global compaction (its `compaction.enabled` setting) does remove the case. It also turns off pi's overflow recovery, so taiknr doesn't recommend it. `docs/adr/0007-recall-on-the-whole-request-inside-its-own-bound.md` has the measurements.

### When the classifier cannot answer

While taiknr remains active, recall fails open: the request goes out without a block, and stubbing carries on. A missing model, an error answer or a scoring that runs past `classifierTimeoutMs` shows one warning, naming the provider, the model and the field to fix. Later failures in that session are silent. A classifier that hangs adds up to the timeout to each new user message after that. Cancelling the run reports nothing. Print and JSON modes keep working and print nothing, because the warning has nowhere to show there.

Splitting a request into calls multiplies that exposure, because each call is tried once and never retried. At a one-percent failure rate per call, a request that needs 75 calls fails about half the time. A request that needs one call almost never does. No call failed across the 10,062 attempts measured, so the risk is arithmetic, not observed. `minCharsToArchive` is the setting that changes how many candidates a request asks about, and so how many calls it needs. Raise it and fewer outputs are archived, but more of them stay whole in context. `decisionThreshold` doesn't change the call count, because the threshold is applied to the answers after every call has returned.

## What pi's context figure does mid-round

taiknr edits the conversation after every admitted, unrevoked settled run. The moment an edit is newer than the last reply, pi stops trusting the provider's usage. It estimates the whole context at characters ÷ 4 instead, until the next reply lands. So mid-flight, pi's context figure jumps once taiknr has edited the conversation, and settles back when the response arrives. That's pi's rule, not a taiknr setting, and nothing in taiknr changes it.

The estimate pi falls back to is low, and how low depends on the model. On Anthropic models it landed 38–41% below the next request's real prompt, across 33 consecutive settlements in one session. On the one deepseek session measured, it's off by a few percent. Three consequences matter beyond the size of the gap:

- pi's pre-run compaction check uses the same estimate. So between a settled run and the next reply, pi checks against a number that's low by that much.
- Right after a compaction, pi's figure is `null`.
- A recall block counts in a request's usage and never in the persisted history, so the two measurements part company on a recalling turn.

`$taiknr.contextTokens` is taiknr's reading for these: the last valid context count the model reported after the latest compaction on this branch, or anywhere on the branch when no compaction sits on it. It doesn't move between responses. `$taiknr.contextPercent` is that count over the model's window, and a format that names `$bar(taiknr.contextPercent)` draws it (0 percent when the window is unknown or unusable, keeping any non-null count). Right after a compaction with no valid response since, the count resets immediately to pi's own post-compaction estimate built at that compaction entry, and holds steady across follow-up prompts, tool results, and aborted, errored, or zero-usage replies until the first valid post-compaction response lands. That post-compaction estimate sums only the compaction summary and the kept messages (excluding the system prompt and tool definitions), so the first reply after compaction can move higher or lower than the estimate. Before the branch holds either a compaction or a valid response, the figure is pi's own estimate of the context as it stands instead, so it moves as entries land, stubs included; it reads 0 tokens and 0 percent only when pi reports no context usage at all (no model, or no usable window).

`$taiknr.pendingArchive` is the drop, in advance. It sums output size less stub size over unmarked pending outputs on the branch and carried committed items whose latest stub edit does not yet sit before the context count's anchor. It shows up as soon as a round's tool result comes in and stays put across aborted, errored, or zero-usage replies that leave the context count unmoved. Each output leaves in the update where `$taiknr.contextTokens` takes that output's drop. When pi compacts, the reset takes the drop for the pending outputs the compaction summarized and for the committed outputs stubbed before it, so those leave at once. The pending outputs it kept, and anything committed after it, still sit whole in the post-compaction estimate, so they stay until a valid reply lands after their stubs are written. So a high context beside a high `$taiknr.pendingArchive` means the next reply will read smaller.

## What each figure means

Every figure comes from pi's own persisted numbers, and none is a tokenizer's guess. The totals are pi's own. Every size is pi's own estimator or a count a provider's numbers measured. The money is the cost pi persisted, plus a counterfactual priced with pi's own cost function (ADR 0014, ADR 0016).

At a valid, enabled listed-model start with publishing on, taiknr composes this same set once. Current-path figures use the branch at that start, and cumulative figures use the whole file, so saved rounds, summaries and archive items still count. Zero means the ordinary calculation yielded zero, not that taiknr substituted a blank opening. The read-only derivation installs no operational archive or conversation state, restores no summary into live state, admits no work and appends no record. Its result is discarded after publication. The first successful activation independently restores the then-current branch and folds saved totals once, then refreshes the same declaration. [Showing the figures](configuration.md#showing-the-figures) has the inactive freeze and publication-failure recovery.

- `contextTokens`: the last valid context count the model reported after the latest compaction on this branch, or anywhere on the branch when none sits on it. After a compaction with no valid reply since, it resets to pi's post-compaction estimate at that compaction entry (kept messages and summary only, excluding the system prompt and tool definitions) and holds steady until a valid reply lands; before any compaction or valid reply, it is pi's own estimate of the context as it stands (0 when pi reports no context usage).
- `contextPercent`: that count over the model's window as a percentage, or 0 when the window is unknown or unusable.
- `tokensHeldBackTurn`: this turn's held back, which is room in the context now.
- `tokensHeldBack`: the conversation's held back, summed over its turns. A stub carried by ten turns counts ten times, so this figure can pass the size of the window, and that is not a fault.
- `pendingArchive`: the tokens the next reply stops sending once this round's tool results are stubbed. It sums output size less stub size over unmarked pending results still on the branch and carried committed items whose latest stub edit does not precede the context count's anchor. It appears once a round's tool results come in, and each output leaves in the update where `contextTokens` takes that output's drop; the `$taiknr.pendingArchive` paragraph above says when that is, compaction included.
- `recallRunning`: `deciding` while a classifier scoring runs, `idle` otherwise. A summary never moves it.
- `recallIds`: how many archived items that scoring is asking about, and 0 while none runs.
- `sizesMeasured`: how many archived items carry an output size a provider's own numbers measured.
- `sizesEstimated`: how many still carry pi's estimate.
- `stubActiveTurns`: the average number of turns a committed stub stays in use before a compaction ends it.
- `stubSavingDollars`: what the stubs saved, at the rate each request really paid.
- `rewriteDollars`: the cache writes taiknr caused, less the cache refreshes its stubs spared. It is signed. [The survival window](#the-survival-window-behind-rewrite-pricing) is one way the counterfactual cache can count as alive.
- `recallDollars`: what recall's block cost beyond a request that carried none. It is at most 0.
- `savingDollars`: the three added: the stub saving, less rewrites caused, less recall's cost.
- `spendDollars`: taiknr's own decision and summary calls, as the providers reported them.
- `trueTotalDollars`: pi's total plus taiknr's spend.
- `taiknrLessTotalDollars`: pi's total plus the saving, which is what the session would have cost without taiknr.
- `unreportedCalls`: calls that came back with no usage, so each one carries a size and no cost.
- `unpricedCalls`: calls that came back with tokens at $0, which is a model with no listed price.

The figures overlap, so never add them together. `tokensHeldBackTurn` and `pendingArchive` sit inside the context in use, and `tokensHeldBack` is a sum over turns, not the context in use. [What agent awareness costs](#what-agent-awareness-costs) locates the section's ordinary input cost and its rewrite-accounting boundary.

The totals aren't since-start any more. They're folded from taiknr's own entries in the session file. So a `/resume`, a `/fork` or a `/reload` continues them, and only `/new` starts again at zero. A session older than this version has no such entries, so its figures cover the rounds recorded since the upgrade.

Nothing is clamped, so `savingDollars` reads negative whenever recall and the rewrites cost more than the stubs saved. The terms that pull it down are recall's block, billed as input or written at the write rate, and the recalling turn's rewrite. Both are set against withheld text priced at the rate the request paid. taiknr's own classifier and summarizer calls are not in it: they're `spendDollars`. A negative reading is the figure working, not a fault, and no session is promised a non-negative one. `decisionThreshold` is the lever: raising it recalls fewer outputs, which shrinks the block.

### The survival window behind rewrite pricing

Taiknr decides whether the cache would have survived without its edits before it prices the stub saving and the rewrite. For two responses of the same provider and model with no compaction between them, the taiknr-less cache counts as alive when the current response's cache read exceeds the model's inferred liveness threshold, when pi's warmer would have rescued it, or when a prompt-shaping boundary falls inside the survival window without the tail zero-read exception below. With no previous request, a model switch or a compaction between the responses, the current read alone decides. The inferred cache-liveness threshold is a private input to this pricing rule, not one of taiknr's unpublished metric diagnostics.

A prompt-shaping boundary is a stub committed since the previous response, a changed ordered recall-id list, or the same non-empty ordered list moved onto a newer user message. The moved block matters because it changes the prefix after the old user message even though its contents and order did not change. Rewrite pricing and recall-block pricing share that moved-block test. An agent-awareness section appearing, disappearing or changing is not a prompt-shaping boundary; [its cost boundary](#what-agent-awareness-costs) explains why.

The survival window has a tail zero-read exception. If the current response read 0, no stub was committed since the previous response, and only recall changed the tail of the previous prompt, the request counts as cold even inside the window. The tail case is either a new recall block on a user message the previous prompt never sent, or a change to the block on the last user message before the previous response. A response, custom message or other message after that user message puts the edit behind a later message, so the charge stands; omitted messages do not form that divider. When the tail has to be inferred from the previous prompt, finding no earlier message or no previous assistant entry on the path leaves the charge standing; that fallback does not overrule a new block on a new user message. A stub boundary inside the window stays charged at a read of 0. The exception gates only the survival window, never a real read or a warmer rescue. [ADR 0019](adr/0019-book-a-tail-recall-only-zero-read-as-cold.md) records the rule and its measurements.

The survival window is the longer of the short and long cache lifetimes pi declares for the model, or five minutes when pi declares neither. It runs from the previous response's session-entry timestamp to the current response's, including the exact endpoint. A negative or unparseable gap falls outside it. Pi's warmer keeps its own requested lifetime and measures from the previous response to the message that triggered the request, so the five-minute fallback never invents a warmer rescue or an avoided-refresh credit.

The window also needs evidence that the route caches. The current response, or an earlier valid response of the same provider and model in its context, must have reported a cache read or write above zero. An earlier response omitted from later context still counts, because omission changes what later requests carry, not what the provider reported. A route that has never reported cache activity uses the current response's read alone. A read above the liveness threshold counts as alive at any gap, even outside the window.

Pi's per-response `Cache miss` notice and `/session`'s `Cache Re-billed` count all the prefix tokens the provider billed again. `rewriteDollars`' rewrite charge is taiknr's share of that same cost, not spend to add on top of pi's total. The token counts can differ because taiknr adjusts for withheld and unread recall tokens, applies its own liveness and model boundaries, and reprices its share at catalog rates scaled to persisted cost; pi uses its own baseline, noise floor and blended paid rate. [ADR 0017's Context](adr/0017-price-cache-rewrites-with-a-survival-window.md#context) works an example where taiknr charges $0.5988 against pi's roughly $0.599 and lists every difference.

### What a session start, `/tree` or activation restores

A settlement that holds a previous request writes a `taiknr-previous-request` entry holding that response's assistant entry id, ordered recalled ids, recall-block placement and signed held-back count. On a session start, `/tree` or activation without a matching live continuation, taiknr selects the restored path's last assistant entry that carries usage with no refused count or cost and takes the newest well-formed predecessor entry with exactly that response's id on the same path. The assistant entry supplies the response's other facts. Taiknr never searches the whole file for a match and never scans back to an older response. A continuing activation keeps its live observed predecessor only when that predecessor still names the path's last qualifying response; otherwise it uses the same rebuild.

A rebuilt predecessor makes the first post-restore request eligible for the usual model, compaction and cache-liveness rules and for recall-block pricing. It carries no thinking level, so it earns no hypothetical warmer rescue or avoided-refresh credit. Persisted cache-warm entries still price normally, and a warmer that pi continues across `/reload` without a persisted entry earns no credit. Until taiknr applies another response, `tokensHeldBackTurn` is the rebuilt request's stored count, including a negative count.

No well-formed on-path match means no predecessor. The first post-restore request then charges no rewrite, silently. That covers a session written before these entries existed, a run that never settled, a `/tree` jump onto the previous response itself or a non-final response, a failed entry write, changed ids in a fork or clone, and entries that all fail validation. A malformed newer duplicate does not hide an earlier well-formed match. A failed append throws when it happens; the later restore's under-charge has no warning or counter. [ADR 0018](adr/0018-persist-the-previous-request-for-restore-pricing.md) records the schema, write order and accepted loss.

### Counterfactual limits

The dollars are a counterfactual, priced per request. The text a stub kept off a request is priced at that request's own rate, and scaled to the cost pi persisted for it. What a taiknr-less pi would have paid to refresh its cache is credited. So the figure says what that one request would have cost without taiknr, not what the whole conversation would have. A request whose counterfactual prompt is over pi's compaction threshold is priced like any other, though a taiknr-less conversation would have compacted there. Three things bias the figure, in known directions and unknown sizes: a provider outside the catalog's rates, a cost tier the smaller request avoided, and a cache read that covered only part of the prefix.

The saving has known errors in both directions, and none is corrected. It runs conservative in three:

- A compaction request taiknr makes cheaper isn't counted.
- Refreshes a model switch ended aren't credited.
- A round start whose prefix taiknr left unchanged can still read less than the whole previous prompt.

It runs high in one: a metadata-only cache loss at a prompt-shaping boundary is charged to taiknr.

Three more cases do not give the net saving one direction:

- A missing or malformed predecessor entry leaves the first post-restore rewrite at $0, which overstates that term. The no-predecessor rule can also lower the stub saving, so the net is not guaranteed to run high.
- The survival window can charge while the cache was cold or leave a live cache uncharged. [ADR 0017](adr/0017-price-cache-rewrites-with-a-survival-window.md) gives the measured two-way error counts and names the unmeasured routes. The tail zero-read exception can also book a real tail rewrite cold, a low nonzero recall-only read can still book warm after the conversation's entry lapsed, and a provider miss on a stub or deeper recall change stays charged. [ADR 0019](adr/0019-book-a-tail-recall-only-zero-read-as-cold.md) records those residuals.
- If a route that reported cache activity stops caching mid-session, its earlier activity can keep the survival window open. That can overcharge the rewrite while also pricing the stub saving at the read rate rather than the request's miss rate.

### The decision indicator

`$taiknr.recallRunning` reads `deciding` while a scoring runs, with `$taiknr.recallIds` beside it, and `idle` with 0 once it ends. The pair is pushed when a scoring starts and when it ends, so it flashes rather than ticks. It holds for as long as the scoring runs, up to `classifierTimeoutMs`, and no elapsed time is published. A summary never moves it.

A listed-model start publishes `recallRunning=false` and `recallIds=0` with its opening figures. With publishing on, switching to a listed model while scoring runs cancels the scoring and sends one final pair in that same order. Every other figure keeps its last reported value, and the cancelled scoring sends nothing when it settles later, even if a successor is already deciding. A switch with no scoring running sends nothing. Reactivation pushes fresh figures through the existing declaration with the indicator idle.

## /taiknr session

`/taiknr session` prints an active session's figures, worked out at that moment, and writes nothing. An inactive session gets one status line and no report. A listed start can have opening figures on screen while remaining inactive, so visible variables do not change that response. It is the only subcommand so far.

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

Dollars show four decimals, with a negative's sign after the `$`. The percent and the average carry one decimal. Every count is an integer.

The lines, in order. pi's total is every entry `/session` counts, branches you have left included. taiknr's own spend is the classifier's calls and, with the summary on, the summarizer's. The true total is pi's total plus that spend. The taiknr-less total is pi's total plus the saving, which is what the session would have cost without taiknr. The saving is split into what the stubs saved, what the rewrites cost and what recall cost. Then come the two held-back figures, the tokens pending archive, and the context count and its percent. Last are how many archived items carry a measured size against how many still carry pi's estimate, and the average turns a stub stays in use.

The last two lines are Joel's sentence and its footnote. The sentence reads the same whether the saving is positive or negative. Its three figures are the taiknr-less total, taiknr's own spend, and the difference between the taiknr-less and true totals. The footnote counts two kinds of call. The ones the total includes as estimates reported no usage, and are priced at today's catalog when the report runs. The ones it leaves out reported tokens at $0, or use a model with no listed price.

The report's money runs higher than a live figure for the same session, by the estimates it fills in. The report is the only place those estimates appear.

What it does in the cases worth knowing:

- Config unresolved or rejected, `enabled` false, a listed model, a pending next-turn activation or a failed activation restore: one status line and no report. A rejection names its file; global off names the effective `enabled` setting and `/reload`; a listing names the current model and effective list; a pending activation names the unlisted model and the next turn; a restore failure points to the extension error and `/reload` while idle or a new session.
- `/taiknr` with no argument, or any argument but `session`: one usage line.
- A run still streaming while taiknr is active: it does not wait, and the figures include the round in progress. An inactive streaming session gets its status immediately and builds no figures.
- Print (`-p`) and JSON modes: nothing, because a notification is its only channel.

Tests assert the lines. How a terminal renders a multi-line notification is unverified, and taiknr isn't released yet. So the report is there for Joel's own visibility: a working figure, not a promise.
