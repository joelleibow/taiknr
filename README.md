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

## What it is, and why

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/request-shape-dark.svg">
  <img alt="Two rows of blocks. Without taiknr, each request carries your messages and every tool output in full. With taiknr, each settled output is a thin one-line stub, so the front of the request stays byte-identical and cacheable, and the one output your new message needs comes back at the tail for that turn only." src="docs/images/request-shape-light.svg" width="720">
</picture>

An agent's prompt is monotonic. Every file it read, every test run, every four-hundred-line grep goes in, and nothing comes out until pi compacts the conversation. The model read that output once. You pay for it on every request after.

taiknr does two things about that.

**Settled outputs become stubs.** When a run finishes, each tool output of 600 characters or more becomes one line: the tool, its arguments, its size and its first few lines. The raw text stays in pi's session file. The model just stops paying rent on it.

**Needed outputs come back.** When you send a message, a small, cheap model reads the stubs and picks the outputs your message needs. Those go back in full, at the end of your message, for that turn only.

Why the end, and why only one turn? The cache. Providers cache the front of a prompt and charge a fraction to read it again, as long as the front hasn't changed. So taiknr never touches a stub once it's settled, and recall only ever goes at the very end, after everything the cache already holds. The front stays byte-identical. The cache keeps hitting.

The whole design, with apologies to Tim Peters:

> Settled is settled.\
> The tail is for this turn.\
> Nothing is deleted, only set aside.\
> Errors should warn once, then get out of the way.\
> Every figure comes from pi's own numbers.

## Does it pay

Over two days of my ordinary work, six conversations and 252 subagent runs, taiknr saved $182 on work that would have cost $784. That's 23%. The stubs earned $261, cache rewrites and recall gave back $79, and the model that decides what to recall cost 73 cents for the whole two days.

[Two days with taiknr](docs/case-studies/two-days-with-taiknr.md) has the charts, the rounds that lost money, and what the numbers can and can't tell you.

## Is it new

Half of it isn't. Stubbing old tool output is a common idea: pi-condense, context-fold and Hermes Agent each do a version of it, and they mostly leave recovery to the model, as a tool it has to decide to call. taiknr decides for it, every message, and puts the answer at the tail. I went looking for that half and didn't find it shipped anywhere. That's a search result, not a proof.

## About the name

*\*taikn* is Proto-West Germanic for "sign", the word English eventually turned into *token*. The capital R in taiknR is the rate of gain from information foraging theory: what you get, divided by the time it took to get it. Raising it is the whole job.

## Read more

- [Advanced configuration](docs/configuration.md): installing, every setting, the conversation summary, and showing the figures in pi-jefferson.
- [How taiknr works](docs/how-it-works.md): stubbing, recall, what goes to which provider, and how every figure is worked out.
- [Two days with taiknr](docs/case-studies/two-days-with-taiknr.md): the numbers.
- [`ARCHITECTURE.md`](ARCHITECTURE.md), [`docs/adr/`](docs/adr/) and [`AGENTS.md`](AGENTS.md): the shape of the code, the decisions behind it, and how to work on it.
