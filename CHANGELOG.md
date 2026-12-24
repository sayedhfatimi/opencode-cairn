# Changelog

All notable changes to `@sayedhfatimi/opencode-cairn` are documented in this file.

## 0.12.0 (2026-12-24)

Sweep of the 2026-12-24 review. Requires `@sayedhfatimi/cairn` `^0.13.0`. **Model-visible bytes change:** restored archive text is fenced (below), so the first request after upgrading that carries a restored span rewrites the cache from it. **Persisted bytes:** every cursor written now carries `"converterVersion": 1`.

### Model-visible changes

- **Restored spans are fenced (R6-02).** Every line of a span restored into the Zone 4 envelope is written as `| ` + line with cairn's `fenceLines` (a line ends wherever cairn's `toSingleLine` breaks lines, so a lone `\r` or U+2028 can't start one), in the projection and in the blocked-request fallback alike, so archived text can't forge a pin or close `<cairn_working_context>`. The `[RESTORED ARCHIVE <ref>]:` header is unchanged. Five golden fixtures changed.

### Fixes

- **A human close during a busy run keeps the run in view (R4-01).** A `/cairn close` or `/cairn abandon` steered in between two steps of a busy run used to make the run's next request empty and archive the rest of the run nowhere. The plugin now tracks runs in flight (the `experimental.step` and `experimental.idle` hooks and the session status and execution events): such a close starts the next task at the run's prompt, and is refused, with nothing written, when that run opened the active task. A request whose task boundary is at the end of the list is sent with the task-boundary notice instead of no messages. **Clock assumption:** run start and end times compare the plugin's clock with the host events' creation times, which assumes both run on one machine; late events for an earlier run are ignored.
- **Partly answered and running tool calls are archived as exchanges (R4-03).** A call with no result gets cairn's `ABORTED_TOOL_RESULT_TEXT` as an error result; a running call takes its final result from a later tool message when one is in view, else its running result. A final result that arrives after the exchange was recorded stays out of the archive (recording is append-only).
- **Logs written by the 0.8.3–0.11.0 converter are reconciled, not re-recorded (converter version 1).** Such a log is reconciled like any other: an exchange the old converter wrote differently in the active task (a running call recorded as its preamble text only) is withdrawn and recorded again **once**; closed tasks are never withdrawn, and closed turns in the old form are still recognised.
- **A revert across a compaction span no longer fails open (RX-01).** A log with a `CompactionRecorded` (written by 0.2.x) made every hook after an edit at or before a compacted turn fail open until `/cairn reset`; reconcile now leaves compacted turns out (cairn's `ReconcileOptions.compacted`), and the close sync tolerates a refused withdrawal.
- **A lost era cut is recovered on every sync path (R4-02),** not only on the context hook with a compaction pending, so a lost cursor write after an era change no longer records the new era twice.
- **`/cairn reset` never leaves a cursor without its stream (R6-01),** and a parent's reset drops the Zones 2–3 snapshots its idle children keep, so they stop sending the cleared plan and stubs (R6-03).
- **When the context hook fails open it still strips the `/cairn` control notices** from the request, best effort (RX-02). Older OpenCode releases of the plugin still send those notices to the model when they fail open.

### Dependencies

- `@sayedhfatimi/cairn` floor raised to `^0.13.0` (RX-03): the plugin uses its `fenceLines`, `ReconcileOptions.compacted` / `compactedTurnIds` and `ABORTED_TOOL_RESULT_TEXT`, and cairn 0.12.0's wider `toSingleLine`.

### Docs

- The 0.10.0 downgrade note and the 0.11.0 migration wording are corrected (R1-02): an older cairn fails open only when it must replay past a `TurnsWithdrawn` event, and a v0.10 stream is migrated in several segment writes, then one committing head write.

## 0.11.0 (2026-12-23)

Sweep of open tracker items. Still on `@sayedhfatimi/cairn` `^0.11.0`. **Persisted format change and downgrade note:** the event log is stored in segments (below). opencode-cairn 0.3.0–0.10.0 reads the new layout as a corrupt stream and fails open (full history, a warning on every request) until `/cairn reset`; don't downgrade below 0.3.0 without a `/cairn reset` first.

### Changed (storage)

- **The OpenCode event stream is segmented (R4-07).** A session's log is stored as a head at `cairn:stream:<sid>` plus segments at `cairn:stream-seg:<sid>:<n>` (at most 64 events or 128 KiB each), so an append rewrites only the last segment instead of the whole stream. A v0.10 stream is migrated on its first read or append: its segments are written first, then one head write commits the migration. In a 1,000-step benchmark with 8 KB tool outputs, stream writes fell from about 9.9 GB to 146 MB; cold resume is unchanged.
- **Automatic snapshots stop.** Existing snapshots are still used when present.
- `/cairn reset` removes the stream head first, so a reset that crashes part-way leaves only unread segments behind.

### Fixes

- **`summarizerModel` is validated on every options path:** it must be a plain object with non-blank `providerID` and `id`, and `variant`, if set, a non-blank string. An invalid value is dropped; `null`, which used to reach OpenCode as `model: null`, is now ignored. The public type gains `variant?: string`.

### Docs

- `summarizerModel` currently has no effect: the plugin runs only Stage-1 masking and never calls its summarizer. The docs now say so.

### CI

- A second job checks the plugin against the newest `@sayedhfatimi/cairn` matching its range.

## 0.10.0 (2026-12-23)

Review sweep, phase 2: history sync. **Now depends on `@sayedhfatimi/cairn` `^0.11.0`**, and with it brings in cairn 0.10.0's changes (see cairn's changelog). **Downgrade note:** once a session has withdrawn turns, opencode-cairn 0.9.0 or earlier can't replay its log and fails open (cairn stops shaping that session). An older cairn fails open only when it has to replay past a `TurnsWithdrawn` event: a state snapshot written after the last withdrawal (this release writes one every 25 events) loads without error, withdrawn turns included, so the older plugin keeps shaping the session and can still restore and count the withdrawn turns.

