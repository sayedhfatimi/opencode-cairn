# Live OpenCode Benchmarks (`@sayedhfatimi/opencode-cairn`)

**Measured date:** 2026-12-19 – 2026-12-20
**Host runtime:** `opencode v2.6.4` (`@opencode/plugin` v2) + `@sayedhfatimi/cairn@0.3.0`
**Benchmark scripts:** [scripts/live-ab.ts](../scripts/live-ab.ts) · [scripts/live-coding-sprint.ts](../scripts/live-coding-sprint.ts)

All results below were measured end-to-end against real provider APIs through an isolated local `opencode v2.6.4` server (`stock` OpenCode vs. OpenCode with `opencode-cairn` loaded as a local plugin). Every run uses a fresh per-run nonce (`RUN_NONCE`) and an isolated `HOME` directory so both modes start 100% cold with zero prompt-cache carryover and zero host `~/.claude` / `~/.opencode` instruction leakage.

## Reproducing Locally

Both benchmarks are opt-in and never run during `bun test`. Install `opencode` (`>= 2.6.4`), set one or more provider API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` / `GOOGLE_GENERATIVE_AI_API_KEY`), and run:

```bash
# Benchmark A: 6-task multi-file scaling + cairn_restore archive recovery
OPENCODE_CAIRN_LIVE_TEST=1 bun run live:ab -- --tasks=6

