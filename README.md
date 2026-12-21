# opencode-cairn

> OpenCode V2 plugin bringing [`@sayedhfatimi/cairn`](https://github.com/sayedhfatimi/cairn)'s 4-zone KV-cache-aware context pruning, task boundaries, epistemic Pins/Lessons, and lossless archive restoration to OpenCode (and T3 Code via OpenCode).

[![npm](https://img.shields.io/npm/v/@sayedhfatimi/opencode-cairn?logo=npm&color=cb3837)](https://www.npmjs.com/package/@sayedhfatimi/opencode-cairn)
[![CI](https://github.com/sayedhfatimi/opencode-cairn/actions/workflows/ci.yml/badge.svg)](https://github.com/sayedhfatimi/opencode-cairn/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

## Why `cairn` Instead of Blanket Auto-Compaction

Blanket auto-compaction (such as summarizing an entire session into one recap around 400K / ~367K tokens) waits until your context window is huge, then replaces it with a single lossy summary with no designed way back to dropped details. `cairn` keeps your full OpenCode history untouched while giving the model a small, reversible way to manage its own view at task boundaries:

- **Record vs. View — with designed access back:** Nothing is deleted from your local transcript. When finished phases are pruned from the active prompt, the model gets a designed, read-only filtered retrieval tool (`cairn_restore`) to pull exact error codes, contracts, or tool outputs back on demand.
- **Flat per-request windows instead of a 367K sawtooth:** Out of the box (`controllerMode: "autonomous"`), the model pins settled facts (`cairn_pin`), tidies rolling `[MODEL]` pins (`cairn_supersede_pin` / `cairn_unpin`), and prunes finished phases losslessly (`cairn_close_task`) when Zone 4 hits `budget.zone4NudgeThreshold` (default `36,000` tokens, or 75% of `compactionThreshold`; set `0` to disable) — keeping per-request prompts short, clean, and KV-cache-warm with zero LLM summarization.

## Install

Install directly from npm using the OpenCode CLI (`opencode >= 2.6`):

```bash
opencode plugin add @sayedhfatimi/opencode-cairn
```

Or add it to your `opencode.jsonc`:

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
        "budget": {
          "compactionThreshold": 48000,
          "zone4NudgeThreshold": 36000
        }
      }
    }
  ]
}
```

For local development against a checkout, point `"package"` at the local directory path (e.g. `"/absolute/path/to/opencode-cairn"`).

## Quickstart

`opencode-cairn` works with **zero setup** in its default autonomous mode, while still giving you explicit manual control or orchestrator-grade precision whenever you want it.

### 1. Zero-Config Autonomous Mode (Default)

Install the plugin and code normally — no `/cairn` commands or upfront plans required:

```text
# 1. Start working normally (explore, edit, run tests, spawn subagents).
# 2. As Zone 4 active working tokens reach budget.zone4NudgeThreshold (default 36,000 = 75% of
#    compactionThreshold; set 0 to disable), cairn injects a KV-cache-safe in-loop nudge.
# 3. At task or sub-phase boundaries, the model pins settled facts (cairn_pin), supersedes
#    stale rolling [MODEL] pins (cairn_supersede_pin), and prunes finished phases losslessly
#    (cairn_close_task) with zero LLM summarization.
# 4. Need a dropped detail back later? Just ask — the model pulls it via cairn_restore.
```

Model-authored pins and stubs are clearly tagged `[MODEL]`, and core `cairn` strictly forbids autonomous tools from unpinning or superseding human-authored Pins. Run `/cairn` anytime to inspect active pins and pruned message counts, or switch to strict manual control with `/cairn controller human`.

### 2. Manual Interactive Control (`/cairn controller human`)

Prefer to own every task boundary and pin yourself (with zero extra Zone 1 controller tool schemas)? Set `"controllerMode": "human"` in `opencode.jsonc` or run `/cairn controller human`:

```text
# 1. Work normally until a task is finished, then close it:
/cairn close Fixed JWT validation and got validator tests passing

# 2. Pin an exact contract before closing (or let the agent draft it for your approval):
> Propose a pin with the validateToken signature and error codes we settled on.
/cairn approve prop-...
# (Or write it directly: /cairn pin JWT aud must stay "checkout-api")

# 3. Hit a debugging dead end? Drop the noisy trail without polluting the next attempt:
/cairn abandon Dead-end retry loop on legacy parser
```

### 3. Automated & Orchestrated Workflows (Multi-Agent / Nested Subsessions)

Because `/cairn` commands are deterministic, zero-LLM-cost (`resume: false`), and isolated per OpenCode `sessionID`, an **orchestrating agent, harness, or CI runner** can either let autonomous mode manage parent/subagent windows automatically or drive worker subsessions explicitly in `"human"` mode (e.g. via `opencode run --session <id>`):

```text
/cairn plan Checkout service refactor: (1) validator, (2) pricing, (3) ledger, (4) router
# ... worker subsession runs Task 1 (reads, edits, runs tests, calls cairn_propose_pin) ...
/cairn inspect
/cairn approve prop-...     # or inject exact contracts directly with /cairn pin ...
/cairn close Task 1: validator fixed and tests passing
# ... Task 2 runs on the same warm session with an empty Zone 4 and approved contracts in Zone 3 ...
```

In `"human"` + `"strict"` mode, worker subagents can propose Pins, Lessons, and Plan updates via `cairn_propose_*`, while the orchestrator remains the sole authority that approves or prunes between subtasks — keeping Zone 1 KV-cache warm across tasks without spawning cold sessions or paying LLM summarization costs.

Read the full **[User Guide & Configuration Reference (docs/usage.md)](docs/usage.md)** for all workflows in depth, the complete `/cairn` command & model-tool reference, `opencode.jsonc` options (including `budget.zone4NudgeThreshold`), and provider notes.

## How It Works

`opencode-cairn` hooks into OpenCode V2's first-class `@opencode/plugin` lifecycle without mutating OpenCode's persisted UI transcript:

- **`ctx.session.hook("context")`:**
  - Projects `cairn` **Zone 2 (Living Plan)** and **Zone 3 (Consolidated Survivors: Active Pins, capped Lessons, Task Stubs)** onto `event.system` for Anthropic/OpenAI (aligning with OpenCode's `cache-policy.ts` breakpoints on `system[0]` and `system[last]`), or into `event.messages[0]` on `google`/`google-vertex` (`zone23Placement: "auto"`) so Gemini's `systemInstruction` stays 100% immutable across task closes.
  - **Parent → child read-only inheritance (`inheritParentContext: "readonly"`, default):** Child subagent sessions spawned by an active `cairn` parent automatically receive the parent's Zones 2–3 read-only (with zero child storage writes when idle, retained alongside child state if the child activates `cairn`) and can run read-only `cairn_restore` against ancestor `ArchiveRef`s while rejecting unrelated sessions.
  - Projects **Zone 4 (Active Working Material)** onto `event.messages`: prunes closed-task turns at atomic tool-call boundaries (zero summarization), applies deterministic Stage-1 batch observation masking to oversized older tool outputs and synthetic `<background-result>` subagent return envelopes with restorable `ArchiveRef` placeholders (content- and epoch-verified across compaction), and injects mid-task in-place Pins and restored archive spans without invalidating Zones 1–3.
  - Filters disallowed controller-tier tools out of `event.tools` so `"human"` mode adds **zero** extra Zone 1 tool-schema tokens, and passes through untouched with zero storage writes when no `cairn` features are active (zero-harm baseline).
- **`ctx.session.hook("compaction")`:** Preserves `cairn`'s Living Plan, Active Pins (including in-place pins), Lessons, and Task Stubs read-only from `inspect()` if OpenCode runs compaction, and resets message cursors and mask sequence floors cleanly.
- **`/cairn` slash command:** Human-authoritative controls (`/cairn plan`, `/cairn pin`, `/cairn unpin`, `/cairn lesson`, `/cairn close`, `/cairn abandon`, `/cairn restore`, `/cairn approve`, `/cairn reject`, `/cairn mask`, `/cairn inspect`, `/cairn mode`, `/cairn controller`, `/cairn cold-cache`, `/cairn ack`, `/cairn reset`, `/cairn help`).
- **Model-callable tools & 3-tier `controllerMode`:** Always exposes the 5 core tools (`cairn_inspect`, `cairn_propose_pin`, `cairn_propose_lesson`, `cairn_propose_plan_update`, `cairn_restore`). Defaults to **`"autonomous"`** (exposing `[MODEL]`-tagged `cairn_pin`, `cairn_unpin`, `cairn_supersede_pin`, `cairn_close_task`, and `cairn_abandon_task` with hard core protection against mutating human Pins and KV-cache-safe Zone 4 pressure nudges). Set `"controllerMode": "reversible"` for task-closing only, or `"controllerMode": "human"` (or `/cairn controller human`) for strict manual control with zero extra Zone 1 tool-schema tokens.

## Real-World Field Test (Autonomous Opus 5.5)

![Per-request context size: Autonomous cairn vs. Unpruned](docs/assets/opus-5-5-field-test-chart.png)

Measured on a real **132-step `anthropic/claude-opus-5-5` (high, 25:1 cache write:read ratio)** multi-agent orchestration on OpenCode (`opencode-cairn@0.6.0` / `cairn@0.8.0`, 21 sessions / 1,088 total steps) running in `controllerMode: "autonomous"` with **zero manual `/cairn` commands** and **zero compactions across all 21 sessions**:

- **Per-request window (parent orchestrator, OpenCode Zone 1 floor `10.9k` tok):** Peaked at **`96.6k`** (median **`54.7k`**, final **`64.5k`**) vs. **`329.2k`** exact-token unpruned counterfactual (**−70.6% peak**).
- **Cumulative parent input (summed across 132 requests):** **`7.01M`** vs. **`22.95M`** unpruned (**−69.5%**), with **`92.2%`** overall cache-read ratio (`100%` Zone 1 cache read across all 4 autonomous task closes).
- **5-minute cold-cache return (step 30, after a `311.9s` subagent wait past Anthropic's 5m TTL):** **`17.1k` cold cache write (`$0.089`)** vs. **`~81.8k` (`~$0.413`)** unpruned (**−79%**).
- **Parent session cost:** **`$5.76`** actual vs. **`~$9.26`** estimated unpruned (**−37.8%**; exact-token counterfactual with estimated 25:1 cache pricing).
- **Autonomous hygiene:** 4 autonomous `cairn_close_task` boundaries (`264.7k` net tokens pruned losslessly), 10 `[MODEL]` pins (including autonomous superseding), plus automatic Stage-1 masking on 6 heavy subagents reclaiming `272.8k` tokens across 90 tool outputs.

## Live Verified Benchmarks (`opencode v2.6.4`)

Measured end-to-end on 2026-12-19 – 2026-12-20 across **Anthropic (`claude-sonnet-5-5`), OpenAI (`gpt-5.4-mini`), and Google Gemini (`gemini-3.5-flash-lite`)** running inside an isolated local `opencode v2.6.4` server (100% cold start per run with fresh workspace nonces). See [docs/benchmarks.md](docs/benchmarks.md) for full per-task curves, Sonnet 5.5 vs. deprecated 4.6 cache-economics analysis, deterministic output-quality verification, and reproduction commands.

### Deterministic Output-Quality Verification — 10-Task Adversarial Policy Engine (`bun run live:quality`)

Zero-LLM-judge, 100-point hidden deterministic grader (44 checks, 440 seeded property-fuzz trials) covering superseding ADR contradictions (`v1 → v2 → v3`), 224 KB of noisy production logs, legacy refactor compatibility, and deleted-log archive archaeology via `cairn_restore`:

| Model                         | Quality Score (Stock / `cairn`) | Stock Input | `cairn` Input | Input Savings | Stock Cost | `cairn` Cost | Cost Savings | Duration (Stock → `cairn`) |
| ----------------------------- | ------------------------------: | ----------: | ------------: | ------------: | ---------: | -----------: | -----------: | -------------------------: |
| `anthropic/claude-sonnet-5-5` |       100.0 / **100.0** (44/44) |   3,603,880 |     1,099,391 |     **69.5%** |   $1.15489 |     $1.00921 |    **12.6%** |        324.2s → **309.8s** |

### Benchmark A — 6-Task Multi-File Scaling & `cairn_restore` (`bun run live:ab`)

| Model                          | Stock Input | `cairn` Input | Input Savings | Stock Cost | `cairn` Cost | Cost Savings | Recall | `cairn_restore` |
| ------------------------------ | ----------: | ------------: | ------------: | ---------: | -----------: | -----------: | -----: | --------------: |
| `anthropic/claude-sonnet-5-5`  |     757,614 |       228,544 |     **69.8%** |   $0.36925 |     $0.31196 |    **15.5%** |    6/6 |        **PASS** |
| `openai/gpt-5.4-mini`          |     497,595 |       242,335 |     **51.3%** |   $0.20761 |     $0.11032 |    **46.9%** |    6/6 |        **PASS** |
| `google/gemini-3.5-flash-lite` |     606,926 |       168,990 |     **72.2%** |   $0.05084 |     $0.04151 |    **18.4%** |    6/6 |        **PASS** |

### Benchmark B — 8-Task Real Coding Sprint (`read` → `edit` → `bun test`, `bun run live:sprint`)

| Model                          | Stock Input | `cairn` Input | Input Savings | Stock Cost | `cairn` Cost |     Cost Savings | `bun test` (Stock / `cairn`) | `cairn_propose_pin` |
| ------------------------------ | ----------: | ------------: | ------------: | ---------: | -----------: | ---------------: | ---------------------------: | ------------------: |
| `anthropic/claude-sonnet-5-5`  |     847,634 |       456,672 |     **46.1%** |   $0.28800 |     $0.26589 |         **7.7%** |              PASS / **PASS** |            **PASS** |
| `openai/gpt-5.4-mini`          |     832,149 |       345,554 |     **58.5%** |   $0.24948 |     $0.14320 |        **42.6%** |              PASS / **PASS** |            **PASS** |
| `google/gemini-3.5-flash-lite` |     978,662 |       478,471 |     **51.1%** |   $0.06159 |     $0.06492 | −5.4% _(+0.33¢)_ |              PASS / **PASS** |            **PASS** |

## Development

```bash
bun install
bun run check                                  # Biome + strict tsc + bun test
OPENCODE_CAIRN_LIVE_TEST=1 bun run live:ab      # 6-task multi-provider scaling benchmark
OPENCODE_CAIRN_LIVE_TEST=1 bun run live:sprint  # 8-task real read/edit/test sprint benchmark
OPENCODE_CAIRN_LIVE_TEST=1 bun run live:quality # 10-task deterministic output-quality suite
```

## License

Apache-2.0 — see [LICENSE](LICENSE).
