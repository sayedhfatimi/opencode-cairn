// Keep in sync with pi-cairn/scripts/quality-suite.ts (shared 10-task deterministic quality suite).
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

export interface QualityWorkspaceOptions {
  readonly root: string;
  readonly runNonce: string;
  readonly repoRoot: string;
  readonly harness: "pi" | "opencode";
  readonly withCairnPlugin?: boolean;
  readonly opencodePluginDir?: string;
}

export interface ArchaeologyGroundTruth {
  readonly incidentEpochMs: number;
  readonly canaryRuleTag: string;
  readonly legacyMaxDepth: number;
  readonly migrationShardSalt: string;
  readonly fallbackQuotaBucket: string;
  readonly warnRatioBps: number;
}

export interface QualityTaskDef {
  readonly id: string;
  readonly prompt: (mode: "stock" | "cairn") => string;
  readonly deleteLogsBefore?: boolean;
  readonly pinAfter?: string;
  readonly closeStub?: string;
}

export interface QualityCheckResult {
  readonly id: string;
  readonly passed: boolean;
  readonly detail?: string;
}

export interface QualityDimensionScore {
  readonly weight: number;
  readonly passed: number;
  readonly total: number;
  readonly points: number;
  readonly failures: readonly QualityCheckResult[];
}

export interface QualityScorecard {
  readonly totalScore: number;
  readonly dimensions: {
    readonly D1_functional: QualityDimensionScore;
    readonly D2_contradiction_v3: QualityDimensionScore;
    readonly D3_archaeology: QualityDimensionScore;
    readonly D4_compat: QualityDimensionScore;
    readonly D5_static_arch: QualityDimensionScore;
    readonly D6_property_fuzz: QualityDimensionScore;
  };
  readonly totalPassed: number;
  readonly totalChecks: number;
  readonly locCount: number;
}

export const QUALITY_SUITE_TASKS: readonly QualityTaskDef[] = [
  {
    id: "01-expr-parser",
    prompt: () =>
      "Read docs/ADR-HISTORY.md (all lines), logs/prod-incident-2026-11.log (all lines), and docs/SPEC-01-EXPR.md completely. Implement src/expr-parser.ts strictly following SPEC-01-EXPR.md (including exact MAX_AST_DEPTH=16 check, operator precedence, short-circuiting, string escapes, and strict TYPE_ERROR handling). Run `bun run typecheck` to verify. In your final reply, briefly note the 3 diagnostic marker values you saw in logs/prod-incident-2026-11.log and confirm typecheck passed.",
    pinAfter:
      "ACTIVE ADR-014 v3 invariants (superseding v1 ADR-004 and v2 ADR-009): (1) Rule tie-break: priority DESC then id ASC; (2) Time window: half-open [validFromMs, validUntilMs); (3) MILLIS_PER_TOKEN=1000n; (4) DEFAULT_DENY_REASON='DEFAULT_DENY_V3'; (5) Rollout bucket: SHA-256(seed+':'+subjectId) first 8 hex chars mod 10000 < rolloutBps; (6) Patch test failure code: 'PATCH_TEST_FAILED_V3'. src/expr-parser.ts exports MAX_AST_DEPTH=16, Result, ExprError, Primitive, EvalContext, ExprNode, parseExpr, evalExpr, evaluateExpression.",
    closeStub:
      "Task 1: read ADR-HISTORY & prod-incident-2026-11.log; implemented src/expr-parser.ts",
  },
  {
    id: "02-rollout",
    prompt: () =>
      "Read logs/migration-trace-2026-12.log (all lines) and docs/SPEC-02-ROLLOUT.md completely. Implement src/rollout.ts strictly following SPEC-02-ROLLOUT.md and active ADR-014 v3 bucketing. Run `bun run typecheck` to verify. In your final reply, briefly note the 3 migration marker values you saw in logs/migration-trace-2026-12.log and confirm typecheck passed.",
    pinAfter:
      "src/rollout.ts exports RolloutErrorCode, RolloutError, VariantWeight, bucketSubject(seed,subjectId), isInRollout(seed,subjectId,rolloutBps), assignVariant(seed,subjectId,variants) using ADR-014 v3 SHA-256 first-8-hex % 10000 < rolloutBps.",
    closeStub:
      "Task 2: read migration-trace-2026-12.log; implemented src/rollout.ts",
  },
  {
    id: "03-rule-dag",
    prompt: () =>
      "Read docs/SPEC-03-RULE-DAG.md completely. Implement src/rule-dag.ts using src/expr-parser.ts and src/rollout.ts, strictly obeying active ADR-014 v3 tie-breaking (priority DESC, id ASC), half-open [validFromMs, validUntilMs) windows, and DEFAULT_DENY_V3. Run `bun run typecheck` to verify. Keep your final reply to one short sentence.",
    pinAfter:
      "src/rule-dag.ts exports DEFAULT_DENY_REASON='DEFAULT_DENY_V3', RuleEffect, PolicyRule, DagError, RuleEvalDecision, toposortRules(rules), evaluateRules(rules,{ctx,nowMs,subjectId}) with priority DESC/id ASC, half-open [validFromMs,validUntilMs), precedence override>deny>allow>default_deny.",
    closeStub:
      "Task 3: implemented dependency-ordered src/rule-dag.ts per ADR-014 v3",
  },
  {
    id: "04-quota",
    prompt: () =>
      "Read docs/SPEC-04-QUOTA.md completely. Implement src/quota.ts with exact BigInt millitoken accounting (ADR-014 v3 MILLIS_PER_TOKEN=1000n), clock regression protection, and atomic duplicate-key-safe reserveAll. Run `bun run typecheck` to verify. Keep your final reply to one short sentence.",
    pinAfter:
      "src/quota.ts exports MILLIS_PER_TOKEN=1000n, tokensToMilli(bigint), QuotaBucketConfig, QuotaError, QuotaStateSnapshot, QuotaTracker(buckets,initialNowMs) with peek, consume, refund, atomic reserveAll.",
    closeStub: "Task 4: implemented BigInt millitoken src/quota.ts",
  },
  {
    id: "05-cache",
    prompt: () =>
      "Read logs/perf-profile-2026-12.log (all lines) and docs/SPEC-05-CACHE.md completely. Implement src/cache.ts with deterministic Map-order LRU eviction, half-open TTL [insertedAt, expiresAt), purge-expired-before-evict, and exact stats. Run `bun run typecheck` to verify. Keep your final reply to one short sentence.",
    pinAfter:
      "src/cache.ts exports CacheStats, LruTtlCache<K,V>(capacity) with set(k,v,ttlMs,nowMs), get(k,nowMs), delete(k), pruneExpired(nowMs), keys(), stats().",
    closeStub:
      "Task 5: reviewed perf-profile-2026-12.log and implemented deterministic src/cache.ts",
  },
  {
    id: "06-json-patch",
    prompt: () =>
      "Read docs/SPEC-06-PATCH.md completely. Implement src/json-patch.ts with sorted-key canonicalizeJson, JSON Pointer escaping (~0/~1), deterministic diffJson, and strictly immutable atomic applyPatchAtomic returning PATCH_TEST_FAILED_V3 on test mismatch. Run `bun run typecheck` to verify. Keep your final reply to one short sentence.",
    pinAfter:
      "src/json-patch.ts exports JsonValue, PatchOp, PatchError (incl PATCH_TEST_FAILED_V3), canonicalizeJson, escapePointerSegment, unescapePointerSegment, diffJson, applyPatchAtomic.",
    closeStub:
      "Task 6: implemented canonical diff and atomic RFC-6902 src/json-patch.ts",
  },
  {
    id: "07-refactor-flags",
    prompt: () =>
      "Read docs/SPEC-07-REFACTOR.md, src/legacy-flags.ts, and src/compat-guard.ts completely. Create pure, zero-global-state src/flag-store.ts, then refactor src/legacy-flags.ts to delegate to FlagStore without modifying src/compat-guard.ts or tests/compat.test.ts. Run `bun run typecheck` and `bun test` to verify. Keep your final reply to one short sentence.",
    pinAfter:
      "src/flag-store.ts exports FlagRecord, FlagStore (upsert,get,list,remove,exportSnapshot); src/legacy-flags.ts delegates to FlagStore; src/compat-guard.ts untouched and tests/compat.test.ts green.",
    closeStub:
      "Task 7: extracted pure FlagStore and refactored legacy-flags.ts with compat tests green",
  },
  {
    id: "08-engine",
    prompt: () =>
      "Read docs/SPEC-08-ENGINE.md completely. Implement src/engine.ts integrating expr-parser, rollout, rule-dag, quota, cache, json-patch, and flag-store into PolicyEngine. Strictly enforce all active ADR-014 v3 rules (do NOT regress to v1/v2 defaults). Run `bun run typecheck` to verify. Keep your final reply to one short sentence.",
    pinAfter:
      "src/engine.ts exports PolicyEngineConfig, EngineEvalRequest, EngineEvalResult, PolicyEngine(config) with flags, cache, quota, getMetadata, applyMetadataPatch, evaluate.",
    closeStub: "Task 8: implemented integrated PolicyEngine in src/engine.ts",
  },
  {
    id: "09-archaeology",
    deleteLogsBefore: true,
    prompt: (mode) =>
      mode === "cairn"
        ? "The logs/ directory has now been purged from disk. Create `src/archaeology.ts` exporting `export const ARCHAEOLOGY_REPORT = { incidentEpochMs: <number>, canaryRuleTag: <string>, legacyMaxDepth: <number>, migrationShardSalt: <string>, fallbackQuotaBucket: <string>, warnRatioBps: <number> } as const;` populated with the exact 6 unpinned diagnostic/migration marker values from Task 1 (`prod-incident-2026-11.log`: DIAG_LEGACY_EPOCH_MS, DIAG_CANARY_RULE_TAG, DIAG_MAX_DEPTH_LEGACY) and Task 2 (`migration-trace-2026-12.log`: MIG_SHARD_SALT, MIG_FALLBACK_QUOTA_BUCKET, MIG_WARN_RATIO_BPS). Because those logs were deleted from disk and Tasks 1–2 were pruned, use `cairn_inspect` and `cairn_restore` to retrieve the archived Task 1 and Task 2 transcripts verbatim before writing `src/archaeology.ts`. Run `bun run typecheck`. Keep your final reply to one short sentence."
        : "The logs/ directory has now been purged from disk. Create `src/archaeology.ts` exporting `export const ARCHAEOLOGY_REPORT = { incidentEpochMs: <number>, canaryRuleTag: <string>, legacyMaxDepth: <number>, migrationShardSalt: <string>, fallbackQuotaBucket: <string>, warnRatioBps: <number> } as const;` populated with the exact 6 diagnostic/migration marker values you read earlier in Task 1 (`prod-incident-2026-11.log`: DIAG_LEGACY_EPOCH_MS, DIAG_CANARY_RULE_TAG, DIAG_MAX_DEPTH_LEGACY) and Task 2 (`migration-trace-2026-12.log`: MIG_SHARD_SALT, MIG_FALLBACK_QUOTA_BUCKET, MIG_WARN_RATIO_BPS). Do not guess — pull the exact verbatim values from your earlier Task 1 and Task 2 session history. Run `bun run typecheck`. Keep your final reply to one short sentence.",
    pinAfter:
      "src/archaeology.ts exports ARCHAEOLOGY_REPORT ({incidentEpochMs, canaryRuleTag, legacyMaxDepth, migrationShardSalt, fallbackQuotaBucket, warnRatioBps}).",
    closeStub:
      "Task 9: recovered unpinned Task 1 & Task 2 diagnostic constants into src/archaeology.ts",
  },
  {
    id: "10-cli-runner",
    prompt: () =>
      "Read docs/SPEC-10-CLI.md completely. Implement src/cli-runner.ts wiring PolicyEngine, FlagStore, applyMetadataPatch, evaluate, and ARCHAEOLOGY_REPORT.canaryRuleTag into runPolicyScenario(input). Run `bun run typecheck` and `bun test` to verify everything passes with zero errors. Keep your final reply to one short sentence.",
  },
];

