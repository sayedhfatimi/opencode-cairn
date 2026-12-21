# opencode-cairn

> OpenCode V2 plugin bringing [`@sayedhfatimi/cairn`](https://github.com/sayedhfatimi/cairn)'s 4-zone KV-cache-aware context pruning, task boundaries, epistemic Pins/Lessons, and lossless archive restoration to OpenCode (and T3 Code via OpenCode).

[![npm](https://img.shields.io/npm/v/@sayedhfatimi/opencode-cairn?logo=npm&color=cb3837)](https://www.npmjs.com/package/@sayedhfatimi/opencode-cairn)
[![CI](https://github.com/sayedhfatimi/opencode-cairn/actions/workflows/ci.yml/badge.svg)](https://github.com/sayedhfatimi/opencode-cairn/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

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

`opencode-cairn` fits two distinct workflows cleanly — casual interactive coding where you barely touch slash commands, and structured orchestrated pipelines where a parent agent manages worker subsessions with surgical precision.

### 1. Everyday Interactive Coding (For Humans)

You don't need to write upfront sprint plans or memorize commands. Just chat and code normally — `cairn` stays invisible until you tell it a task is done:

```text
# 1. Start working normally (explore, edit, run tests). No /cairn setup required.

# 2. When you finish a piece of work and are about to move on to the next thing, close it:
/cairn close Fixed JWT validation and got validator tests passing

# 3. Want the agent to remember an exact contract before you close? Let it do the typing:
> Propose a pin with the validateToken signature and error codes we settled on.
/cairn approve prop-...
# (Or jot a quick plain-English note yourself: /cairn pin JWT aud must stay "checkout-api")

# 4. Keep chatting on the next task. Zone 4 is now clean, pinned decisions stay in Zone 3,
#    and your OpenCode chat scrollback stays untouched. Need an earlier detail back? Just ask:
> Check the archive from the JWT task for that exact error constant name.
```

If you hit a debugging dead end, run `/cairn abandon <why>` to drop the noisy trail without polluting the next attempt. Run `/cairn` anytime to see what's pinned and how many messages are pruned.

### 2. Automated & Orchestrated Workflows (Multi-Agent / Nested Subsessions)

Because `/cairn` commands are deterministic, zero-LLM-cost (`resume: false`), and isolated per OpenCode `sessionID`, an **orchestrating agent, harness, or CI runner** managing worker sessions or nested subsessions (e.g. via `opencode run --session <id>`) can manage a worker's context window with precision:

```text
/cairn plan Checkout service refactor: (1) validator, (2) pricing, (3) ledger, (4) router
# ... worker subsession runs Task 1 (reads, edits, runs tests, calls cairn_propose_pin) ...
/cairn inspect
/cairn approve prop-...     # or inject exact contracts directly with /cairn pin ...
/cairn close Task 1: validator fixed and tests passing
# ... Task 2 runs on the same warm session with an empty Zone 4 and approved contracts in Zone 3 ...
```

In `strict` mode (the default), worker subagents can propose Pins, Lessons, and Plan updates via `cairn_propose_*`, while the orchestrator remains the sole authority that approves or prunes between subtasks — keeping Zone 1 KV-cache warm across tasks without spawning cold sessions or paying LLM summarization costs.

Read the full **[User Guide & Configuration Reference (docs/usage.md)](docs/usage.md)** for both workflows in depth, the complete `/cairn` command & model-tool reference, `opencode.jsonc` options, and provider notes.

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
