# Two days with taiknr

On Sunday, November 29 at 6:38 PM, I merged the version of taiknr that keeps receipts. Every time a run settles, it writes one record into pi's session file: what it held back, what that saved, and what it cost. I kept working the way I always do. Two days later I added the receipts up.

| Paid | Would have paid | Saved |
|---:|---:|---:|
| $601.75 | $783.81 | **$182.06, or 23%** |

That's six conversations and 252 subagent runs, or 550 rounds and 12,933 requests to a model. The window closed Tuesday, December 1 at 8:37 PM Pacific.

The dollars below are the figures that version recorded. Its cache-liveness rule used pi's requested cache tier at a prompt-shaping boundary and had no survival-window fallback when pi declared no tier. That rule could miss cache rewrites, so the $182.06 saving and the other savings figures may be high. They have not been recalculated under the [survival-window rule](../adr/0017-price-cache-rewrites-with-a-survival-window.md).

The [addendum](two-days-with-taiknr-addendum.md) has the Gemini API audit, the replay across every taiknr session, and the limits on both. It does not re-run this two-day window.

## Five words first

- A **request** is one call to the model. An agent makes a lot of them: every tool it runs means another request to read the result.
- A **round** is one run, from your message to the agent's last answer. taiknr writes one record per round.
- A **subagent** is a separate agent the main one hands a task to. Each subagent run has its own session file and its own records.
- **Held back** means tokens a stub kept out of a request.
- **Would have paid** is taiknr's own figure for the same requests without stubs or recall. Every savings percentage here is a share of it. Nobody ran the work twice, and [how the numbers are made](#how-the-numbers-are-made) says what that means for trusting it.

## Where the money came from

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/where-the-saving-came-from-dark.svg">
  <img alt="Waterfall chart. Stubs saved $261.31. Cache rewrites cost $13.09, recalled outputs cost $65.44 and taiknr's classifier calls cost $0.73, leaving $182.06 saved." src="../images/where-the-saving-came-from-light.svg" width="720">
</picture>

The stubs did the earning: $261.31. That's every request priced again with its held-back tokens put back, at the rate it actually paid.

Three things gave some of it back:

- **Cache rewrites, $13.09.** Stubbing changes the conversation, so the provider caches the changed part again, once.
- **Recall, $65.44.** Recalled outputs are real tokens. The request pays for them, sometimes at the full input price.
- **taiknr's own classifier calls, $0.73.** That's the whole bill for deciding what to bring back, across all 550 rounds.

What's left is $182.06.

## Hour by hour

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/cost-over-two-days-dark.svg">
  <img alt="Two running totals over two days. With taiknr the work cost $601.75; without it, by taiknr's accounting, $783.81. The gap of $182.06 widens while work happens and holds flat overnight." src="../images/cost-over-two-days-light.svg" width="720">
</picture>

