<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
    <img alt="taiknR" src="docs/images/logo-light.svg" width="420">
  </picture>
</p>

# taiknr

A [pi](https://pi.dev) extension that keeps big tool outputs out of your agent's prompt, and hands one back on the turn it's needed.

## TL;DR

```sh
git clone https://github.com/joelleibow/taiknr.git ~/Projects/taiknr
pi install ~/Projects/taiknr
```

1. Make sure pi can call OpenRouter: `/login openrouter`, or set `OPENROUTER_API_KEY`. Recall uses it. Stubbing doesn't need it.
2. Work like you always do. When a run finishes, its big tool outputs turn into one-line stubs.
3. Run `/taiknr session` to see what it saved.

Every setting, and what each one changes, is in [Advanced configuration](docs/configuration.md).

With valid, enabled config and publishing on, starting a session on a model in `disabledModels` pauses stubbing and recall without emptying your Jefferson rows: they get one opening snapshot and refresh after you switch to an eligible model. [Leaving one model out](docs/configuration.md#leaving-one-model-out) has the rules, and your footer configuration stays as it is.

## What it is, and why

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/request-shape-dark.svg">
  <img alt="Without taiknr, every request carries every tool output in full. With taiknr, settled outputs are one-line stubs and only the outputs your new message needs return at the tail for that turn. Recall leaves the other message text in the same host-prepared request unchanged for cache reuse; Pi's independent system-section composition can still change the prefix." src="docs/images/request-shape-light.svg" width="720">
</picture>

An agent's prompt is monotonic. Every file it read, every test run, every four-hundred-line grep goes in. Nothing comes out until pi compacts the conversation. The model read that output once. You pay for it on every request after.

taiknr does two things about that.

**Settled outputs become stubs.** When a run finishes, each tool output of 600 characters or more becomes one line: the tool, its arguments, its size and its first few lines. The raw text stays in pi's session file. The model just stops paying rent on it.

**Needed outputs come back.** When you send a message, a small, cheap model reads the stubs and picks the outputs your message needs. Those go back in full, at the end of your message, for that turn only.

While active, taiknr also contributes a fixed system-prompt section that explains this evidence to the agent. [Agent awareness](docs/how-it-works.md#agent-awareness) covers when Pi adds or removes it, what another extension can override, and what it costs.

Why the end, and why only one turn? The cache. Providers cache the front of a prompt, and reading it again costs a fraction while that cache is alive and the front hasn't changed. So taiknr never touches a settled stub, and recall only goes at the very end, after everything the cache holds. Recall leaves every other message's text and position unchanged in the same host-prepared request. That preserves reuse when independent prompt composition also leaves the front unchanged, but it cannot keep an expired cache alive. Pi composes that section independently of recall and can add, remove or replace it at run preparation, which can change the prompt head. For pricing, the response's own cache read and pi's warmer rescue can count the cache as alive. A prompt-shaping boundary can also count inside a survival window: the longest cache lifetime pi declares for the model, or five minutes when pi declares none, on a route that has reported cache activity. The exception is a request that read 0 with no stub committed since the previous response and only a recall edit at that prompt's tail; it counts as cold. Inside the window, stubs and recall edits behind a later message stay charged. [How taiknr works](docs/how-it-works.md#the-survival-window-behind-rewrite-pricing) has the whole rule.

The whole design, with apologies to Tim Peters:

> Settled is settled.\
> The tail is for this turn.\
> Nothing is deleted, only set aside.\
> Errors should warn once, then get out of the way.\
> Every figure comes from pi's own numbers.

## Does it pay

Over two days of my ordinary work, taiknr's accounting at the time reported $182 saved on work it priced at $784 without taiknr. That's 23%, across six conversations and 252 subagent runs. The stubs earned $261. Cache rewrites and recall gave back $79. The model that decides what to recall cost 73 cents for the whole two days.

Those figures came from the earlier cache-liveness rule, which could miss rewrites. The $182 may overstate the saving under the [survival-window rule](docs/adr/0017-price-cache-rewrites-with-a-survival-window.md); no revised total has been computed.

[Two days with taiknr](docs/case-studies/two-days-with-taiknr.md) has the charts, the rounds that lost money, and what the numbers can and can't tell you. The [addendum](docs/case-studies/two-days-with-taiknr-addendum.md) shows where those figures went wrong, what the Gemini API audit found, and what changed in a 2,433-session replay.

## Is it new

Half of it isn't. Stubbing old tool output is common: pi-condense, context-fold and Hermes Agent each do a version of it. Most leave recovery to the model, as a tool it has to decide to call. taiknr makes that call itself, on every message, and puts the answer at the tail. I went looking for that half and didn't find it shipped anywhere. That's a search result, not a proof.

## About the name

*\*taikn* is Proto-West Germanic for "sign", the word English eventually turned into *token*. The capital R in taiknR is the rate of gain from information foraging theory: what you get, divided by the time it took to get it. Raising it is the whole job.

## Read more

- [Advanced configuration](docs/configuration.md): installing, every setting, the conversation summary, and showing the figures in pi-jefferson.
- [How taiknr works](docs/how-it-works.md): agent awareness, stubbing, recall, what goes to which provider, and how every figure is worked out.
- [Two days with taiknr](docs/case-studies/two-days-with-taiknr.md): the numbers.
- [`ARCHITECTURE.md`](ARCHITECTURE.md), [`docs/adr/`](docs/adr/) and [`AGENTS.md`](AGENTS.md): the shape of the code, the decisions behind it, and how to work on it.