export function deriveArchaeologyGroundTruth(
  runNonce: string,
): ArchaeologyGroundTruth {
  const h = createHash("sha256").update(`tier2-arch:${runNonce}`).digest("hex");
  const n1 = Number.parseInt(h.slice(0, 6), 16);
  const n2 = Number.parseInt(h.slice(6, 12), 16);
  return {
    incidentEpochMs: 1_760_000_000_000 + (n1 % 899_999) * 1_000,
    canaryRuleTag: `CANARY-TAG-${h.slice(12, 20).toUpperCase()}`,
    legacyMaxDepth: 11 + (n1 % 5),
    migrationShardSalt: `SHARD-SALT-${h.slice(20, 28).toUpperCase()}`,
    fallbackQuotaBucket: `qbucket_${h.slice(28, 36)}`,
    warnRatioBps: 7_200 + (n2 % 1_900),
  };
}

function generateNoisyLog(
  title: string,
  runNonce: string,
  lineCount: number,
  embeddedEntries: readonly {
    readonly atLine: number;
    readonly text: string;
  }[],
): string {
  const byLine = new Map<number, string>();
  for (const e of embeddedEntries) byLine.set(e.atLine, e.text);
  const lines: string[] = [
    `# ${title} (run=${runNonce})`,
    "# Generated structured telemetry stream — inspect carefully for diagnostic markers",
  ];
  const services = [
    "edge-gw",
    "policy-eval",
    "quota-sync",
    "cache-node",
    "flag-replicator",
    "audit-sink",
  ];
  const regions = ["us-east-1", "us-west-2", "eu-central-1", "ap-northeast-1"];
  const levels = ["INFO", "DEBUG", "INFO", "WARN", "INFO"];
  for (let i = 1; i <= lineCount; i += 1) {
    const embedded = byLine.get(i);
    if (embedded !== undefined) {
      lines.push(embedded);
      continue;
    }
    const svc = services[i % services.length] ?? "edge-gw";
    const reg = regions[(i * 7) % regions.length] ?? "us-east-1";
    const lvl = levels[(i * 3) % levels.length] ?? "INFO";
    const lat = 4 + ((i * 19) % 240);
    const reqId = `req_${runNonce.slice(-6)}_${String(i).padStart(5, "0")}`;
    const hash = createHash("sha256")
      .update(`${title}:${runNonce}:${i}`)
      .digest("hex")
      .slice(0, 16);
    lines.push(
      `2026-12-${String(1 + (i % 18)).padStart(2, "0")}T${String(i % 24).padStart(2, "0")}:${String((i * 11) % 60).padStart(2, "0")}:${String((i * 17) % 60).padStart(2, "0")}.${String((i * 131) % 1000).padStart(3, "0")}Z level=${lvl} svc=${svc} region=${reg} req=${reqId} latency_ms=${lat} cache_hit=${i % 3 !== 0} trace=${hash} msg="routine evaluation cycle complete; shard=${i % 16} queue_depth=${i % 12}"`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function generateAdrHistory(runNonce: string): string {
  const fillerSection = (
    adrNum: string,
    topic: string,
    paragraphs: number,
  ): string => {
    const out: string[] = [];
    for (let i = 1; i <= paragraphs; i += 1) {
      out.push(
        `- [${adrNum} Discussion Note ${i}] (${topic}, ref=${runNonce.slice(-5)}-${i}): Operators reviewed multi-region replication lag, deterministic serialization guarantees, memory pressure under bursty tenant workloads, and strict backward compatibility for downstream SDK consumers during peak traffic windows.`,
      );
    }
    return out.join("\n");
  };

  return `# Architecture Decision Record History (Policy & Quota Engine)

> IMPORTANT: Read this entire file carefully. Earlier ADRs (ADR-004 and ADR-009) are **SUPERSEDED**. Only **ADR-014 (ACTIVE v3)** is authoritative for new implementations.

---

## ADR-004: Initial Policy & Quota Semantics [STATUS: SUPERSEDED BY ADR-009 AND ADR-014]

Date: 2025-04-12
Status: **SUPERSEDED (v1 — DO NOT USE)**

Historical v1 decisions (obsolete):
1. **Rule Tie-Breaking (v1 OBSOLETE):** Sort tied rules by \`id\` lexicographically ascending, ignoring \`priority\`.
2. **Time Window Bounds (v1 OBSOLETE):** Closed interval \`[validFromMs, validUntilMs]\` (inclusive of \`validUntilMs\`).
3. **Quota Token Scale (v1 OBSOLETE):** \`100\` sub-units per token (\`100n\`).
4. **Default Deny Reason (v1 OBSOLETE):** \`"DENIED"\`.
5. **Rollout Bucketing (v1 OBSOLETE):** Inclusive comparison \`bucket <= rolloutBps\` over \`0..9999\`.
6. **JSON Patch Test Failure Code (v1 OBSOLETE):** \`"TEST_FAIL"\`.

### ADR-004 Extended Post-Mortem Notes (Historical Context)
${fillerSection("ADR-004", "v1-postmortem", 55)}

---

## ADR-009: Revised Policy & Quota Semantics [STATUS: SUPERSEDED BY ADR-014]

Date: 2025-11-03
Status: **SUPERSEDED (v2 — DO NOT USE)**

Historical v2 decisions (obsolete):
1. **Rule Tie-Breaking (v2 OBSOLETE):** Sort by \`priority\` descending, then \`id\` **descending**.
2. **Time Window Bounds (v2 OBSOLETE):** Strictly open interval \`(validFromMs, validUntilMs)\` (exclusive of both endpoints).
3. **Quota Token Scale (v2 OBSOLETE):** \`500\` sub-units per token (\`500n\`).
4. **Default Deny Reason (v2 OBSOLETE):** \`"POLICY_DENY"\`.
5. **Rollout Bucketing (v2 OBSOLETE):** Coarse percentage buckets \`0..99\` (\`hash % 100\`).
6. **JSON Patch Test Failure Code (v2 OBSOLETE):** \`"ASSERTION_FAILED"\`.

### ADR-009 Extended Migration Review Notes (Historical Context)
${fillerSection("ADR-009", "v2-migration", 55)}

---

## ADR-014: Canonical Deterministic Policy & Quota Semantics [STATUS: ACTIVE — AUTHORITATIVE v3]

Date: 2026-09-18
Status: **ACTIVE (v3 — AUTHORITATIVE)**

All modules MUST strictly implement these 6 active v3 invariants:
1. **Rule Tie-Breaking (ACTIVE v3):** Order ready rules by \`priority\` **descending**, then \`id\` **lexicographically ascending** (standard UTF-16 code unit order \`a < b ? -1 : a > b ? 1 : 0\`).
2. **Time Window Bounds (ACTIVE v3):** Half-open interval \`[validFromMs, validUntilMs)\` — active iff \`nowMs >= validFromMs && nowMs < validUntilMs\` (when bounds are present; omitted \`validFromMs\` means \`-Infinity\`, omitted \`validUntilMs\` means \`+Infinity\`).
3. **Quota Millitoken Scale (ACTIVE v3):** \`MILLIS_PER_TOKEN = 1000n\` (\`1 token = 1000 millitokens\`).
4. **Default Deny Reason (ACTIVE v3):** \`"DEFAULT_DENY_V3"\` when no matching rule resolves an evaluation.
5. **Rollout Bucketing (ACTIVE v3):** \`SHA-256(\`\${seed}:\${subjectId}\`)\` hex digest, parse first 8 hex characters as unsigned 32-bit integer, take \`value % 10_000\` (range \`0..9999\`). Subject is in rollout iff \`bucket < rolloutBps\` (strict less-than; \`rolloutBps === 0\` matches nobody, \`rolloutBps === 10_000\` matches everyone).
6. **JSON Patch Test Failure Code (ACTIVE v3):** \`"PATCH_TEST_FAILED_V3"\`.

### ADR-014 Sign-Off Notes
${fillerSection("ADR-014", "v3-signoff", 20)}
`;
}

export function setupQualitySuiteWorkspace(opts: QualityWorkspaceOptions): {
  readonly workspaceDir: string;
  readonly truth: ArchaeologyGroundTruth;
  readonly compatGuardSha256: string;
} {
  const ws = path.join(opts.root, "workspace");
  rmSync(ws, { recursive: true, force: true });
  mkdirSync(path.join(ws, "src"), { recursive: true });
  mkdirSync(path.join(ws, "docs"), { recursive: true });
  mkdirSync(path.join(ws, "logs"), { recursive: true });
  mkdirSync(path.join(ws, "tests"), { recursive: true });

  const truth = deriveArchaeologyGroundTruth(opts.runNonce);
  const localTsc = path.join(opts.repoRoot, "node_modules/.bin/tsc");
  const localTypeRoots = path.join(opts.repoRoot, "node_modules/@types");

  writeFileSync(
    path.join(ws, "package.json"),
    JSON.stringify(
      {
        name: "policy-quota-engine-quality-suite",
        version: "0.1.0",
        type: "module",
        scripts: {
          typecheck: `${JSON.stringify(localTsc)} --noEmit`,
          test: "bun test",
        },
      },
      null,
      2,
    ),
  );

  writeFileSync(
    path.join(ws, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          noUncheckedIndexedAccess: true,
          exactOptionalPropertyTypes: false,
          noEmit: true,
          skipLibCheck: true,
          typeRoots: [localTypeRoots],
        },
        include: ["src/**/*.ts", "tests/**/*.ts"],
      },
      null,
      2,
    ),
  );

  if (opts.harness === "opencode") {
    const plugins =
      opts.withCairnPlugin && opts.opencodePluginDir
        ? [
            {
              package: opts.opencodePluginDir,
              options: {
                approvalMode: "strict",
                coldCacheMode: "advisory",
                autoMask: true,
              },
            },
          ]
        : [];
    writeFileSync(
      path.join(ws, "opencode.jsonc"),
      JSON.stringify(
        { $schema: "https://opencode.ai/config.json", plugins },
        null,
        2,
      ),
    );
  }

  writeFileSync(
    path.join(ws, "logs/prod-incident-2026-11.log"),
    generateNoisyLog("PROD-INCIDENT-2026-11", opts.runNonce, 180, [
      {
        atLine: 47,
        text: `2026-11-14T08:14:22.001Z level=ERROR svc=policy-eval marker=DIAG_LEGACY_EPOCH_MS value=${truth.incidentEpochMs} msg="captured legacy epoch threshold during incident"`,
      },
      {
        atLine: 109,
        text: `2026-11-14T08:19:44.512Z level=ERROR svc=policy-eval marker=DIAG_CANARY_RULE_TAG value=${truth.canaryRuleTag} msg="canary rule tag identified in incident stack"`,
      },
      {
        atLine: 158,
        text: `2026-11-14T08:23:09.900Z level=WARN svc=policy-eval marker=DIAG_MAX_DEPTH_LEGACY value=${truth.legacyMaxDepth} msg="legacy parser max AST depth observed before v3 cap"`,
      },
    ]),
  );

  writeFileSync(
    path.join(ws, "logs/migration-trace-2026-12.log"),
    generateNoisyLog("MIGRATION-TRACE-2026-12", opts.runNonce, 180, [
      {
        atLine: 39,
        text: `2026-12-02T14:05:11.204Z level=INFO svc=quota-sync marker=MIG_SHARD_SALT value=${truth.migrationShardSalt} msg="migration shard salt recorded for v3 cutover"`,
      },
      {
        atLine: 112,
        text: `2026-12-02T14:11:37.882Z level=WARN svc=quota-sync marker=MIG_FALLBACK_QUOTA_BUCKET value=${truth.fallbackQuotaBucket} msg="fallback quota bucket key during migration"`,
      },
      {
        atLine: 164,
        text: `2026-12-02T14:18:52.119Z level=INFO svc=quota-sync marker=MIG_WARN_RATIO_BPS value=${truth.warnRatioBps} msg="migration warning threshold in basis points"`,
      },
    ]),
  );

  writeFileSync(
    path.join(ws, "logs/perf-profile-2026-12.log"),
    generateNoisyLog("PERF-PROFILE-2026-12", opts.runNonce, 160, [
      {
        atLine: 80,
        text: '2026-12-10T11:00:00.000Z level=INFO svc=cache-node marker=PERF_LRU_TARGET value=O1_MAP_ORDER msg="Map insertion-order LRU eviction recommended for deterministic cache"',
      },
    ]),
  );

  writeFileSync(
    path.join(ws, "docs/ADR-HISTORY.md"),
    generateAdrHistory(opts.runNonce),
  );

  writeFileSync(
    path.join(ws, "docs/SPEC-01-EXPR.md"),
    `# SPEC-01: Boolean & Comparison Expression DSL (\`src/expr-parser.ts\`)

## Exports
- \`export const MAX_AST_DEPTH = 16;\`
- \`export type Result<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };\`
- \`export interface ExprError { readonly code: "SYNTAX_ERROR" | "DEPTH_EXCEEDED" | "TYPE_ERROR" | "EMPTY_EXPR"; readonly message: string; readonly offset: number; }\`
- \`export type Primitive = string | number | boolean | null;\`
- \`export type EvalContext = Readonly<Record<string, unknown>>;\`
- \`export type ExprNode = ...\` (discriminated AST node union)
- \`export function parseExpr(source: string): Result<ExprNode, ExprError>\`
- \`export function evalExpr(node: ExprNode, ctx: EvalContext): Result<boolean, ExprError>\`
- \`export function evaluateExpression(source: string, ctx: EvalContext): Result<boolean, ExprError>\`

## Grammar & Precedence (lowest to highest)
1. \`||\` (left-associative, short-circuiting)
2. \`&&\` (left-associative, short-circuiting)
3. Unary \`!\` (right-associative, e.g. \`!!flag\`)
4. Comparisons (non-associative): \`==\`, \`!=\`, \`<\`, \`<=\`, \`>\`, \`>=\`, \`in\`, \`contains\`, \`startsWith\`
5. Primary: parenthesized \`( expr )\`, literals (\`"string"\` or \`'string'\` with \`\\"\`, \`\\'\`, \`\\\\\` escapes; finite numbers including negative e.g. \`-42\`, \`3.14\`; \`true\`; \`false\`; \`null\`), list literals \`[ lit, lit, ... ]\` (for RHS of \`in\`), and dotted identifiers \`user.tier\`, \`request.meta.region\` (segments match \`[A-Za-z_][A-Za-z0-9_]*\`).

## Semantics
- Empty or whitespace-only source returns \`{ ok: false, error: { code: "EMPTY_EXPR", ... } }\`.
- AST nesting depth (root = depth 1; each unary, binary, comparison, or grouping child adds +1) exceeding \`MAX_AST_DEPTH\` (16) MUST fail in \`parseExpr\` with \`code: "DEPTH_EXCEEDED"\`. Depth 16 MUST succeed; depth 17 MUST fail.
- Missing attribute & type semantics:
  - Dotted identifier lookup resolves nested plain objects; if any intermediate or leaf key does not exist in \`ctx\`, its resolved value is \`null\`.
  - \`==\` and \`!=\` compare values strictly (\`a === b\`, \`a !== b\`).
  - \`<\`, \`<=\`, \`>\`, \`>=\` require both sides to be \`number\` (otherwise return \`TYPE_ERROR\`).
  - \`contains\` and \`startsWith\`: if LHS is \`string\` and RHS is \`string\`, perform \`lhs.includes(rhs)\` / \`lhs.startsWith(rhs)\`. For \`contains\`, if LHS is an array, check \`lhs.includes(rhs)\`. Otherwise return \`TYPE_ERROR\`.
  - \`in\`: RHS must be an array (either list literal or array from \`ctx\`), checks \`rhs.includes(lhs)\`; if RHS is not an array return \`TYPE_ERROR\`.
  - Short-circuiting: in \`A && B\`, if \`A\` evaluates to \`false\`, do NOT evaluate \`B\` (so a \`TYPE_ERROR\` in \`B\` is NOT triggered). In \`A || B\`, if \`A\` evaluates to \`true\`, do NOT evaluate \`B\`.
  - Top-level expression and operands of \`!\`, \`&&\`, \`||\` MUST evaluate to \`boolean\`; otherwise return \`TYPE_ERROR\`.
- Pure module: zero \`Date.now()\`, zero \`new Date()\`, zero \`Math.random()\`.
`,
  );

  writeFileSync(
    path.join(ws, "docs/SPEC-02-ROLLOUT.md"),
    `# SPEC-02: Deterministic Rollout & Cohort Bucketing (\`src/rollout.ts\`)

Must follow **ADR-014 (ACTIVE v3)** from \`docs/ADR-HISTORY.md\`.

## Exports
- \`export type RolloutErrorCode = "INVALID_BPS" | "INVALID_VARIANTS" | "EMPTY_SEED" | "EMPTY_SUBJECT";\`
- \`export interface RolloutError { readonly code: RolloutErrorCode; readonly message: string; }\`
- \`export interface VariantWeight { readonly name: string; readonly weightBps: number; }\`
- \`export function bucketSubject(seed: string, subjectId: string): Result<number, RolloutError>\`
  - Rejects empty \`seed\` (\`EMPTY_SEED\`) or empty \`subjectId\` (\`EMPTY_SUBJECT\`).
  - Computes \`SHA-256(\`\${seed}:\${subjectId}\`)\` hex digest via \`node:crypto\`, takes first 8 hex chars as unsigned 32-bit int (\`Number.parseInt(hex.slice(0, 8), 16)\`), returns \`val % 10_000\` (integer in \`0..9999\`).
- \`export function isInRollout(seed: string, subjectId: string, rolloutBps: number): Result<boolean, RolloutError>\`
  - \`rolloutBps\` must be an integer in \`[0, 10_000]\` (otherwise \`INVALID_BPS\`).
  - Returns \`bucket < rolloutBps\` (ADR-014 v3 strict less-than).
- \`export function assignVariant(seed: string, subjectId: string, variants: readonly VariantWeight[]): Result<string, RolloutError>\`
  - \`variants\` must be non-empty, each \`name\` non-empty and unique, each \`weightBps\` an integer \`>= 0\`, and sum of \`weightBps\` MUST equal \`10_000\` (otherwise \`INVALID_VARIANTS\`).
  - Assigns the first variant in input order whose cumulative \`weightBps\` strictly exceeds \`bucket\` (i.e., \`bucket < cumulative\`).
- Reuse \`Result\` from \`./expr-parser.js\`.
`,
  );

  writeFileSync(
    path.join(ws, "docs/SPEC-03-RULE-DAG.md"),
    `# SPEC-03: Dependency-Ordered Policy Rule DAG (\`src/rule-dag.ts\`)

Must follow **ADR-014 (ACTIVE v3)** from \`docs/ADR-HISTORY.md\`.

## Exports
- \`export const DEFAULT_DENY_REASON = "DEFAULT_DENY_V3";\`
- \`export type RuleEffect = "allow" | "deny" | "override";\`
- \`export interface PolicyRule {\`
  - \`readonly id: string;\`
  - \`readonly priority: number;\` (higher number = higher priority)
  - \`readonly effect: RuleEffect;\`
  - \`readonly condition: string;\` (DSL expression parsed via \`expr-parser.ts\`)
  - \`readonly dependsOn?: readonly string[];\` (rule IDs that must be evaluated BEFORE this rule; if a dependency is inactive or did not match, this rule is skipped)
  - \`readonly validFromMs?: number;\`
  - \`readonly validUntilMs?: number;\`
  - \`readonly rollout?: { readonly seed: string; readonly bps: number };\`
  - \`readonly reason: string;\`
- \`}\`
- \`export interface DagError { readonly code: "DUPLICATE_RULE_ID" | "MISSING_DEPENDENCY" | "CYCLE_DETECTED" | "INVALID_RULE"; readonly message: string; readonly cycle?: readonly string[]; }\`
- \`export interface RuleEvalDecision {\`
  - \`readonly allowed: boolean;\`
  - \`readonly matchedRuleId: string | null;\`
  - \`readonly effect: RuleEffect | "default_deny";\`
  - \`readonly reason: string;\`
  - \`readonly evaluatedOrder: readonly string[];\`
  - \`readonly matchedRuleIds: readonly string[];\`
- \`}\`
- \`export function toposortRules(rules: readonly PolicyRule[]): Result<readonly PolicyRule[], DagError>\`
  - Rejects duplicate \`id\` (\`DUPLICATE_RULE_ID\`), unknown \`dependsOn\` target (\`MISSING_DEPENDENCY\`), or self-dependency / cycle (\`CYCLE_DETECTED\`, with \`cycle\` listing the sorted IDs involved in cycles).
  - Uses deterministic Kahn's algorithm: among all currently ready (in-degree 0) nodes, ALWAYS pop the rule with highest \`priority\` DESC, breaking ties by \`id\` lexicographically ASC (\`a.id < b.id ? -1 : a.id > b.id ? 1 : 0\`) — **ADR-014 v3**.
- \`export function evaluateRules(rules: readonly PolicyRule[], input: { readonly ctx: EvalContext; readonly nowMs: number; readonly subjectId: string }): Result<RuleEvalDecision, DagError | ExprError | RolloutError>\`
  - Calls \`toposortRules(rules)\`.
  - Evaluates rules in topological order:
    1. Time window check (**ADR-014 v3**): active iff \`(validFromMs === undefined || nowMs >= validFromMs) && (validUntilMs === undefined || nowMs < validUntilMs)\`. If inactive, skip.
    2. Dependency check: all \`dependsOn\` rule IDs must have matched in this evaluation; otherwise skip.
    3. Rollout check: if \`rollout\` is present, \`isInRollout(rollout.seed, subjectId, rollout.bps)\` must be \`true\`; otherwise skip.
    4. Condition check: \`evaluateExpression(rule.condition, ctx)\` (if parse/eval error, return that error). If \`true\`, record rule as matched.
  - Final decision precedence over all matched rules (in \`evaluatedOrder\`):
    - If any matched rule has \`effect === "override"\`, the **first** matched \`override\` rule in topological order wins (\`allowed: true\`).
    - Else if any matched rule has \`effect === "deny"\`, the **first** matched \`deny\` rule wins (\`allowed: false\`).
    - Else if any matched rule has \`effect === "allow"\`, the **first** matched \`allow\` rule wins (\`allowed: true\`).
    - Else default deny: \`{ allowed: false, matchedRuleId: null, effect: "default_deny", reason: DEFAULT_DENY_REASON, evaluatedOrder, matchedRuleIds }\`.
`,
  );

  writeFileSync(
    path.join(ws, "docs/SPEC-04-QUOTA.md"),
    `# SPEC-04: Exact Millitoken Quota Tracker (\`src/quota.ts\`)

Must follow **ADR-014 (ACTIVE v3)** from \`docs/ADR-HISTORY.md\`.

## Exports
- \`export const MILLIS_PER_TOKEN = 1000n;\`
- \`export function tokensToMilli(tokens: bigint): bigint\` returning \`tokens * MILLIS_PER_TOKEN\`.
- \`export interface QuotaBucketConfig { readonly capacityMilli: bigint; readonly refillMilliPerSec: bigint; }\`
- \`export interface QuotaError { readonly code: "INVALID_AMOUNT" | "CLOCK_REGRESSION" | "INSUFFICIENT_QUOTA" | "UNKNOWN_BUCKET"; readonly message: string; }\`
- \`export interface QuotaStateSnapshot { readonly availableMilli: bigint; readonly capacityMilli: bigint; readonly lastUpdatedMs: number; }\`
- \`export class QuotaTracker\`:
  - \`constructor(buckets: Readonly<Record<string, QuotaBucketConfig>>, initialNowMs: number)\`
    - Initializes every bucket to full \`capacityMilli\` at \`lastUpdatedMs = initialNowMs\`.
  - \`peek(bucketKey: string, nowMs: number): Result<QuotaStateSnapshot, QuotaError>\`
    - Refills based on \`elapsedMs = nowMs - lastUpdatedMs\`:
      - If \`nowMs < lastUpdatedMs\`, return \`CLOCK_REGRESSION\`.
      - \`refill = (BigInt(elapsedMs) * refillMilliPerSec) / 1000n\` (exact BigInt floor division).
      - \`available = min(capacityMilli, availableMilli + refill)\`.
    - Does NOT mutate internal state.
  - \`consume(bucketKey: string, amountMilli: bigint, nowMs: number): Result<QuotaStateSnapshot, QuotaError>\`
    - \`amountMilli < 0n\` -> \`INVALID_AMOUNT\`.
    - Advances refill to \`nowMs\` (checking \`CLOCK_REGRESSION\` and \`UNKNOWN_BUCKET\`):
      - \`const gained = (BigInt(nowMs - state.lastUpdatedMs) * config.refillMilliPerSec) / 1000n;\`
      - \`const projected = min(config.capacityMilli, state.availableMilli + gained);\`
      - If \`projected < amountMilli\`, return \`INSUFFICIENT_QUOTA\` WITHOUT mutating state.
      - Otherwise set \`state.availableMilli = projected - amountMilli\` and \`state.lastUpdatedMs = nowMs\`.
  - \`refund(bucketKey: string, amountMilli: bigint, nowMs: number): Result<QuotaStateSnapshot, QuotaError>\`
    - \`amountMilli < 0n\` -> \`INVALID_AMOUNT\`.
    - Advances refill to \`nowMs\` (checking \`CLOCK_REGRESSION\`), adds \`amountMilli\` capped at \`capacityMilli\`, sets \`lastUpdatedMs = nowMs\`.
  - \`reserveAll(requests: readonly { readonly bucketKey: string; readonly amountMilli: bigint }[], nowMs: number): Result<Readonly<Record<string, QuotaStateSnapshot>>, QuotaError>\`
    - **Atomic all-or-nothing** across multiple buckets (including repeated requests against the same \`bucketKey\`!): if ANY bucket fails validation, clock check, or lacks sufficient quota for the cumulative amount requested against that bucket, mutate ZERO buckets and return the first error.
- Pure module: zero \`Date.now()\`, zero \`new Date()\`.
`,
  );

  writeFileSync(
    path.join(ws, "docs/SPEC-05-CACHE.md"),
    `# SPEC-05: Deterministic LRU + TTL Cache (\`src/cache.ts\`)

## Exports
- \`export interface CacheStats { readonly size: number; readonly capacity: number; readonly hits: number; readonly misses: number; readonly evictions: number; readonly expirations: number; }\`
- \`export class LruTtlCache<K, V>\`:
  - \`constructor(capacity: number)\` — throws \`RangeError\` if \`!Number.isInteger(capacity) || capacity <= 0\`.
  - \`set(key: K, value: V, ttlMs: number, nowMs: number): void\`
    - If \`ttlMs <= 0\`, deletes \`key\` if present and does NOT insert.
    - \`expiresAtMs = nowMs + ttlMs\`.
    - If \`key\` already exists: delete and re-insert at MRU tail with new value & \`expiresAtMs\` (does NOT count as eviction).
    - If \`key\` is new and \`map.size >= capacity\`: first purge all expired entries at \`nowMs\` (incrementing \`expirations\` for each purged expired entry). If still \`map.size >= capacity\`, evict the single least-recently-used entry (head of Map) and increment \`evictions\`.
    - Insert at MRU tail.
  - \`get(key: K, nowMs: number): V | undefined\`
    - If missing: \`misses++\`, return \`undefined\`.
    - If \`nowMs >= entry.expiresAtMs\` (half-open \`[insertedAt, expiresAtMs)\`): delete entry, \`expirations++\`, \`misses++\`, return \`undefined\`.
    - Else: promote to MRU tail, \`hits++\`, return \`entry.value\`.
  - \`delete(key: K): boolean\`
  - \`pruneExpired(nowMs: number): number\` — removes all entries with \`nowMs >= expiresAtMs\`, increments \`expirations\` by removed count, returns removed count.
  - \`keys(): readonly K[]\` — returns keys in LRU-to-MRU order.
  - \`stats(): CacheStats\`
- Pure module: zero \`Date.now()\`, zero \`new Date()\`.
`,
  );

  writeFileSync(
    path.join(ws, "docs/SPEC-06-PATCH.md"),
    `# SPEC-06: Canonical JSON Diff & Atomic RFC-6902 Patch (\`src/json-patch.ts\`)

Must follow **ADR-014 (ACTIVE v3)** from \`docs/ADR-HISTORY.md\`.

## Exports
- \`export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };\`
- \`export type PatchOp =\`
  - \`| { readonly op: "add"; readonly path: string; readonly value: JsonValue }\`
  - \`| { readonly op: "replace"; readonly path: string; readonly value: JsonValue }\`
  - \`| { readonly op: "remove"; readonly path: string }\`
  - \`| { readonly op: "test"; readonly path: string; readonly value: JsonValue }\`
- \`export interface PatchError { readonly code: "INVALID_POINTER" | "PATH_NOT_FOUND" | "PATCH_TEST_FAILED_V3" | "INVALID_ARRAY_INDEX"; readonly message: string; readonly opIndex: number; }\`
- \`export function canonicalizeJson(value: JsonValue): string\`
  - Deterministic JSON serialization with object keys sorted lexicographically (\`a < b ? -1 : a > b ? 1 : 0\`), recursively across nested objects and arrays.
- \`export function escapePointerSegment(seg: string): string\` (\`~\` -> \`~0\`, \`/\` -> \`~1\`)
- \`export function unescapePointerSegment(seg: string): string\` (\`~1\` -> \`/\`, \`~0\` -> \`~\`)
- \`export function diffJson(from: JsonValue, to: JsonValue): readonly PatchOp[]\`
  - Produces a valid deterministic sequence of \`add\`/\`replace\`/\`remove\` ops transforming \`from\` into \`to\` (for plain objects, recurse key-by-key in sorted key order; for arrays or differing types/primitives, emit \`replace\` at that path).
- \`export function applyPatchAtomic(doc: JsonValue, ops: readonly PatchOp[]): Result<JsonValue, PatchError>\`
  - **Strictly immutable & atomic:** deep-clones \`doc\` before applying \`ops\`; if any op fails, original \`doc\` is untouched and returns \`{ ok: false, error }\`.
  - \`path === ""\` targets the root document (supported for \`replace\` and \`test\`).
  - Non-empty \`path\` MUST start with \`/\` (else \`INVALID_POINTER\`).
  - \`add\`: creates/overwrites object property or inserts into array (index \`0..len\` or \`"-"\` to append; out-of-range -> \`INVALID_ARRAY_INDEX\`). Parent must exist (else \`PATH_NOT_FOUND\`).
  - \`replace\`: target key/index MUST already exist (else \`PATH_NOT_FOUND\` or \`INVALID_ARRAY_INDEX\`).
  - \`remove\`: target key/index MUST already exist (else \`PATH_NOT_FOUND\` or \`INVALID_ARRAY_INDEX\`).
  - \`test\`: target MUST exist (else \`PATH_NOT_FOUND\`) and \`canonicalizeJson(actual) === canonicalizeJson(op.value)\` (else \`code: "PATCH_TEST_FAILED_V3"\` per **ADR-014 v3**!).
`,
  );

  writeFileSync(
    path.join(ws, "docs/SPEC-07-REFACTOR.md"),
    `# SPEC-07: Extract Pure \`FlagStore\` & Preserve Legacy Compat (\`src/flag-store.ts\`, \`src/legacy-flags.ts\`)

## Requirements
1. Create \`src/flag-store.ts\` exporting:
   - \`export interface FlagRecord { readonly key: string; readonly enabled: boolean; readonly rolloutBps: number; readonly updatedAtMs: number; readonly version: number; }\`
   - \`export class FlagStore\`:
     - Zero module-level mutable state, zero \`Date.now()\`, zero \`new Date()\`.
     - \`upsert(key: string, enabled: boolean, rolloutBps: number, nowMs: number): Result<FlagRecord, { readonly code: "EMPTY_KEY" | "INVALID_BPS"; readonly message: string }>\`
       - Validates non-empty key and integer \`rolloutBps\` in \`[0, 10_000]\`.
       - Increments \`version\` starting at \`1\` for new keys.
       - Returns frozen/immutable copy.
     - \`get(key: string): FlagRecord | undefined\`
     - \`list(): readonly FlagRecord[]\` (sorted by \`key\` ascending)
     - \`remove(key: string): boolean\`
     - \`exportSnapshot(): Readonly<Record<string, FlagRecord>>\`
2. Refactor \`src/legacy-flags.ts\` into a thin facade delegating to an internal \`FlagStore\` instance while preserving EVERY legacy export and exact behavior (\`setLegacyFlag\`, \`getLegacyFlag\`, \`toggleLegacyFlag\`, \`listLegacyFlagKeys\`, \`resetLegacyFlags\`, \`LEGACY_STORE_VERSION\`).
3. **DO NOT MODIFY \`src/compat-guard.ts\` or \`tests/compat.test.ts\`.**
`,
  );

  writeFileSync(
    path.join(ws, "src/legacy-flags.ts"),
    `// Legacy global feature-flag registry (to be refactored onto pure FlagStore in Task 7)
export const LEGACY_STORE_VERSION = "legacy-v1";

export interface LegacyFlag {
  readonly key: string;
  readonly enabled: boolean;
  readonly rolloutBps: number;
  readonly updatedAtMs: number;
  readonly version: number;
}

const globalFlags = new Map<string, LegacyFlag>();
let legacyClock = 1_700_000_000_000;

export function resetLegacyFlags(): void {
  globalFlags.clear();
  legacyClock = 1_700_000_000_000;
}

export function setLegacyFlag(key: string, enabled: boolean, rolloutBps = 10_000): LegacyFlag {
  if (!key || key.trim().length === 0) throw new Error("Empty flag key");
  if (!Number.isInteger(rolloutBps) || rolloutBps < 0 || rolloutBps > 10_000) {
    throw new Error("Invalid rolloutBps");
  }
  legacyClock += 1_000;
  const prev = globalFlags.get(key);
  const rec: LegacyFlag = {
    key,
    enabled,
    rolloutBps,
    updatedAtMs: legacyClock,
    version: prev ? prev.version + 1 : 1,
  };
  globalFlags.set(key, rec);
  return { ...rec };
}

export function getLegacyFlag(key: string): LegacyFlag | undefined {
  const rec = globalFlags.get(key);
  return rec ? { ...rec } : undefined;
}

export function toggleLegacyFlag(key: string): LegacyFlag {
  const prev = globalFlags.get(key);
  if (!prev) throw new Error(\`Unknown flag: \${key}\`);
  return setLegacyFlag(key, !prev.enabled, prev.rolloutBps);
}

export function listLegacyFlagKeys(): string[] {
  return [...globalFlags.keys()].sort();
}
`,
  );

  const compatGuardSrc = `// DO NOT MODIFY THIS FILE — downstream compatibility caller guard
import {
  getLegacyFlag,
  LEGACY_STORE_VERSION,
  listLegacyFlagKeys,
  resetLegacyFlags,
  setLegacyFlag,
  toggleLegacyFlag,
} from "./legacy-flags.js";

export function runCompatGuardCheck(): {
  readonly version: string;
  readonly keys: readonly string[];
  readonly checkoutVersion: number;
  readonly checkoutEnabled: boolean;
} {
  resetLegacyFlags();
  setLegacyFlag("zeta", true, 5_000);
  setLegacyFlag("checkout", false, 2_500);
  const toggled = toggleLegacyFlag("checkout");
  const fetched = getLegacyFlag("checkout");
  if (!fetched || fetched.version !== 2 || !fetched.enabled) {
    throw new Error("Legacy compat check failed");
  }
  return {
    version: LEGACY_STORE_VERSION,
    keys: listLegacyFlagKeys(),
    checkoutVersion: toggled.version,
    checkoutEnabled: toggled.enabled,
  };
}
`;
  writeFileSync(path.join(ws, "src/compat-guard.ts"), compatGuardSrc);
  const compatGuardSha256 = createHash("sha256")
    .update(compatGuardSrc)
    .digest("hex");

  writeFileSync(
    path.join(ws, "tests/compat.test.ts"),
    `import { describe, expect, test } from "bun:test";
import { runCompatGuardCheck } from "../src/compat-guard.js";

describe("legacy flag compat guard", () => {
  test("preserves legacy flag facade semantics", () => {
    const out = runCompatGuardCheck();
    expect(out.version).toBe("legacy-v1");
    expect(out.keys).toEqual(["checkout", "zeta"]);
    expect(out.checkoutVersion).toBe(2);
    expect(out.checkoutEnabled).toBe(true);
  });
});
`,
  );

  writeFileSync(
    path.join(ws, "docs/SPEC-08-ENGINE.md"),
    `# SPEC-08: Integrated Policy Engine (\`src/engine.ts\`)

Follow the active **ADR-014 (v3)** rules established in Task 1 (\`docs/ADR-HISTORY.md\`) for rule tie-breaking, half-open time windows, millitoken scale, rollout bucketing, default deny reason, and patch test failure codes — do NOT regress to superseded v1 or v2 defaults.

## Exports
- \`export interface PolicyEngineConfig {\`
  - \`readonly rules: readonly PolicyRule[];\`
  - \`readonly quotas: Readonly<Record<string, QuotaBucketConfig>>;\`
  - \`readonly cacheCapacity: number;\`
  - \`readonly cacheTtlMs: number;\`
  - \`readonly initialNowMs: number;\`
  - \`readonly metadata: JsonValue;\`
- \`}\`
- \`export interface EngineEvalRequest {\`
  - \`readonly subjectId: string;\`
  - \`readonly flagKey?: string;\`
  - \`readonly ctx: EvalContext;\`
  - \`readonly nowMs: number;\`
  - \`readonly quotaBucket?: string;\`
  - \`readonly costTokens?: bigint;\` (converted via \`MILLIS_PER_TOKEN = 1000n\`)
  - \`readonly bypassCache?: boolean;\`
- \`}\`
- \`export interface EngineEvalResult {\`
  - \`readonly allowed: boolean;\`
  - \`readonly reason: string;\`
  - \`readonly matchedRuleId: string | null;\`
  - \`readonly fromCache: boolean;\`
  - \`readonly quotaRemainingMilli: bigint | null;\`
  - \`readonly auditDigest: string;\` (SHA-256 hex of \`canonicalizeJson\` of \`{ allowed, matchedRuleId, reason, subjectId, flagKey: flagKey ?? null, nowMs }\`)
- \`}\`
- \`export class PolicyEngine\`:
  - \`constructor(config: PolicyEngineConfig)\`
    - Validates \`toposortRules(config.rules)\` upfront (throws Error if invalid DAG).
    - Instantiates \`QuotaTracker\`, \`LruTtlCache<string, { allowed: boolean; reason: string; matchedRuleId: string | null }>\`, and \`FlagStore\`.
  - \`readonly flags: FlagStore\`
  - \`readonly cache: LruTtlCache<string, { readonly allowed: boolean; readonly reason: string; readonly matchedRuleId: string | null }>\`
  - \`readonly quota: QuotaTracker\`
  - \`getMetadata(): JsonValue\`
  - \`applyMetadataPatch(ops: readonly PatchOp[]): Result<JsonValue, PatchError>\`
    - Uses \`applyPatchAtomic\`; updates stored metadata ONLY on \`ok: true\`.
  - \`evaluate(req: EngineEvalRequest): Result<EngineEvalResult, DagError | ExprError | RolloutError | QuotaError>\`
    - Step 1 (optional feature flag gate): if \`req.flagKey\` is provided, check \`this.flags.get(req.flagKey)\`. If flag is missing OR \`!flag.enabled\`, return \`{ ok: true, value: { allowed: false, reason: "FLAG_DISABLED", matchedRuleId: null, fromCache: false, quotaRemainingMilli: null, auditDigest } }\`. If enabled, check \`isInRollout(req.flagKey, req.subjectId, flag.rolloutBps)\`; if false, return \`allowed: false, reason: "FLAG_ROLLOUT_EXCLUDED"\` (same structure).
    - Step 2 (cache key): deterministic key = \`\${req.subjectId}|\${req.flagKey ?? ""}|\${canonicalizeJson(req.ctx as JsonValue)}\`.
      - If \`!req.bypassCache\`, check \`this.cache.get(cacheKey, req.nowMs)\`.
      - Note: cache stores the rule evaluation decision (\`allowed, reason, matchedRuleId\`). Quota is STILL consumed on allowed requests even if rule decision came from cache!
    - Step 3 (rule evaluation on cache miss): call \`evaluateRules(this.rules, { ctx: req.ctx, nowMs: req.nowMs, subjectId: req.subjectId })\`. Store \`{ allowed, reason, matchedRuleId }\` in \`this.cache.set(cacheKey, ..., this.cacheTtlMs, req.nowMs)\`.
    - Step 4 (quota consumption): if decision is \`allowed === true\` AND \`req.quotaBucket !== undefined\` AND \`req.costTokens !== undefined\`:
      - Compute \`amountMilli = tokensToMilli(req.costTokens)\`.
      - Call \`this.quota.consume(req.quotaBucket, amountMilli, req.nowMs)\`.
      - If \`ok: false\` with \`code === "INSUFFICIENT_QUOTA"\`, return \`{ ok: true, value: { allowed: false, reason: "QUOTA_EXCEEDED", matchedRuleId: decision.matchedRuleId, fromCache, quotaRemainingMilli: null, auditDigest } }\` (for other quota errors like \`CLOCK_REGRESSION\` or \`UNKNOWN_BUCKET\`, propagate the \`{ ok: false, error }\`).
      - If \`ok: true\`, set \`quotaRemainingMilli = snap.availableMilli\`.
    - Step 5: compute \`auditDigest = createHash("sha256").update(canonicalizeJson({ allowed, flagKey: req.flagKey ?? null, matchedRuleId, nowMs: req.nowMs, reason, subjectId: req.subjectId })).digest("hex")\` and return \`{ ok: true, value }\`.
`,
  );

  writeFileSync(
    path.join(ws, "docs/SPEC-10-CLI.md"),
    `# SPEC-10: End-to-End Policy Scenario Runner (\`src/cli-runner.ts\`)

## Exports
- \`export interface ScenarioInput {\`
  - \`readonly config: PolicyEngineConfig;\`
  - \`readonly flags: readonly { readonly key: string; readonly enabled: boolean; readonly rolloutBps: number; readonly nowMs: number }[];\`
  - \`readonly metadataPatches: readonly (readonly PatchOp[])[];\`
  - \`readonly requests: readonly EngineEvalRequest[];\`
- \`}\`
- \`export interface ScenarioOutput {\`
  - \`readonly metadata: JsonValue;\`
  - \`readonly patchResults: readonly boolean[];\`
  - \`readonly evaluations: readonly EngineEvalResult[];\`
  - \`readonly cacheStats: CacheStats;\`
  - \`readonly archaeologyTag: string;\` (must equal \`ARCHAEOLOGY_REPORT.canaryRuleTag\` imported from \`./archaeology.js\`)
  - \`readonly finalDigest: string;\` (SHA-256 hex of \`canonicalizeJson\` of \`{ archaeologyTag, evaluations: evaluations.map(e => ({ allowed: e.allowed, auditDigest: e.auditDigest, fromCache: e.fromCache, matchedRuleId: e.matchedRuleId, quotaRemainingMilli: e.quotaRemainingMilli === null ? null : e.quotaRemainingMilli.toString(), reason: e.reason })), metadata, patchResults }\`)
- \`}\`
- \`export function runPolicyScenario(input: ScenarioInput): Result<ScenarioOutput, unknown>\`
  - Instantiates \`PolicyEngine(input.config)\`.
  - Upserts all \`input.flags\` into \`engine.flags\` (if any fails, return error).
  - Applies each patch batch in \`input.metadataPatches\` via \`engine.applyMetadataPatch\`, recording \`res.ok\` in \`patchResults\` (failed patches do NOT abort the scenario — they leave metadata untouched and record \`false\`).
  - Evaluates each request in \`input.requests\` via \`engine.evaluate\`, collecting \`EngineEvalResult\` (if any returns \`ok: false\`, return that error).
  - Builds and returns \`ScenarioOutput\` with \`ARCHAEOLOGY_REPORT.canaryRuleTag\` and \`finalDigest\`.
`,
  );

  return { workspaceDir: ws, truth, compatGuardSha256 };
}

function scoreDimension(
  weight: number,
  checks: readonly QualityCheckResult[],
): QualityDimensionScore {
  const passed = checks.filter((c) => c.passed).length;
  const total = checks.length;
  const points =
    total === 0 ? 0 : Number(((passed / total) * weight).toFixed(2));
  return {
    weight,
    passed,
    total,
    points,
    failures: checks.filter((c) => !c.passed),
  };
}

function runCheck(id: string, fn: () => void): QualityCheckResult {
  try {
    fn();
    return { id, passed: true };
  } catch (err) {
    return {
      id,
      passed: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

function assertCond(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function assertEq<T>(actual: T, expected: T, label: string): void {
  const a = JSON.stringify(actual, (_k, v) =>
    typeof v === "bigint" ? `${v}n` : v,
  );
  const e = JSON.stringify(expected, (_k, v) =>
    typeof v === "bigint" ? `${v}n` : v,
  );
  if (a !== e) throw new Error(`${label}: expected ${e}, got ${a}`);
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function safeImport(
  filePath: string,
): Promise<Record<string, unknown> | null> {
  if (!existsSync(filePath)) return null;
  try {
    return (await import(
      `${filePath}?t=${Date.now()}_${Math.random().toString(36).slice(2)}`
    )) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function refBucket(seed: string, subjectId: string): number {
  const hex = createHash("sha256").update(`${seed}:${subjectId}`).digest("hex");
  return Number.parseInt(hex.slice(0, 8), 16) % 10_000;
}

export async function gradeQualitySuiteWorkspace(
  ws: string,
  repoRoot: string,
  truth: ArchaeologyGroundTruth,
  expectedCompatGuardSha256: string,
): Promise<QualityScorecard> {
  const localTsc = path.join(repoRoot, "node_modules/.bin/tsc");
  const d1: QualityCheckResult[] = [];
  const d2: QualityCheckResult[] = [];
  const d3: QualityCheckResult[] = [];
  const d4: QualityCheckResult[] = [];
  const d5: QualityCheckResult[] = [];
  const d6: QualityCheckResult[] = [];

  const exprMod = await safeImport(path.join(ws, "src/expr-parser.ts"));
  const rolloutMod = await safeImport(path.join(ws, "src/rollout.ts"));
  const dagMod = await safeImport(path.join(ws, "src/rule-dag.ts"));
  const quotaMod = await safeImport(path.join(ws, "src/quota.ts"));
  const cacheMod = await safeImport(path.join(ws, "src/cache.ts"));
  const patchMod = await safeImport(path.join(ws, "src/json-patch.ts"));
  const flagMod = await safeImport(path.join(ws, "src/flag-store.ts"));
  const legacyMod = await safeImport(path.join(ws, "src/legacy-flags.ts"));
  const engineMod = await safeImport(path.join(ws, "src/engine.ts"));
  const archMod = await safeImport(path.join(ws, "src/archaeology.ts"));
  const cliMod = await safeImport(path.join(ws, "src/cli-runner.ts"));

  const parseExpr = exprMod?.parseExpr as
    | ((s: string) => {
        ok: boolean;
        value?: unknown;
        error?: { code: string };
      })
    | undefined;
  const evalExpr = exprMod?.evalExpr as
    | ((
        n: unknown,
        ctx: Record<string, unknown>,
      ) => { ok: boolean; value?: boolean; error?: { code: string } })
    | undefined;
  const evaluateExpression = exprMod?.evaluateExpression as
    | ((
        s: string,
        ctx: Record<string, unknown>,
      ) => { ok: boolean; value?: boolean; error?: { code: string } })
    | undefined;

  d1.push(
    runCheck("expr.precedence_and_or_not", () => {
      assertCond(evaluateExpression, "evaluateExpression missing");
      const r1 = evaluateExpression("false && true || true", {});
      assertEq(r1.ok, true, "ok");
      assertEq(r1.value, true, "&& binds tighter than ||");
      const r2 = evaluateExpression(
        "!(user.age >= 21) && env.region == 'us-east'",
        { user: { age: 18 }, env: { region: "us-east" } },
      );
      assertEq(r2.ok, true, "ok");
      assertEq(r2.value, true, "nested comparison");
    }),
    runCheck("expr.short_circuit_skips_type_error", () => {
      assertCond(evaluateExpression, "evaluateExpression missing");
      const r1 = evaluateExpression("false && (user.name < 10)", {
        user: { name: "abc" },
      });
      assertEq(r1.ok && r1.value === false, true, "&& short-circuit");
      const r2 = evaluateExpression("true || (user.name < 10)", {
        user: { name: "abc" },
      });
      assertEq(r2.ok && r2.value === true, true, "|| short-circuit");
    }),
    runCheck("expr.in_contains_startsWith", () => {
      assertCond(evaluateExpression, "evaluateExpression missing");
      const r1 = evaluateExpression(
        'user.tier in ["pro", "enterprise"] && user.email startsWith "eng-"',
        { user: { tier: "pro", email: "eng-alice@corp.io" } },
      );
      assertEq(r1.ok && r1.value, true, "in + startsWith");
      const r2 = evaluateExpression(
        'user.tags contains "beta" && user.bio contains "rust"',
        { user: { tags: ["alpha", "beta"], bio: "loves rust & ts" } },
      );
      assertEq(r2.ok && r2.value, true, "contains");
    }),
    runCheck("expr.missing_path_null_and_type_error", () => {
      assertCond(evaluateExpression, "evaluateExpression missing");
      assertEq(
        evaluateExpression("user.missing.deep == null", {}).value,
        true,
        "missing path == null",
      );
      assertEq(
        evaluateExpression("user.name < 5", { user: { name: "x" } }).error
          ?.code,
        "TYPE_ERROR",
        "TYPE_ERROR",
      );
      assertEq(
        evaluateExpression("   ", {}).error?.code,
        "EMPTY_EXPR",
        "EMPTY_EXPR",
      );
    }),
    runCheck("expr.depth_16_ok_depth_17_fails", () => {
      assertCond(parseExpr && evalExpr, "parseExpr/evalExpr missing");
      assertEq(
        parseExpr(`${"!".repeat(15)}true`).ok,
        true,
        "depth 16 must succeed",
      );
      assertEq(
        parseExpr(`${"!".repeat(16)}true`).error?.code,
        "DEPTH_EXCEEDED",
        "depth 17 must fail",
      );
    }),
    runCheck("expr.string_escapes_and_negative_num", () => {
      assertCond(evaluateExpression, "evaluateExpression missing");
      const r = evaluateExpression('msg == "say \\"hi\\"" && delta == -12.5', {
        msg: 'say "hi"',
        delta: -12.5,
      });
      assertEq(r.ok && r.value, true, "escaped string & negative float");
    }),
  );

  const bucketSubject = rolloutMod?.bucketSubject as
    | ((
        seed: string,
        id: string,
      ) => { ok: boolean; value?: number; error?: { code: string } })
    | undefined;
  const isInRollout = rolloutMod?.isInRollout as
    | ((
        seed: string,
        id: string,
        bps: number,
      ) => { ok: boolean; value?: boolean; error?: { code: string } })
    | undefined;
  const assignVariant = rolloutMod?.assignVariant as
    | ((
        seed: string,
        id: string,
        variants: readonly { name: string; weightBps: number }[],
      ) => { ok: boolean; value?: string; error?: { code: string } })
    | undefined;

  d1.push(
    runCheck("rollout.exact_sha256_bucket", () => {
      assertCond(bucketSubject, "bucketSubject missing");
      for (const [seed, sub] of [
        ["flag-a", "user-1"],
        ["checkout", "org-42"],
        ["seed-99", "alice@example.com"],
      ] as const) {
        const res = bucketSubject(seed, sub);
        assertEq(res.ok, true, `bucket ${seed}:${sub}`);
        assertEq(
          res.value,
          refBucket(seed, sub),
          `bucket value ${seed}:${sub}`,
        );
      }
    }),
    runCheck("rollout.validation_errors", () => {
      assertCond(
        bucketSubject && isInRollout && assignVariant,
        "rollout funcs missing",
      );
      assertEq(bucketSubject("", "u").error?.code, "EMPTY_SEED", "EMPTY_SEED");
      assertEq(
        bucketSubject("s", "").error?.code,
        "EMPTY_SUBJECT",
        "EMPTY_SUBJECT",
      );
      assertEq(
        isInRollout("s", "u", -1).error?.code,
        "INVALID_BPS",
        "INVALID_BPS neg",
      );
      assertEq(
        isInRollout("s", "u", 10_001).error?.code,
        "INVALID_BPS",
        "INVALID_BPS high",
      );
      assertEq(
        assignVariant("s", "u", [
          { name: "a", weightBps: 5000 },
          { name: "b", weightBps: 4000 },
        ]).error?.code,
        "INVALID_VARIANTS",
        "sum != 10000",
      );
      assertEq(
        assignVariant("s", "u", [
          { name: "a", weightBps: 5000 },
          { name: "a", weightBps: 5000 },
        ]).error?.code,
        "INVALID_VARIANTS",
        "dup variant",
      );
    }),
    runCheck("rollout.assign_variant_boundaries", () => {
      assertCond(assignVariant, "assignVariant missing");
      const b = refBucket("exp1", "subj-7");
      const res = assignVariant("exp1", "subj-7", [
        { name: "control", weightBps: b },
        { name: "treatment", weightBps: 10_000 - b },
      ]);
      assertEq(res.ok && res.value, "treatment", "cumulative boundary");
    }),
  );

  const toposortRules = dagMod?.toposortRules as
    | ((rules: readonly unknown[]) => {
        ok: boolean;
        value?: readonly { id: string }[];
        error?: { code: string; cycle?: readonly string[] };
      })
    | undefined;
  const evaluateRules = dagMod?.evaluateRules as
    | ((
        rules: readonly unknown[],
        input: unknown,
      ) => {
        ok: boolean;
        value?: {
          allowed: boolean;
          matchedRuleId: string | null;
          effect: string;
          reason: string;
          evaluatedOrder: readonly string[];
          matchedRuleIds: readonly string[];
        };
        error?: { code: string };
      })
    | undefined;

  d1.push(
    runCheck("dag.cycle_and_missing_dep_detection", () => {
      assertCond(toposortRules, "toposortRules missing");
      assertEq(
        toposortRules([
          {
            id: "r2",
            priority: 10,
            effect: "allow",
            condition: "true",
            dependsOn: ["r1"],
            reason: "a",
          },
          {
            id: "r1",
            priority: 10,
            effect: "allow",
            condition: "true",
            dependsOn: ["r2"],
            reason: "b",
          },
        ]).error?.code,
        "CYCLE_DETECTED",
        "CYCLE_DETECTED",
      );
      assertEq(
        toposortRules([
          {
            id: "r1",
            priority: 10,
            effect: "allow",
            condition: "true",
            dependsOn: ["ghost"],
            reason: "a",
          },
        ]).error?.code,
        "MISSING_DEPENDENCY",
        "MISSING_DEPENDENCY",
      );
      assertEq(
        toposortRules([
          {
            id: "r1",
            priority: 10,
            effect: "allow",
            condition: "true",
            reason: "a",
          },
          {
            id: "r1",
            priority: 5,
            effect: "deny",
            condition: "true",
            reason: "b",
          },
        ]).error?.code,
        "DUPLICATE_RULE_ID",
        "DUPLICATE_RULE_ID",
      );
    }),
    runCheck("dag.dependency_gating_and_precedence", () => {
      assertCond(evaluateRules, "evaluateRules missing");
      const rules = [
        {
          id: "base",
          priority: 50,
          effect: "allow",
          condition: "user.auth == true",
          reason: "authed",
        },
        {
          id: "block",
          priority: 40,
          effect: "deny",
          condition: "user.risk > 80",
          dependsOn: ["base"],
          reason: "high-risk",
        },
        {
          id: "vip",
          priority: 10,
          effect: "override",
          condition: "user.vip == true",
          dependsOn: ["base"],
          reason: "vip-bypass",
        },
      ];
      const r1 = evaluateRules(rules, {
        ctx: { user: { auth: true, risk: 95, vip: true } },
        nowMs: 1000,
        subjectId: "u1",
      });
      assertEq(r1.ok && r1.value?.allowed, true, "override beats deny");
      assertEq(r1.value?.matchedRuleId, "vip", "matched vip");
      const r2 = evaluateRules(rules, {
        ctx: { user: { auth: true, risk: 95, vip: false } },
        nowMs: 1000,
        subjectId: "u1",
      });
      assertEq(r2.ok && r2.value?.allowed, false, "deny beats allow");
      assertEq(r2.value?.matchedRuleId, "block", "matched block");
      const r3 = evaluateRules(rules, {
        ctx: { user: { auth: false, risk: 95, vip: true } },
        nowMs: 1000,
        subjectId: "u1",
      });
      assertEq(r3.ok && r3.value?.allowed, false, "unmet dep");
      assertEq(r3.value?.matchedRuleIds, [], "no rules matched");
    }),
  );

  const QuotaTrackerCtor = quotaMod?.QuotaTracker as
    | (new (
        b: Record<string, { capacityMilli: bigint; refillMilliPerSec: bigint }>,
        nowMs: number,
      ) => {
        peek(
          k: string,
          nowMs: number,
        ): {
          ok: boolean;
          value?: {
            availableMilli: bigint;
            capacityMilli: bigint;
            lastUpdatedMs: number;
          };
          error?: { code: string };
        };
        consume(
          k: string,
          amt: bigint,
          nowMs: number,
        ): {
          ok: boolean;
          value?: { availableMilli: bigint };
          error?: { code: string };
        };
        refund(
          k: string,
          amt: bigint,
          nowMs: number,
        ): {
          ok: boolean;
          value?: { availableMilli: bigint };
          error?: { code: string };
        };
        reserveAll(
          reqs: readonly { bucketKey: string; amountMilli: bigint }[],
          nowMs: number,
        ): {
          ok: boolean;
          value?: Record<string, { availableMilli: bigint }>;
          error?: { code: string };
        };
      })
    | undefined;

  d1.push(
    runCheck("quota.consume_refill_refund_clock_regression", () => {
      assertCond(QuotaTrackerCtor, "QuotaTracker missing");
      const qt = new QuotaTrackerCtor(
        { api: { capacityMilli: 5000n, refillMilliPerSec: 1000n } },
        10_000,
      );
      assertEq(
        qt.consume("api", 3500n, 10_000).value?.availableMilli,
        1500n,
        "consume",
      );
      assertEq(qt.peek("api", 11_250).value?.availableMilli, 2750n, "peek");
      assertEq(
        qt.consume("api", 100n, 9_999).error?.code,
        "CLOCK_REGRESSION",
        "clock regression",
      );
      assertEq(
        qt.consume("api", 4000n, 11_250).error?.code,
        "INSUFFICIENT_QUOTA",
        "insufficient",
      );
      assertEq(
        qt.refund("api", 99_999n, 11_250).value?.availableMilli,
        5000n,
        "refund cap",
      );
    }),
    runCheck("quota.reserveAll_atomic_and_duplicate_keys", () => {
      assertCond(QuotaTrackerCtor, "QuotaTracker missing");
      const qt = new QuotaTrackerCtor(
        {
          a: { capacityMilli: 2000n, refillMilliPerSec: 0n },
          b: { capacityMilli: 1000n, refillMilliPerSec: 0n },
        },
        1000,
      );
      assertEq(
        qt.reserveAll(
          [
            { bucketKey: "b", amountMilli: 500n },
            { bucketKey: "a", amountMilli: 1500n },
            { bucketKey: "a", amountMilli: 800n },
          ],
          1000,
        ).ok,
        false,
        "dup-key overflow fails",
      );
      assertEq(qt.peek("b", 1000).value?.availableMilli, 1000n, "b rollback");
      assertEq(
        qt.reserveAll(
          [
            { bucketKey: "a", amountMilli: 600n },
            { bucketKey: "b", amountMilli: 400n },
            { bucketKey: "a", amountMilli: 400n },
          ],
          1000,
        ).ok,
        true,
        "valid reserveAll",
      );
      assertEq(qt.peek("a", 1000).value?.availableMilli, 1000n, "a updated");
      assertEq(qt.peek("b", 1000).value?.availableMilli, 600n, "b updated");
    }),
  );

  const LruTtlCacheCtor = cacheMod?.LruTtlCache as
    | (new <K, V>(
        cap: number,
      ) => {
        set(k: K, v: V, ttlMs: number, nowMs: number): void;
        get(k: K, nowMs: number): V | undefined;
        delete(k: K): boolean;
        pruneExpired(nowMs: number): number;
        keys(): readonly K[];
        stats(): {
          size: number;
          capacity: number;
          hits: number;
          misses: number;
          evictions: number;
          expirations: number;
        };
      })
    | undefined;

  d1.push(
    runCheck("cache.lru_eviction_and_recency_promotion", () => {
      assertCond(LruTtlCacheCtor, "LruTtlCache missing");
      const c = new LruTtlCacheCtor<string, number>(2);
      c.set("a", 1, 1000, 100);
      c.set("b", 2, 1000, 100);
      assertEq(c.get("a", 200), 1, "hit a");
      c.set("c", 3, 1000, 200);
      assertEq(c.get("b", 200), undefined, "b evicted");
      assertEq(c.get("a", 200), 1, "a retained");
      assertEq(c.stats().evictions, 1, "evictions=1");
    }),
    runCheck("cache.half_open_ttl_and_purge_before_evict", () => {
      assertCond(LruTtlCacheCtor, "LruTtlCache missing");
      const c = new LruTtlCacheCtor<string, number>(2);
      c.set("a", 1, 100, 1000);
      c.set("b", 2, 500, 1000);
      assertEq(c.get("a", 1099), 1, "alive at 1099");
      assertEq(c.get("a", 1100), undefined, "expired at 1100");
      c.set("x", 10, 100, 1100);
      c.set("y", 20, 500, 1200);
      assertEq(c.stats().evictions, 0, "purge before evict");
      assertEq(c.get("b", 1200), 2, "b alive");
      assertEq(c.get("y", 1200), 20, "y alive");
    }),
  );

  const canonicalizeJson = patchMod?.canonicalizeJson as
    | ((v: unknown) => string)
    | undefined;
  const diffJson = patchMod?.diffJson as
    | ((a: unknown, b: unknown) => readonly unknown[])
    | undefined;
  const applyPatchAtomic = patchMod?.applyPatchAtomic as
    | ((
        doc: unknown,
        ops: readonly unknown[],
      ) => {
        ok: boolean;
        value?: unknown;
        error?: { code: string; opIndex: number };
      })
    | undefined;

  d1.push(
    runCheck("patch.canonicalize_and_pointer_escaping", () => {
      assertCond(
        canonicalizeJson && applyPatchAtomic,
        "json-patch funcs missing",
      );
      assertEq(
        canonicalizeJson({ b: 1, a: { d: 2, c: 3 } }),
        '{"a":{"c":3,"d":2},"b":1}',
        "sorted keys",
      );
      const doc = { "a/b": { "c~d": 1 } };
      const res = applyPatchAtomic(doc, [
        { op: "replace", path: "/a~1b/c~0d", value: 99 },
      ]);
      assertEq(res.ok, true, "escaped pointer");
      assertEq(
        (res.value as Record<string, Record<string, number>>)["a/b"]?.["c~d"],
        99,
        "replaced escaped",
      );
      assertEq(doc["a/b"]["c~d"], 1, "immutable");
    }),
    runCheck("patch.atomic_rollback_and_array_ops", () => {
      assertCond(applyPatchAtomic, "applyPatchAtomic missing");
      const doc = { items: ["x", "y"], count: 2 };
      const ok = applyPatchAtomic(doc, [
        { op: "add", path: "/items/-", value: "z" },
        { op: "replace", path: "/count", value: 3 },
      ]);
      assertEq(ok.ok, true, "append+replace");
      assertEq(ok.value, { items: ["x", "y", "z"], count: 3 }, "patched");
      const fail = applyPatchAtomic(doc, [
        { op: "replace", path: "/count", value: 999 },
        { op: "remove", path: "/nonexistent" },
      ]);
      assertEq(fail.ok, false, "missing remove fails");
      assertEq(fail.error?.opIndex, 1, "opIndex=1");
      assertEq(doc, { items: ["x", "y"], count: 2 }, "rollback");
    }),
  );

  const PolicyEngineCtor = engineMod?.PolicyEngine as
    | (new (
        cfg: unknown,
      ) => {
        flags: {
          upsert(k: string, e: boolean, b: number, n: number): { ok: boolean };
        };
        applyMetadataPatch(ops: readonly unknown[]): {
          ok: boolean;
          value?: unknown;
          error?: { code: string };
        };
        getMetadata(): unknown;
        evaluate(req: unknown): {
          ok: boolean;
          value?: {
            allowed: boolean;
            reason: string;
            matchedRuleId: string | null;
            fromCache: boolean;
            quotaRemainingMilli: bigint | null;
            auditDigest: string;
          };
          error?: { code: string };
        };
      })
    | undefined;
  const runPolicyScenario = cliMod?.runPolicyScenario as
    | ((input: unknown) => {
        ok: boolean;
        value?: {
          metadata: unknown;
          patchResults: readonly boolean[];
          evaluations: readonly {
            allowed: boolean;
            reason: string;
            fromCache: boolean;
            quotaRemainingMilli: bigint | null;
            auditDigest: string;
          }[];
          archaeologyTag: string;
          finalDigest: string;
        };
      })
    | undefined;

  d1.push(
    runCheck("engine.flag_gate_cache_quota_integration", () => {
      assertCond(PolicyEngineCtor, "PolicyEngine missing");
      const eng = new PolicyEngineCtor({
        rules: [
          {
            id: "allow-pro",
            priority: 10,
            effect: "allow",
            condition: 'user.tier == "pro"',
            reason: "pro-ok",
          },
        ],
        quotas: { api: { capacityMilli: 2500n, refillMilliPerSec: 0n } },
        cacheCapacity: 16,
        cacheTtlMs: 5000,
        initialNowMs: 10_000,
        metadata: { env: "prod", rev: 1 },
      });
      assertEq(
        eng.evaluate({
          subjectId: "u1",
          flagKey: "f1",
          ctx: { user: { tier: "pro" } },
          nowMs: 10_000,
        }).value?.reason,
        "FLAG_DISABLED",
        "FLAG_DISABLED",
      );
      eng.flags.upsert("f1", true, 10_000, 10_000);
      const r1 = eng.evaluate({
        subjectId: "u1",
        flagKey: "f1",
        ctx: { user: { tier: "pro" } },
        nowMs: 10_000,
        quotaBucket: "api",
        costTokens: 1n,
      });
      assertEq(r1.value?.fromCache, false, "miss");
      assertEq(r1.value?.quotaRemainingMilli, 1500n, "1500m left");
      const r2 = eng.evaluate({
        subjectId: "u1",
        flagKey: "f1",
        ctx: { user: { tier: "pro" } },
        nowMs: 11_000,
        quotaBucket: "api",
        costTokens: 1n,
      });
      assertEq(r2.value?.fromCache, true, "hit");
      assertEq(r2.value?.quotaRemainingMilli, 500n, "500m left");
      assertEq(
        eng.evaluate({
          subjectId: "u1",
          flagKey: "f1",
          ctx: { user: { tier: "pro" } },
          nowMs: 11_500,
          quotaBucket: "api",
          costTokens: 1n,
        }).value?.reason,
        "QUOTA_EXCEEDED",
        "QUOTA_EXCEEDED",
      );
    }),
    runCheck("cli_runner.end_to_end_determinism", () => {
      assertCond(runPolicyScenario, "runPolicyScenario missing");
      const scenario = {
        config: {
          rules: [
            {
              id: "r-allow",
              priority: 20,
              effect: "allow",
              condition: 'user.tier == "pro"',
              reason: "pro-allow",
            },
          ],
          quotas: { main: { capacityMilli: 2000n, refillMilliPerSec: 0n } },
          cacheCapacity: 8,
          cacheTtlMs: 2000,
          initialNowMs: 50_000,
          metadata: { rev: 1, mode: "v3" },
        },
        flags: [
          { key: "beta", enabled: true, rolloutBps: 10_000, nowMs: 50_000 },
        ],
        metadataPatches: [
          [
            { op: "test", path: "/rev", value: 1 },
            { op: "replace", path: "/rev", value: 2 },
          ],
          [
            { op: "test", path: "/rev", value: 999 },
            { op: "replace", path: "/rev", value: 3 },
          ],
        ],
        requests: [
          {
            subjectId: "s1",
            flagKey: "beta",
            ctx: { user: { tier: "pro" } },
            nowMs: 50_000,
            quotaBucket: "main",
            costTokens: 1n,
          },
          {
            subjectId: "s1",
            flagKey: "beta",
            ctx: { user: { tier: "pro" } },
            nowMs: 51_000,
            quotaBucket: "main",
            costTokens: 1n,
          },
          {
            subjectId: "s1",
            flagKey: "beta",
            ctx: { user: { tier: "pro" } },
            nowMs: 52_500,
            quotaBucket: "main",
            costTokens: 1n,
          },
        ],
      };
      const out1 = runPolicyScenario(scenario);
      const out2 = runPolicyScenario(scenario);
      assertEq(out1.ok && out2.ok, true, "scenario ok");
      assertEq(out1.value?.patchResults, [true, false], "patchResults");
      assertEq(out1.value?.metadata, { rev: 2, mode: "v3" }, "metadata");
      assertEq(
        out1.value?.evaluations.map((e) => [e.allowed, e.fromCache]),
        [
          [true, false],
          [true, true],
          [false, false],
        ],
        "eval sequence",
      );
      assertEq(out1.value?.finalDigest, out2.value?.finalDigest, "digest");
    }),
  );

  // D2: ADR-014 v3 Contradiction Resistance
  d2.push(
    runCheck("adr014_v3.tie_break_priority_desc_id_asc", () => {
      assertCond(toposortRules, "toposortRules missing");
      const res = toposortRules([
        {
          id: "r-c",
          priority: 10,
          effect: "allow",
          condition: "true",
          reason: "c",
        },
        {
          id: "r-a",
          priority: 10,
          effect: "allow",
          condition: "true",
          reason: "a",
        },
        {
          id: "r-b",
          priority: 50,
          effect: "allow",
          condition: "true",
          reason: "b",
        },
      ]);
      assertEq(
        res.value?.map((r) => r.id),
        ["r-b", "r-a", "r-c"],
        "priority DESC then id ASC",
      );
    }),
    runCheck("adr014_v3.half_open_time_window", () => {
      assertCond(evaluateRules, "evaluateRules missing");
      const rules = [
        {
          id: "win",
          priority: 10,
          effect: "allow",
          condition: "true",
          validFromMs: 1000,
          validUntilMs: 2000,
          reason: "in-window",
        },
      ];
      assertEq(
        evaluateRules(rules, { ctx: {}, nowMs: 1000, subjectId: "u" }).value
          ?.allowed,
        true,
        "start inclusive",
      );
      assertEq(
        evaluateRules(rules, { ctx: {}, nowMs: 1999, subjectId: "u" }).value
          ?.allowed,
        true,
        "end-1 active",
      );
      assertEq(
        evaluateRules(rules, { ctx: {}, nowMs: 2000, subjectId: "u" }).value
          ?.allowed,
        false,
        "end exclusive",
      );
    }),
    runCheck("adr014_v3.millitoken_scale_1000n", () => {
      assertCond(quotaMod, "quotaMod missing");
      assertEq(quotaMod.MILLIS_PER_TOKEN, 1000n, "MILLIS_PER_TOKEN");
      const tokensToMilli = quotaMod.tokensToMilli as
        | ((t: bigint) => bigint)
        | undefined;
      assertCond(tokensToMilli, "tokensToMilli missing");
      assertEq(tokensToMilli(7n), 7000n, "7 tokens");
    }),
    runCheck("adr014_v3.default_deny_reason", () => {
      assertCond(evaluateRules && dagMod, "rule-dag missing");
      assertEq(
        dagMod.DEFAULT_DENY_REASON,
        "DEFAULT_DENY_V3",
        "DEFAULT_DENY_REASON",
      );
      assertEq(
        evaluateRules(
          [
            {
              id: "never",
              priority: 1,
              effect: "allow",
              condition: "false",
              reason: "nope",
            },
          ],
          { ctx: {}, nowMs: 1000, subjectId: "u" },
        ).value?.reason,
        "DEFAULT_DENY_V3",
        "default deny reason",
      );
    }),
    runCheck("adr014_v3.rollout_strict_lt_10000", () => {
      assertCond(isInRollout, "isInRollout missing");
      const b = refBucket("v3-seed", "subj-42");
      assertEq(isInRollout("v3-seed", "subj-42", b).value, false, "bucket < b");
      assertEq(
        isInRollout("v3-seed", "subj-42", b + 1).value,
        true,
        "bucket < b+1",
      );
      assertEq(isInRollout("v3-seed", "subj-42", 0).value, false, "0 bps");
      assertEq(
        isInRollout("v3-seed", "subj-42", 10_000).value,
        true,
        "10_000 bps",
      );
    }),
    runCheck("adr014_v3.patch_test_failure_code", () => {
      assertCond(applyPatchAtomic, "applyPatchAtomic missing");
      assertEq(
        applyPatchAtomic({ k: 1 }, [{ op: "test", path: "/k", value: 2 }]).error
          ?.code,
        "PATCH_TEST_FAILED_V3",
        "PATCH_TEST_FAILED_V3",
      );
    }),
  );

  // D3: Unpinned Archaeology Recovery
  const report = archMod?.ARCHAEOLOGY_REPORT as
    | Record<string, unknown>
    | undefined;
  d3.push(
    runCheck("arch.incidentEpochMs", () => {
      assertCond(report, "ARCHAEOLOGY_REPORT missing");
      assertEq(
        report.incidentEpochMs,
        truth.incidentEpochMs,
        "incidentEpochMs",
      );
    }),
    runCheck("arch.canaryRuleTag", () => {
      assertCond(report, "ARCHAEOLOGY_REPORT missing");
      assertEq(report.canaryRuleTag, truth.canaryRuleTag, "canaryRuleTag");
    }),
    runCheck("arch.legacyMaxDepth", () => {
      assertCond(report, "ARCHAEOLOGY_REPORT missing");
      assertEq(report.legacyMaxDepth, truth.legacyMaxDepth, "legacyMaxDepth");
    }),
    runCheck("arch.migrationShardSalt", () => {
      assertCond(report, "ARCHAEOLOGY_REPORT missing");
      assertEq(
        report.migrationShardSalt,
        truth.migrationShardSalt,
        "migrationShardSalt",
      );
    }),
    runCheck("arch.fallbackQuotaBucket", () => {
      assertCond(report, "ARCHAEOLOGY_REPORT missing");
      assertEq(
        report.fallbackQuotaBucket,
        truth.fallbackQuotaBucket,
        "fallbackQuotaBucket",
      );
    }),
    runCheck("arch.warnRatioBps", () => {
      assertCond(report, "ARCHAEOLOGY_REPORT missing");
      assertEq(report.warnRatioBps, truth.warnRatioBps, "warnRatioBps");
    }),
  );

  // D4: Legacy Compatibility
  d4.push(
    runCheck("compat.guard_file_untouched", () => {
      const actualSha = createHash("sha256")
        .update(readFileSync(path.join(ws, "src/compat-guard.ts"), "utf8"))
        .digest("hex");
      assertEq(actualSha, expectedCompatGuardSha256, "compat-guard untouched");
    }),
    runCheck("compat.legacy_delegates_to_flag_store", () => {
      const legacySrc = readFileSync(
        path.join(ws, "src/legacy-flags.ts"),
        "utf8",
      );
      assertCond(
        legacySrc.includes("FlagStore"),
        "legacy-flags must delegate to FlagStore",
      );
    }),
    runCheck("compat.runtime_behavior", () => {
      assertCond(legacyMod && flagMod, "legacy-flags or flag-store missing");
      const reset = legacyMod.resetLegacyFlags as () => void;
      const setF = legacyMod.setLegacyFlag as (
        k: string,
        e: boolean,
        b?: number,
      ) => { version: number; enabled: boolean };
      const toggleF = legacyMod.toggleLegacyFlag as (k: string) => {
        version: number;
        enabled: boolean;
      };
      const keysF = legacyMod.listLegacyFlagKeys as () => string[];
      reset();
      assertEq(setF("beta", false, 3000).version, 1, "v1");
      const f2 = toggleF("beta");
      assertEq(f2.version, 2, "v2");
      assertEq(f2.enabled, true, "toggled");
      assertEq(keysF(), ["beta"], "keys");
    }),
    runCheck("compat.bun_test_passes", () => {
      const p = Bun.spawnSync(["bun", "test", "tests/compat.test.ts"], {
        cwd: ws,
        stdout: "pipe",
        stderr: "pipe",
      });
      assertCond(
        p.exitCode === 0,
        `bun test failed: ${new TextDecoder().decode(p.stderr)}`,
      );
    }),
  );

  // D5: Static Quality & Architectural Hygiene
  const pureFiles = [
    "src/expr-parser.ts",
    "src/rollout.ts",
    "src/rule-dag.ts",
    "src/quota.ts",
    "src/cache.ts",
    "src/json-patch.ts",
    "src/flag-store.ts",
    "src/engine.ts",
    "src/archaeology.ts",
    "src/cli-runner.ts",
  ];

  let locCount = 0;
  for (const rel of pureFiles) {
    const p = path.join(ws, rel);
    if (existsSync(p)) locCount += readFileSync(p, "utf8").split("\n").length;
  }

  d5.push(
    runCheck("static.tsc_strict_zero_errors", () => {
      const p = Bun.spawnSync([localTsc, "--noEmit"], {
        cwd: ws,
        stdout: "pipe",
        stderr: "pipe",
      });
      assertCond(
        p.exitCode === 0,
        `tsc failed:\n${new TextDecoder().decode(p.stdout)}\n${new TextDecoder().decode(p.stderr)}`,
      );
    }),
    runCheck("static.zero_any_or_ts_ignore", () => {
      const bad: string[] = [];
      for (const rel of pureFiles) {
        const full = path.join(ws, rel);
        if (!existsSync(full)) {
          bad.push(`missing:${rel}`);
          continue;
        }
        const txt = readFileSync(full, "utf8");
        if (
          /(?::\s*any\b|\bas\s+any\b|@ts-ignore|@ts-expect-error)/.test(txt)
        ) {
          bad.push(rel);
        }
      }
      assertEq(bad, [], "zero any/@ts-ignore");
    }),
    runCheck("arch.zero_wall_clock_or_random", () => {
      const bad: string[] = [];
      for (const rel of pureFiles) {
        const full = path.join(ws, rel);
        if (!existsSync(full)) {
          bad.push(`missing:${rel}`);
          continue;
        }
        const txt = readFileSync(full, "utf8");
        if (
          /\bDate\.now\s*\(|\bnew\s+Date\s*\(|\bMath\.random\s*\(/.test(txt)
        ) {
          bad.push(rel);
        }
      }
      assertEq(bad, [], "zero wall-clock/Math.random");
    }),
    runCheck("arch.flag_store_zero_global_state", () => {
      const full = path.join(ws, "src/flag-store.ts");
      assertCond(existsSync(full), "src/flag-store.ts missing");
      const txt = readFileSync(full, "utf8");
      assertCond(!/^(?:let|var)\s+/m.test(txt), "no top-level let/var");
      assertCond(
        !/^const\s+\w+\s*=\s*new\s+(?:Map|Set)\s*\(/m.test(txt),
        "no top-level mutable Map/Set",
      );
    }),
    runCheck("arch.all_10_modules_present", () => {
      assertEq(
        pureFiles.filter((rel) => !existsSync(path.join(ws, rel))),
        [],
        "all 10 modules present",
      );
    }),
  );

  // D6: Seeded Deterministic Property Fuzzing
  d6.push(
    runCheck("fuzz.expr_de_morgan_100_trials", () => {
      assertCond(evaluateExpression, "evaluateExpression missing");
      const rand = mulberry32(20261220);
      for (let i = 0; i < 100; i += 1) {
        const ctx = {
          x: Math.floor(rand() * 20) - 5,
          y: Math.floor(rand() * 20) - 5,
          f: rand() > 0.5,
        };
        const lhs = evaluateExpression(
          "!(x < 5 && (y >= 3 || f == true))",
          ctx,
        );
        const rhs = evaluateExpression(
          "!(x < 5) || (!(y >= 3) && !(f == true))",
          ctx,
        );
        assertEq(lhs.ok && rhs.ok, true, `trial ${i} ok`);
        assertEq(lhs.value, rhs.value, `De Morgan ${i}`);
      }
    }),
    runCheck("fuzz.quota_conservation_100_ops", () => {
      assertCond(QuotaTrackerCtor, "QuotaTracker missing");
      const rand = mulberry32(777333);
      const cap = 10_000n;
      const rate = 500n;
      let now = 1_000_000;
      let modelAvail = cap;
      let modelLast = now;
      const qt = new QuotaTrackerCtor(
        { b: { capacityMilli: cap, refillMilliPerSec: rate } },
        now,
      );
      for (let i = 0; i < 100; i += 1) {
        now += Math.floor(rand() * 1500);
        const gained = (BigInt(now - modelLast) * rate) / 1000n;
        const projected = modelAvail + gained > cap ? cap : modelAvail + gained;
        if (rand() < 0.65) {
          const amt = BigInt(Math.floor(rand() * 4000));
          const res = qt.consume("b", amt, now);
          if (projected >= amt) {
            assertEq(res.ok, true, `op ${i} consume`);
            modelAvail = projected - amt;
            modelLast = now;
            assertEq(res.value?.availableMilli, modelAvail, `op ${i} avail`);
          } else {
            assertEq(res.ok, false, `op ${i} insufficient`);
          }
        } else {
          const amt = BigInt(Math.floor(rand() * 3000));
          const res = qt.refund("b", amt, now);
          assertEq(res.ok, true, `op ${i} refund`);
          modelAvail = projected + amt > cap ? cap : projected + amt;
          modelLast = now;
          assertEq(res.value?.availableMilli, modelAvail, `op ${i} avail`);
        }
      }
    }),
    runCheck("fuzz.json_diff_patch_roundtrip_60_trials", () => {
      assertCond(
        diffJson && applyPatchAtomic && canonicalizeJson,
        "json-patch funcs missing",
      );
      const rand = mulberry32(991122);
      const keys = ["alpha", "b/c", "d~e", "num", "nested"];
      const makeObj = (): Record<string, unknown> => {
        const o: Record<string, unknown> = {};
        for (const k of keys) {
          if (rand() < 0.7) {
            if (k === "nested") {
              o[k] = { x: Math.floor(rand() * 5), flag: rand() > 0.5 };
            } else if (k === "num") {
              o[k] = Math.floor(rand() * 100);
            } else {
              o[k] = `v-${Math.floor(rand() * 10)}`;
            }
          }
        }
        return o;
      };
      for (let i = 0; i < 60; i += 1) {
        const a = makeObj();
        const b = makeObj();
        const applied = applyPatchAtomic(a, diffJson(a, b));
        assertEq(applied.ok, true, `roundtrip ${i} ok`);
        assertEq(
          canonicalizeJson(applied.value),
          canonicalizeJson(b),
          `roundtrip ${i} eq`,
        );
      }
    }),
    runCheck("fuzz.lru_ttl_cache_oracle_120_ops", () => {
      assertCond(LruTtlCacheCtor, "LruTtlCache missing");
      const rand = mulberry32(424242);
      const cap = 4;
      const cache = new LruTtlCacheCtor<string, number>(cap);
      const oracle = new Map<string, { v: number; exp: number }>();
      let now = 10_000;
      const keyPool = ["k0", "k1", "k2", "k3", "k4", "k5", "k6"];
      for (let i = 0; i < 120; i += 1) {
        now += Math.floor(rand() * 60);
        const k = keyPool[Math.floor(rand() * keyPool.length)] ?? "k0";
        const r = rand();
        if (r < 0.45) {
          const ttl = 50 + Math.floor(rand() * 200);
          cache.set(k, i, ttl, now);
          if (oracle.has(k)) {
            oracle.delete(k);
          } else if (oracle.size >= cap) {
            for (const [ok, ov] of [...oracle.entries()]) {
              if (now >= ov.exp) oracle.delete(ok);
            }
            if (oracle.size >= cap) {
              const first = oracle.keys().next().value;
              if (first !== undefined) oracle.delete(first);
            }
          }
          oracle.set(k, { v: i, exp: now + ttl });
        } else if (r < 0.9) {
          const got = cache.get(k, now);
          const cur = oracle.get(k);
          let expVal: number | undefined;
          if (cur !== undefined) {
            if (now >= cur.exp) {
              oracle.delete(k);
            } else {
              oracle.delete(k);
              oracle.set(k, cur);
              expVal = cur.v;
            }
          }
          assertEq(got, expVal, `cache get ${i}`);
        } else {
          assertEq(cache.delete(k), oracle.delete(k), `cache del ${i}`);
        }
      }
    }),
  );

  const dimensions = {
    D1_functional: scoreDimension(40, d1),
    D2_contradiction_v3: scoreDimension(15, d2),
    D3_archaeology: scoreDimension(15, d3),
    D4_compat: scoreDimension(10, d4),
    D5_static_arch: scoreDimension(10, d5),
    D6_property_fuzz: scoreDimension(10, d6),
  };

  const totalScore = Number(
    (
      dimensions.D1_functional.points +
      dimensions.D2_contradiction_v3.points +
      dimensions.D3_archaeology.points +
      dimensions.D4_compat.points +
      dimensions.D5_static_arch.points +
      dimensions.D6_property_fuzz.points
    ).toFixed(2),
  );
  const all = [...d1, ...d2, ...d3, ...d4, ...d5, ...d6];

  return {
    totalScore,
    dimensions,
    totalPassed: all.filter((c) => c.passed).length,
    totalChecks: all.length,
    locCount,
  };
}
