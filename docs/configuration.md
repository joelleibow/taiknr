# Advanced configuration

Everything taiknr can be told, where it reads it, and what each setting changes or costs. The [README](../README.md) has the short version. How agent awareness, stubbing, recall and the figures behave once they're running is in [How taiknr works](how-it-works.md).

The config file is `pi-taiknr.json`, and the npm package is `pi-taiknr`.

## Installing

taiknr is not on npm yet, so pi loads it from a checkout:

```sh
git clone https://github.com/joelleibow/taiknr.git ~/Projects/taiknr
pi install ~/Projects/taiknr
```

`pi install` with a local path writes an entry under `packages` in `~/.pi/agent/settings.json`. pi then loads the package from that path without copying it. Add `-l` to write the entry to the project's `.pi/settings.json` instead, which pi reads only once the project is trusted. To upgrade, pull in the checkout and start pi again.

Recall asks a classifier model which archived outputs your message needs. The default is `typesafe/jev-1.14` on OpenRouter, called with pi's own credentials. So pi has to be able to call OpenRouter: run `/login openrouter`, or put `OPENROUTER_API_KEY` in the environment. Without that, recall shows one warning and stays out of the way. Stubbing works as usual.

Nothing is packaged yet: `package.json` has no `version`, `license` or `files`, so `npm pack` fails. Pi loads the extension from a local checkout named under `packages` in `~/.pi/agent/settings.json`. [`ARCHITECTURE.md`](../ARCHITECTURE.md) §6 has that entry and the path rules around it.

