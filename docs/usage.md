# Using `@sayedhfatimi/opencode-cairn`

This guide covers how to install, configure, and use `opencode-cairn` effectively in day-to-day coding sessions with OpenCode V2 (`opencode >= 2.6`) — including inside T3 Code when using its OpenCode provider.

## How It Works (30-Second Mental Model)

Normal coding sessions are append-only: every file read, verbose test log, and failed debugging attempt from Task 1 gets re-sent to the model on Tasks 2, 3, …, 10.

`opencode-cairn` separates **your OpenCode transcript** (kept 100% intact in OpenCode's UI and SQLite database) from **what the model sees on each request**, organized into four zones from most stable to most volatile:

```text
[ Zone 1: OpenCode Base ]          <- system prompt, tools, project instructions (untouched)
[ Zone 2: Living Plan ]            <- versioned sprint objective (/cairn plan)
[ Zone 3: Consolidated Survivors ] <- promoted Pins + Lessons + one-line Task Stubs (ArchiveRefs)
----------- PRIMARY CACHE BREAKPOINT -----------
[ Zone 4: Active Task ]            <- only the current task's messages, in-place mid-task Pins,
                                      restored archive spans, and masked tool outputs
```

**Zero-harm default:** If you open an OpenCode session and never run `/cairn`, the plugin passes `system` and `messages` through untouched. You opt in per session whenever a task is going to run long.

---

## The Recommended Daily Workflow

### 1. Set a Living Plan when starting a multi-task session

```text
/cairn plan Refactor checkout service: (1) fix JWT validator, (2) fix pricing & coupons, (3) fix idempotent ledger, (4) wire checkout router and pass all tests.
```

This creates **Zone 2** so the model never loses sight of the overarching sprint even after earlier tasks are pruned.

### 2. Work normally, and Pin settled decisions mid-task

Read files, edit code, and run tests as usual. Whenever you settle on a technical invariant, edge case, or exported interface that future tasks will need, pin it:

```text
/cairn pin validator.ts exports validateToken(token: AuthToken, nowMs: number): ValidationResult (missing_sub, bad_audience for aud!=="checkout-api", token_expired for expMs<=nowMs).
```

Mid-task Pins stay **in-place inside Zone 4**, which means pinning **never invalidates your prompt cache** during the current task.

### 3. Close the task boundary when a unit of work finishes

```text
/cairn close Task 1: validateToken fixed and validator.test.ts passing
```

Closing a task does **zero LLM summarization**:

- Promotes your active mid-task Pins cleanly into **Zone 3** (where they persist for the rest of the session).
- Appends a one-line **Task Stub** carrying a restorable `ArchiveRef` (`cairn://<session>/<task>`).
- Resets **Zone 4** on the very next turn so Task 1's file reads, diffs, and test logs stop costing tokens on Tasks 2–10.
- Leaves your OpenCode chat history, diffs, and scrollback completely untouched.

### 4. Abandon dead ends cleanly

If you spend 10 turns chasing a broken hypothesis or reading huge stack traces before pivoting, run:

```text
/cairn abandon Dead-end WebSocket pooling approach; switching to HTTP keep-alive
```

Zone 4 resets immediately so the model stops anchoring on failed attempts, while the abandoned trail remains archived if you ever need it.

### 5. Restore archived details on demand

If a later task needs an exact line, error message, or tool output from a closed task, restore it verbatim without re-reading disk or mutating Zones 1–3:

```text
/cairn restore cairn://<sessionId>/<taskId>
```

You can also simply ask the model _"restore Task 1's archive and check the error constant"_ — the model has access to the `cairn_restore` tool and can look up `ArchiveRef`s directly from Zone 3.

### 6. Review model proposals (Epistemic Authority)

The model can suggest durable knowledge via `cairn_propose_pin`, `cairn_propose_lesson`, and `cairn_propose_plan_update`, **but it can never silently promote its own suggestions into authoritative Zones 2–3**. Every proposal stays `derived` until you explicitly approve or reject it:

```text
/cairn inspect
/cairn approve <proposalId>
/cairn reject <proposalId>
```

If you want pending proposals to be visible to the model as clearly marked `[PROVISIONAL — UNAPPROVED]` notes before you approve them, switch approval mode:

```text
/cairn mode provisional
```

### 7. Inspect session state at any time

```text
/cairn inspect
```

Displays your current event count, active task, pruned message count, Living Plan revision, consolidated (Zone 3) vs. in-place (Zone 4) Pins, Lessons, Task Stubs with `ArchiveRef`s, pending proposals, and prefix fingerprint. Control notices from `/cairn` appear in your transcript with `resume: false` (zero LLM call) and are stripped automatically before the next model request so they never waste tokens.

### 8. Handle huge single tasks & cold-cache resumes

- **Massive tool outputs mid-task:** When `autoMask: true` (default), `cairn` automatically runs deterministic Stage-1 batch observation masking once Zone 4 exceeds `budget.compactionThreshold`, replacing oversized older tool outputs with restorable `ArchiveRef` placeholders while keeping recent turns intact and preserving 1-to-1 tool pairing. You can also trigger it manually anytime:

  ```text
  /cairn mask
  ```
- **Overnight / post-meeting cold-cache resumes:** After your session sits idle past `defaultCacheTTLMs` (default 5 minutes), the first turn back pays full uncached write rates. By default, `cairn` appends a non-blocking advisory. To turn on explicit confirmation guardrails:

  ```text
  /cairn cold-cache confirm
  ```

  When triggered, either trim context first with `/cairn close <stub>` or acknowledge the write with `/cairn ack`.

---

## Best Practices (From Our Live Benchmarks)

1. **Pin exported signatures and contracts, not just prose.**
   - _Better:_ `/cairn pin pricing.ts exports quoteCharge(req: ChargeRequest): { ok, subtotalCents?, error? } — missing_idempotency_key, invalid_amount, 10% bulk discount at quantity >= 10.`
   - _Weaker:_ `/cairn pin pricing has bulk discounts.`
   - Pinning exact types/signatures lets downstream integration tasks import and wire modules cleanly without wasting turns re-reading closed files.
2. **Close at real task boundaries, not every 2 turns.**
   - Each `/cairn close` updates Zone 3 once. Closing after meaningful units of work (a bugfix, a module + tests, an investigation) maximizes cache warmth and token savings — in our 8-task live coding sprint, closing per module cut input tokens by **51%–62%** and real USD cost by **31%–43%** on Anthropic and OpenAI.
3. **Abandon failed debugging loops early.**
   - Dead-end investigations are the #1 source of both token bloat and context rot. Running `/cairn abandon <why>` keeps the next attempt sharp and cheap.
4. **Keep Zone 3 lean.**
   - Remove obsolete decisions with `/cairn unpin <pinId>` and use `/cairn lesson <rule>` sparingly for true cross-task engineering rules (Lessons are strictly token-capped so Zone 3 never silently bloats).

---

## Command Reference (`/cairn`)

| Command                                 | Description                                                                                   |
| --------------------------------------- | --------------------------------------------------------------------------------------------- |
| `/cairn` or `/cairn inspect`            | Show full session HUD (Living Plan, Pins, Lessons, Stubs, Proposals, pruned count, prefix FP) |
| `/cairn help`                           | Print command summary                                                                         |
| `/cairn plan <text>`                    | Create or update the Zone 2 Living Plan                                                       |
| `/cairn pin <text>`                     | Record an authoritative verbatim Pin in-place in Zone 4 (promotes to Zone 3 on close)         |
| `/cairn unpin <pinId>`                  | Deactivate an existing Pin                                                                    |
| `/cairn lesson <text>`                  | Record a durable cross-task Lesson (enforces `budget.lessonsCap`)                             |
| `/cairn close <stub>`                   | Zero-summarization task-boundary prune: promotes mid-task Pins to Zone 3, resets Zone 4       |
| `/cairn abandon <stub>`                 | Mark the active task abandoned and reset Zone 4                                               |
| `/cairn restore <cairn://...>`          | Restore an archived task, turn, or masked tool output into Zone 4                             |
| `/cairn approve <proposalId>`           | Promote a pending model proposal to authoritative state                                       |
| `/cairn reject <proposalId>`            | Reject a pending model proposal                                                               |
| `/cairn mask`                           | Manually run Stage-1 deterministic batch masking on older large tool outputs                  |
| `/cairn mode <strict\|provisional>`     | Switch epistemic approval mode                                                                |
| `/cairn cold-cache <advisory\|confirm>` | Switch cold-cache resume guardrail mode                                                       |
| `/cairn ack`                            | Acknowledge a cold-cache confirmation prompt for the next turn                                |
| `/cairn reset`                          | Clear `cairn` state for the current OpenCode session (leaves OpenCode history untouched)      |

## Model-Callable Tools

`opencode-cairn` registers five tools for the agent:

| Tool                        | Authority                           | Purpose                                                                                        |
| --------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------- |
| `cairn_inspect`             | Read-only                           | Inspect Living Plan, Pins, Lessons, archived Task Stubs (`ArchiveRef`s), and pending proposals |
| `cairn_propose_pin`         | Derived (requires `/cairn approve`) | Suggest a settled decision or invariant to pin                                                 |
| `cairn_propose_lesson`      | Derived (requires `/cairn approve`) | Suggest a cross-task engineering lesson                                                        |
| `cairn_propose_plan_update` | Derived (requires `/cairn approve`) | Suggest a Living Plan revision                                                                 |
| `cairn_restore`             | Read-only (Zone 4)                  | Restore verbatim archived task/turn/tool content by `ArchiveRef` without busting Zones 1–3     |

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
        "coldCacheMode": "advisory",
        "autoMask": true,
        "zone23Placement": "auto",
        "defaultContextWindow": 200000,
        "defaultCacheTTLMs": 300000,
        "setCacheAffinity": false,
        "budget": {
          "compactionThreshold": 48000,
          "maskRecencyTurns": 2,
          "minMaskTargetTokens": 400,
          "minReclaimTokens": 1500
        }
      }
    }
  ]
}
```

| Option                 | Default          | Description                                                                                                                                                                                                                                                                          |
| ---------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `approvalMode`         | `"strict"`       | `"strict"` hides pending model proposals from prompts until approved; `"provisional"` renders them in Zone 4 marked `[PROVISIONAL — UNAPPROVED]`                                                                                                                                     |
| `coldCacheMode`        | `"advisory"`     | `"advisory"` emits a non-blocking notice after `idle > cacheTTL`; `"confirm"` requests `/cairn ack` or `/cairn close`                                                                                                                                                                |
| `autoMask`             | `true`           | Automatically run Stage-1 deterministic batch masking when Zone 4 exceeds `budget.compactionThreshold`                                                                                                                                                                               |
| `zone23Placement`      | `"auto"`         | `"auto"` appends Zones 2–3 to `event.system` on Anthropic/OpenAI and prepends them to `event.messages[0]` on `google`/`google-vertex` so Gemini's implicit cache keeps Zone 1 (`systemInstruction`) 100% immutable across closes. Can be forced to `"system"` or `"leading-message"` |
| `defaultContextWindow` | `200000`         | Fallback context window budget (tokens)                                                                                                                                                                                                                                              |
| `defaultCacheTTLMs`    | `300000`         | Provider prompt-cache TTL in ms (default 5 min) used for cold-cache detection                                                                                                                                                                                                        |
| `setCacheAffinity`     | `false`          | Opt-in `promptCacheKey` injection on OpenAI models (OpenCode already manages session affinity natively)                                                                                                                                                                              |
| `summarizerModel`      | `undefined`      | Optional `{ providerID, id }` model ref for LLM-backed Stage-2 compaction & pin consolidation via OpenCode's stateless text generator                                                                                                                                                |
| `budget`               | `cairn` defaults | Partial `BudgetConfig` overrides (`compactionThreshold`, `maskRecencyTurns`, `minMaskTargetTokens`, `minReclaimTokens`, `lessonsCap`, `pinsSoftCap`, `minWorkingHeadroom`, `coldCacheThresholdTokens`)                                                                               |

---

## Provider & T3 Code Notes

- **Anthropic:** OpenCode places explicit cache breakpoints at `system[0]` and `system[last]`, matching `cairn`'s Zone 1 and Zone 3 boundaries automatically.
- **OpenAI:** Hierarchical automatic prefix caching keeps Zone 1 warm across closes and delivers strong cost savings (`−42.6%` to `−46.9%` in our live benchmarks).
- **Gemini:** With `zone23Placement: "auto"` (default since `v0.2.0`), `opencode-cairn` keeps `systemInstruction` immutable across `/cairn close` boundaries so Gemini's implicit cache stays warm on OpenCode's base prompt.
- **T3 Code:** Because T3 Code runs your local OpenCode runtime when using the OpenCode provider, installing `@sayedhfatimi/opencode-cairn` once via `opencode plugin add @sayedhfatimi/opencode-cairn` automatically makes `/cairn` and `cairn_*` tools available inside T3 Code sessions as well.

## FAQ

- **Does `/cairn close` delete my OpenCode conversation history?**
  No. OpenCode's UI transcript, file diffs, and SQLite database stay 100% intact. `cairn` only prunes the outbound prompt array sent to the model.
- **I installed the plugin, why doesn't anything look different yet?**
  By design (zero-harm baseline). Start a session with `/cairn plan ...` or `/cairn pin ...` to activate Zones 2–3, or wait until a long task crosses `compactionThreshold` for automatic Stage-1 masking.
- **How do I completely clear `cairn` from a session?**
  Run `/cairn reset`. That clears `cairn`'s stored event stream and cursor for that session ID without affecting OpenCode's messages.
