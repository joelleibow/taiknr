# 0015. Omit Raw Text from Side-Store Entries and Rebuild It from Tool Results

## Status

Accepted. Narrows [0004](0004-persist-side-store-records-as-bare-item-arrays.md)'s `rawText` clause and rejection of text-less items, and narrows [0013](0013-persist-a-rounds-metrics-in-taiknrs-own-entries.md)'s sentence "The side-store entry stays the only place an archived output's text is copied to." Both records stay Accepted with their bodies unchanged.

## Context

Across 2,118 real session files holding 95,552 archived items (2,820 MB total), `taiknr-side-store` entries took 809 MB (28.7%), and `rawText` alone took 756 MB (26.8% of all session bytes and 93.4% of side-store bytes, with single lines up to 4.97 MB).

Pi leaves every original `toolResult` entry untouched in its session JSONL across resume, `/tree`, forks, clones, exports, and compaction, and taiknr's archived item `id` is that `toolResult` entry's `id`. Measuring all 95,552 archived items against the `toolResult` entry of the same `id` in their file (every one an ancestor of its side-store record, including 3,244 pre-compaction placements) and joining `message.content` with staging's rule matched the stored `rawText` for 95,552 of 95,552 items.

On 2026-12-05, Joel ruled (recorded as D1 from his framing) that taiknr should stop saving `rawText` a second time, look the text up when rebuilding its archive, and keep loading older records that carry `rawText`. That revises the `rawText` half of the earlier `archive-stubbing` council ruling (A2), which had kept `rawText` alongside `stub` and logged the 2x storage cost. Here, the `id` stands in for `rawText` alone; `stub`, `stubSize`, `outputSize`, `measured`, `cacheWriteCost`, and `stubbedAtTurn` stay persisted because the stub builder changes over time (so a recomputed stub would miss persisted `context_edit` checks) and Joel's typed rulings keep sizes and measured costs stored once.

This record answers the three objections ADR 0004 raised against text-less items:

- Staging and hydration share one join rule over text blocks, so the read path introduces no second copy of the write path's rule.
- Every persisted item keeps its `stub`, so changing the stub builder never causes drift against stored `context_edit` entries.
- Hydration reads the text from pi's immutable `toolResult` entry on the active branch rather than recomputing a derived field.

Three alternatives were rejected: renegotiating `taiknr-side-store` in place (either `rawText: ""` or dropping the key makes older builds recall empty text or skip whole batches, breaking ADR 0004); reading text lazily during recall (defers lookup past archive rebuild and pulls branch awareness into recall); and re-joining per request in eligibility checks (rebuilds archived text on every request, turn end, and figure push).

## Decision

**New settlements write `taiknr-archive-batch` (`TAIKNR_ARCHIVE_BATCH_TYPE`) and never `taiknr-side-store` (`TAIKNR_SIDE_STORE_TYPE`).** Per ADR 0004, `taiknr-side-store` is never renegotiated in place; it stays read-only forever so older sessions load without rewriting any file on disk. Settlement still drafts the `taiknr-archive-batch` entry ahead of its `context_edit` drafts as a bare non-empty array.

**Each `taiknr-archive-batch` item omits `rawText` and copies only defined keys from `ARCHIVE_BATCH_ITEM_KEYS`.** The frozen key list holds required `id`, `toolName`, `argsSummary`, `isError`, `stub`, `stubSize`, `outputSize`, and `measured`, plus optional `cacheWriteCost` and `stubbedAtTurn` (kept when present and omitted when unset). `rawText` is never written as an own property. Entry-level validity carries over from ADR 0004: an entry whose `data` is not a non-empty array of plain objects carrying non-empty string `id`, string `toolName`, `argsSummary`, and `stub`, and boolean `isError` is skipped whole. Unnamed properties remain tolerated (any stray `rawText` on a `taiknr-archive-batch` item is ignored in favor of the rebuilt text), and missing or malformed metrics fall back all-or-nothing to hydration-time sizing across both entry types.

**Hydration rebuilds `rawText` from `getBranch()` in one pass and skips unresolved items before the fold.** On `session_start`, `session_tree`, and `session_compact`, hydration indexes the active branch's raw `toolResult` entries by entry `id` (never projected context and never file-wide `getEntry()`) and joins each `taiknr-archive-batch` item's matching `message.content`. Legacy `taiknr-side-store` items keep their inline `rawText` without joining. A `taiknr-archive-batch` item with no matching active-branch `toolResult`, non-array `content`, or an empty joined string (`""`) drops silently on its own before the store's fold (omitting an entry if all its items drop), so an earlier resolved legacy item for the same `id` stands; both entry types then fold root-to-leaf so the nearest-leaf resolved item wins. Non-array `content` and malformed block members are treated without throwing across the restore path.

**Per-request recall eligibility stays text-less across both entry types.** It reads both `taiknr-side-store` and `taiknr-archive-batch` records through the shared shape check without reading `message.content` or joining text, admitting an item when its `toolResult` entry is on `getBranch()` and the latest `context_edit` carries its stored `stub` as the first content block.

**Format invariant: `rawText` equals the untransformed text-block join over the `toolResult` entry's `message.content`.** When `message.content` holds any non-empty text block (a non-null object with `type === "text"` and string `text`), staging and hydration join all text blocks with `\n`, empty text blocks included, and yield `""` otherwise; staging copies that string to `rawText` unchanged. Changing that join rule or transforming the joined text before archiving is a shape break requiring a new custom type under ADR 0004. No separate integrity field such as length is stored, because stubs already carry `(n chars, m lines)` and no reader would accept a mismatch.

## Consequences

**Easier:**

- New settlements drop `rawText` from side-store entries, removing the copy that accounted for 93.4% of side-store bytes and 26.8% of total session bytes in the measured corpus while keeping `stub`, sizes, and measured costs intact.
- Branches holding both `taiknr-side-store` and `taiknr-archive-batch` entries fold in one root-to-leaf pass with no data migration and no rewrite of historical files.
- Per-request eligibility reads both entry types without touching `message.content` or joining text.

**More difficult:**

- Existing session files do not shrink, because pi session files are append-only and legacy `taiknr-side-store` entries stay on disk as written.
- Opening a session written after this change with an older `taiknr` matches ADR 0013's downgrade trade-off: the older build ignores `taiknr-archive-batch` entries, stubs remain in model context because pi owns `context_edit` entries, `/tree` still displays the raw tool outputs, and archived outputs under the new type cannot be recalled. Symptom: a stub in context that never expands via recall. Lookup: inspect the session JSONL for `"customType":"taiknr-archive-batch"` entries ignored by the older build.
- An unresolved `taiknr-archive-batch` item (missing `toolResult`, non-array `content`, or empty joined text in a hand-edited session) drops silently with no warning, counter, or report line; the only traces are smaller `sizesMeasured` / `sizesEstimated` counts and a smaller `$taiknr.tokensHeldBack`.
- Hydration trusts pi's persisted `toolResult` entry (`getBranch()` in memory during a live process, JSONL after reload); an extension mutating `turn_end` tool results in place after persistence without updating the file would diverge after reload (0 of 95,552 measured).
- The frozen key list (`id`, `toolName`, `argsSummary`, `isError`, `stub`, `stubSize`, `outputSize`, `measured`, `cacheWriteCost`, `stubbedAtTurn`) and the text-block join rule are on-disk contracts; altering either requires a new custom type under ADR 0004.
