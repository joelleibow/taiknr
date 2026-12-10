# 0017. Price Cache Rewrites with a Survival Window

## Status

Accepted. Narrows [0014](0014-derive-every-figure-from-pis-persisted-numbers.md)'s cache-liveness rule. ADR 0014 remains Accepted with its body unchanged.

## Context

ADR 0014 prices the request taiknr would have sent without stubs or recall. Its rewrite term depends on whether the taiknr-less cache would still have been alive. The earlier rule trusted the response's own cache read, pi's warmer rescue, or a prompt-shaping boundary inside pi's requested cache tier.

That rule priced rewrites wrongly in both directions. The measured pi catalog declared no cache lifetime for Google, OpenRouter, Bedrock or OpenAI models, so a shaping boundary on those routes received no rewrite charge when its cache read fell. Claude's requested short tier was 300 seconds even though measured caches often survived longer when a custom message or summary prevented pi's warmer from rescuing the request. Measuring from a non-opening custom message could also make an hour-long pause look short, while comparing only recalled-id lists missed a non-empty recall block moved unchanged onto a newer user message.

Joel's ruling binds the correction on every route: "if we cause a rewrite we payfor it, always."

The measurements support a survival window, but not a claim of certainty. On Anthropic Claude, 24 of 27 measured caches were alive at 45–60 minutes and 0 of 24 were alive at 60–90 minutes. In the 5–10 minute band (`n=161`), the requested 300-second tier agreed with 1.9% of outcomes, against 98.1% for the longest-tier rule.

A 300-second window errs in both directions in replay measurements on Joel's session files, on routes without that Claude plateau:

| Route | Charged while cold | Alive but uncharged | Measured boundaries |
|---|---:|---:|---:|
| `openrouter:google` | 27 | 73 | 674 |
| `openrouter:deepseek` | 38 | 22 | 251 |
| `google` direct | 6 | 4 | 68 |

One measured response in session `2026-12-09T00-48-58` shows how taiknr's charge relates to pi's own cache-miss report. The previous response sent a 205,952-token prompt. Settlement then committed 18 stubs, and the current response arrived 253.8 seconds later, read 39,263 tokens and wrote 124,754. Its cache-liveness threshold was 64,479.5, and its response gap fell inside the 3,600-second survival window. Taiknr charged the whole write: `124,754 × ($5.00 − $0.20) / 1,000,000 = $0.5988`. Pi counted 124,758 missed tokens, about $0.599. These are two accounts of the same re-billed prefix, not two charges to add together.

## Decision

**Use the longest declared cache tier as the survival window, with a five-minute fallback.** `longestDeclaredTierMs` asks pi for both the short and long tiers and takes the larger, independent of the warming mode. When pi declares neither, `SURVIVAL_WINDOW_FALLBACK_MS` supplies 300,000 milliseconds. Pi's warmer keeps its requested tier and its own rules for rescue, refresh count and phase; the fallback never creates a warmer rescue or an avoided-refresh credit.

**Measure that window from response entry to response entry.** `responseGapMs` runs from the previous response's session-entry timestamp to the current response's session-entry timestamp. The window includes its endpoint and rejects a negative or non-finite gap. The warmer continues to measure its own trigger gap from the previous response to the message that triggered the request, so an early non-opening custom message cannot shorten the survival gap.

**Apply the window only where the route has reported cache activity.** `reportedCache` holds when the current response, or an earlier valid response of the same provider and model in its context, reported a cache read or cache write above zero. A response omitted from later context by a null edit still counts, because omission does not change what the provider reported. A route that has never reported cache activity is judged by the current response's read alone. A read above the model's cache-liveness threshold is evidence of a live cache regardless of the elapsed gap.

**Use one liveness rule and count a moved recall block as prompt shaping.** For a previous request of the same provider and model with no compaction between, the taiknr-less cache counts as alive when the current read exceeds its threshold, when pi's warmer rescue holds for that predecessor, or when a prompt-shaping boundary falls inside the survival window. With no previous request, a model switch or a compaction between, the current read alone decides. A prompt-shaping boundary is a stub committed since the previous response, a changed ordered recall-id list, or the same non-empty ordered list moved onto a newer user message. The moved-block predicate also prices the recall block, so one move cannot be recognized by one term and missed by the other.

**Charge taiknr only its share of pi's re-billed prefix.** Pi's per-response `Cache miss` notice and `/session`'s `Cache Re-billed` count every prefix token the provider billed again. Taiknr's rewrite charge is the share its own edits caused under the liveness rule. It is part of pi's persisted cost, never extra spend on top of it; the true session total remains pi's total plus taiknr's decision and summary spend.

The token counts need not match. Taiknr adjusts for the previous and current requests' withheld tokens, excludes the unread recall block priced by the recall term, and caps moved tokens at the response's miss-category count. Pi applies a 1,024-token noise floor and resets its baseline across compaction and branch-summary entries. Taiknr charges only when its liveness gate admits the rewrite and does not charge a model switch, while pi counts that switch as a miss. A persisted cache-warm response between the pair becomes pi's baseline while taiknr keeps the previous request as its baseline. Finally, pi prices missed tokens at the response's blended paid rate less the read rate, while taiknr reprices the moved tokens in the response's miss category and scales them to persisted cost.

Keeping pi's requested short tier everywhere was rejected because it missed the measured Claude plateau. Fitted per-family windows were unstable, with deepseek splitting at 180 and 600 seconds, and per-conversation survival histories did not beat the longest-tier rule on families with at least 50 samples. Routing the fallback through the warmer's requested lifetime would invent warmer credits on routes pi never warms. Treating routes without cache controls as an accepted loss would charge rewrites the taiknr-less request would not have paid.

## Consequences

**Easier:**

- Routes with no declared cache lifetime pay for shaping rewrites inside five minutes instead of silently booking them as free.
- Claude shaping boundaries between 5 and 60 minutes use the measured plateau rather than the requested short tier, while response-to-response timing stops early custom messages from making longer pauses look short.
- Routes that never cache keep their read-only rule, and a real cache read above the threshold can override a cold guess outside the window.
- An unchanged recall block moved by a new user message contributes to rewrite accounting and recall-block pricing through the same predicate.
- The rule reads pi's runtime model declarations directly, without a per-provider survival map or a catalogue-pinning test.

**More difficult:**

- The 300-second fallback retains the two-way errors measured above: it can charge while the cache was cold and leave a live cache uncharged. No per-family correction is invented to hide those errors.
- `github-copilot` and `radius` declare short and long tiers in pi 1.8.0 but have no local survival measurements. The `openrouter:anthropic` sample agreed on 96.8% of boundaries at 300 seconds but did not contain the Claude plateau, so it does not validate the one-hour window there. Moved-recall-block boundary frequencies and errors are also unmeasured.
- The reported-cache guard reads the whole context. If a route that previously reported cache activity stops caching mid-session, a shaping boundary inside the window can still count as cache-alive. That accepted loss can charge a rewrite the taiknr-less request would not have paid and price the stub saving at the read rate instead of the input rate. The guard stays stateless rather than guessing why caching stopped.
- A survival window is an accounting estimate, not a provider guarantee. The measured errors and unmeasured routes remain visible here rather than disappearing into a non-negative saving figure.
