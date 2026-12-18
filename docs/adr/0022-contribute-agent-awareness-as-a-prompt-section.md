# 0022. Contribute Agent Awareness as a Prompt Section

## Status

Accepted. Narrows the unqualified prefix language in [0002](0002-deterministic-settlement-stubbing-and-tail-recall.md), scopes the comparison guarantees in [0007](0007-recall-on-the-whole-request-inside-its-own-bound.md) and [0009](0009-place-cache-points-around-the-recall-block.md) to the same host-prepared request or payload, and clarifies [0017](0017-price-cache-rewrites-with-a-survival-window.md)'s attribution rule for system-section transitions. Each named record remains Accepted with its body unchanged.

## Context

An agent can see a stub or a recalled output without knowing what either represents or how to use the evidence already supplied. The investigation that motivated this decision found repeated reading, but it did not establish that an agent used recalled content, that an explanation would prevent repeated calls, or that one would save money.

The explanation needs to reach every eligible run, including one with an empty archive, without becoming a second owner of the prompt. Returning a complete prompt could append the text, but it would freeze composition at taiknr's place in the handler order and could discard another extension's structured contribution. Injecting the text into the provider payload or the recall message list would create a second prompt path and could defeat another extension's deliberate prompt replacement. Contributing nothing preserves the ambiguity the agent faces.

Pi's structured sections supply the alternative. Pi composes independent sections, replays their state from the selected branch, and lets another writer or a forced prompt determine final delivery. That mechanism also qualifies the cache language in the earlier records: recall can leave the rest of the same prepared request unchanged without implying that independent prompt composition leaves every session prefix unchanged.

## Decision

**Contribute one fixed, session-independent explanation under the named `taiknr` section at every effectively active run preparation.** The ordinary activation gate decides eligibility. An empty archive, a custom-message-triggered run and a run whose recall later finds nothing all receive the same contribution. The domain owns the fixed text constant; [`src/domain/agent-awareness.ts`](../../src/domain/agent-awareness.ts) is its authoritative home. Taiknr writes only the `taiknr` key, preserves distinct peer sections and never returns a forced prompt.

**Decide presence once per prepared run.** Retries, tool continuations, steers and activation changes during that run do not add or retract the contribution. A run prepared while inactive or awaiting activation receives no new contribution, even if operations activate during its first turn; the next active preparation evaluates presence again. When a previous section is effective and a later preparation omits the contribution, Pi can record one removal without erasing historical system messages. Repeated omission of an absent section records no second removal.

**Let Pi own composition, replay and delivery.** Taiknr supplies the same bytes on every eligible preparation rather than tracking an already-sent flag. Pi compares them with the selected branch's replayed state, including a compaction checkpoint, and adds, replaces or removes a section only when the effective value changes. An existing conversation therefore gains the section at its next eligible preparation, while an unchanged section after resume, reload or navigation needs no further patch.

Contribution does not guarantee delivery. Pi's last writer wins when two extensions write the `taiknr` key in one preparation. An exact forced prompt that excludes the section masks it even when the branch carries it; a force derived from the composed prompt can carry it only while it remains visible there. Taiknr adds no fallback injection to defeat either outcome. A child session that loads taiknr applies its own activation gate, a fresh child without taiknr gets no local contribution, and a fork can retain parent text or move a child-only section into task text that reaches the existing newest-user scoring input.

**Hold prompt composition outside recall and marker comparisons.** Recall's guarantee is that it changes only the latest user message and leaves every other message, including system messages, unchanged relative to the same host-prepared request. The cache-marker guarantee likewise compares against the same prepared payload. Any awareness section is held constant in those comparisons. Its independent addition, removal or replacement can change the prompt head and is not a violation of either guarantee.

**Charge the section as ordinary prompt input, and do not attribute its transitions to taiknr's rewrite figure.** When the main model receives it as a system section, its input or cached-read cost remains inside pi's total whether or not taiknr stubs or recalls anything. Neither the true total nor the taiknr-less total isolates that cost. If a fork moves the fixed text into the classifier's task text, the existing classifier-spend accounting covers it instead. Taiknr adds no separate section-cost field, reserve or rewrite-attribution mechanism. Joel ruled on 2026-12-17, word for word:

> a system prompt change is not caused by taiknr. a system prompt change is caused by a user decision that effects the prompt

Accordingly, installing, enabling, disabling, changing model eligibility, upgrading, rolling back or uninstalling can lead Pi to add, remove or replace the section without making that transition a rewrite taiknr caused. Recall and stub transitions keep their existing accounting rules.

## Consequences

**Easier:**

- Every eligible run offers the agent the same explanation before archive contents or recall outcomes could make the text vary.
- Branch replay carries the section across resume, reload, tree navigation and compaction without a taiknr session record, process-local sent flag or data migration.
- Existing conversations need no special migration path: their next eligible preparation supplies the section, and inactivity or removal lets Pi omit it cleanly.
- Recall and cache-marker tests retain a precise baseline. A system-section transition no longer has to be mistaken for a recall edit or a taiknr-caused rewrite.
- The change adds no configuration field, provider dependency, prompt-logging path or session-derived text to the fixed contribution.

**More difficult:**

- A delivered section consumes ordinary prompt input even with an empty archive and leaves less room for recall. No separate reserve, truncation or size ceiling hides that cost.
- A route that folds a changed system section into the leading prompt can rebuild the cached head when an existing conversation first receives it or when it later changes.
- A pending activation can prepare one run without the section even though operations activate during that run. The next active preparation supplies it again.
- A later same-key writer or an exact forced prompt can replace or mask the explanation. Branch presence alone proves contribution, not provider delivery.
- A fork can carry the fixed text into a child's task text and thus into the existing classifier input; no child-launcher integration prevents or guarantees that inheritance.
- The mechanism supplies information, not evidence of comprehension, changed agent behavior or savings. Those claims need separate measurements.
