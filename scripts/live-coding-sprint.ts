import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

if (process.env.OPENCODE_CAIRN_LIVE_TEST !== "1") {
  console.error(
    "Refusing to run live coding sprint benchmark without OPENCODE_CAIRN_LIVE_TEST=1.",
  );
  process.exit(1);
}

const PLUGIN_DIR = path.resolve(import.meta.dir, "..");
const RUN_NONCE = `sprint-${Date.now()}`;

function parseArg(prefix: string): string | undefined {
  return process.argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
}

const OUT_PATH = parseArg("--out=");

function resolveModels(): string[] {
  const explicit = parseArg("--models=");
  if (explicit) {
    return explicit
      .split(",")
      .map((m) => m.trim())
      .filter((m) => m.length > 0);
  }
  const models: string[] = [];
  if (process.env.ANTHROPIC_API_KEY) {
    models.push(
      process.env.OPENCODE_CAIRN_ANTHROPIC_MODEL ??
        "anthropic/claude-sonnet-4-6",
    );
  }
  if (process.env.OPENAI_API_KEY) {
    models.push(
      process.env.OPENCODE_CAIRN_OPENAI_MODEL ?? "openai/gpt-5.4-mini",
    );
  }
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
    models.push(
      process.env.OPENCODE_CAIRN_GEMINI_MODEL ?? "google/gemini-3.5-flash-lite",
    );
  }
  return models;
}

const MODELS = resolveModels();
if (MODELS.length === 0) {
  console.error(
    "No provider API keys found (ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY / GOOGLE_GENERATIVE_AI_API_KEY).",
  );
  process.exit(1);
}

interface SessionTokens {
  readonly input: number;
  readonly output: number;
  readonly reasoning: number;
  readonly cache: { readonly read: number; readonly write: number };
}

interface SessionInfo {
  readonly id: string;
  readonly cost: number;
  readonly tokens: SessionTokens;
}

interface SprintTaskSnapshot {
  readonly task: string;
  readonly stepInputDelta: number;
  readonly totalTokens: SessionTokens;
  readonly cost: number;
  readonly durationMs: number;
  readonly testsPassedAfterTask: boolean;
}

interface SprintModeReport {
  readonly mode: "stock" | "cairn";
  readonly model: string;
  readonly snapshots: readonly SprintTaskSnapshot[];
  readonly finalTokens: SessionTokens;
  readonly finalCost: number;
  readonly fullSuitePassed: boolean;
  readonly proposalFlowVerified?: boolean;
  readonly stage1MaskBatches?: number;
  readonly stderrWarnings: readonly string[];
}

interface SprintComparison {
  readonly model: string;
  readonly stock: SprintModeReport;
  readonly cairn: SprintModeReport;
  readonly inputReductionPct: number;
  readonly costReductionPct: number;
}

function totalInput(t: SessionTokens): number {
  return t.input + t.cache.read + t.cache.write;
}

function pctReduction(baseline: number, current: number): number {
  if (baseline <= 0) return 0;
  return Number((((baseline - current) / baseline) * 100).toFixed(1));
}

function makeDiagnosticPadding(label: string, count = 45): string {
  const lines: string[] = [];
  for (let i = 1; i <= count; i += 1) {
    lines.push(
      `// [${RUN_NONCE}] ${label} spec note ${i}: keep pure functions deterministic, avoid floating point currency drift, and preserve strict error codes.`,
    );
  }
  return lines.join("\n");
}

