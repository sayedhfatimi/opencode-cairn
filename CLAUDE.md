# opencode-cairn

OpenCode V2 plugin (`@sayedhfatimi/opencode-cairn`) that integrates `@sayedhfatimi/cairn` into OpenCode: 4-zone KV-cache-aware context pruning, task boundaries, pins and lossless archive restoration.

## Durable design memory

Specs, plans, decisions, trackers and session logs live in `dev-vault` under the cairn project (this plugin has no project of its own):

- Project home: `~/Projects/dev-vault/projects/cairn/cairn.md`
- Open work (issue tracker): `~/Projects/dev-vault/projects/cairn/issues/open.md`
- Standing rules: `~/Projects/dev-vault/_shared/working-rules.md`

## Tooling & quality gate

- Use **`bun`** exclusively (`bun install`, `bun test`, `bun run check`). Never use npm/pnpm/yarn.
- Lint/format with **Biome** (`bun run lint`, `bun run lint:fix`).
- Before committing, `bun run check` (`biome check`, `tsc --noEmit`, `bun test`) must be green.
- `live:*` scripts call paid model APIs and exit unless `OPENCODE_CAIRN_LIVE_TEST=1`; API keys come from the environment (e.g. `op run --env-file …`, or a git-ignored `.env`). Run them only when the owner asks.

## Byte-identical model-visible and persisted text

- Everything this plugin sends to the model or stores is behaviour: Zone 1 tool names, descriptions and JSON schemas, Zone 2–4 text, the Zone 4 envelope and nudges, `/cairn` and inspect output, and the storage records (key order and presence included): the stream head `cairn:stream:*`, its segments `cairn:stream-seg:*`, `cairn:snapshot:*` (no longer written automatically, still read) and `cairn:cursor:*`.
- `tests/golden/` pins those bytes. A refactor must leave the golden tests and their `__fixtures__/` unchanged; a deliberate wording change is a behaviour change and needs the owner's decision and a release note.

## Paired changes with pi-cairn

- `sayedhfatimi/pi-cairn` (`~/Projects/pi-cairn`) implements the same harness on Pi. A change to shared behaviour (tools, `/cairn` commands, Zone 2–4 rendering, cursor and nudge logic, `scripts/quality-suite.ts`) needs the matching change in pi-cairn, or a tracker item saying why not.
- Primitives both plugins share live in cairn core (`@sayedhfatimi/cairn/core`): use them rather than re-implementing them here. A fix they need goes into cairn first.
- `scripts/quality-suite.ts` has a twin in pi-cairn, identical apart from the line-1 comment naming the other copy; edit both copies together.
