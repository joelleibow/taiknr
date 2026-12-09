# 0019. Book a Tail Recall-Only Zero Read as Cold

## Status

Accepted. Narrows [0017](0017-price-cache-rewrites-with-a-survival-window.md)'s survival-window term for the one prompt shape where a zero cache read is evidence that the provider had already missed. ADR 0017 remains Accepted with its body unchanged.

## Context

ADR 0017 lets a prompt-shaping boundary inside the survival window count the taiknr-less cache as alive. Joel's live check showed that this can bill taiknr for a provider's own transient miss.

In the cooking session, response `62264558` read 43,727 cached tokens from a 46,949-token prompt. Its 352-token recall block sat at the tail of that prompt. Fifty-nine seconds later, at 19:06 UTC, response `d2d4768a` read 0 from a 46,913-token prompt. The recalled ids changed from `1fae051b` to none, no stub or other `context_edit` sat between the responses, and every token before the old recall block was byte-identical. The cache-liveness threshold was 15,648.5. The survival window therefore supplied the only reason to call the cache alive, and taiknr booked `46,597 × $2.85 / 1,000,000 = $0.13280145` of rewrite, reported as $0.133. The taiknr-less request would have read 0 too, so the rewrite charge should be $0 and the withheld tokens should be priced at the input rate rather than the read rate (`michael-consult-overcharge.md`; session `2026-12-09T18-55-11-544Z`).

That evidence does not generalize to every zero read. Recall appends its block to the newest user message. Any response, custom message or other message after that user message in the previous prompt sits behind the recall change, so the change can invalidate a later cache entry just as a stub can. On Gemini 4 direct, a change behind the previous prompt's newest entry can also fall back to the session's shared head rather than read 0: response `8050c4a0` read 24,470 of 220,379 tokens after its only stub followed a 215,516-token prefix. The equivalent head in the upbuild session is 60,383 tokens.

The session measurements make the distinction necessary:

- Stub boundaries within 300 seconds read 0 on **15 of 57** boundaries, against **2 of 33** for rounds without a stub. At 120–300 seconds the rates are **12 of 35 against 0 of 10**. Fifteen of the 49 rebuilds in the Gemini audit read 0.
- Tail recall changes inside the window read 0 on **1 of 12** measured Google-family boundaries (`d2d4768a`, with its 352-token block) and **0 of 25** Anthropic boundaries.
- Recall changes behind a later response inside the window occurred **3 times** on the Google family, with **1** reading 0 (`579f2925`), and **38 times** on Anthropic, with none reading 0. No such case appeared on Gemini 4 direct.
- Long recall blocks do not justify a size cutoff. Gemini 4 direct response `30724863` changed a 6,782-token tail block and read 150,003 of 152,929 tokens, within 2,068 tokens of the block's start. Anthropic tail blocks of 10,789–33,203 tokens read to within 276–5,244 tokens of their starts.

## Decision

**Gate only the survival-window term, and only for a recall edit at the previous prompt's tail.** For same-model responses with no compaction between, counterfactual liveness remains `readAliveNow || rescue || (shaping && withinWindow && !tailZeroRead)`, where `tailZeroRead` requires all three conditions:

1. The current response's `cacheRead` is exactly `0`.
2. `committedSince` is false: no archived item was committed since the previous response.
3. `recallEditAtTail` holds.

The use case computes `committedSince` once, before the response bumps the turn ordinal, and passes it with the already-computed `userMessageBetween` to both `shaping` and `liveness`. A stub boundary therefore stays charged even when it reads 0. A read of 1 or more does not trigger this guard, and `readAliveNow` and `rescue` are unchanged. The guard can remove the survival window as a reason for liveness, but it cannot remove a real read or a warmer rescue.

**Define the tail from what the previous prompt actually carried.** `recallEditAtTail` holds in either of two cases:

- The previous request recalled nothing and a user message sits between it and the current response, so the current request's new recall block rides a message the previous prompt never sent.
- The latest message entry before the previous assistant entry is a user message, so the previous prompt ended with the message to which recall attached its block.

The previous assistant entry is found by its entry id even if a later null edit omitted it, because omission changes what the current request carries, not what the previous request sent. Null-edited messages are skipped when finding that divider, and non-message entries never form one. A response, custom message or other message after the user message makes the recall change reach behind that divider, so the charge stands. When the tail must be inferred from the entries before the previous response, finding no message before that response, or not finding its entry on the path, supplies no evidence of a tail edit and leaves the charge standing. This fallback does not overrule the first case, where a new user message itself proves that the current block is new.

**Do not replace this with a broader or smaller rule.** A blanket zero-read rule would discard the 15 stub boundaries that taiknr caused. Guarding every recall-only boundary would discard rewrites behind a later message. Testing `cacheRead <= σ` instead of exactly 0 would miss Gemini's live head fallback, exemplified by the 24,470-token read above. Guarding `rescue` as well is unnecessary: rescue needs pi's declared tier and does not fire on the undeclared Google and OpenRouter routes where these provider misses were measured. A block-size bound would invent a Gemini-specific constant and would over-charge provider misses on long blocks that were served up to their starts.

## Consequences

**Easier:**

- The cooking session's $0.133 charge becomes $0, and its withheld tokens return to the input-rate category. The same shallow-tail case is covered whether recall disappears or appears on a new user message.
- Stub-caused rewrites stay charged, including zero-read stubs that fall to 0 and stubs that fall back to a shared head. Recall changes behind a later response, custom message or other message stay charged for the same reason.
- The third replay measured the guard directly. Its condition held on 529 of 2,870 zero-read responses and removed **7 charges worth $10.03**. Another **27 of the 529** stayed charged because a surviving read or warmer rescue supplied an independent reason for liveness.
- Zero-read responses still carried **74 charges worth $57.19** after the guard: **44 worth $22.91** sat on stub boundaries, and the other **30 worth $34.28** were kept by a surviving read or restore. The guard removes a false attribution without suppressing the rewrite charge the survival window exists to collect.

**More difficult:**

- **The guard can under-charge a real tail rewrite.** A provider could serve the current request only from an entry ending inside the previous request's recall block. The guard books that request cold, charges no rewrite and prices withheld tokens at the input rate rather than the read rate. A concrete case is a 6,000-token tail block followed two minutes later by a request that recalls nothing and reads 0 although the provider held the previous entry. The long blocks measured above were served to their starts, which is why no block-size bound resolves this case. The observed zero-read counts were 1 of 12 on the Google family and 0 of 25 on Anthropic; they do not measure how often this under-charge occurs.
- **A low nonzero recall-only read can still be booked warm.** A read from 1 through σ on a shared prefix or head fallback can count as alive after the conversation's own cache entry lapsed. The guard does not change that uncertainty.
- **A provider miss behind the previous prompt's newest entry can still be charged to taiknr.** A stub boundary, or a recall change behind a later message, that reads 0 because the provider dropped the cache anyway keeps its full rewrite charge. The estimate is about **3–4 of the 57 measured stub boundaries**, using the provider's own **2-of-33** zero-read rate where taiknr changed nothing. At `d2d4768a`'s size, one such charge is **46,597 tokens on Gemini 4 Neon, $0.1328**. This loss is accepted because changes behind the newest entry read 0 far more often when taiknr made them, **15 of 57 against 2 of 33**, and taiknr pays for every rewrite it causes.
