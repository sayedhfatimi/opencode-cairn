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
| `google/gemini-3.5-flash-lite` |     978,110 |       501,511 |     **48.7%** |   $0.06254 |     $0.07262 | −16.1% _(+1.0¢)_ |         **PASS** |           **PASS** |            **PASS** |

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

### Per-Task Progression (`google/gemini-3.5-flash-lite`)

| Task                              | Stock Step Δ | Stock Cumul. Input | Stock Cost | `cairn` Step Δ | `cairn` Cumul. Input | `cairn` Cost |
| --------------------------------- | -----------: | -----------------: | ---------: | -------------: | -------------------: | -----------: |
| Task 1 (`validator.ts`)           |      +37,247 |             37,247 |   $0.00579 |        +48,380 |               48,380 |     $0.00713 |
| Task 2 (`pricing.ts`)             |      +63,401 |            100,648 |   $0.01261 |        +47,005 |               95,385 |     $0.01465 |
| Task 3 (`coupon.ts`)              |      +99,705 |            200,353 |   $0.01930 |        +39,421 |              134,806 |     $0.02076 |
| Task 4 (`tax.ts`)                 |     +117,750 |            318,103 |   $0.02647 |        +73,996 |              208,802 |     $0.03174 |
| Task 5 (`ratelimit.ts`)           |     +136,505 |            454,608 |   $0.03427 |        +52,419 |              261,221 |     $0.03885 |
| Task 6 (`webhook.ts`)             |     +154,715 |            609,323 |   $0.04257 |        +52,013 |              313,234 |     $0.04713 |
| Task 7 (`ledger.ts` + proposal)   |     +172,791 |            782,114 |   $0.05127 |       +100,913 |              414,147 |     $0.06104 |
| Task 8 (`router.ts` + full suite) |     +195,996 |            978,110 |   $0.06254 |        +87,364 |              501,511 |     $0.07262 |

## Engineering Takeaways

1. **Flat $O(N)$ scaling on real coding loops:** Across the 8-task sprint, Anthropic dropped from **1.05M → 395k input tokens (−62.5%, −31.2% USD cost)** and OpenAI dropped from **832k → 346k input tokens (−58.5%, −42.6% USD cost)**, with Task 8's prompt footprint **73.5%–75.2% smaller** than stock OpenCode and 100% `bun test` pass rates.
2. **Zero accuracy penalty & working epistemic governance:** Every provider passed all 8 `bun:test` suites, completed the live `cairn_propose_pin` → `/cairn approve` handoff, and passed `cairn_restore` lossless archive recovery in Benchmark A.
3. **Provider-specific cache mechanics (why Gemini saved 48.7% tokens yet cost +1.0¢ on Benchmark B):** Unlike Anthropic (explicit multi-breakpoint `system[]` caching) and OpenAI (automatic 128-token hierarchical prefix caching), Gemini's implicit cache has no partial prefix breakpoints inside `systemInstruction`. Mutating Zone 3 inside `systemInstruction` on each `/cairn close` caused Gemini to re-read OpenCode's ~11k-token Zone 1 uncached on Turn 1 of each new task (`183k` uncached vs. `97k` uncached in Stock). On larger per-task reads (Benchmark A, 12 KB files), Gemini still saved **72.2% input tokens and 18.4% USD cost**.
4. **Pin exported interfaces:** Including exact exported function signatures in Pins prevented unnecessary re-reads of closed modules on Task 8 (`router.ts`).