# Benchmark B: 8-task hermetic read -> edit -> bun test coding sprint + cairn_propose_pin
OPENCODE_CAIRN_LIVE_TEST=1 bun run live:sprint
```

Optional overrides: `--models=anthropic/claude-sonnet-4-6,openai/gpt-5.4-mini,google/gemini-3.5-flash-lite` and `--out=report.json`.

---

## Benchmark A — 6-Task Multi-File Scaling & `cairn_restore` (`scripts/live-ab.ts`)

**Workload:** 6 sequential audit tasks across 6 ~12 KB TypeScript modules (`auth.ts`, `retry.ts`, `billing.ts`, `webhooks.ts`, `ratelimit.ts`, `audit.ts`, ~140 functions each). On each task, the agent reads the full file via OpenCode's `read` tool and states its `MODULE_INVARIANT`. In `cairn` mode, `/cairn pin` + `/cairn close` runs between tasks. Task 6 asks the agent to recall all 6 invariants. After recording the 6-task A/B totals, `cairn` mode runs a post-benchmark check asking the model to recover a unique `MODULE_RECOVERY_TOKEN` from Task 1's pruned archive via `cairn_restore` _without_ re-reading disk.

### Cross-Provider Summary (6 Warm Tasks, Cold Start)

| Model                          | Stock Input Tokens | `cairn` Input Tokens | Input Savings | Stock Cost (USD) | `cairn` Cost (USD) | Cost Savings | Recall | `cairn_restore` |
| ------------------------------ | -----------------: | -------------------: | ------------: | ---------------: | -----------------: | -----------: | -----: | --------------: |
| `anthropic/claude-sonnet-4-6`  |            596,368 |              180,292 |     **69.8%** |         $0.50890 |           $0.38334 |    **24.7%** |    6/6 |        **PASS** |
| `openai/gpt-5.4-mini`          |            497,595 |              242,335 |     **51.3%** |         $0.20761 |           $0.11032 |    **46.9%** |    6/6 |        **PASS** |
| `google/gemini-3.5-flash-lite` |            606,926 |              168,990 |     **72.2%** |         $0.05084 |           $0.04151 |    **18.4%** |    6/6 |        **PASS** |

### Per-Task Scaling Curve (`anthropic/claude-sonnet-4-6`)

| Task                           | Stock Step Δ | Stock Cumul. Input | Stock Cost | `cairn` Step Δ | `cairn` Cumul. Input | `cairn` Cost |
| ------------------------------ | -----------: | -----------------: | ---------: | -------------: | -------------------: | -----------: |
| Task 1 (`auth.ts`)             |      +28,619 |             28,619 |   $0.08345 |        +29,139 |               29,139 |     $0.07051 |
| Task 2 (`retry.ts`)            |      +56,694 |             85,313 |   $0.15067 |        +29,604 |               58,743 |     $0.13109 |
| Task 3 (`billing.ts`)          |      +84,909 |            170,222 |   $0.22633 |        +29,849 |               88,592 |     $0.19215 |
| Task 4 (`webhooks.ts`)         |     +113,268 |            283,490 |   $0.31105 |        +30,234 |              118,826 |     $0.25430 |
| Task 5 (`ratelimit.ts`)        |     +142,065 |            425,555 |   $0.40543 |        +30,771 |              149,597 |     $0.31806 |
| Task 6 (`audit.ts` + recall 6) |     +170,813 |            596,368 |   $0.50890 |        +30,695 |              180,292 |     $0.38334 |

### Per-Task Scaling Curve (`google/gemini-3.5-flash-lite`)

| Task                           | Stock Step Δ | Stock Cumul. Input | Stock Cost | `cairn` Step Δ | `cairn` Cumul. Input | `cairn` Cost |
| ------------------------------ | -----------: | -----------------: | ---------: | -------------: | -------------------: | -----------: |
| Task 1 (`auth.ts`)             |      +33,556 |             33,556 |   $0.00749 |        +27,390 |               27,390 |     $0.00670 |
| Task 2 (`retry.ts`)            |      +56,210 |             89,766 |   $0.01403 |        +27,676 |               55,066 |     $0.01347 |
| Task 3 (`billing.ts`)          |      +85,113 |            174,879 |   $0.02150 |        +27,903 |               82,969 |     $0.02013 |
| Task 4 (`webhooks.ts`)         |     +114,306 |            289,185 |   $0.03002 |        +28,410 |              111,379 |     $0.02693 |
| Task 5 (`ratelimit.ts`)        |     +144,078 |            433,263 |   $0.03975 |        +28,928 |              140,307 |     $0.03410 |
| Task 6 (`audit.ts` + recall 6) |     +173,663 |            606,926 |   $0.05084 |        +28,683 |              168,990 |     $0.04151 |

---

## Benchmark B — 8-Task Hermetic Real Coding Sprint (`scripts/live-coding-sprint.ts`)

**Workload:** An 8-module TypeScript checkout service (`validator.ts`, `pricing.ts`, `coupon.ts`, `tax.ts`, `ratelimit.ts`, `webhook.ts`, `ledger.ts`, `router.ts`, plus 8 `bun:test` suites). On each task, the agent **reads the full module and tests, edits real code, runs `bun test` via shell, fixes failures, and verifies green tests**. Task 7 exercises model-initiated `cairn_propose_pin` → human `/cairn approve`; Task 8 wires `router.ts` across all prior modules and passes the full 8-file `bun test` suite.

### Cross-Provider Summary (8 Multi-Step Coding Tasks, Hermetic `HOME`)

| Model                          | Stock Input | `cairn` Input | Input Savings | Stock Cost | `cairn` Cost |     Cost Savings | Stock `bun test` | `cairn` `bun test` | `cairn_propose_pin` |
| ------------------------------ | ----------: | ------------: | ------------: | ---------: | -----------: | ---------------: | ---------------: | -----------------: | ------------------: |
| `anthropic/claude-sonnet-4-6`  |   1,053,260 |       394,638 |     **62.5%** |   $0.59401 |     $0.40878 |        **31.2%** |         **PASS** |           **PASS** |            **PASS** |
| `openai/gpt-5.4-mini`          |     832,149 |       345,554 |     **58.5%** |   $0.24948 |     $0.14320 |        **42.6%** |         **PASS** |           **PASS** |            **PASS** |
| `google/gemini-3.5-flash-lite` |     978,662 |       478,471 |     **51.1%** |   $0.06159 |     $0.06492 | −5.4% _(+0.33¢)_ |         **PASS** |           **PASS** |            **PASS** |

### Per-Task Progression (`anthropic/claude-sonnet-4-6`)

| Task                              | Stock Step Δ | Stock Cumul. Input | Stock Cost | `cairn` Step Δ | `cairn` Cumul. Input | `cairn` Cost |
| --------------------------------- | -----------: | -----------------: | ---------: | -------------: | -------------------: | -----------: |
| Task 1 (`validator.ts`)           |      +42,705 |             42,705 |   $0.06313 |        +43,630 |               43,630 |     $0.04962 |
| Task 2 (`pricing.ts`)             |      +69,974 |            112,679 |   $0.13035 |        +51,959 |               95,589 |     $0.11452 |
| Task 3 (`coupon.ts`)              |     +105,311 |            217,990 |   $0.18933 |        +45,380 |              140,969 |     $0.15766 |
| Task 4 (`tax.ts`)                 |     +125,314 |            343,304 |   $0.25310 |        +45,567 |              186,536 |     $0.20089 |
| Task 5 (`ratelimit.ts`)           |     +145,969 |            489,273 |   $0.32473 |        +46,853 |              233,389 |     $0.24407 |
| Task 6 (`webhook.ts`)             |     +166,265 |            655,538 |   $0.40090 |        +47,098 |              280,487 |     $0.28940 |
| Task 7 (`ledger.ts` + proposal)   |     +186,733 |            842,271 |   $0.48317 |        +61,732 |              342,219 |     $0.34101 |
| Task 8 (`router.ts` + full suite) |     +210,989 |          1,053,260 |   $0.59401 |        +52,419 |              394,638 |     $0.40878 |

### Per-Task Progression (`openai/gpt-5.4-mini`)

| Task                              | Stock Step Δ | Stock Cumul. Input | Stock Cost | `cairn` Step Δ | `cairn` Cumul. Input | `cairn` Cost |
| --------------------------------- | -----------: | -----------------: | ---------: | -------------: | -------------------: | -----------: |
| Task 1 (`validator.ts`)           |      +33,106 |             33,106 |   $0.01121 |        +33,837 |               33,837 |     $0.01014 |
| Task 2 (`pricing.ts`)             |      +53,259 |             86,365 |   $0.03454 |        +40,484 |               74,321 |     $0.02870 |
| Task 3 (`coupon.ts`)              |      +80,921 |            167,286 |   $0.06593 |        +35,056 |              109,377 |     $0.04400 |
| Task 4 (`tax.ts`)                 |      +95,712 |            262,998 |   $0.09128 |        +35,912 |              145,289 |     $0.05844 |
| Task 5 (`ratelimit.ts`)           |     +140,326 |            403,324 |   $0.16004 |        +37,079 |              182,368 |     $0.07303 |
| Task 6 (`webhook.ts`)             |     +127,162 |            530,486 |   $0.18357 |        +36,585 |              218,953 |     $0.08560 |
| Task 7 (`ledger.ts` + proposal)   |     +141,375 |            671,861 |   $0.21007 |        +84,115 |              303,068 |     $0.11306 |
| Task 8 (`router.ts` + full suite) |     +160,288 |            832,149 |   $0.24948 |        +42,486 |              345,554 |     $0.14320 |

### Per-Task Progression (`google/gemini-3.5-flash-lite`, with immutable `systemInstruction`)

| Task                              | Stock Step Δ | Stock Cumul. Input | Stock Cost | `cairn` Step Δ | `cairn` Cumul. Input | `cairn` Cost |
| --------------------------------- | -----------: | -----------------: | ---------: | -------------: | -------------------: | -----------: |
| Task 1 (`validator.ts`)           |      +37,247 |             37,247 |   $0.00470 |        +48,475 |               48,475 |     $0.00676 |
| Task 2 (`pricing.ts`)             |      +63,421 |            100,668 |   $0.01154 |        +58,064 |              106,539 |     $0.01521 |
| Task 3 (`coupon.ts`)              |      +99,737 |            200,405 |   $0.01824 |        +39,495 |              146,034 |     $0.02128 |
| Task 4 (`tax.ts`)                 |     +117,808 |            318,213 |   $0.02544 |        +50,718 |              196,752 |     $0.02915 |
| Task 5 (`ratelimit.ts`)           |     +136,591 |            454,804 |   $0.03325 |        +52,529 |              249,281 |     $0.03627 |
| Task 6 (`webhook.ts`)             |     +154,807 |            609,611 |   $0.04156 |        +70,162 |              319,443 |     $0.04574 |
| Task 7 (`ledger.ts` + proposal)   |     +172,895 |            782,506 |   $0.05028 |       +101,296 |              420,739 |     $0.05715 |
| Task 8 (`router.ts` + full suite) |     +196,156 |            978,662 |   $0.06159 |        +57,732 |              478,471 |     $0.06492 |

## Engineering Takeaways

1. **Flat $O(N)$ scaling on real coding loops:** Across the 8-task sprint, Anthropic dropped from **1.05M → 395k input tokens (−62.5%, −31.2% USD cost)** and OpenAI dropped from **832k → 346k input tokens (−58.5%, −42.6% USD cost)**, with Task 8's prompt footprint **73.5%–75.2% smaller** than stock OpenCode and 100% `bun test` pass rates.
2. **Zero accuracy penalty & working epistemic governance:** Every provider passed all 8 `bun:test` suites, completed the live `cairn_propose_pin` → `/cairn approve` handoff, and passed `cairn_restore` lossless archive recovery in Benchmark A.
3. **Provider-aware Zone 2–3 placement (`zone23Placement: "auto"`):** Keeping `event.system` (`systemInstruction`) 100% immutable on `google`/`google-vertex` models and placing Zones 2–3 in the leading user message cut Gemini's Benchmark B `cairn` cost by **10.6%** ($0.07262 → $0.06492), improved input savings to **51.1%**, and cut Task 8 prompt size by **70.6%** (+57.7k vs. +196.2k). The remaining 0.33¢ warm-cache delta on a 6-cent Flash-Lite sprint reflects Gemini Flash-Lite's ultra-low cached-read rate ($0.025/M) plus `cairn` running the extra `cairn_propose_pin` turn on Task 7 that stock skips; on larger reads (Benchmark A) or after any cold-cache break, Gemini saves both tokens (**72.2%**) and cost (**18.4%**).
4. **Pin exported interfaces:** Including exact exported function signatures in Pins prevented unnecessary re-reads of closed modules on Task 8 (`router.ts`).
