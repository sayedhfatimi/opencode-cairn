# Using `@sayedhfatimi/opencode-cairn`

This guide covers how to install, configure, and use `opencode-cairn` effectively in OpenCode V2 (`opencode >= 2.6`) — including inside T3 Code when using its OpenCode provider — across both **everyday human coding sessions** and **automated / multi-agent orchestrated workflows**.

## How It Works (30-Second Mental Model)

Normal coding sessions are append-only: every file read, verbose test log, and failed debugging attempt from Task 1 gets re-sent to the model on Tasks 2, 3, …, 10.

`opencode-cairn` separates **your OpenCode transcript** (kept 100% intact in OpenCode's UI and SQLite database) from **what the model sees on each request**, organized into four zones from most stable to most volatile:

```text
[ Zone 1: OpenCode Base ]          <- system prompt, tools, project instructions (untouched)
[ Zone 2: Living Plan ]            <- optional sprint objective (/cairn plan)
[ Zone 3: Consolidated Survivors ] <- promoted Pins + Lessons + one-line Task Stubs (ArchiveRefs)
----------- PRIMARY CACHE BREAKPOINT -----------
[ Zone 4: Active Task ]            <- only the current task's messages, in-place mid-task Pins,
                                      restored archive spans, and masked tool outputs
```

**Zero-harm default:** If you open an OpenCode session and never run `/cairn`, the plugin passes `system` and `messages` through untouched (and writes nothing to storage) until the conversation reaches `budget.compactionThreshold` with `autoMask` on, or, in `"reversible"` / `"autonomous"` mode, the pressure-nudge threshold. You only engage it when a session spans multiple tasks, hits a dead end, or runs long.

---

## Workflow 1: Interactive Coding (Human Developers)

You do **not** need to plan a session upfront, memorize 15 subcommands, or hand-type TypeScript signatures into `/cairn pin`. In day-to-day human use, **3 commands cover ~90% of the value**: `/cairn close`, `/cairn abandon`, and `/cairn approve` (or `/cairn pin`).

### 1. Just start coding normally

Open OpenCode and chat as you always do. Don't worry about `/cairn plan` unless you're kicking off a multi-step refactor and genuinely want a high-level checklist pinned in Zone 2 — it's completely optional.

### 2. Let the agent draft detailed Pins for you

If you work through a tricky module and settle on a contract or edge case that later work needs to respect, you don't have to transcribe it yourself. Just ask in plain English:

```text
> Propose a pin with the exported function signature and error codes we just settled on.
```

The agent calls `cairn_propose_pin` with the exact symbols and constraints. Because `cairn` never lets the model silently promote its own notes into authoritative state, you review the proposal and approve it in one command:

```text
/cairn inspect
/cairn approve <proposalId>
```

For quick human decisions ("we're keeping SQLite for local dev", "don't touch the v1 webhook payload"), typing `/cairn pin <short note>` directly is even faster. Either way, mid-task Pins live **in-place inside Zone 4**, so pinning never busts your prompt cache mid-task.

### 3. Close the task when you switch gears

This is the single highest-leverage habit in `opencode-cairn`. Whenever you finish a bugfix, feature slice, or investigation and are about to ask for the next thing, run:

```text
/cairn close Fixed JWT validation and got validator tests passing
```

Closing a task does **zero LLM summarization**:

- Promotes your active mid-task Pins into **Zone 3** so they carry forward for the rest of the session.
- Appends a one-line **Task Stub** carrying a restorable `ArchiveRef` (`cairn://<session>/<task>`).
- Resets **Zone 4** on the very next turn so all the file reads, diffs, and test logs from that task stop costing tokens.
- Leaves your OpenCode chat history, diffs, and scrollback completely untouched.

### 4. Abandon dead ends immediately

Spent 10 turns chasing a broken hypothesis or staring at giant stack traces before pivoting? Clear the noise before trying the next approach:

```text
/cairn abandon Dead-end WebSocket pooling approach; switching to HTTP keep-alive
```

Zone 4 resets immediately so the model stops anchoring on failed attempts, while the abandoned trail stays safely archived.

### 5. Ask for old details in plain English

You rarely need to copy-paste a `cairn://` URI yourself. If a later task needs an exact line, error constant, or stack trace from a closed task, just ask:

```text
> Check the archive from the JWT task for the exact error constant name.
```

The agent sees the archived Task Stubs in Zone 3 and calls `cairn_restore` to pull the exact verbatim turns into Zone 4 without mutating Zones 1–3. (You can also run `/cairn restore <cairn://...>` yourself anytime.)

### 6. Let automatic safeguards handle the rest

- **Long single tasks (`autoMask: true` by default):** If a single task accumulates huge tool outputs past `budget.compactionThreshold`, `cairn` automatically runs deterministic Stage-1 batch masking on older tool outputs (keeping recent turns verbatim and preserving tool-call pairing) with restorable `ArchiveRef` placeholders. Run `/cairn mask` to trigger it manually.
- **Cold-cache resumes:** After sitting idle past `defaultCacheTTLMs` (default 5 minutes), the first turn back pays full uncached write rates. By default, `cairn` adds a non-blocking advisory notice. With `/cairn cold-cache confirm`, the first request back instead carries a notice asking you to trim with `/cairn close <summary>` or proceed with `/cairn ack` (or acknowledge ahead of time with `/cairn ack`). OpenCode cannot hold a prompt, so that request is still sent and counts as acknowledged: later steps are warm again and Stage-1 masking keeps running.
- **Quick status check:** Run `/cairn` (or `/cairn inspect`) anytime to view your Living Plan, Pins, Lessons, archived Task Stubs, pending proposals, and pruned message count. Control notices run with `resume: false` (zero LLM call) and are stripped automatically before the next request.

---

## Workflow 2: Automated & Orchestrated Workflows (Multi-Agent / Nested Subsessions)

While humans usually drive `cairn` casually with `/cairn close` and plain-English prompts, `opencode-cairn` is equally powerful as a **precision context control plane for orchestrating agents, multi-agent harnesses, and automated workflows** managing worker sessions or nested subsessions.

### Why `cairn` works so well under an orchestrator

1. **Deterministic, zero-LLM control commands:** Every `/cairn` subcommand executes locally with `resume: false` (zero model tokens, zero latency) and is stripped from subsequent prompts. An orchestrator can script context transitions at exact subtask boundaries without extra LLM round-trips or summarization drift.
2. **Per-session isolation:** `opencode-cairn` keys its event stream, cursor, Zones 2–3, and archive strictly by OpenCode `sessionID`. Parallel workers or nested subsessions never interfere with each other's context state.
3. **Built-in epistemic authority between orchestrator and worker:** In `strict` mode (default), a worker subagent can propose Pins, Lessons, and Plan updates via `cairn_propose_*`, **but cannot silently promote its own output into Zones 2–3**. The orchestrator inspects the worker's diff/test results, verifies proposals via `/cairn inspect`, and explicitly promotes (`/cairn approve <id>`) or rejects (`/cairn reject <id>`) them — or injects verified interface contracts directly via `/cairn pin`.
4. **Warm KV cache across subtasks (without cold-spawning fresh sessions):** A common orchestrator dilemma is choosing between (a) reusing one worker session across subtasks until context bloats and degrades, or (b) spawning a brand-new cold session per subtask and paying full cold-cache writes + losing cross-task continuity. With `opencode-cairn`, an orchestrator reuses one warm worker `sessionID` across subtasks, calling `/cairn close <stub>` between them: Zone 1 stays cache-warm, Zone 3 carries only approved contracts, Zone 4 resets to empty, and the worker retains lossless `cairn_restore` access to earlier subtasks.

### Orchestrator loop pattern

An orchestrator driving a worker session (e.g. via `opencode run --session <id>` or OpenCode's session API) follows a crisp loop:

```text
# 1. Seed the worker session's Zone 2 Living Plan from the orchestrator's task graph
/cairn plan Implement checkout service: (1) validator, (2) pricing, (3) ledger, (4) router

# 2. Dispatch Subtask 1 to the worker session
#    Worker reads files, edits code, runs tests, and optionally calls cairn_propose_pin

# 3. Orchestrator verifies outputs (tests/diffs) and curates Zone 3 before advancing
/cairn inspect
/cairn approve <proposalId>     # or /cairn reject <proposalId>
/cairn pin validator.ts exports validateToken(token: AuthToken, nowMs: number): ValidationResult (missing_sub, bad_audience, token_expired)

# 4. Deterministically prune Zone 4 at the subtask boundary (zero LLM summarization)
/cairn close Task 1: validateToken fixed and validator.test.ts passing

# 5. Dispatch Subtask 2 on the SAME warm sessionID
#    Worker starts with an empty Zone 4, warm Zone 1, Living Plan in Zone 2,
#    approved Task 1 contract in Zone 3, and lossless cairn_restore access to Task 1
```

If a worker attempt fails verification (tests fail, wrong design, tool loop), the orchestrator can run `/cairn abandon <reason>` and retry the subtask cleanly on the same warm session without carrying the failed attempt's stack traces into the retry.

> **Reference implementation:** [`scripts/live-coding-sprint.ts`](../scripts/live-coding-sprint.ts) demonstrates this exact automated pattern end-to-end against a real local `opencode` server over an 8-task `read → edit → bun test` sprint across Anthropic, OpenAI, and Google Gemini.

### Subagent Inheritance & `<background-result>` Masking

- **Automatic read-only parent → child inheritance (`inheritParentContext: "readonly"`, default):** When OpenCode spawns a child subagent session (`parentID`) under an active `cairn` parent session, the child automatically sees the parent's Living Plan, Active Pins (consolidated and in-place), Lessons, and archived Task Stubs (`ArchiveRef`s) read-only, as a snapshot taken when the child's task starts: later parent pins, closes and approvals reach a child with its own active `cairn` state at its next task boundary, and a child that has not activated `cairn` only after an OpenCode restart (it keeps the snapshot from its first request), so they never rewrite the child's cached prompt mid-task; a `/cairn reset` in the parent drops the snapshots its children keep, so they stop showing the cleared Zones 2–3 on their next request — with zero child storage writes when idle, and preserved alongside the child's own `cairn` state if the child activates `cairn`. The child can also call `cairn_restore` read-only against ancestor `ArchiveRef`s (unrelated sessions are rejected). Set `"inheritParentContext": "off"` in `opencode.jsonc` to disable.
- **Stage-1 `<background-result>` observation masking:** OpenCode delivers background subagent returns as synthetic `user` messages wrapped in `<background-result>...</background-result>`. Under `autoMask: true` (or `/cairn mask`), `opencode-cairn` classifies strict `<background-result>` envelopes for deterministic Stage-1 masking under `Stage1CacheEconomics`, reclaiming stale subagent bulk into restorable `ArchiveRef` placeholders while never masking human user turns or quoted text.

### Controller Modes (`autonomous` Default, `reversible`, `human`)

By default (`controllerMode: "autonomous"`), the model manages its own context hygiene at task boundaries using `[MODEL]`-tagged pins and lossless task closes, assisted by a KV-cache-safe in-loop Zone 4 pressure nudge when active working tokens reach `budget.zone4NudgeThreshold` (defaults to **75% of `compactionThreshold`**, i.e. `36,000` tokens; set `0` to disable). Switch modes per session or in `opencode.jsonc`:

```text
/cairn controller autonomous   # default: cairn_close_task, cairn_abandon_task, and [MODEL] pin tools
/cairn controller reversible   # exposes cairn_close_task & cairn_abandon_task (lossless/reversible only)
/cairn controller human        # strict human-only control (strips controller tools; zero extra Zone 1 schemas)
```

Even in `"autonomous"` mode, core `cairn` strictly forbids `model_autonomous` from unpinning or superseding human-authored Pins (`/cairn pin` or `/cairn approve`), and tags model-authored pins and stubs with `[MODEL]`. Zone 4 pressure nudges never fire in `"human"` mode.

### Optional: Provisional mode for looser collaboration

If you (or your orchestrator) want pending model proposals to be immediately visible to the worker as clearly marked `[PROVISIONAL — UNAPPROVED]` notes in Zone 4 before formal approval, switch modes:

```text
/cairn mode provisional
```

Switch back to `"strict"` anytime with `/cairn mode strict`.

---

## Best Practices (From Our Live Benchmarks)

1. **Pin exact contracts when downstream tasks will import them — without typing them by hand.**
   - _Human tip:_ Ask the agent to _"propose a pin with the exported signature and error codes"_ and run `/cairn approve <id>`.
   - _Orchestrator tip:_ Inject verified contracts via `/cairn pin` (e.g. `pricing.ts exports quoteCharge(req: ChargeRequest): { ok, subtotalCents?, error? }`) right before `/cairn close`.
   - Exact types/signatures let later tasks wire modules cleanly without wasting turns re-reading closed files.
2. **Close at real task boundaries, not every 2 turns.**
   - Each `/cairn close` updates Zone 3 once. Closing after meaningful units of work (a bugfix, a module + tests, an investigation) maximizes cache warmth and token savings — in our 8-task live coding sprint, closing per module cut input tokens by **51%–62%** and real USD cost by **31%–43%** on Anthropic and OpenAI.
3. **Abandon failed debugging loops (and failed worker retries) early.**
   - Dead-end investigations are the #1 source of both token bloat and context rot. Running `/cairn abandon <why>` keeps the next attempt sharp and cheap.
4. **Keep Zone 3 lean.**
   - Remove obsolete decisions with `/cairn unpin <pinId>` and use `/cairn lesson <rule>` sparingly for true cross-task engineering rules (Lessons are strictly token-capped so Zone 3 never silently bloats).

---

## Command Reference (`/cairn`)

| Command                                             | Description                                                                                            |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `/cairn` or `/cairn inspect`                        | Show full session HUD (Living Plan, Pins, Lessons, Stubs, Proposals, pruned count, prefix FP)          |
| `/cairn help`                                       | Print command summary                                                                                  |
| `/cairn plan <text>`                                | Create or update the Zone 2 Living Plan                                                                |
| `/cairn pin <text>`                                 | Record an authoritative verbatim Pin in-place in Zone 4 (promotes to Zone 3 on close)                  |
| `/cairn unpin <pinId>`                              | Deactivate an existing Pin                                                                             |
| `/cairn lesson <text>`                              | Record a durable cross-task Lesson (enforces `budget.lessonsCap`)                                      |
| `/cairn close <stub>`                               | Zero-summarization task-boundary prune: promotes mid-task Pins to Zone 3, resets Zone 4                |
| `/cairn abandon <stub>`                             | Mark the active task abandoned and reset Zone 4                                                        |
| `/cairn restore <cairn://...>`                      | Restore an archived task, turn, or masked tool output into Zone 4                                      |
| `/cairn approve <proposalId>`                       | Promote a pending model proposal to authoritative state                                                |
| `/cairn reject <proposalId>`                        | Reject a pending model proposal                                                                        |
| `/cairn mask`                                       | Manually run Stage-1 deterministic batch masking on older large tool outputs                           |
| `/cairn mode <strict\|provisional>`                 | Switch epistemic approval mode                                                                         |
| `/cairn controller <human\|reversible\|autonomous>` | Switch controller authority mode (`"autonomous"` default; dynamically filters `event.tools` in Zone 1) |
| `/cairn cold-cache <advisory\|confirm>`             | Switch cold-cache resume guardrail mode                                                                |
| `/cairn ack`                                        | Acknowledge a cold-cache confirmation prompt for the next turn                                         |
| `/cairn reset`                                      | Clear `cairn` state for the current OpenCode session (leaves OpenCode history untouched)               |

## Model-Callable Tools

`opencode-cairn` exposes five core tools in all modes, and dynamically includes up to five controller tools in `event.tools` (all five active by default in `controllerMode: "autonomous"`; stripped cleanly in `"human"` mode for zero extra Zone 1 tool-schema tokens):

| Tool                        | Mode Required                | Authority                           | Purpose                                                                                      |
| --------------------------- | ---------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------- |
| `cairn_inspect`             | Always active                | Read-only                           | Inspect Living Plan, Pins, Lessons, archived Task Stubs (including inherited parent context) |
| `cairn_propose_pin`         | Always active                | Derived (requires `/cairn approve`) | Suggest a settled decision or invariant to pin                                               |
| `cairn_propose_lesson`      | Always active                | Derived (requires `/cairn approve`) | Suggest a cross-task engineering lesson                                                      |
| `cairn_propose_plan_update` | Always active                | Derived (requires `/cairn approve`) | Suggest a Living Plan revision                                                               |
| `cairn_restore`             | Always active                | Read-only (Zone 4)                  | Filtered, read-only lookup of own or ancestor archived content by `ArchiveRef`               |
| `cairn_close_task`          | `reversible` or `autonomous` | `model_autonomous` (reversible)     | Close & archive completed task into a `[MODEL]` stub and prune Zone 4 losslessly             |
| `cairn_abandon_task`        | `reversible` or `autonomous` | `model_autonomous` (reversible)     | Abandon dead-end task into a `[MODEL]` stub and reset Zone 4 losslessly                      |
| `cairn_pin`                 | `autonomous` only            | `model_autonomous` (`[MODEL]`)      | Create an in-place `[MODEL]` Pin in Zone 4 (promotes to Zone 3 on task close)                |
| `cairn_unpin`               | `autonomous` only            | `model_autonomous` (`[MODEL]` only) | Unpin an existing `[MODEL]` Pin (strictly blocked on human Pins)                             |
| `cairn_supersede_pin`       | `autonomous` only            | `model_autonomous` (`[MODEL]` only) | Replace an existing `[MODEL]` Pin (strictly blocked on human Pins)                           |

---

## Configuration Reference (`opencode.jsonc`)

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "@sayedhfatimi/opencode-cairn",
      "options": {
        "approvalMode": "strict",
        "controllerMode": "autonomous",
        "inheritParentContext": "readonly",
        "coldCacheMode": "advisory",
        "autoMask": true,
        "zone23Placement": "auto",
        "defaultContextWindow": 200000,
        "defaultCacheTTLMs": 300000,
        "setCacheAffinity": false,
        "budget": {
          "compactionThreshold": 48000,
          "zone4NudgeThreshold": 36000,
          "maskRecencyTurns": 2,
          "minMaskTargetTokens": 400,
          "minReclaimTokens": 2000
        }
      }
    }
  ]
}
```

| Option                 | Default          | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `approvalMode`         | `"strict"`       | `"strict"` hides pending model proposals from prompts until approved; `"provisional"` renders them in Zone 4 marked `[PROVISIONAL — UNAPPROVED]`                                                                                                                                                                                                                                                                                                                  |
| `controllerMode`       | `"autonomous"`   | `"autonomous"` (default) exposes `cairn_close_task`, `cairn_abandon_task`, and `[MODEL]`-tagged `cairn_pin` / `cairn_unpin` / `cairn_supersede_pin` (strictly protecting human Pins) with KV-cache-safe Zone 4 pressure nudges; `"reversible"` exposes only task-closing tools; `"human"` strips all controller-tier tools from `event.tools` (zero extra Zone 1 tokens)                                                                                          |
| `inheritParentContext` | `"readonly"`     | `"readonly"` automatically injects an active parent session's Zones 2–3 read-only into child subagent sessions and allows read-only `cairn_restore` against ancestor `ArchiveRef`s (zero-harm when parent is idle); `"off"` disables inheritance                                                                                                                                                                                                                  |
| `coldCacheMode`        | `"advisory"`     | `"advisory"` emits a non-blocking notice after `idle > cacheTTL`; `"confirm"` surfaces a confirmation notice requesting `/cairn ack` or `/cairn close` on the cold request, which OpenCode still sends and which then counts as acknowledged                                                                                                                                                                                                                      |
| `autoMask`             | `true`           | Automatically run Stage-1 deterministic batch masking when Zone 4 exceeds `budget.compactionThreshold`                                                                                                                                                                                                                                                                                                                                                            |
| `zone23Placement`      | `"auto"`         | `"auto"` appends Zones 2–3 to `event.system` on Anthropic/OpenAI and prepends them to `event.messages[0]` on `google`/`google-vertex` so Gemini's implicit cache keeps Zone 1 (`systemInstruction`) 100% immutable across closes. Can be forced to `"system"` or `"leading-message"`                                                                                                                                                                              |
| `defaultContextWindow` | `200000`         | Context window (tokens) for a model OpenCode's model catalog gives no limit for; otherwise each model uses its catalog `limit.input` (the most input it accepts), else its `limit.context`                                                                                                                                                                                                                                                                        |
| `defaultCacheTTLMs`    | `300000`         | Provider prompt-cache TTL in ms (default 5 min) used for cold-cache detection. Only a finite number `> 0` is accepted; 0, negative, non-finite or non-numeric values are ignored, so the `opencode.jsonc` value applies when a programmatic override is invalid, else the 5-minute default                                                                                                                                                                        |
| `setCacheAffinity`     | `false`          | Opt-in `promptCacheKey` injection on OpenAI models (OpenCode already manages session affinity natively)                                                                                                                                                                                                                                                                                                                                                           |
| `summarizerModel`      | `undefined`      | Optional `{ providerID, id }` model ref for OpenCode's stateless text generator. Currently has no effect: the plugin never runs Stage-2 LLM compaction, pin distillation or pin consolidation (the context hook and `/cairn mask` run only deterministic Stage-1 masking, and a `distilled` pin, the default kind of `cairn_pin` / `cairn_propose_pin`, stores the model's own text with no summarizer involved), so the summarizer built from it is never called |
| `budget`               | `cairn` defaults | Partial `BudgetConfig` overrides (`compactionThreshold`, `zone4NudgeThreshold` — defaults to 75% of `compactionThreshold` = `36000`, set `0` to disable — `maskRecencyTurns`, `minMaskTargetTokens`, `minReclaimTokens`, `lessonsCap`, `pinsSoftCap`, `minWorkingHeadroom`, `coldCacheThresholdTokens`)                                                                                                                                                           |

Every option is checked by the same rules whether it comes from `opencode.jsonc`, a programmatic `optionsOverride` or options handed straight to the session manager: the mode options (`approvalMode`, `controllerMode`, `inheritParentContext`, `coldCacheMode`, `zone23Placement`) must be one of the values listed above, `autoMask` and `setCacheAffinity` must be `true` or `false`, `defaultContextWindow` and `defaultCacheTTLMs` a finite number `> 0`, `summarizerModel` a plain object (a class instance is dropped) whose `providerID` and `id` are strings that are not empty or whitespace, with `variant`, if set, such a string too (other keys are allowed, and a valid value is passed on unchanged), and each `budget` field must pass cairn core's budget check. An invalid or `undefined` value is ignored, so the `opencode.jsonc` value applies when an override is invalid, else the default. A `budget` override merges field by field: each field it sets validly wins, and every other field keeps its `opencode.jsonc` value, else the cairn default.

---

## Provider & T3 Code Notes

- **Anthropic:** OpenCode places explicit cache breakpoints at `system[0]` and `system[last]`, matching `cairn`'s Zone 1 and Zone 3 boundaries automatically.
- **OpenAI:** Hierarchical automatic prefix caching keeps Zone 1 warm across closes and delivers strong cost savings (`−42.6%` to `−46.9%` in our live benchmarks).
- **Gemini:** With `zone23Placement: "auto"` (default since `v0.2.0`), `opencode-cairn` keeps `systemInstruction` immutable across `/cairn close` boundaries so Gemini's implicit cache stays warm on OpenCode's base prompt.
- **T3 Code:** Because T3 Code runs your local OpenCode runtime when using the OpenCode provider, installing `@sayedhfatimi/opencode-cairn` once via `opencode plugin add @sayedhfatimi/opencode-cairn` automatically makes `/cairn` and `cairn_*` tools available inside T3 Code sessions as well.

## FAQ

- **Does `/cairn close` delete my OpenCode conversation history?**
  No. OpenCode's UI transcript, file diffs, and SQLite database stay 100% intact. `cairn` only prunes the outbound prompt array sent to the model.
- **Can I run `/cairn close` while the model is still working?**
  Yes. A `/cairn close` or `/cairn abandon` sent while a run is in progress starts the next task at that run's prompt, so the run stays in view and is archived with the next task. When that prompt opened the current task, the close is refused (`A run that may have started the current task is still in progress; …`) and nothing changes: close or abandon it once the run finishes (Esc stops the run). The plugin learns that a run is in progress from OpenCode's step and idle hooks and its session events; a run it saw no signal for (for example one already in progress when OpenCode loaded the plugin, before its next step) is closed as if idle. An event older than the run it would start or end (by the event's `created` time against the plugin's clock) is ignored, which assumes OpenCode and the plugin run on one machine.
- **I installed the plugin, why doesn't anything look different yet?**
  By design (zero-harm baseline). Just work normally and run `/cairn close <summary>` when you finish a task (or `/cairn pin ...` / `/cairn plan ...` if you want to pin context early); for long single tasks, automatic Stage-1 masking also kicks in once Zone 4 crosses `compactionThreshold`.
- **How do I completely clear `cairn` from a session?**
  Run `/cairn reset`. That clears `cairn`'s stored event stream and cursor for that session ID without affecting OpenCode's messages.
- **What does `cairn` store, and can I downgrade?**
  Per session, in OpenCode's plugin storage: a small stream head at `cairn:stream:<session>`, the events in capped segments at `cairn:stream-seg:<session>:<n>` (so each request writes a bounded amount however long the session runs), and the cursor at `cairn:cursor:<session>`. Releases up to 0.10.0 kept the whole event log in one `cairn:stream:<session>` value; this release converts it on the session's first load, and no longer writes automatic `cairn:snapshot:<session>` checkpoints (an existing one is still used). After that conversion, opencode-cairn 0.3.0–0.10.0 treat the session as corrupt and fail open: every request is sent with its full, unpruned history and a console warning, and `/cairn` commands answer `[cairn error] Corrupt cairn event stream …`. They never apply their stale cursor to it. Running `/cairn reset` in the older plugin clears the session and starts it fresh (the leftover segments are never read, and upgrading again picks up whatever that release wrote). Releases 0.1.x and 0.2.x do not fail open, so do not downgrade further than 0.3.0 without running `/cairn reset` in each session first.