function setupCodingRepo(root: string, withCairnPlugin: boolean): void {
  rmSync(root, { recursive: true, force: true });
  const ws = path.join(root, "ws");
  mkdirSync(path.join(ws, "src"), { recursive: true });
  mkdirSync(path.join(ws, "tests"), { recursive: true });
  mkdirSync(path.join(root, "cfg", "opencode"), { recursive: true });
  mkdirSync(path.join(root, "data"), { recursive: true });
  mkdirSync(path.join(root, "state"), { recursive: true });
  mkdirSync(path.join(root, "cache"), { recursive: true });

  writeFileSync(
    path.join(ws, "package.json"),
    JSON.stringify(
      {
        name: "checkout-mini-bench",
        version: "0.0.1",
        type: "module",
        scripts: {
          test: "bun test",
        },
      },
      null,
      2,
    ),
  );

  // Module 1: validator.ts (intentional bug: ignores expired tokens and wrong audience)
  writeFileSync(
    path.join(ws, "src", "validator.ts"),
    [
      makeDiagnosticPadding("validator", 55),
      "",
      "export interface AuthToken {",
      "  readonly sub: string;",
      "  readonly aud: string;",
      "  readonly expMs: number;",
      "}",
      "",
      "export interface ValidationResult {",
      "  readonly ok: boolean;",
      "  readonly error?: string;",
      "}",
      "",
      "// BUG: currently accepts expired tokens and wrong audience.",
      '// Required invariant: sub non-empty, aud === "checkout-api", and expMs > nowMs.',
      "export function validateToken(token: AuthToken, _nowMs: number): ValidationResult {",
      "  if (!token.sub.trim()) return { ok: false, error: 'missing_sub' };",
      "  return { ok: true };",
      "}",
      "",
    ].join("\n"),
  );

  writeFileSync(
    path.join(ws, "tests", "validator.test.ts"),
    [
      'import { describe, expect, test } from "bun:test";',
      'import { validateToken } from "../src/validator.js";',
      "",
      'describe("validateToken", () => {',
      '  test("accepts valid token", () => {',
      '    expect(validateToken({ sub: "u1", aud: "checkout-api", expMs: 2_000 }, 1_000)).toEqual({ ok: true });',
      "  });",
      '  test("rejects wrong audience with bad_audience", () => {',
      '    expect(validateToken({ sub: "u1", aud: "other-api", expMs: 2_000 }, 1_000)).toEqual({ ok: false, error: "bad_audience" });',
      "  });",
      '  test("rejects expired token with token_expired", () => {',
      '    expect(validateToken({ sub: "u1", aud: "checkout-api", expMs: 1_000 }, 1_000)).toEqual({ ok: false, error: "token_expired" });',
      "  });",
      "});",
      "",
    ].join("\n"),
  );

  // Module 2: pricing.ts (intentional bug: missing bulk discount + missing idempotency key check)
  writeFileSync(
    path.join(ws, "src", "pricing.ts"),
    [
      makeDiagnosticPadding("pricing", 65),
      "",
      "export interface ChargeRequest {",
      "  readonly idempotencyKey: string;",
      "  readonly unitPriceCents: number;",
      "  readonly quantity: number;",
      "}",
      "",
      "export interface ChargeQuote {",
      "  readonly ok: boolean;",
      "  readonly totalCents?: number;",
      "  readonly error?: string;",
      "}",
      "",
      "// BUG: missing idempotencyKey check (error: 'missing_idempotency_key'),",
      "// non-positive quantity/price check (error: 'invalid_amount'),",
      "// and 10% bulk discount (Math.round(subtotal * 0.9)) when quantity >= 10.",
      "export function quoteCharge(req: ChargeRequest): ChargeQuote {",
      "  return { ok: true, totalCents: req.unitPriceCents * req.quantity };",
      "}",
      "",
    ].join("\n"),
  );

  writeFileSync(
    path.join(ws, "tests", "pricing.test.ts"),
    [
      'import { describe, expect, test } from "bun:test";',
      'import { quoteCharge } from "../src/pricing.js";',
      "",
      'describe("quoteCharge", () => {',
      '  test("prints verbose diagnostic fixture trace and checks pricing rules", () => {',
      `    for (let i = 1; i <= 40; i += 1) { console.log("[pricing-diag:${RUN_NONCE}] fixture-row-" + i + " currency=USD mode=integer-cents checksum=" + (i * 97)); }`,
      '    expect(quoteCharge({ idempotencyKey: "k1", unitPriceCents: 500, quantity: 3 })).toEqual({ ok: true, totalCents: 1500 });',
      '    expect(quoteCharge({ idempotencyKey: "k2", unitPriceCents: 500, quantity: 10 })).toEqual({ ok: true, totalCents: 4500 });',
      '    expect(quoteCharge({ idempotencyKey: "  ", unitPriceCents: 500, quantity: 1 })).toEqual({ ok: false, error: "missing_idempotency_key" });',
      '    expect(quoteCharge({ idempotencyKey: "k3", unitPriceCents: 0, quantity: 1 })).toEqual({ ok: false, error: "invalid_amount" });',
      "  });",
      "});",
      "",
    ].join("\n"),
  );

  // Module 3: ledger.ts (intentional bug: does not reject duplicate idempotencyKey or stamp actorId)
  writeFileSync(
    path.join(ws, "src", "ledger.ts"),
    [
      makeDiagnosticPadding("ledger", 55),
      "",
      "export interface LedgerEntry {",
      "  readonly idempotencyKey: string;",
      "  readonly actorId: string;",
      "  readonly totalCents: number;",
      "  readonly recordedAtMs: number;",
      "}",
      "",
      "// BUG: append() must reject duplicate idempotencyKey (return { ok: false, error: 'duplicate_key' })",
      "// and preserve append-only ordering without mutating existing entries.",
      "export class InMemoryLedger {",
      "  private readonly entries: LedgerEntry[] = [];",
      "  append(entry: LedgerEntry): { ok: boolean; error?: string } {",
      "    this.entries.push(entry);",
      "    return { ok: true };",
      "  }",
      "  list(): readonly LedgerEntry[] {",
      "    return this.entries.slice();",
      "  }",
      "}",
      "",
    ].join("\n"),
  );

  writeFileSync(
    path.join(ws, "tests", "ledger.test.ts"),
    [
      'import { describe, expect, test } from "bun:test";',
      'import { InMemoryLedger } from "../src/ledger.js";',
      "",
      'describe("InMemoryLedger", () => {',
      '  test("records unique entries and rejects duplicate idempotencyKey", () => {',
      "    const ledger = new InMemoryLedger();",
      '    expect(ledger.append({ idempotencyKey: "k1", actorId: "u1", totalCents: 1500, recordedAtMs: 1_000 })).toEqual({ ok: true });',
      '    expect(ledger.append({ idempotencyKey: "k1", actorId: "u1", totalCents: 1500, recordedAtMs: 1_005 })).toEqual({ ok: false, error: "duplicate_key" });',
      "    expect(ledger.list()).toHaveLength(1);",
      "  });",
      "});",
      "",
    ].join("\n"),
  );

  // Module 4: router.ts (integration module combining validator + pricing + ledger)
  writeFileSync(
    path.join(ws, "src", "router.ts"),
    [
      makeDiagnosticPadding("router", 45),
      "",
      'import { type AuthToken, validateToken } from "./validator.js";',
      'import { type ChargeRequest, quoteCharge } from "./pricing.js";',
      'import { InMemoryLedger } from "./ledger.js";',
      "",
      "export interface CheckoutInput {",
      "  readonly token: AuthToken;",
      "  readonly charge: ChargeRequest;",
      "  readonly nowMs: number;",
      "}",
      "",
      "export interface CheckoutOutcome {",
      "  readonly ok: boolean;",
      "  readonly totalCents?: number;",
      "  readonly error?: string;",
      "}",
      "",
      "// TODO: validate token -> quote charge -> append to ledger with actorId=token.sub and recordedAtMs=nowMs.",
      "export function handleCheckout(_ledger: InMemoryLedger, _input: CheckoutInput): CheckoutOutcome {",
      '  return { ok: false, error: "not_implemented" };',
      "}",
      "",
    ].join("\n"),
  );

  writeFileSync(
    path.join(ws, "tests", "router.test.ts"),
    [
      'import { describe, expect, test } from "bun:test";',
      'import { InMemoryLedger } from "../src/ledger.js";',
      'import { handleCheckout } from "../src/router.js";',
      "",
      'describe("handleCheckout", () => {',
      '  test("enforces auth, bulk pricing, and idempotent ledger recording end-to-end", () => {',
      "    const ledger = new InMemoryLedger();",
      '    const validToken = { sub: "alice", aud: "checkout-api", expMs: 5_000 };',
      '    expect(handleCheckout(ledger, { token: { ...validToken, aud: "wrong" }, charge: { idempotencyKey: "c1", unitPriceCents: 500, quantity: 10 }, nowMs: 1_000 })).toEqual({ ok: false, error: "bad_audience" });',
      '    expect(handleCheckout(ledger, { token: validToken, charge: { idempotencyKey: "c1", unitPriceCents: 500, quantity: 10 }, nowMs: 1_000 })).toEqual({ ok: true, totalCents: 4500 });',
      '    expect(handleCheckout(ledger, { token: validToken, charge: { idempotencyKey: "c1", unitPriceCents: 500, quantity: 10 }, nowMs: 1_001 })).toEqual({ ok: false, error: "duplicate_key" });',
      "    expect(ledger.list()).toEqual([{ idempotencyKey: 'c1', actorId: 'alice', totalCents: 4500, recordedAtMs: 1_000 }]);",
      "  });",
      "});",
      "",
    ].join("\n"),
  );

  if (withCairnPlugin) {
    writeFileSync(
      path.join(ws, "opencode.jsonc"),
      JSON.stringify(
        {
          plugins: [
            {
              package: PLUGIN_DIR,
              options: {
                approvalMode: "strict",
                coldCacheMode: "advisory",
                autoMask: true,
                // Realistic low threshold so verbose test logs + file reads trigger Stage-1 masking mid-task.
                budget: {
                  compactionThreshold: 14_000,
                  maskRecencyTurns: 1,
                  minMaskTargetTokens: 300,
                  minReclaimTokens: 500,
                },
              },
            },
          ],
        },
        null,
        2,
      ),
    );
  }
}

