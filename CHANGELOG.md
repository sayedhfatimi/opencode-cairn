# Changelog

All notable changes to `@sayedhfatimi/opencode-cairn` are documented in this file.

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