## The config files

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
| `disabledModels` | an array of exact, case-sensitive `provider/id` strings: stubbing, recall and other operational work stop while the selected model's full reference is listed | `[]` |
| `jeffersonInstruments` | `true` or `false`: whether taiknr sends its figures to pi-jefferson | `true` |
| `conversationSummaryEnabled` | `true` or `false`: whether a summary is written after each admitted, unrevoked settled run and carried in later scoring when its key matches | `false` |
| `conversationSummaryProvider` | a non-empty string, the provider that serves the summarizer model; required once the summary is on | none |
| `conversationSummaryModel` | a non-empty string, the summarizer model; required once the summary is on | none |
| `conversationSummaryThinkingLevel` | one of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` | `high` |

A file states only the fields that differ. Anything else is a config error, not something to ignore: a key outside the table, a value of the wrong type, a number out of range, or a root that isn't a JSON object.

One rule spans fields: turning the summary on without both a provider and a model rejects the config. The check runs on the resolved config, after the two files are layered, so one file may enable the summary while the other supplies the pair. The report names the missing key and the file that turned the summary on. taiknr then does nothing for that session.

`disabledModels` compares the selected model's exact `provider/id` against each entry, case-sensitively. Pi's model picker shows the model id beside the provider badge; join that provider and id with `/`. Use the model's id, not its display name or routed vendor, and do not substitute the classifier model. Nested ids keep their own slashes. Entries are literal: aliases, prefixes and globs get no special treatment. Repeating an entry changes nothing. Each entry must be unpadded and non-blank, with non-blank text on both sides of at least one `/`; every interior character stays as written. A malformed member rejects its file and names the member's zero-based index; a non-array value rejects the field without an index.

This example illustrates the syntax. It does not recommend disabling either model or guarantee that your catalog carries these ids:

```json
{
  "disabledModels": [
    "openrouter/~google/gemini-neon-latest",
    "openrouter/openai/gpt-6.1-sol"
  ]
}
```

`decisionThreshold` is yours to set. The [measured table](how-it-works.md#what-the-default-does-measured) shows what 0.50, 0.55 and 0.60 do, so a change can be an informed one. 0.55 is the default because it's where junk falls and useful items hold.

`minCharsToArchive` also decides how many candidates a request asks about, and so how many calls a scoring needs. Raise it and fewer outputs are archived, but more of them stay whole in context.

Set `minCharsToArchive` well below about 400 and a stub can be longer than the text it replaced, which grows the context it was meant to shrink. The stub's framing costs a few hundred characters.

`classifierTimeoutMs` bounds one scoring, across every call it makes. Each call gets the time remaining. If they haven't all answered by then, the request goes out without recall. `5000` is about fourteen times the slowest of the ten single calls measured before requests were split. The slowest split request measured took 4,037 ms across 62 calls. The margin is there because the archive grows with the branch. Set it too low and a large archive turns into a recall outage that looks like recall not working. Set it huge and a classifier that's down adds that wait to every new user message, silently after the first warning. The range stops at 2147483647 because above it Node warns and fires the timer after 1 ms, which would make every call fail.

`jeffersonInstruments` turns off the sending and nothing else. While taiknr is active, staging, settlement, hydration, recall and the round records carry on, and only the declaration and the pushed figures go away. `enabled` still stops all of it. [Showing the figures](#showing-the-figures) says what the switch does to a figure already on screen and how a listed-model start gets its opening snapshot; [What each figure means](how-it-works.md#what-each-figure-means) says what each one is.

The four `conversationSummary*` fields are covered under [Conversation summary](#conversation-summary), including what the summary costs and what it sends.

### Which value wins

Each field resolves on its own: the built-in default, then the agent file's value, then the project file's value. The nearest file that sets a field wins, and the files behind it still supply what it leaves out. A trusted project file holding `{"enabled": false}` turns taiknr off for that project and keeps the agent file's other values.

A closer `disabledModels` list replaces the whole list from the layer behind it; the lists are not merged. If the project file omits the key, the agent file's list applies. A project list of `[]` clears only the model exclusions, leaving every other setting alone. Each supplied file is validated on its own before layering, so a valid project list does not hide a malformed agent list. The default `[]` disables no models; it does not override `enabled: false` or a rejected config.

### When the files are read

At every session start: a new `pi` process, `/new`, `/resume`, `/fork` or `/reload`. An edit made mid-session takes effect at the next start and not before. Nothing watches the files. Selecting another model re-evaluates the list already resolved for the session; it does not re-read either file.

### Agent awareness

The fixed agent-awareness system-prompt section has no setting of its own. It follows effective activation: an eligible preparation contributes it even with an empty archive, while unresolved or rejected config, `enabled: false`, a listed model, pending activation or a failed restore withholds it. A prepared run keeps that decision through retries, continuations, steers and model switches. Pi compares the contribution with the active branch and adds, replaces or removes the section only when its effective value changes. [Agent awareness](how-it-works.md#agent-awareness) has the composition, delivery and cost rules.

### Turning it off

`"enabled": false` makes taiknr do nothing for that session: no staging, no settlement, no hydration, no recall, no classifier calls, no summary and no figures sent. At the next run preparation, taiknr also stops contributing the agent-awareness section, and Pi records one removal if the branch previously carried it and no other extension supplies a section under the same key; repeated inactive preparations record no second removal. Anything stubbed before you turned it off stays stubbed until it is back on. A valid off is silent, because a switch you set yourself needs no announcement.

To flip it today, edit the file and run `/reload`. `/taiknr on` and `/taiknr off` arrive with the status command.

`/reload` starts the session again, so the archive is rebuilt when taiknr comes back on. A flip without one wouldn't rebuild it. A `/tree` jump taken while taiknr was off leaves an archive that no longer matches the branch, until the next `/tree` or `/compact` repairs it. That gap belongs to the status card.

### Leaving one model out

List a model when its cache pricing or cache behavior leaves little or no saving after taiknr's cache rewrites. You decide which models belong in `disabledModels`; taiknr adds no exclusions itself.

A rejected config or `enabled: false` takes precedence over a model listing. Otherwise, a listed model closes operational admission while leaving `enabled` true. It stages and settles nothing, installs no operational archive, recalls nothing, starts no classifier or summary call, edits no payload and writes no taiknr records. Outputs already stubbed stay stubbed. Outputs produced while the model is listed are not archived retrospectively; items staged before the gap keep their original text and wait for the next eligible settlement. With valid, enabled config and publishing on, a session that starts listed still publishes one opening snapshot; [Showing the figures](#showing-the-figures) has that publication and freeze rule.

Switching to a listed model takes effect immediately, even during a turn. Taiknr cancels recall scoring and a summary in flight without aborting Pi's response. If scoring was running with publishing on, the deciding indicator clears once; every other footer figure keeps its last reported value until taiknr becomes active again. Switching back to an unlisted model activates at once while Pi is idle, or at the next turn if a turn is under way. Activation restores the current branch before work resumes and before any display refresh. With publishing on, that refresh reuses a listed start's declaration rather than declaring again. Switching between two unlisted models preserves work, and switching between two listed models starts none.

Agent awareness follows the same admission boundary. A preparation while listed contributes no section, and Pi removes a previously effective one once, on the same terms as [turning taiknr off](#turning-it-off). The next active preparation contributes it again. A mid-run switch does not change the decision already made for that run, so a pending preparation can omit the section even though operations activate at the first turn.

Use `/taiknr session`, not a frozen footer, to check current activation. An active session gets its figures. A listed selection gets one status line naming the current model and the effective list:

```text
taiknr is not active: <provider>/<id> is listed in disabledModels. Switch models, or remove it from the effective list and run /reload.
```

After a mid-turn switch back to an unlisted model, the command says taiknr is waiting for the next turn. If activation's branch restore fails, the command points to the extension error and tells you to run `/reload` while idle or start a new session; changing models alone does not retry the restore.

### A broken file stops taiknr for the session

A file that can't be read or parsed, or that fails a field's rule, is reported once at session start. taiknr then does nothing until the file is fixed. Nothing falls back to the defaults or to the other file. The report names the file, the field where one applies, the reason, and then the recovery step:

```text
/Users/you/.pi/agent/pi-taiknr.json: decisionThreshold: must be <= 1; fix the file, then run /reload or start a new session
```

Two cases aren't errors: a missing file is silent, and so is a project config directory that turns out to be a regular file. An entry that exists but can't be read is an error, not a missing file. That covers a dangling symlink, a directory where the file belongs, and a permission denial.

A UTF-8 byte-order mark before the JSON is fine. A file holding only whitespace is not.

## Conversation summary

Off by default. A summary can make recall choose better. It also costs money on every admitted run it summarizes, and it sends your conversation to a second provider. Turning it on is a choice about both.

What it changes, at the shipped defaults, measured with a summary written after each response:

| | Recalled per request | Irrelevant | Related | Precision | Per top-level message | Top-level precision |
|---|---:|---:|---:|---:|---:|---:|
| No summary (default) | 9.36 | 2.39 | 6.97 | 0.74 | 1.91 | 0.86 |
| Summary on | 9.61 | 1.94 | 7.67 | 0.80 | 3.19 | 0.94 |
| Summary on, thinking off | 8.17 | 2.70 | 5.48 | 0.67 | 1.33 | 0.79 |

Read those rows as single measurements, not tight bounds. The steadiest gain is how well the summary ranks top-level results. On two runs, a related top-level item outranked an unrelated one about 0.85 and 0.88 of the time, against about 0.70 without a summary. The extra top-level volume rests on one labelled item in the measured set. Without that item, the summary brings back fewer top-level related items than no summary does, at 0.50 and at 0.55. Its precision on all requests stays within 0.02 of no summary's.

Three things to know before you turn it on:

- **It costs $0.0017 a response and about three seconds of a background call**, at the default thinking level. You pay that on every admitted, unrevoked settled run, whether or not the next message uses the summary.
- **You never wait for it.** It's written after the response reaches you, so a slow summarizer delays nothing, and a new user message cancels one still in flight. A summary is used only by a request whose newest assistant message is the one it was written for. A late summary, or one written for another branch, falls back to scoring without one. It's kept in the session file, so a resume or a `/tree` jump picks up the last one that still matches.
- **A listed model stops it.** No summary starts while taiknr is inactive, and switching to a listed model cancels one in flight. Produced text stays private until its write is still authorized and its session entry append succeeds; only then can recall use it.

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

- `off` measured worse than no summary at all. Turning thinking off isn't a cheap version of the feature. It's a way to spend the same money on a worse recall.
- A level your model doesn't offer runs at whatever level pi picks for that model, which can be higher than the one you set. On the example pair, `medium` runs as `high`, because that model has no medium level.

If the summarizer can't be used while its write remains authorized, taiknr shows one warning for the session, naming the settings to fix. That covers a model that doesn't resolve, a provider with no credentials, and a call that returns an error. The warning is separate from recall's, so a later classifier failure still warns. A summary in the wrong format is dropped without a warning.

## Showing the figures

With valid, enabled config and publishing on, taiknr declares nineteen variables once per Jefferson provider lifetime, at a listed-model start or after a successful eligible restore, and immediately pushes one value for each. It keeps those figures current while active and renders none of them. Each one is a variable named `$taiknr.<name>`, so it goes in any pi-jefferson instrument's format: `"format": "$taiknr.tokensHeldBack tok held back"`, or `$bar(taiknr.contextPercent)` to draw one as a bar. taiknr declares no instrument of its own. Which instrument carries a figure, where its row sits, its label and its colour are all yours to set in `~/.pi/agent/pi-jefferson.json`.

This needs pi 1.5.2 or later, and pi-jefferson 0.17.0 or later, the first release with shared variables and custom instruments. Without pi-jefferson, the posts reach no listener: no row appears, nothing throws, and nothing else changes. With an older pi-jefferson, the registration is refused with one warning, and the footer shows nothing from taiknr.

Publishing is on by default. `jeffersonInstruments` stops the sending and leaves stubbing, settlement, hydration, recall and the records exactly as they are. An eligible start with no installed display declares only after a successful operational restore. A listed-model start declares at session start and immediately pushes the complete opening figures and idle indicator while operational admission stays closed. The opening uses the ordinary current-branch and whole-file calculations, including saved history, without installing operational state or admitting work; [What each figure means](how-it-works.md#what-each-figure-means) has the scopes and calculation. `/taiknr session` still reports the listed session as inactive.

After that opening, prompts, responses, navigation, compaction, listed-to-listed switches and a pending next-turn activation send no further updates. An active-to-listed switch during scoring still sends the one ordered deciding-indicator clear. A successful activation restores and commits before refreshing every value through the existing installation, without another declaration; a mid-turn return waits for the next turn.

Publication failures stay separate from activation restore failures. If opening calculation or composition throws after registration, the error escapes to Pi, which reports a publication error naming the selected model; taiknr sends no figure or idle updates. An error that escapes during the push itself can leave partial values and produces the same Pi report. The display adapter catches every registration and update bus send failure silently, so those failures produce no Pi publication error. Taiknr keeps the installation, substitutes no values, attempts no second declaration or retry while listed, and does not latch a restore failure. Switch to an eligible model for a successful refresh, or run `/reload` while idle; if the registration itself was not delivered, reloading is the recovery. A failed eligible restore sends no activation publication and leaves an earlier opening untouched. `/taiknr session` reports operational status, not Jefferson delivery.

The four instruments an earlier version registered are gone, and the names below replace them:

| Retired instrument | What to use instead |
|---|---|
| `taiknr.context` | `$taiknr.contextTokens` and `$taiknr.contextPercent`, with Jefferson's own `$contextWindow` for the window. `contextInTurn`, `historyBefore`, `totalContext` and the uncalibrated `~` flag have no successor. |
| `taiknr.archive` | `$taiknr.sizesMeasured` and `$taiknr.sizesEstimated`. The old item and archive totals (`archiveItems`, `archiveWithheld`, `archiveStubbed`) have no successor. |
| `taiknr.savings` | `$taiknr.tokensHeldBackTurn`, `$taiknr.tokensHeldBack`, `$taiknr.stubSavingDollars`, `$taiknr.rewriteDollars`, `$taiknr.recallDollars`, `$taiknr.savingDollars`, `$taiknr.spendDollars`, `$taiknr.trueTotalDollars`, `$taiknr.taiknrLessTotalDollars`, `$taiknr.unreportedCalls`, `$taiknr.unpricedCalls` and `$taiknr.stubActiveTurns`. |
| `taiknr.recall` | `$taiknr.recallRunning` and `$taiknr.recallIds`. |

None of them is a ratio between two estimators any more, and no flag says how well calibrated a figure is. Every one comes from pi's own numbers (ADR 0014).

What each figure means, and how the dollars are worked out, is in [How taiknr works](how-it-works.md#what-each-figure-means).

### An example row

Copy this into `~/.pi/agent/pi-jefferson.json`. taiknr declares variables but no instrument, so each entry here is one of Jefferson's own instruments, set up to show taiknr's figures. How the rows land is your choice.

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
- A misspelt variable, an option the instrument can't take, or a format Jefferson can't parse is refused, with one warning naming what it can. pi-jefferson's configuration page lists every one of those warnings.

These settings follow pi-jefferson's documented configuration for the shared-variables release. They haven't been run through that release's reader, because the release isn't out yet. The first live check is a TUI session.

### Turning publishing off

`"jeffersonInstruments": false` stops the sending and nothing else. No variable is declared and no figure is pushed. While taiknr is active, staging, settlement, hydration, recall and the round records carry on as before, and `/taiknr session` reports the same figures. `"enabled": false` still stops everything, publishing included.

Taiknr reads the resolved switch once, at its first display initialization: during a valid, enabled listed-model session start, or after a successful restore on an eligible start. As with every other setting, changing the file takes effect only after `/reload` or another session start. A listed start with the switch off performs no display-only branch, file or usage read, declares nothing and pushes nothing; operational admission stays closed. Later activation reuses the resulting installation or declined outcome rather than reading the switch again.

Becoming inactive does not clear figures Jefferson already shows. A listed model leaves them at their last reported values, apart from the one deciding-indicator clear, and a later activation refreshes them. Jefferson clears a field only when the session shuts down. Nothing in taiknr reads a pushed figure back, so a frozen row is only ever stale to the person reading it.

## Upgrading, and rolling back

Agent awareness needs no config edit and adds no key for an older loader to reject. After an upgrade, an existing conversation gains the fixed `taiknr` section at its next eligible run preparation. Later eligible preparations offer the same bytes, and Pi writes no second addition while the replayed section is unchanged. Depending on the route, Pi can carry the addition later in the conversation or rebuild the cached head once. As a main-model system section, its ordinary input or cached-read cost stays in pi's total, and the transition is not a rewrite taiknr caused; [What agent awareness costs](how-it-works.md#what-agent-awareness-costs) has the accounting boundary.

Rolling back past the awareness feature or uninstalling taiknr omits the contribution at the next run preparation. As with `enabled: false` or a listed model, Pi removes a formerly effective section once and records nothing further on repeated omissions. Historical system messages stay in the session, taiknr writes no awareness-specific record to migrate, and no awareness-specific config key needs removal; the older-version rules below still apply. Reinstalling or returning to an eligible version adds the section at the next active preparation.

The figures change moves taiknr to pi-jefferson's shared variables, replaces the four `taiknr.*` instruments, and starts recording the metrics in the session file. Four things follow:

- The figures need no config edit: `jeffersonInstruments` keeps its name. `disabledModels` is optional, but older versions reject it as an unknown field. Before adding it to a shared config, load a version that supports it in every installation that reads those files.
- pi-jefferson must be 0.17.0 or later. An older Jefferson refuses taiknr's registration with one warning, and its footer shows nothing from taiknr.
- The figures cover the rounds recorded since the upgrade. A session recorded before it has no round records, so its totals begin there. An archived item from before it is sized from the text it carries, and counted as estimated.
- The summary's text is kept in the session file, so a resumed session can score its first message with one.

An earlier upgrade changed three things no setting asked for: the default classifier model became `typesafe/jev-1.14`, the default threshold became `0.55`, and the classifier started receiving the first 600 characters of each archived output. A `decisionThreshold` or `defaultDecisionModel` you set yourself keeps applying.

To roll back past that upgrade, remove the four `conversationSummary*` fields from both config files **before** installing the older version. The older loader rejects a key it doesn't know, and a rejected load turns taiknr off for the session. Nothing else needs undoing. Stubs settled before the upgrade keep the argument summaries they were settled with, because a settled stub is never rewritten.

Going back from the figures change needs no figures-related edit. The older taiknr reads the session file without seeing its entries, and the figures lose the rounds recorded under it. If either config file sets `disabledModels`, remove that key from every file the older runtime reads, shadowed layers included, before loading it. Removing the key neither changes `enabled` nor rewrites stubs, round records, predecessor entries or summaries.