### Fixes

- Every path that records OpenCode history (the message hook, the close, the sync before compaction, the host-transcript archive) now reconciles the history against cairn's log, so a message is recorded once however often a hook runs (RX-03).
- A revert or edit of earlier messages withdraws the recorded turns from the point where the history diverged, and closed tasks stay pruned (R4-01, R4-02). Rewrites that OpenCode or another plugin makes on every request, such as clearing old tool output, count as drift rather than a revert.
- A compaction is confirmed on the next hook before cairn relies on it, so the compaction summary is never hidden from the model (R4-03, new cursor key `compactionPending`). Messages that survive a compaction are recorded again in order.
- A close no longer archives the same messages twice, and a model close finds the prompt it keeps for the next task by its content.
- If the sync before compaction fails, the compaction prompt still keeps Zones 2–3 and the guard.

### Changed (model-visible)

- Model-written text in Zones 2–3 and in `/cairn inspect` / `cairn_inspect` (pins, stubs, a plan proposal's reason) is rendered on one line (R4-04).

### Removed

- `CairnSessionManager.syncBeforeCompaction` and `resetCursorAfterCompaction`; use `prepareCompaction`.

## 0.9.0 (2026-12-23)

Review sweep, phase 1.

### Fixes

- Auto-masking now wakes a session that never ran `/cairn` once it passes `budget.compactionThreshold`. Before, such a session was passed through untouched however long it grew.
- Child subagents see a per-task snapshot of the parent's Zones 2–3 instead of nothing.
- In human mode, the first close archives the task before pruning. After a restart it fetches the host transcript to do so, and it refuses the close when there is nothing it can archive. A host-archived close is archived once.
- Messages not yet synced are archived before compaction.
- Background results are matched in linear time.
- A model-catalog miss is no longer cached for the life of the process.

### Changed

- The context window comes from OpenCode's model catalog (`limit.input`, else `limit.context`); `defaultContextWindow` applies only when the catalog gives no limit.
- `coldCacheMode: "confirm"`: the cold request OpenCode sends anyway now counts as acknowledged, so later steps are warm. The advisory stays on that request.

### Changed (model-visible)

- A second `cairn_close_task` or `cairn_abandon_task` in the same assistant message is rejected with an error telling the model to close the active task in a later message.

## 0.8.3 (2026-12-22)

### Fixes

- Options passed in code (`optionsOverride`) and options handed straight to the session manager follow the same rules as `opencode.jsonc`: an invalid value is ignored and the config value, else the default, applies. Before, an invalid `controllerMode` override made `/cairn` commands fail, and an invalid `approvalMode` or `coldCacheMode` was persisted, so snapshots were rejected and each resume replayed the full log.

### Changed

- `autoMask` and `setCacheAffinity` must be booleans. **`autoMask: 0`, `""` or `null` used to turn masking off and now leave the config value or the default (on).**
- A `budget` override merges field by field over the config budget, as in pi-cairn, instead of replacing it.
- An override set to `undefined` no longer clears the config value (including `summarizerModel`).

## 0.8.2 (2026-12-22)

### Fixes

- An invalid `approvalMode`, `coldCacheMode` or `zone23Placement` in the plugin options is now ignored and the default applies. Before, an invalid approval or cold-cache mode was persisted in `SessionOpened`, so every snapshot was rejected, each resume replayed the full event log, and inspect showed the invalid mode.
- `defaultCacheTTLMs` accepts only a finite number `> 0`, as in pi-cairn. **A config with `defaultCacheTTLMs: 0` now gets the 5-minute default**, and an invalid programmatic override falls back to the `opencode.jsonc` value.

### Changed (model-visible)

- `/cairn inspect` and `cairn_inspect` show a pending plan proposal's `(reason: …)`, matching pi-cairn.

## 0.8.1 (2026-12-21)

### Fixes

- After a task closes, the fallback `archiveRef` (used only when the closed task's stub is not found in state) is now the ref core writes for that task, `makeArchiveRef(sessionId, closedTaskId)`, instead of the one-segment `cairn://<sessionId>`, which `parseArchiveRef` and `cairn_restore` reject. With today's core the stub is always found, so this path was latent. The result field `archiveRef` is now typed `ArchiveRef` (still assignable to `string`).

### CI

- CI now checks that `scripts/quality-suite.ts` stays identical (from line 2) to the copy in `pi-cairn`.

## 0.8.0 (2026-12-21)

Refactor pass 1. No behaviour change: tool names, descriptions and schemas, Zone 2–4 text, nudges, tool results, `/cairn` output and stored `cairn:cursor:*` records are byte-identical to 0.7.0 (pinned by golden tests generated from 0.7.0, and by a 460-session base-vs-head differential run).

### Dependencies

- Upgraded to `@sayedhfatimi/cairn@^0.9.0` and adopted its shared primitives in place of the plugin's private copies: `sanitizeIdSegment`, `sanitizeBudgetPatch`, `KeyedMutex`, `inferCacheWriteToReadRatio` / `ProjectionPassthroughAdapter` (behind `OpenCodeProviderAdapter`, still `id: "opencode"`), `formatRestoreToolResult`, `extractLegacyRestoreIds`, `isCairnRestoreToolName`, the cursor helpers, the mode tuples, `CAIRN_TOOL_NAMES` and `PROVISIONAL_MARKER`.

### Exports

- Added type exports: `CloseAndAdvanceTaskParams`, `CloseAndAdvanceTaskResult`, `FormatInspectionOptions`, `InheritParentContextMode`, `InheritedParentContext`, `InheritedSessionInspection`, `OpenCodeInspection`, `ProjectContextParams`, `ProjectInheritedParentContextParams`, `SystemPart`, `TrailingAssistantFetcher`. No export removed or renamed.

### Internals

- `projector.ts` split into `opencode-messages`, `zone-render`, `stage1-masks` and `pressure-nudge` modules; the `projector` ↔ `session-manager` import cycle is gone. Options and defaults resolve in one `config.ts`; tools and `/cairn` commands share their boilerplate helpers.
- Private member names in the shipped types changed (`OpenCodeStorageSessionStore`, `CairnSessionManager`); only a subclass declaring a member of the same name would notice. `new OpenCodeProviderAdapter(undefined)` and tool inputs of `null`/`undefined` (rejected by the schema first) still throw `TypeError`, with different wording.
- Tooling: `exactOptionalPropertyTypes` on, `lib: ["ES2022"]`, Biome import organising, `.env*` ignored; added `CLAUDE.md`.

## 0.7.0 (2026-12-21)

### Features & Behavior Changes

- **Default `controllerMode` changed to `"autonomous"` (`src/types.ts`, `src/session-manager.ts`, `README.md`):**
  - Out of the box, `opencode-cairn` now enables autonomous context management (`cairn_pin`, `cairn_unpin`, `cairn_supersede_pin`, `cairn_close_task`, `cairn_abandon_task`, plus KV-cache-safe Zone 4 pressure nudges) with zero configuration while keeping idle sessions below `zone4NudgeThreshold` zero-storage and hard-protecting human Pins in core `fold()`.
  - Explicit `"human"` mode (`"controllerMode": "human"` in `opencode.jsonc` or `/cairn controller human`) remains available for strict manual control with zero extra Zone 1 tool-schema tokens.
- **Rolling-progress `[MODEL]` pin hygiene (`src/tools.ts`, upgraded to `@sayedhfatimi/cairn@^0.8.1`):**
  - When `>= 3` active `[MODEL]` pins exist, `cairn_pin` and `cairn_close_task` (in `"autonomous"` mode) append a bounded listing (up to 10 pins + overflow notice, excluding human pins) with exact `pinId`s and a tip to use `cairn_supersede_pin` / `cairn_unpin` instead of stacking duplicate progress pins.
- **Single-turn subagent sub-phase closing guidance (`src/projector.ts`, `src/tools.ts`):**
  - When the Zone 4 pressure nudge anchors on a `6+` post-user `tool` / `<background-result>` fallback tail (long single-prompt loops / subagents), appends deterministic guidance clarifying that calling `cairn_close_task` after a completed evidence/research sub-phase keeps the worker in the same turn with a clean window.
- **Tests:** Updated and expanded `tests/autonomous-and-inheritance.test.ts` (**22/22 tests, 264 assertions passing**).

## 0.6.0 (2026-12-20)

### Features

- **Upgraded to `@sayedhfatimi/cairn@^0.8.0` with KV-cache-safe in-loop Zone 4 pressure nudge (`src/types.ts`, `src/storage-store.ts`, `src/session-manager.ts`, `src/plugin.ts`, `src/projector.ts`):**
  - Anchors `Zone4PressureAdvisory` (`<cairn_advisory>`) **at most once per task** in place on the brand-new trusted `user` turn boundary (falling back to text/content `tool` messages only after 6+ post-user messages in long single-prompt loops, skipping non-nudgeable JSON-only tool results). Earlier cached turns are never mutated, and subsequent turns in the same task stay 100% byte-identical for provider KV caches.
  - Automatically wakes idle `"reversible"` / `"autonomous"` sessions once live Zone 4 working tokens reach `zone4NudgeThreshold` (default 75% of `compactionThreshold` = `36,000` tokens; `0` disables) on a nudgeable tail, while keeping default `"human"` sessions and sub-threshold idle sessions 100% zero-storage and untouched.
  - Whitelisted `budget.zone4NudgeThreshold` in `sanitizeBudgetPatch`, persisted `(nudgedTaskId, nudgedMsgIndex, nudgedMessage)` and `turnSeqFloor` cleanly in `OpenCodeStorageSessionStore`, cleared anchors on `cairn_close_task`, OpenCode compaction, history shrink, or mid-task mode downgrade (`"human"` / `"reversible"`), prevented nudge-awakened children from shadowing ancestor Zones 2–3 from grandchild subagents, and surfaced the active nudge threshold in `/cairn inspect`.
- **Tests:** Extended `tests/autonomous-and-inheritance.test.ts` covering human zero-harm, idle wake-up, user-boundary preference & 6+ single-turn fallback, KV-cache byte-identity, close/compaction/downgrade resets, JSON-only tail skip, and grandchild inheritance (**22/22 tests, 251 assertions passing**).

## 0.5.0 (2026-12-20)

### Features

- **Upgraded to `@sayedhfatimi/cairn@^0.7.0` with 3-tier opt-in `controllerMode` (`src/types.ts`, `src/tools.ts`, `src/commands.ts`, `src/plugin.ts`, `src/session-manager.ts`, `src/projector.ts`):**
  - Added `controllerMode?: "human" | "reversible" | "autonomous"` (default `"human"`) in plugin options (sanitized on load) and `/cairn controller <human|reversible|autonomous>`.
  - Registered `cairn_close_task` & `cairn_abandon_task` (`reversible` + `autonomous`) and `cairn_pin`, `cairn_unpin`, `cairn_supersede_pin` (`autonomous` only), stripping disallowed tools from `event.tools` on every `context` hook so `"human"` mode adds **zero** extra Zone 1 tool-schema tokens and enforcing strict mode allowlists at execution time.
  - Added in-memory LRU `observedMessages` tracking (zero storage writes on idle sessions) so autonomous mid-turn `cairn_close_task` archives first-action turns losslessly, preserves a fresh Task N+1 human prompt (while archiving and pruning trailing `<background-result>` turns), and inserts a minimal Anthropic-safe user boundary even when OpenCode system control markers precede an assistant-first tool turn.
  - Rendered `[MODEL]` provenance tags across Zone 3, Zone 4, `/cairn inspect`, and `cairn_inspect`, with core `fold()` strictly protecting human Pins from `model_autonomous` mutation.
- **Automatic parent → child read-only Zone 2–3 inheritance & cross-session `cairn_restore` (`src/plugin.ts`, `src/session-manager.ts`, `src/projector.ts`, `src/tools.ts`, `src/commands.ts`):**
  - Added `inheritParentContext?: "readonly" | "off"` (default `"readonly"`). Child sessions spawned under an active `cairn` parent (discovered via `ctx.session.get({ sessionID }).parentID` with cycle guard and non-poisoning transient error handling) inherit parent Zones 2–3 read-only — with zero child storage writes when idle, retained alongside child Zones 2–3 if the child activates `cairn`, surfaced in both `cairn_inspect` and `/cairn inspect`, and respecting `zone23Placement` (including Gemini `leading-message`).
  - Extended `cairn_restore` (`readArchiveWithInheritance`) to resolve ancestor `ArchiveRef`s read-only while rejecting unrelated sessions and acquiring at most one session lock at a time (eliminating cross-session AB-BA deadlock risk).
- **Stage-1 `<background-result>` observation masking (`src/projector.ts`, `src/types.ts`, `src/session-manager.ts`):**
  - Added strictly anchored `classifyOpenCodeSyntheticTurn` + `isOpenCodeBackgroundResultMessage` and wired it into Stage-1 `compactWorkingMaterial()` and `/cairn mask` under `Stage1CacheEconomics`, reclaiming stale oversized OpenCode `<background-result>` subagent return envelopes into restorable `ArchiveRef` placeholders while leaving human turns and quoted text untouched.
  - Added `turnSeqFloor` cursor tracking (advanced on compaction and history shrinkage) plus exact recorded-text verification in `applyStage1Masks()` so pre-compaction masks can never alias fresh post-compaction `<background-result>` turns at reused indices.
- **Tests:** Added `tests/autonomous-and-inheritance.test.ts` covering all 3 controller tiers, human-pin protection, mid-turn autonomous close, parent → child inheritance (idle + active child + Gemini + `/cairn inspect` + security boundary + cycle guard + opt-out + transient failure recovery), and `<background-result>` Stage-1 masking + post-compaction safety (**21/21 tests, 219 expect() calls passing**).

## 0.4.0 (2026-12-20)

### Features

- **Upgraded to `@sayedhfatimi/cairn@^0.6.0` with economics-aware Stage-1 masking (`src/provider-bridge.ts`, `src/projector.ts`, `src/index.ts`):** Added and exported `inferCacheWriteToReadRatio(modelId)` (25:1 Claude 5.x/Vertex/Bedrock, 12.5:1 Claude 4.x/3.x, 10:1 GPT-5/o3/o4 & Gemini Flash, 2:1 GPT-4o, 4:1 default) and passed `cacheEconomics` into `compactWorkingMaterial()` so Stage-1 skips unamortized mid-task cache rewrites under high cache-write pricing.
- **Surgical, read-only `cairn_restore` & OpenCode V2 Code Mode hardening (`src/tools.ts`, `src/projector.ts`):**
  - Switched `cairn_restore` to `cairn`'s pure read-only `session.readArchive()` with `query`, `contextLines`, `includeToolOutputs`, and `maxChars` (`24,000` default), wrapped in explicit `try/catch` error handling, and marked both `cairn_inspect` and `cairn_restore` with `options: { codemode: { idempotent: true } }`.
  - Scoped `suppressedRestoreIds` strictly to `execute` / `*cairn_restore` carrier tools and legacy `(restoreId=...)` headers so read-only `cairn_restore` never suppresses a subsequent human `/cairn restore <sameRef>` and Stage-1 never masks restored archive outputs even inside OpenCode Code Mode `execute` wrappers.
- **Window & cache telemetry + plan-mode clarity (`src/commands.ts`, `src/session-manager.ts`, `src/tools.ts`):** Enriched `/cairn inspect` and `cairn_inspect` with `Window & Cache: ~<tok> working tok (compaction threshold ...) | idle <sec>s / <ttl>s TTL (WARM|COLD)`, and clarified plan-mode safety (_"writes no project files (safe in plan mode)"_) on all 5 `cairn_*` tool descriptions.
- **Reproducible 10-task deterministic output-quality suite (`scripts/live-quality.ts`, `scripts/quality-suite.ts`, `bun run live:quality`):** Added a zero-LLM-judge 10-task adversarial Policy Engine benchmark (ADR v1→v2→v3 contradictions, 224 KB log noise, deleted-log archive archaeology, 44 checks, 440 property-fuzz trials). On `anthropic/claude-sonnet-5-5`, `opencode-cairn@0.4.0` achieved **100.00 / 100** quality with **−69.5% input tokens**, **−12.6% USD cost**, and **−4.4% wall-clock duration** (a **107.4-pp** cost swing from pre-fix +94.8%).

## 0.3.0 (2026-12-20)

### Features

- **Upgraded to `@sayedhfatimi/cairn@^0.5.0` with snapshot checkpoints (`src/storage-store.ts`, `src/session-manager.ts`):** Implemented `loadEvents({ afterSeq })`, `loadSnapshot`, and monotonic `saveSnapshot` (`cairn:snapshot:<sessionId>`) over OpenCode's `ctx.storage`, with periodic `snapshotIntervalEvents: 25` checkpoints and full snapshot cleanup in `clearSession`.
- **Lossless final-reply archival on `/cairn close` (`src/session-manager.ts`, `src/plugin.ts`):** Added a `fetchTrailingAssistantText` hook using `ctx.session.context({ sessionID })` so the closing task's final assistant reply is synced verbatim before `closeTask()` (guarded against empty tasks and `tool_exchange` preambles), and warned when pending proposals remain unapproved.
- **Packaging (`package.json`):** Added `"engines": { "node": ">=18.0.0" }` and included `CHANGELOG.md` in `"files"`.

### Fixed & Hardened

- **Concurrency & lifecycle safety (`src/storage-store.ts`, `src/session-manager.ts`, `src/plugin.ts`, `src/commands.ts`, `src/tools.ts`):**
  - Fixed `enqueue` queue-map memory leak in `OpenCodeStorageSessionStore` and added bounded 64-entry LRU session caching with `dispose()` wired to plugin teardown.
  - Serialized all hooks, `/cairn` commands, and model tools per `sessionID` via FIFO `runExclusive`.
  - Added fail-open `try/catch` guards on `context` and `compaction` hooks, zero-storage-write fast path when inactive, and read-only `inspect()` / `compaction` hooks (preserving in-place pins without calling `prepareRequest`).
  - Pre-validated subcommands, arguments, empty tool inputs, trimmed `archiveRef`s, and `!hasActiveState()` before opening a session; fixed multiline `/cairn` argument parsing and prepended `system` into `prompt` in `createOpenCodeTextGenerator`.
- **Context projection & protocol correctness (`src/projector.ts`):**
  - Removed phantom `@opencode/ai/effect` type import; sanitized `SessionId` and `ToolCallId` segments (`/` → `_`); serialized `type: "content"` tool results; preserved `type: "error"` on masked error results.
  - Handled history shrinkage (compaction/revert) cleanly with monotonic `TurnId`s (`nextTurnSeq`), fixed `pendingBoundaryAdvance` for both active and mid-session idle closes, skipped consecutive OpenCode control markers around `tool` results, unblocked mid-history aborted/unpaired tool calls while waiting on running/tail calls, and stopped double-counting trailing `user` turns.
  - Switched `autoMask` to explicit Stage-1-only masking while preserving `ColdCacheAdvisory` across re-runs; preserved Zones 2–3, in-place pins, provisional proposals, and Stage-1 masks when `prepareRequest` returns blocked; merged `<cairn_working_context>` into trailing `user` messages to avoid consecutive `user` turns; deduplicated repeated `ArchiveRef` restores and suppressed intentionally masked `cairn_restore` tool outputs unless re-restored later.
- **Docs & tests (`README.md`, `docs/usage.md`, `tests/hardening.test.ts`):** Updated proposal IDs, `minReclaimTokens: 2000`, `coldCacheMode`, and added regression tests covering all hardening fixes.

## 0.2.3 (2026-12-20)

### Fixed

- **Deduplicate `cairn_restore` tool outputs from moving Zone 4 envelope (`src/projector.ts`):** When the model restores an archive via the `cairn_restore` tool during an active task, the restored payload is already present verbatim in the active-task `tool-result` message. `buildZone4Envelope` now skips echoing matching `restored_span` entries inside `<cairn_working_context>` as long as the unmasked `cairn_restore` tool output remains in the active task, eliminating double-injection token waste while keeping slash-command `/cairn restore` injection and post-mask fallback intact (backported from `@sayedhfatimi/pi-cairn`).

## 0.2.2 (2026-12-20)

### Documentation

- Rewrote the `README.md` Quickstart and `docs/usage.md` workflows to cater cleanly to both **everyday human interactive coding** (zero upfront setup, 3-command `/cairn close` / `/cairn abandon` / `/cairn approve` habit, plain-English pin proposals and archive restoration) and **automated / multi-agent orchestrated workflows** (deterministic zero-LLM `/cairn` control plane over warm nested worker subsessions with per-session isolation and built-in epistemic authority).

## 0.2.1 (2026-12-20)

### Documentation

- Added comprehensive end-user guide in [docs/usage.md](docs/usage.md) covering the 4-zone mental model, daily `/cairn` workflow, benchmark-backed best practices, full command & model-tool reference, `opencode.jsonc` configuration reference, provider/T3 Code notes, and FAQ.
- Added copy-pasteable Quickstart workflow and direct `docs/usage.md` link in `README.md`.

## 0.2.0 (2026-12-20)

### Features

- **Provider-aware Zone 2–3 placement (`zone23Placement?: "auto" | "system" | "leading-message"`):** In default `"auto"` mode, `opencode-cairn` keeps `event.system` (`systemInstruction`) 100% immutable on `google` / `google-vertex` models and prepends Zone 2 (Living Plan) and Zone 3 (Consolidated Survivors) cleanly into the leading `user` message (`event.messages[0]`), preserving Gemini implicit prompt-cache hits on OpenCode's Zone 1 across `/cairn close` boundaries.
- **Measured Gemini improvement (`docs/benchmarks.md`, `README.md`):** On the live 8-task real coding sprint (`google/gemini-3.5-flash-lite`), immutable `systemInstruction` cut `cairn` billed cost by 10.6% ($0.07262 → $0.06492), improved input token savings to **51.1%**, and reduced Task 8 prompt size by **70.6%** (+57.7k vs. +196.2k stock).

## 0.1.1 (2026-12-20)

### Fixed & Benchmarks

- **Hermetic `$HOME` isolation in live benchmark scripts (`scripts/live-ab.ts`, `scripts/live-coding-sprint.ts`):** Spawned OpenCode benchmark servers now run with an isolated `HOME` directory so host `~/.claude/CLAUDE.md` and `~/.opencode` instructions never contaminate scratch benchmark runs.
- **Upgraded Benchmark B to an 8-task real coding sprint (`scripts/live-coding-sprint.ts`, `docs/benchmarks.md`, `README.md`):** Measured end-to-end on `opencode v2.6.4` across Anthropic (`−62.5%` input tokens / `−31.2%` cost), OpenAI (`−58.5%` input / `−42.6%` cost), and Gemini (`−48.7%` input tokens) with 100% `bun test` and `cairn_propose_pin` pass rates across all 3 providers.

## 0.1.0 (2026-12-20)

Initial release of `@sayedhfatimi/opencode-cairn` — an OpenCode V2 (`@opencode/plugin` v2) plugin integrating [`@sayedhfatimi/cairn`](https://github.com/sayedhfatimi/cairn) for 4-zone KV-cache-aware context pruning, task boundaries, epistemic Pins/Lessons, and lossless archive restoration.

### Features

- **OpenCode V2 `context` hook projector (`src/projector.ts`):**
  - Appends `cairn` Zone 2 (Living Plan) and Zone 3 (Consolidated Survivors: Active Pins, capped Lessons, Task Stubs) onto `event.system`, aligning directly with OpenCode's `cache-policy.ts` breakpoints on `system[0]` and `system[last]`.
  - Prunes closed-task working material from `event.messages` at atomic tool-call boundaries (zero summarization, UI transcript preserved intact), applies deterministic Stage-1 batch observation masking on oversized tool results with restorable `ArchiveRef` placeholders, and injects mid-task in-place Pins / restored archive spans into Zone 4 without invalidating Zones 1–3.
  - Zero-harm baseline passthrough when no `cairn` features are active.
- **Compaction coordination (`src/plugin.ts`):** Hooks `ctx.session.hook("compaction")` to preserve authoritative Living Plan, Pins, Lessons, and Task Stubs if OpenCode runs compaction.
- **Persistent storage adapter (`src/storage-store.ts`):** Implements `cairn`'s `SessionStore` port directly over OpenCode's `ctx.storage` with optimistic concurrency and boundary cursor persistence.
- **Human slash command & model tools (`src/commands.ts`, `src/tools.ts`):** Registers `/cairn` (`help`, `inspect`, `plan`, `pin`, `unpin`, `lesson`, `close`, `abandon`, `restore`, `approve`, `reject`, `mask`, `mode`, `cold-cache`, `ack`, `reset`) and 5 model tools (`cairn_inspect`, `cairn_propose_pin`, `cairn_propose_lesson`, `cairn_propose_plan_update`, `cairn_restore`) enforcing `cairn`'s epistemic authority invariant.
- **Reproducible live A/B benchmarks (`scripts/live-ab.ts`, `scripts/live-coding-sprint.ts`, `docs/benchmarks.md`):** Verified live on `opencode v2.6.4` across Anthropic (`claude-sonnet-4-6`), OpenAI (`gpt-5.4-mini`), and Google Gemini (`gemini-3.5-flash-lite`).
