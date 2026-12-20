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
        "coldCacheMode": "advisory",
        "autoMask": true
      }
    }
  ]
}
```

For local development against a checkout, point `"package"` at the local directory path (e.g. `"/absolute/path/to/opencode-cairn"`).

## Quickstart Workflow

```text
/cairn plan Implement checkout service: (1) validator, (2) pricing, (3) ledger, (4) router
# ... work on Task 1 normally (read files, edit, run tests) ...
/cairn pin validator.ts exports validateToken(token, nowMs) enforcing aud="checkout-api" & expMs>nowMs
/cairn close Task 1: validateToken fixed and tests green
# ... Task 2 starts with an empty Zone 4, promoted Pins in Zone 3, and intact OpenCode UI history ...
/cairn inspect
```

Read the full **[User Guide & Configuration Reference (docs/usage.md)](docs/usage.md)** for the complete `/cairn` command reference, model tools (`cairn_propose_*`, `cairn_restore`), `opencode.jsonc` options, provider notes, and best practices.

## How It Works

`opencode-cairn` hooks into OpenCode V2's first-class `@opencode/plugin` lifecycle without mutating OpenCode's persisted UI transcript:

- **`ctx.session.hook("context")`:**
  - Appends `cairn` **Zone 2 (Living Plan)** and **Zone 3 (Consolidated Survivors: Active Pins, capped Lessons, Task Stubs)** onto `event.system` — aligning directly with OpenCode's `cache-policy.ts` automatic breakpoints on `system[0]` and `system[last]`.
  - Projects **Zone 4 (Active Working Material)** onto `event.messages`: prunes closed-task turns at atomic tool-call boundaries (zero summarization), applies deterministic Stage-1 batch observation masking to oversized older tool outputs with restorable `ArchiveRef` placeholders, and injects mid-task in-place Pins and restored archive spans without invalidating Zones 1–3.
  - Passes through untouched when no `cairn` features are active (zero-harm baseline).
- **`ctx.session.hook("compaction")`:** Preserves `cairn`'s Living Plan, Active Pins, Lessons, and Task Stubs if OpenCode runs compaction.
- **`/cairn` slash command:** Human-authoritative controls (`/cairn plan`, `/cairn pin`, `/cairn close`, `/cairn abandon`, `/cairn restore`, `/cairn approve`, `/cairn reject`, `/cairn mask`, `/cairn inspect`, `/cairn mode`, `/cairn cold-cache`, `/cairn ack`, `/cairn reset`).
- **Model-callable tools:** `cairn_inspect`, `cairn_propose_pin`, `cairn_propose_lesson`, `cairn_propose_plan_update`, and `cairn_restore` — enforcing `cairn`'s epistemic authority rule (model proposals remain `derived` until explicitly approved via `/cairn approve <id>`).

## Live Verified Benchmarks (`opencode v2.6.4`)

Measured end-to-end on 2026-12-19 across **Anthropic (`claude-sonnet-4-6`), OpenAI (`gpt-5.4-mini`), and Google Gemini (`gemini-3.5-flash-lite`)** running inside an isolated local `opencode v2.6.4` server (100% cold start per run with fresh workspace nonces). See [docs/benchmarks.md](docs/benchmarks.md) for full per-task curves, reproduction commands, and honest crossover analysis.

### Benchmark A — 6-Task Multi-File Scaling & `cairn_restore` (`bun run live:ab`)

| Model                          | Stock Input | `cairn` Input | Input Savings | Stock Cost | `cairn` Cost | Cost Savings | Recall | `cairn_restore` |
| ------------------------------ | ----------: | ------------: | ------------: | ---------: | -----------: | -----------: | -----: | --------------: |
| `anthropic/claude-sonnet-4-6`  |     596,368 |       180,292 |     **69.8%** |   $0.50890 |     $0.38334 |    **24.7%** |    6/6 |        **PASS** |
| `openai/gpt-5.4-mini`          |     497,595 |       242,335 |     **51.3%** |   $0.20761 |     $0.11032 |    **46.9%** |    6/6 |        **PASS** |
| `google/gemini-3.5-flash-lite` |     606,926 |       168,990 |     **72.2%** |   $0.05084 |     $0.04151 |    **18.4%** |    6/6 |        **PASS** |

### Benchmark B — 8-Task Real Coding Sprint (`read` → `edit` → `bun test`, `bun run live:sprint`)

| Model                          | Stock Input | `cairn` Input | Input Savings | Stock Cost | `cairn` Cost |     Cost Savings | `bun test` (Stock / `cairn`) | `cairn_propose_pin` |
| ------------------------------ | ----------: | ------------: | ------------: | ---------: | -----------: | ---------------: | ---------------------------: | ------------------: |
| `anthropic/claude-sonnet-4-6`  |   1,053,260 |       394,638 |     **62.5%** |   $0.59401 |     $0.40878 |        **31.2%** |              PASS / **PASS** |            **PASS** |
| `openai/gpt-5.4-mini`          |     832,149 |       345,554 |     **58.5%** |   $0.24948 |     $0.14320 |        **42.6%** |              PASS / **PASS** |            **PASS** |
| `google/gemini-3.5-flash-lite` |     978,662 |       478,471 |     **51.1%** |   $0.06159 |     $0.06492 | −5.4% _(+0.33¢)_ |              PASS / **PASS** |            **PASS** |

## Development

```bash
bun install
bun run check                                  # Biome + strict tsc + bun test
OPENCODE_CAIRN_LIVE_TEST=1 bun run live:ab     # 6-task multi-provider scaling benchmark
OPENCODE_CAIRN_LIVE_TEST=1 bun run live:sprint # 8-task real read/edit/test sprint benchmark
```

## License

Apache-2.0 — see [LICENSE](LICENSE).