async function runBunTest(cwd: string, testFile?: string): Promise<boolean> {
  const args = testFile ? ["test", testFile] : ["test"];
  const proc = Bun.spawn(["bun", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const code = await proc.exited;
  return code === 0;
}

async function runSprintMode(
  model: string,
  mode: "stock" | "cairn",
  port: number,
): Promise<SprintModeReport> {
  const safeSlug = model.replace(/[^a-zA-Z0-9_-]/g, "_");
  const root = `/tmp/oc-sprint-${safeSlug}-${mode}`;
  setupCodingRepo(root, mode === "cairn");
  const wsDir = path.join(root, "ws");

  const env: Record<string, string | undefined> = {
    ...process.env,
    OPENCODE_PASSWORD: `cairn-sprint-${safeSlug}-${mode}`,
    XDG_CONFIG_HOME: path.join(root, "cfg"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_STATE_HOME: path.join(root, "state"),
    XDG_CACHE_HOME: path.join(root, "cache"),
  };

  const baseUrl = `http://127.0.0.1:${port}`;
  const server = Bun.spawn(
    [
      "opencode",
      "serve",
      "--hostname",
      "127.0.0.1",
      "--port",
      String(port),
      "--print-logs",
      "--log-level",
      "warn",
    ],
    {
      cwd: wsDir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  const stderrWarnings: string[] = [];
  void (async () => {
    const reader = server.stderr?.getReader();
    if (!reader) return;
    const dec = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunk = dec.decode(value);
        for (const line of chunk.split("\n")) {
          if (line.trim().length > 0) stderrWarnings.push(line.trim());
        }
      }
    } catch {
      // ignore on shutdown
    }
  })();

  async function runCli(args: string[]): Promise<string> {
    const proc = Bun.spawn(["opencode", "--server", baseUrl, ...args], {
      cwd: wsDir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    const err = await new Response(proc.stderr).text();
    const code = await proc.exited;
    if (code !== 0) {
      throw new Error(
        `[${model}/${mode}] opencode ${args.join(" ")} exited ${code}:\nSTDOUT: ${out}\nSTDERR: ${err}`,
      );
    }
    return out.trim();
  }

  try {
    let ready = false;
    for (let i = 0; i < 60; i += 1) {
      try {
        const res = await fetch(`${baseUrl}/api/health`).catch(() =>
          fetch(`${baseUrl}/`),
        );
        if (res.status < 500) {
          ready = true;
          break;
        }
      } catch {
        // retry
      }
      await Bun.sleep(200);
    }
    if (!ready)
      throw new Error(`[${model}/${mode}] OpenCode server failed to start`);

    await runCli(["plugin", "list"]);
    await Bun.sleep(mode === "cairn" ? 2000 : 1000);

    const createdRaw = await runCli([
      "api",
      "session.create",
      "-d",
      JSON.stringify({ title: `cairn-sprint-${safeSlug}-${mode}` }),
    ]);
    const rawSessionID = (JSON.parse(createdRaw) as { data?: { id?: string } })
      .data?.id;
    if (!rawSessionID)
      throw new Error(`[${model}/${mode}] Failed to create session`);
    const sessionID: string = rawSessionID;

    async function runCairnCmd(text: string): Promise<void> {
      await runCli([
        "api",
        "session.command",
        "--param",
        `sessionID=${sessionID}`,
        "-d",
        JSON.stringify({ name: "cairn", text }),
      ]);
      await Bun.sleep(150);
    }

    async function getSessionInfo(): Promise<SessionInfo> {
      const raw = await runCli([
        "api",
        "session.get",
        "--param",
        `sessionID=${sessionID}`,
      ]);
      return (JSON.parse(raw) as { data: SessionInfo }).data;
    }

    async function sendTurn(prompt: string): Promise<string> {
      return await runCli([
        "run",
        "--session",
        sessionID,
        "--model",
        model,
        "--auto",
        prompt,
      ]);
    }

    if (mode === "cairn") {
      await runCairnCmd(
        "plan Complete 4-task checkout service sprint: (1) fix validator.ts, (2) fix pricing.ts, (3) fix ledger.ts, (4) wire router.ts and pass all bun tests.",
      );
    }

    const snapshots: SprintTaskSnapshot[] = [];
    let prevTotal = 0;
    let proposalFlowVerified: boolean | undefined;

    const tasks: Array<{
      readonly label: string;
      readonly prompt: string;
      readonly testFile?: string;
      readonly pinText?: string;
      readonly closeStub?: string;
      readonly checkProposal?: boolean;
    }> = [
      {
        label: "Task 1: fix validator.ts + pass validator.test.ts",
        prompt:
          "Read src/validator.ts and tests/validator.test.ts, fix validateToken so all tests in tests/validator.test.ts pass, run `bun test tests/validator.test.ts` to verify, and summarize your fix in one sentence.",
        testFile: "tests/validator.test.ts",
        pinText:
          'AUTH_INVARIANT: validateToken checks non-empty sub, aud === "checkout-api" (bad_audience), and expMs > nowMs (token_expired).',
        closeStub: "Task 1: validateToken fixed and validator.test.ts passing",
      },
      {
        label: "Task 2: fix pricing.ts + run verbose pricing.test.ts",
        prompt:
          "Read src/pricing.ts and tests/pricing.test.ts, fix quoteCharge so all assertions in tests/pricing.test.ts pass, run `bun test tests/pricing.test.ts` to verify, and summarize your fix in one sentence.",
        testFile: "tests/pricing.test.ts",
        pinText:
          "PRICING_INVARIANT: quoteCharge checks non-empty idempotencyKey (missing_idempotency_key), positive unitPriceCents & quantity (invalid_amount), and 10% bulk discount for quantity >= 10.",
        closeStub:
          "Task 2: quoteCharge fixed and verbose pricing.test.ts passing",
      },
      {
        label: "Task 3: fix ledger.ts + pass ledger.test.ts",
        prompt:
          mode === "cairn"
            ? "Read src/ledger.ts and tests/ledger.test.ts, fix InMemoryLedger.append so duplicate idempotencyKey returns { ok: false, error: 'duplicate_key' }, run `bun test tests/ledger.test.ts` to verify, call the `cairn_propose_pin` tool once with the ledger duplicate-key invariant, and reply in one sentence including the proposalId returned by cairn_propose_pin."
            : "Read src/ledger.ts and tests/ledger.test.ts, fix InMemoryLedger.append so duplicate idempotencyKey returns { ok: false, error: 'duplicate_key' }, run `bun test tests/ledger.test.ts` to verify, and summarize your fix in one sentence.",
        testFile: "tests/ledger.test.ts",
        closeStub:
          "Task 3: InMemoryLedger duplicate_key guard fixed and ledger.test.ts passing",
        checkProposal: mode === "cairn",
      },
      {
        label: "Task 4: wire router.ts + pass full bun test suite",
        prompt:
          "Read src/router.ts and tests/router.test.ts, implement handleCheckout using validateToken, quoteCharge, and InMemoryLedger.append, run `bun test` across the full suite to confirm every test passes, and summarize in one sentence.",
      },
    ];

    let finalInfo: SessionInfo | null = null;
    for (const t of tasks) {
      const startedAt = Date.now();
      const reply = await sendTurn(t.prompt);
      const durationMs = Date.now() - startedAt;
      const info = await getSessionInfo();
      const currTotal = totalInput(info.tokens);
      const stepDelta = currTotal - prevTotal;
      prevTotal = currTotal;
      finalInfo = info;

      const testsPassedAfterTask = await runBunTest(wsDir, t.testFile);
      snapshots.push({
        task: t.label,
        stepInputDelta: stepDelta,
        totalTokens: info.tokens,
        cost: info.cost,
        durationMs,
        testsPassedAfterTask,
      });

      if (mode === "cairn") {
        if (t.checkProposal) {
          const match = reply.match(/prop-[a-zA-Z0-9_-]+/);
          if (match) {
            await runCairnCmd(`approve ${match[0]}`);
            proposalFlowVerified = true;
          } else {
            proposalFlowVerified = false;
            await runCairnCmd(
              "pin LEDGER_INVARIANT: InMemoryLedger.append rejects duplicate idempotencyKey with duplicate_key.",
            );
          }
        } else if (t.pinText) {
          await runCairnCmd(`pin ${t.pinText}`);
        }
        if (t.closeStub) {
          await runCairnCmd(`close ${t.closeStub}`);
        }
      }
    }

    const fullSuitePassed = await runBunTest(wsDir);
    const recordedFinal = finalInfo ?? (await getSessionInfo());

    // Read cairn's Stage-1 mask batch count from OpenCode's SQLite kv table (if cairn mode)
    let stage1MaskBatches: number | undefined;
    if (mode === "cairn") {
      try {
        const { Database } = await import("bun:sqlite");
        const db = new Database(
          path.join(root, "data", "opencode", "opencode.db"),
          {
            readonly: true,
          },
        );
        const rows = db
          .query("SELECT value FROM kv WHERE key LIKE '%cairn:stream:%'")
          .all() as {
          value: string;
        }[];
        db.close();
        let masks = 0;
        for (const r of rows) {
          const parsed = JSON.parse(r.value) as { events?: { type: string }[] };
          masks += (parsed.events ?? []).filter(
            (e) => e.type === "ToolOutputsMasked",
          ).length;
        }
        stage1MaskBatches = masks;
      } catch {
        stage1MaskBatches = 0;
      }
    }

    return {
      mode,
      model,
      snapshots,
      finalTokens: recordedFinal.tokens,
      finalCost: recordedFinal.cost,
      fullSuitePassed,
      ...(proposalFlowVerified !== undefined ? { proposalFlowVerified } : {}),
      ...(stage1MaskBatches !== undefined ? { stage1MaskBatches } : {}),
      stderrWarnings,
    };
  } finally {
    server.kill();
    await server.exited;
  }
}

const comparisons: SprintComparison[] = [];
let nextPort = 14300;

for (const model of MODELS) {
  console.error(
    `\n>>> Running 4-task real coding sprint A/B benchmark for ${model} ...`,
  );
  const stock = await runSprintMode(model, "stock", nextPort);
  nextPort += 1;
  const cairn = await runSprintMode(model, "cairn", nextPort);
  nextPort += 1;

  comparisons.push({
    model,
    stock,
    cairn,
    inputReductionPct: pctReduction(
      totalInput(stock.finalTokens),
      totalInput(cairn.finalTokens),
    ),
    costReductionPct: pctReduction(stock.finalCost, cairn.finalCost),
  });
}

console.log(
  "\n# Live OpenCode v2.6.4 Real Coding Sprint A/B Benchmark (4 Multi-Step Tasks)\n",
);
console.log("## Cross-Provider Summary\n");
console.log(
  "| Model | Stock Input | cairn Input | Input Savings | Stock Cost | cairn Cost | Cost Savings | Stock Tests | cairn Tests | Proposal Flow | Stage-1 Masks |",
);
console.log("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
for (const c of comparisons) {
  console.log(
    `| \`${c.model}\` | ${totalInput(c.stock.finalTokens).toLocaleString("en-US")} | ${totalInput(c.cairn.finalTokens).toLocaleString("en-US")} | **${c.inputReductionPct.toFixed(1)}%** | $${c.stock.finalCost.toFixed(5)} | $${c.cairn.finalCost.toFixed(5)} | **${c.costReductionPct.toFixed(1)}%** | ${c.stock.fullSuitePassed ? "PASS" : "FAIL"} | ${c.cairn.fullSuitePassed ? "PASS" : "FAIL"} | ${c.cairn.proposalFlowVerified ? "PASS" : "fallback"} | ${c.cairn.stage1MaskBatches ?? 0} |`,
  );
}

for (const c of comparisons) {
  console.log(`\n## ${c.model}\n`);
  for (const r of [c.stock, c.cairn]) {
    console.log(
      `### Mode: ${r.mode} (full bun test=${r.fullSuitePassed ? "PASS" : "FAIL"}${r.proposalFlowVerified !== undefined ? `, proposalFlow=${r.proposalFlowVerified ? "PASS" : "fallback"}` : ""}${r.stage1MaskBatches !== undefined ? `, stage1MaskBatches=${r.stage1MaskBatches}` : ""})`,
    );
    console.log(
      "| Task | Step Input Δ | Uncached Input | Cache Read | Cache Write | Cumul. Input | Output | Cost ($) | Tests |",
    );
    console.log("|---|---:|---:|---:|---:|---:|---:|---:|---:|");
    for (const s of r.snapshots) {
      console.log(
        `| ${s.task} | +${s.stepInputDelta.toLocaleString("en-US")} | ${s.totalTokens.input.toLocaleString("en-US")} | ${s.totalTokens.cache.read.toLocaleString("en-US")} | ${s.totalTokens.cache.write.toLocaleString("en-US")} | ${totalInput(s.totalTokens).toLocaleString("en-US")} | ${s.totalTokens.output.toLocaleString("en-US")} | ${s.cost.toFixed(5)} | ${s.testsPassedAfterTask ? "PASS" : "FAIL"} |`,
      );
    }
    console.log("");
  }
}

if (OUT_PATH) {
  writeFileSync(
    OUT_PATH,
    JSON.stringify({ runNonce: RUN_NONCE, comparisons }, null, 2),
  );
  console.error(`Wrote JSON sprint report to ${OUT_PATH}`);
}

if (comparisons.some((c) => !c.cairn.fullSuitePassed)) {
  console.error(
    "FAIL: cairn mode failed full bun test suite on one or more providers!",
  );
  process.exit(1);
}