The two lines start together and pull apart whenever I'm working. Overnight both go flat, and the gap holds. The gap only shrinks when a round costs more than it saves, and [that's rare and small](#when-a-round-loses-money).

## Every conversation saved on those records

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/each-conversation-dark.svg">
  <img alt="Six stacked bars. Client project A paid $40.40 and saved $17.77 (31%). pi-jefferson's first session paid $27.53 and saved $12.11 (31%). Client project B paid $17.76 and saved $8.73 (33%). pi-jefferson's second session paid $10.19 and saved $4.88 (32%). taiknr paid $8.90 and saved $4.07 (31%). Client project C paid $0.57 and saved $0.76 (57%)." src="../images/each-conversation-light.svg" width="720">
</picture>

All six conversations came out ahead on those records. Five of them saved between 30% and 33%. That's more agreement than I expected from work this different: two client codebases, two sessions on pi-jefferson and one on taiknr itself. The sixth saved 57% of $1.33. I won't be putting that one on a slide.

Together the six paid $105.35 and saved $48.32, or 31%.

Client projects A, B and C are paid work, so their names stay out of a public repository.

| Conversation | Rounds | Requests | Paid | Saved | Share saved |
|---|---:|---:|---:|---:|---:|
| Client project A | 93 | 422 | $40.40 | $17.77 | 31% |
| pi-jefferson, first session | 73 | 372 | $27.53 | $12.11 | 31% |
| Client project B | 30 | 237 | $17.76 | $8.73 | 33% |
| pi-jefferson, second session | 22 | 203 | $10.19 | $4.88 | 32% |
| taiknr | 10 | 25 | $8.90 | $4.07 | 31% |
| Client project C | 4 | 13 | $0.57 | $0.76 | 57% |

Two of these conversations started before that merge. Only their rounds after Sunday at 6:38 PM are counted.

## Subagents: two runs did most of the work

252 subagent runs wrote records. 244 of them held back nothing at all, and those 244 are exactly the runs that finished in a single round. That's how stubbing works. A stub only saves money on requests after its run settles, and a subagent that answers in one run never sends another.

The other eight paid $496.40 and saved $133.74, or 21%. Two long runs carried 94% of that: one on client project A (726 requests, $72.19 saved) and one on client project B (548 requests, $53.75 saved).

Subagents saved a smaller share than conversations did, 21% against 31%, and recall is the difference. In subagent runs, recall gave back about a third of what the stubs saved. In conversations it gave back about a twentieth.

## When a round loses money

292 rounds did anything at all, and 30 of them cost more than they saved. The stubs still saved money in every one of those 30. Cache rewrites and recall just cost more.

The losses are small. The biggest was $1.44, half of them were under 17 cents, and only three passed a dollar. All 30 together come to $10.76.

They also get paid back. In 28 of the 30, later rounds in the same conversation or subagent run won back more than the loss. The other two were the last round of a subagent run, with nothing after them: one lost less than a cent, the other 38 cents.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/short-rounds-dark.svg">
  <img alt="Columns by round length. Rounds of 1 to 2 requests: 9 of 74 lost money (12%). 3 to 4: 7 of 66 (11%). 5 to 9: 11 of 69 (16%). 10 to 29: 3 of 51 (6%). 30 or more: 0 of 32." src="../images/short-rounds-light.svg" width="720">
</picture>

Short rounds lose more often. Not one of the 32 rounds with 30 or more requests lost money. Early rounds lose more often too. Before a session's 100th request, about 1 round in 6 lost money (11 of 68). After it, about 1 in 12 did (19 of 224).

That fits the one stubbing pass I've measured live. On November 15, re-caching after one settlement cost $0.10. The smaller requests after it earned that back in about four and a half requests. A round that ends sooner books the cost, and the rounds after it collect.

## Where the tokens went

Stubs held back 906 million tokens across the 12,933 requests, about 70,000 per request. That number counts an output once for every request it stayed out of, because that's how many times you'd have paid for it.

For a sense of one request: in that November 15 check, one stubbing pass took the next request from 163,769 tokens to 50,371.

## How the numbers are made

**"Would have paid" is a counterfactual.** For each request, taiknr prices the tokens its stubs held back at the rate that request paid, and scales that to the cost pi recorded. Then it credits the cache refreshes a pi without taiknr would have paid. It's taiknr's own accounting, built from pi's own numbers. Nobody ran the same work a second time without taiknr.

**It errs in known directions.** The rule behind these records also ignored that a conversation without taiknr would have compacted at some point. The survival-window rule has its own one-way and two-way errors. [What each figure means](../how-it-works.md#what-each-figure-means) lists them, and [ADR 0017](../adr/0017-price-cache-rewrites-with-a-survival-window.md) carries the survival measurements.

**Recall's benefit isn't in dollars.** Here recall only shows up as a cost. What it buys is the model getting the raw output back when it needs it, and that's measured as accuracy, not money. About three in four of the outputs recall brings back bear on the message. For the message a turn starts from, it's about six in seven. The [measured table](../how-it-works.md#what-the-default-does-measured) has the details.

**This is one person's two days.**

- It's my ordinary work: client code, pi-jefferson and taiknr.
- Claude Opus 5.5 took $532 of the $601. DeepSeek Flash handled about half the requests (6,166) for $9.24.
- It counts every pi session working under `~/Projects` that was active after the merge. 67 sessions elsewhere (git worktrees, my notes, my dotfiles) are left out. Counting them would add $10.10.
- 168 rounds from before Sunday at 6:38 PM came from a working copy, not the pushed version, so they're left out.
- A forked session copies its parent's records. Each record is counted once.
- Only the numbers were read. No message text.

## Check my math

Every figure here is a sum over taiknr's `taiknr-round-record` entries and pi's own usage on each assistant message. For one session file:

```sh
# taiknr's side: rounds, the saving (stubs + rewrites + recall) and its own spend
rg -N '"customType":"taiknr-round-record"' session.jsonl \
  | jq -s 'map(.data.deltas) | {rounds: length,
      saving: (map(.stubSavingDollars + .rewriteDollars + .recallDollars) | add),
      taiknrSpend: (map(.spendDollars) | add)}'

# pi's side: requests and what they cost
rg -N '"role":"assistant"' session.jsonl \
  | jq -R 'fromjson? | select(.type == "message" and .message.role == "assistant")
      | .message.usage.cost.total' \
  | jq -s '{requests: length, piTotal: add}'
```

Paid is `piTotal + taiknrSpend`. Would have paid is `piTotal + saving`. Saved is the difference. The record's fields are described in [ADR 0013](../adr/0013-persist-a-rounds-metrics-in-taiknrs-own-entries.md).
