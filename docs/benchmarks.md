# Live OpenCode Benchmarks (`@sayedhfatimi/opencode-cairn`)

**Measured date:** 2026-12-19
**Host runtime:** `opencode v2.6.4` (`@opencode/plugin` v2) + `@sayedhfatimi/cairn@0.3.0`
**Benchmark scripts:** [scripts/live-ab.ts](../scripts/live-ab.ts) · [scripts/live-coding-sprint.ts](../scripts/live-coding-sprint.ts)

All results below were measured end-to-end against real provider APIs through an isolated local `opencode v2.6.4` server (`stock` OpenCode vs. OpenCode with `opencode-cairn` loaded as a local plugin). Every run injects a fresh per-run nonce (`RUN_NONCE`) into workspace files so both modes start 100% cold with zero prompt-cache carryover.

## Reproducing Locally

Both benchmarks are opt-in and never run during `bun test`. Install `opencode` (`>= 2.6.4`), set one or more provider API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` / `GOOGLE_GENERATIVE_AI_API_KEY`), and run:

```bash
# Benchmark A: 6-task multi-file scaling + cairn_restore archive recovery
OPENCODE_CAIRN_LIVE_TEST=1 bun run live:ab -- --tasks=6

# Benchmark B: 4-task real read -> edit -> bun test coding sprint + cairn_propose_pin
OPENCODE_CAIRN_LIVE_TEST=1 bun run live:sprint
```

Optional overrides: `--models=anthropic/claude-sonnet-4-6,openai/gpt-5.4-mini,google/gemini-3.5-flash-lite` and `--out=report.json`.

---

## Benchmark A — 6-Task Multi-File Scaling & `cairn_restore` (`scripts/live-ab.ts`)

**Workload:** 6 sequential audit tasks across 6 ~12 KB TypeScript modules (`auth.ts`, `retry.ts`, `billing.ts`, `webhooks.ts`, `ratelimit.ts`, `audit.ts`, ~140 functions each). On each task, the agent reads the full file via OpenCode's `read` tool and states its `MODULE_INVARIANT`. In `cairn` mode, `/cairn pin` + `/cairn close` runs between tasks. Task 6 asks the agent to recall all 6 invariants. After recording the 6-task A/B totals, `cairn` mode runs a post-benchmark check asking the model to recover a unique `MODULE_RECOVERY_TOKEN` from Task 1's pruned archive via the `cairn_restore` tool _without_ re-reading disk.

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

### Per-Task Scaling Curve (`openai/gpt-5.4-mini`)

| Task                           | Stock Step Δ | Stock Cumul. Input | Stock Cost | `cairn` Step Δ | `cairn` Cumul. Input | `cairn` Cost |
| ------------------------------ | -----------: | -----------------: | ---------: | -------------: | -------------------: | -----------: |
| Task 1 (`auth.ts`)             |      +23,396 |             23,396 |   $0.01429 |        +23,840 |               23,840 |     $0.01447 |
| Task 2 (`retry.ts`)            |      +46,969 |             70,365 |   $0.03496 |        +64,648 |               88,488 |     $0.04566 |
| Task 3 (`billing.ts`)          |      +70,595 |            140,960 |   $0.07644 |        +37,589 |              126,077 |     $0.05952 |
| Task 4 (`webhooks.ts`)         |      +94,459 |            235,419 |   $0.10003 |        +24,830 |              150,907 |     $0.07382 |
| Task 5 (`ratelimit.ts`)        |     +118,942 |            354,361 |   $0.13498 |        +38,962 |              189,869 |     $0.09385 |
| Task 6 (`audit.ts` + recall 6) |     +143,234 |            497,595 |   $0.20761 |        +52,466 |              242,335 |     $0.11032 |

### Per-Task Scaling Curve (`google/gemini-3.5-flash-lite`)

| Task                           | Stock Step Δ | Stock Cumul. Input | Stock Cost | `cairn` Step Δ | `cairn` Cumul. Input | `cairn` Cost |
| ------------------------------ | -----------: | -----------------: | ---------: | -------------: | -------------------: | -----------: |
| Task 1 (`auth.ts`)             |      +33,556 |             33,556 |   $0.00749 |        +27,390 |               27,390 |     $0.00670 |
| Task 2 (`retry.ts`)            |      +56,210 |             89,766 |   $0.01403 |        +27,676 |               55,066 |     $0.01347 |
| Task 3 (`billing.ts`)          |      +85,113 |            174,879 |   $0.02150 |        +27,903 |               82,969 |     $0.02013 |
| Task 4 (`webhooks.ts`)         |     +114,306 |            289,185 |   $0.03002 |        +28,410 |              111,379 |     $0.02693 |
| Task 5 (`ratelimit.ts`)        |     +144,078 |            433,263 |   $0.03975 |        +28,928 |              140,307 |     $0.03410 |
| Task 6 (`audit.ts` + recall 6) |     +173,663 |            606,926 |   $0.05084 |        +28,683 |              168,990 |     $0.04151 |

**Key takeaway from Benchmark A:** Across Anthropic and Gemini, stock OpenCode's per-task input footprint grew linearly per step (`~28k → ~56k → ~85k → ~114k → ~143k → ~172k`, $O(N^2)$ cumulative), whereas `opencode-cairn` stayed completely flat (`~28k–30k/task`, $O(N)$ cumulative). All three models recalled `6/6` pinned invariants and independently invoked `cairn_restore` to recover Task 1's pruned archive token without re-reading disk.

---

## Benchmark B — 4-Task Real Coding Sprint (`scripts/live-coding-sprint.ts`)

**Workload:** A realistic multi-step TypeScript repo (`src/validator.ts`, `src/pricing.ts`, `src/ledger.ts`, `src/router.ts`, plus `tests/*.test.ts`). On each task, the agent must **read code, edit files, execute `bun test` via shell, fix failing tests, and verify green tests**:

1. **Task 1:** Fix `validateToken` (`aud` + `expMs` checks) and pass `tests/validator.test.ts`.
2. **Task 2:** Fix `quoteCharge` (idempotency key, amount validation, 10% bulk discount) and pass `tests/pricing.test.ts` (which prints verbose diagnostic logs).
3. **Task 3:** Fix `InMemoryLedger.append` (`duplicate_key` rejection) and pass `tests/ledger.test.ts`. In `cairn` mode, the model also invokes `cairn_propose_pin`, which remains `derived` until approved via `/cairn approve <proposalId>`.
4. **Task 4:** Wire `handleCheckout` in `src/router.ts` combining all three modules and pass the entire `bun test` suite.

### Cross-Provider Summary (4 Multi-Step Coding Tasks)

| Model                          | Stock Input | `cairn` Input | Input Savings | Stock Cost | `cairn` Cost | Cost Savings | Stock `bun test` | `cairn` `bun test` | `cairn_propose_pin` |
| ------------------------------ | ----------: | ------------: | ------------: | ---------: | -----------: | -----------: | ---------------: | -----------------: | ------------------: |
| `anthropic/claude-sonnet-4-6`  |     253,130 |       177,509 |     **29.9%** |   $0.18066 |     $0.16676 |     **7.7%** |         **PASS** |           **PASS** |            **PASS** |
| `openai/gpt-5.4-mini`          |   1,038,639 |       973,057 |      **6.3%** |   $0.29866 |     $0.29453 |     **1.4%** |         **PASS** |           **PASS** |            **PASS** |
| `google/gemini-3.5-flash-lite` |     310,581 |       295,860 |      **4.7%** |   $0.03408 |     $0.03899 |   **−14.4%** |         **PASS** |           **PASS** |            **PASS** |

### Per-Task Progression (`anthropic/claude-sonnet-4-6`)

| Task                              | Stock Step Δ | Stock Cumul. Input | Stock Cost | `cairn` Step Δ | `cairn` Cumul. Input | `cairn` Cost |
| --------------------------------- | -----------: | -----------------: | ---------: | -------------: | -------------------: | -----------: |
| Task 1 (`validator.ts`)           |      +38,437 |             38,437 |   $0.04257 |        +39,462 |               39,462 |     $0.04393 |
| Task 2 (`pricing.ts`)             |      +54,612 |             93,049 |   $0.08646 |        +43,194 |               82,656 |     $0.08656 |
| Task 3 (`ledger.ts` + proposal)   |      +72,874 |            165,923 |   $0.12885 |        +52,364 |              135,020 |     $0.12583 |
| Task 4 (`router.ts` + full suite) |      +87,207 |            253,130 |   $0.18066 |        +42,489 |              177,509 |     $0.16676 |

## Honest Engineering Takeaways & Crossover Analysis

1. **Zero accuracy penalty:** Every provider passed the full `bun test` suite and completed the live `cairn_propose_pin` → `/cairn approve` epistemic flow cleanly.
2. **Where task-boundary pruning wins big:** On sessions with 5+ tasks, large file/log reads (Benchmark A: **51%–72% fewer input tokens, 18%–47% lower billed cost** even with warm caches), or any pause exceeding provider `cacheTTL` (where unpruned sessions pay full uncached write rates on the entire accumulated transcript).
3. **Where the crossover point sits (Gemini on Benchmark B):** On a very short 4-task warm session with small (~4 KB) files, mutating Zone 3 on `closeTask` causes a single implicit-cache prefix re-warm on Gemini (`−4.7%` input tokens, `+$0.0049` cost) — and on Task 4 (`router.ts`), the model also re-read prior modules to check exact TypeScript export signatures. Two practical rules follow directly from this data:
   - **Don't over-prune tiny sub-steps:** Use `/cairn close` at real task boundaries, not between small 2-turn edits on the same module.
   - **Pin interfaces, not just prose:** When closing a module that downstream tasks will import, include its exported function signature in the Pin so later tasks don't need to re-read the file.
4. **Provider variance matters in agentic loops:** In Benchmark B on `openai/gpt-5.4-mini`, single-run agent step counts varied widely (Stock hit an 862k-token retry loop on Task 4 while `cairn` took more exploratory steps on Tasks 1–3), which is why pairing a controlled scaling benchmark (Benchmark A) with a realistic coding sprint (Benchmark B) gives a far clearer picture than either alone.
