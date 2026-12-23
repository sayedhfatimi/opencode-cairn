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
        "anthropic/claude-sonnet-5-5",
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
  readonly taskCount: number;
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

function makeRealisticBoilerplate(
  moduleName: string,
  helperCount = 65,
): string {
  const lines: string[] = [
    `// ${moduleName}.ts (${RUN_NONCE}) — realistic service module`,
  ];
  for (let i = 1; i <= helperCount; i += 1) {
    lines.push(
      `export function ${moduleName}Telemetry_${i}(id: string, meta: Record<string, string>): string {`,
      `  return \`${moduleName}:\${id}:v${i}:\${Object.keys(meta).length}\`;`,
      "}",
    );
  }
  return lines.join("\n");
}

function setupCodingRepo(root: string, withCairnPlugin: boolean): void {
  rmSync(root, { recursive: true, force: true });
  const ws = path.join(root, "ws");
  mkdirSync(path.join(root, "home"), { recursive: true });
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
        name: "checkout-sprint-bench",
        version: "0.0.1",
        type: "module",
        scripts: { test: "bun test" },
      },
      null,
      2,
    ),
  );

  // 1. validator.ts
  writeFileSync(
    path.join(ws, "src", "validator.ts"),
    [
      "export interface AuthToken {",
      "  readonly sub: string;",
      "  readonly aud: string;",
      "  readonly expMs: number;",
      "}",
      "export interface ValidationResult {",
      "  readonly ok: boolean;",
      "  readonly error?: string;",
      "}",
      '// BUG: enforce sub non-empty (missing_sub), aud === "checkout-api" (bad_audience), expMs > nowMs (token_expired).',
      "export function validateToken(token: AuthToken, _nowMs: number): ValidationResult {",
      '  if (!token.sub.trim()) return { ok: false, error: "missing_sub" };',
      "  return { ok: true };",
      "}",
      "",
      makeRealisticBoilerplate("validator", 65),
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(ws, "tests", "validator.test.ts"),
    [
      'import { describe, expect, test } from "bun:test";',
      'import { validateToken } from "../src/validator.js";',
      'describe("validateToken", () => {',
      '  test("validates sub, aud, and expMs", () => {',
      '    expect(validateToken({ sub: "u1", aud: "checkout-api", expMs: 2_000 }, 1_000)).toEqual({ ok: true });',
      '    expect(validateToken({ sub: "u1", aud: "other", expMs: 2_000 }, 1_000)).toEqual({ ok: false, error: "bad_audience" });',
      '    expect(validateToken({ sub: "u1", aud: "checkout-api", expMs: 1_000 }, 1_000)).toEqual({ ok: false, error: "token_expired" });',
      "  });",
      "});",
      "",
    ].join("\n"),
  );

  // 2. pricing.ts (with verbose diagnostic test output to exercise Stage-1 masking mid-task)
  writeFileSync(
    path.join(ws, "src", "pricing.ts"),
    [
      "export interface ChargeRequest {",
      "  readonly idempotencyKey: string;",
      "  readonly unitPriceCents: number;",
      "  readonly quantity: number;",
      "}",
      "export interface ChargeQuote {",
      "  readonly ok: boolean;",
      "  readonly subtotalCents?: number;",
      "  readonly error?: string;",
      "}",
      "// BUG: check non-empty idempotencyKey (missing_idempotency_key), positive unitPriceCents & quantity (invalid_amount),",
      "// and apply 10% bulk discount Math.round(raw * 0.9) when quantity >= 10.",
      "export function quoteCharge(req: ChargeRequest): ChargeQuote {",
      "  return { ok: true, subtotalCents: req.unitPriceCents * req.quantity };",
      "}",
      "",
      makeRealisticBoilerplate("pricing", 75),
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(ws, "tests", "pricing.test.ts"),
    [
      'import { describe, expect, test } from "bun:test";',
      'import { quoteCharge } from "../src/pricing.js";',
      'describe("quoteCharge", () => {',
      '  test("quotes charges with bulk discount and verbose fixture trace", () => {',
      `    for (let i = 1; i <= 120; i += 1) { console.log("[pricing-trace:${RUN_NONCE}] row=" + i + " sku=SKU-" + i + " currency=USD mode=integer-cents checksum=" + (i * 131)); }`,
      '    expect(quoteCharge({ idempotencyKey: "k1", unitPriceCents: 500, quantity: 3 })).toEqual({ ok: true, subtotalCents: 1500 });',
      '    expect(quoteCharge({ idempotencyKey: "k2", unitPriceCents: 500, quantity: 10 })).toEqual({ ok: true, subtotalCents: 4500 });',
      '    expect(quoteCharge({ idempotencyKey: " ", unitPriceCents: 500, quantity: 1 })).toEqual({ ok: false, error: "missing_idempotency_key" });',
      '    expect(quoteCharge({ idempotencyKey: "k3", unitPriceCents: 0, quantity: 1 })).toEqual({ ok: false, error: "invalid_amount" });',
      "  });",
      "});",
      "",
    ].join("\n"),
  );

  // 3. coupon.ts
  writeFileSync(
    path.join(ws, "src", "coupon.ts"),
    [
      "export interface CouponResult {",
      "  readonly ok: boolean;",
      "  readonly discountedCents?: number;",
      "  readonly error?: string;",
      "}",
      '// BUG: support undefined/empty code (no discount), "SAVE10" (Math.round(cents * 0.9)), "FLAT500" (Math.max(0, cents - 500)), else { ok: false, error: "unknown_coupon" }.',
      "export function applyCoupon(subtotalCents: number, _code?: string): CouponResult {",
      "  return { ok: true, discountedCents: subtotalCents };",
      "}",
      "",
      makeRealisticBoilerplate("coupon", 65),
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(ws, "tests", "coupon.test.ts"),
    [
      'import { describe, expect, test } from "bun:test";',
      'import { applyCoupon } from "../src/coupon.js";',
      'describe("applyCoupon", () => {',
      '  test("applies SAVE10, FLAT500, empty, and rejects unknown", () => {',
      "    expect(applyCoupon(2000)).toEqual({ ok: true, discountedCents: 2000 });",
      '    expect(applyCoupon(2000, "SAVE10")).toEqual({ ok: true, discountedCents: 1800 });',
      '    expect(applyCoupon(300, "FLAT500")).toEqual({ ok: true, discountedCents: 0 });',
      '    expect(applyCoupon(2000, "NOPE")).toEqual({ ok: false, error: "unknown_coupon" });',
      "  });",
      "});",
      "",
    ].join("\n"),
  );

  // 4. tax.ts
  writeFileSync(
    path.join(ws, "src", "tax.ts"),
    [
      "export interface TaxResult {",
      "  readonly ok: boolean;",
      "  readonly taxCents?: number;",
      "  readonly error?: string;",
      "}",
      '// BUG: compute integer Math.round(amountCents * rate) for "US-CA" (0.0825), "UK" (0.2), "DE" (0.19), "US-OR" (0); unknown region -> { ok: false, error: "unknown_region" }.',
      "export function computeTaxCents(_amountCents: number, _region: string): TaxResult {",
      "  return { ok: true, taxCents: 0 };",
      "}",
      "",
      makeRealisticBoilerplate("tax", 65),
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(ws, "tests", "tax.test.ts"),
    [
      'import { describe, expect, test } from "bun:test";',
      'import { computeTaxCents } from "../src/tax.js";',
      'describe("computeTaxCents", () => {',
      '  test("computes regional integer-cent tax", () => {',
      '    expect(computeTaxCents(4000, "US-CA")).toEqual({ ok: true, taxCents: 330 });',
      '    expect(computeTaxCents(4000, "UK")).toEqual({ ok: true, taxCents: 800 });',
      '    expect(computeTaxCents(4000, "US-OR")).toEqual({ ok: true, taxCents: 0 });',
      '    expect(computeTaxCents(4000, "XX")).toEqual({ ok: false, error: "unknown_region" });',
      "  });",
      "});",
      "",
    ].join("\n"),
  );

  // 5. ratelimit.ts
  writeFileSync(
    path.join(ws, "src", "ratelimit.ts"),
    [
      "// BUG: allow at most `limit` calls per `windowMs` per actorId (sliding window: evict timestamps <= nowMs - windowMs).",
      "export class SlidingWindowLimiter {",
      "  private readonly hits = new Map<string, number[]>();",
      "  constructor(private readonly limit: number, private readonly windowMs: number) {}",
      "  allow(_actorId: string, _nowMs: number): boolean {",
      "    void this.hits;",
      "    void this.limit;",
      "    void this.windowMs;",
      "    return true;",
      "  }",
      "}",
      "",
      makeRealisticBoilerplate("ratelimit", 65),
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(ws, "tests", "ratelimit.test.ts"),
    [
      'import { describe, expect, test } from "bun:test";',
      'import { SlidingWindowLimiter } from "../src/ratelimit.js";',
      'describe("SlidingWindowLimiter", () => {',
      '  test("enforces max calls per window and recovers after window", () => {',
      "    const limiter = new SlidingWindowLimiter(2, 60_000);",
      '    expect(limiter.allow("a", 1_000)).toBe(true);',
      '    expect(limiter.allow("a", 2_000)).toBe(true);',
      '    expect(limiter.allow("a", 3_000)).toBe(false);',
      '    expect(limiter.allow("a", 62_000)).toBe(true);',
      "  });",
      "});",
      "",
    ].join("\n"),
  );

  // 6. webhook.ts
  writeFileSync(
    path.join(ws, "src", "webhook.ts"),
    [
      'import { createHmac, timingSafeEqual } from "node:crypto";',
      "// BUG: compute HMAC-SHA256 hex digest of payload with secret and compare via timingSafeEqual.",
      "export function verifyWebhookSignature(payload: string, secret: string, signatureHex: string): boolean {",
      "  void createHmac;",
      "  void timingSafeEqual;",
      "  void payload;",
      "  void secret;",
      "  void signatureHex;",
      "  return false;",
      "}",
      "",
      makeRealisticBoilerplate("webhook", 65),
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(ws, "tests", "webhook.test.ts"),
    [
      'import { createHmac } from "node:crypto";',
      'import { describe, expect, test } from "bun:test";',
      'import { verifyWebhookSignature } from "../src/webhook.js";',
      'describe("verifyWebhookSignature", () => {',
      '  test("verifies valid HMAC-SHA256 hex signatures and rejects bad ones", () => {',
      '    const payload = "{\\"ok\\":true}";',
      '    const secret = "whsec_test";',
      '    const good = createHmac("sha256", secret).update(payload).digest("hex");',
      "    expect(verifyWebhookSignature(payload, secret, good)).toBe(true);",
      '    expect(verifyWebhookSignature(payload, secret, "00".repeat(32))).toBe(false);',
      '    expect(verifyWebhookSignature(payload, secret, "short")).toBe(false);',
      "  });",
      "});",
      "",
    ].join("\n"),
  );

  // 7. ledger.ts
  writeFileSync(
    path.join(ws, "src", "ledger.ts"),
    [
      "export interface LedgerEntry {",
      "  readonly idempotencyKey: string;",
      "  readonly actorId: string;",
      "  readonly totalCents: number;",
      "  readonly recordedAtMs: number;",
      "}",
      '// BUG: reject duplicate idempotencyKey with { ok: false, error: "duplicate_key" }.',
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
      makeRealisticBoilerplate("ledger", 65),
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(ws, "tests", "ledger.test.ts"),
    [
      'import { describe, expect, test } from "bun:test";',
      'import { InMemoryLedger } from "../src/ledger.js";',
      'describe("InMemoryLedger", () => {',
      '  test("records unique entries and rejects duplicate_key", () => {',
      "    const ledger = new InMemoryLedger();",
      '    expect(ledger.append({ idempotencyKey: "k1", actorId: "u1", totalCents: 1500, recordedAtMs: 1_000 })).toEqual({ ok: true });',
      '    expect(ledger.append({ idempotencyKey: "k1", actorId: "u1", totalCents: 1500, recordedAtMs: 1_005 })).toEqual({ ok: false, error: "duplicate_key" });',
      "    expect(ledger.list()).toHaveLength(1);",
      "  });",
      "});",
      "",
    ].join("\n"),
  );

  // 8. router.ts (integration task combining all prior modules)
  writeFileSync(
    path.join(ws, "src", "router.ts"),
    [
      'import { type AuthToken, validateToken } from "./validator.js";',
      'import { type ChargeRequest, quoteCharge } from "./pricing.js";',
      'import { applyCoupon } from "./coupon.js";',
      'import { computeTaxCents } from "./tax.js";',
      'import { SlidingWindowLimiter } from "./ratelimit.js";',
      'import { InMemoryLedger } from "./ledger.js";',
      "",
      "export interface CheckoutInput {",
      "  readonly token: AuthToken;",
      "  readonly charge: ChargeRequest;",
      "  readonly region: string;",
      "  readonly couponCode?: string;",
      "  readonly nowMs: number;",
      "}",
      "export interface CheckoutOutcome {",
      "  readonly ok: boolean;",
      "  readonly totalCents?: number;",
      "  readonly error?: string;",
      "}",
      "// TODO: 1) validateToken -> 2) limiter.allow(token.sub, nowMs) else 'rate_limited' -> 3) quoteCharge ->",
      "// 4) applyCoupon(subtotalCents, couponCode) -> 5) computeTaxCents(discountedCents, region) ->",
      "// 6) totalCents = discountedCents + taxCents -> 7) ledger.append -> return { ok: true, totalCents }.",
      "export function handleCheckout(",
      "  _ledger: InMemoryLedger,",
      "  _limiter: SlidingWindowLimiter,",
      "  _input: CheckoutInput,",
      "): CheckoutOutcome {",
      "  void validateToken;",
      "  void quoteCharge;",
      "  void applyCoupon;",
      "  void computeTaxCents;",
      '  return { ok: false, error: "not_implemented" };',
      "}",
      "",
      makeRealisticBoilerplate("router", 45),
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(ws, "tests", "router.test.ts"),
    [
      'import { describe, expect, test } from "bun:test";',
      'import { InMemoryLedger } from "../src/ledger.js";',
      'import { SlidingWindowLimiter } from "../src/ratelimit.js";',
      'import { handleCheckout } from "../src/router.js";',
      'describe("handleCheckout", () => {',
      '  test("runs full checkout pipeline end-to-end", () => {',
      "    const ledger = new InMemoryLedger();",
      "    const limiter = new SlidingWindowLimiter(2, 60_000);",
      '    const validToken = { sub: "alice", aud: "checkout-api", expMs: 5_000 };',
      '    expect(handleCheckout(ledger, limiter, { token: { ...validToken, aud: "wrong" }, charge: { idempotencyKey: "c1", unitPriceCents: 500, quantity: 10 }, region: "UK", couponCode: "SAVE10", nowMs: 1_000 })).toEqual({ ok: false, error: "bad_audience" });',
      "    // 500 * 10 = 5000 -> 10% bulk = 4500 -> SAVE10 = 4050 -> UK 20% tax = 810 -> total = 4860",
      '    expect(handleCheckout(ledger, limiter, { token: validToken, charge: { idempotencyKey: "c1", unitPriceCents: 500, quantity: 10 }, region: "UK", couponCode: "SAVE10", nowMs: 1_000 })).toEqual({ ok: true, totalCents: 4860 });',
      '    expect(handleCheckout(ledger, limiter, { token: validToken, charge: { idempotencyKey: "c1", unitPriceCents: 500, quantity: 10 }, region: "UK", couponCode: "SAVE10", nowMs: 1_001 })).toEqual({ ok: false, error: "duplicate_key" });',
      '    expect(handleCheckout(ledger, limiter, { token: validToken, charge: { idempotencyKey: "c2", unitPriceCents: 500, quantity: 1 }, region: "UK", nowMs: 1_002 })).toEqual({ ok: false, error: "rate_limited" });',
      "    expect(ledger.list()).toEqual([{ idempotencyKey: 'c1', actorId: 'alice', totalCents: 4860, recordedAtMs: 1_000 }]);",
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
                budget: {
                  compactionThreshold: 12_000,
                  maskRecencyTurns: 1,
                  minMaskTargetTokens: 250,
                  minReclaimTokens: 400,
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
  return (await proc.exited) === 0;
}

async function runSprintMode(
  model: string,
  mode: "stock" | "cairn",
  port: number,
): Promise<SprintModeReport> {
  const safeSlug = model.replace(/[^a-zA-Z0-9_-]/g, "_");
  const root = `/tmp/oc-sprint8-${safeSlug}-${mode}`;
  setupCodingRepo(root, mode === "cairn");
  const wsDir = path.join(root, "ws");

  // Hermetic HOME isolation: prevents OpenCode from loading host ~/.claude/CLAUDE.md or touching ~/Projects/dev-vault.
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: path.join(root, "home"),
    OPENCODE_PASSWORD: `cairn-sprint8-${safeSlug}-${mode}`,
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
    { cwd: wsDir, env, stdout: "pipe", stderr: "pipe" },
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
        for (const line of dec.decode(value).split("\n")) {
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
      JSON.stringify({ title: `cairn-sprint8-${safeSlug}-${mode}` }),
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
        "plan Complete 8-task checkout sprint: fix validator, pricing, coupon, tax, ratelimit, webhook, ledger, then wire router.ts and pass all bun tests.",
      );
    }

    const tasks: Array<{
      readonly label: string;
      readonly prompt: string;
      readonly testFile?: string;
      readonly pinText?: string;
      readonly closeStub?: string;
      readonly checkProposal?: boolean;
    }> = [
      {
        label: "Task 1: validator.ts",
        prompt:
          "Read src/validator.ts (all lines) and tests/validator.test.ts, fix validateToken, run `bun test tests/validator.test.ts` to verify, and summarize in one sentence.",
        testFile: "tests/validator.test.ts",
        pinText:
          'validator.ts exports `validateToken(token: AuthToken, nowMs: number): ValidationResult` (checks sub -> missing_sub, aud==="checkout-api" -> bad_audience, expMs>nowMs -> token_expired).',
        closeStub: "Task 1: validateToken fixed and validator.test.ts green",
      },
      {
        label: "Task 2: pricing.ts (verbose test)",
        prompt:
          "Read src/pricing.ts (all lines) and tests/pricing.test.ts, fix quoteCharge, run `bun test tests/pricing.test.ts` to verify, and summarize in one sentence.",
        testFile: "tests/pricing.test.ts",
        pinText:
          "pricing.ts exports `quoteCharge(req: ChargeRequest): { ok, subtotalCents?, error? }` (missing_idempotency_key, invalid_amount, 10% bulk discount for quantity>=10).",
        closeStub:
          "Task 2: quoteCharge fixed and verbose pricing.test.ts green",
      },
      {
        label: "Task 3: coupon.ts",
        prompt:
          "Read src/coupon.ts (all lines) and tests/coupon.test.ts, fix applyCoupon, run `bun test tests/coupon.test.ts` to verify, and summarize in one sentence.",
        testFile: "tests/coupon.test.ts",
        pinText:
          "coupon.ts exports `applyCoupon(subtotalCents: number, code?: string): { ok, discountedCents?, error? }` (SAVE10, FLAT500 floored at 0, else unknown_coupon).",
        closeStub: "Task 3: applyCoupon fixed and coupon.test.ts green",
      },
      {
        label: "Task 4: tax.ts",
        prompt:
          "Read src/tax.ts (all lines) and tests/tax.test.ts, fix computeTaxCents, run `bun test tests/tax.test.ts` to verify, and summarize in one sentence.",
        testFile: "tests/tax.test.ts",
        pinText:
          "tax.ts exports `computeTaxCents(amountCents: number, region: string): { ok, taxCents?, error? }` (US-CA 8.25%, UK 20%, DE 19%, US-OR 0%, else unknown_region).",
        closeStub: "Task 4: computeTaxCents fixed and tax.test.ts green",
      },
      {
        label: "Task 5: ratelimit.ts",
        prompt:
          "Read src/ratelimit.ts (all lines) and tests/ratelimit.test.ts, fix SlidingWindowLimiter.allow, run `bun test tests/ratelimit.test.ts` to verify, and summarize in one sentence.",
        testFile: "tests/ratelimit.test.ts",
        pinText:
          "ratelimit.ts exports `SlidingWindowLimiter(limit, windowMs)` with `allow(actorId: string, nowMs: number): boolean`.",
        closeStub:
          "Task 5: SlidingWindowLimiter fixed and ratelimit.test.ts green",
      },
      {
        label: "Task 6: webhook.ts",
        prompt:
          "Read src/webhook.ts (all lines) and tests/webhook.test.ts, fix verifyWebhookSignature using createHmac + timingSafeEqual, run `bun test tests/webhook.test.ts` to verify, and summarize in one sentence.",
        testFile: "tests/webhook.test.ts",
        pinText:
          "webhook.ts exports `verifyWebhookSignature(payload, secret, signatureHex): boolean` (constant-time HMAC-SHA256 hex).",
        closeStub:
          "Task 6: verifyWebhookSignature fixed and webhook.test.ts green",
      },
      {
        label: "Task 7: ledger.ts + proposal",
        prompt:
          mode === "cairn"
            ? "Read src/ledger.ts (all lines) and tests/ledger.test.ts, fix InMemoryLedger.append so duplicate idempotencyKey returns { ok: false, error: 'duplicate_key' }, run `bun test tests/ledger.test.ts` to verify, call `cairn_propose_pin` once with `InMemoryLedger.append(entry): { ok, error? }` duplicate_key contract, and reply in one sentence with the proposalId."
            : "Read src/ledger.ts (all lines) and tests/ledger.test.ts, fix InMemoryLedger.append so duplicate idempotencyKey returns { ok: false, error: 'duplicate_key' }, run `bun test tests/ledger.test.ts` to verify, and summarize in one sentence.",
        testFile: "tests/ledger.test.ts",
        closeStub:
          "Task 7: InMemoryLedger duplicate_key fixed and ledger.test.ts green",
        checkProposal: mode === "cairn",
      },
      {
        label: "Task 8: router.ts + full bun test",
        prompt:
          "Read src/router.ts and tests/router.test.ts (use the already-known module signatures without re-reading the other src/*.ts files unless needed), implement handleCheckout, run `bun test` across the full suite to verify all 8 test files pass, and summarize in one sentence.",
      },
    ];

    const snapshots: SprintTaskSnapshot[] = [];
    let prevTotal = 0;
    let proposalFlowVerified: boolean | undefined;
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
              "pin ledger.ts exports `InMemoryLedger.append(entry): { ok, error? }` rejecting duplicate idempotencyKey with duplicate_key.",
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
        // Matches heads (`cairn:stream:<sid>`) and segments (`cairn:stream-seg:<sid>:<n>`).
        const rows = db
          .query("SELECT key, value FROM kv WHERE key LIKE '%cairn:stream%'")
          .all() as {
          key: string;
          value: string;
        }[];
        db.close();
        const values = new Map(rows.map((r) => [r.key, r.value]));
        type StoredEvents = { seq: number; type: string }[];
        let masks = 0;
        for (const [key, value] of values) {
          const at = key.indexOf("cairn:stream:");
          if (at === -1) {
            continue;
          }
          const parsed = JSON.parse(value) as {
            events?: StoredEvents;
            lastSeq?: number;
            segmentCount?: number;
          };
          // A v0.10 stream holds its events; a head bounds its segments by `lastSeq`.
          let events: StoredEvents = parsed.events ?? [];
          if (parsed.events === undefined) {
            const segmentPrefix = `${key.slice(0, at)}cairn:stream-seg:${key.slice(at + "cairn:stream:".length)}:`;
            events = [];
            for (let n = 0; n < (parsed.segmentCount ?? 0); n += 1) {
              const segment = values.get(`${segmentPrefix}${n}`);
              const segmentEvents =
                segment === undefined
                  ? []
                  : ((JSON.parse(segment) as { events?: StoredEvents })
                      .events ?? []);
              events.push(
                ...segmentEvents.filter((e) => e.seq <= (parsed.lastSeq ?? 0)),
              );
            }
          }
          masks += events.filter((e) => e.type === "ToolOutputsMasked").length;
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
let nextPort = 14400;

for (const model of MODELS) {
  console.error(
    `\n>>> Running hermetic 8-task real coding sprint A/B benchmark for ${model} ...`,
  );
  const stock = await runSprintMode(model, "stock", nextPort);
  nextPort += 1;
  const cairn = await runSprintMode(model, "cairn", nextPort);
  nextPort += 1;

  comparisons.push({
    model,
    taskCount: 8,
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
  "\n# Live OpenCode v2.6.4 Real Coding Sprint A/B Benchmark (8 Multi-Step Tasks, Hermetic HOME)\n",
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
