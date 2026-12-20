import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

if (process.env.OPENCODE_CAIRN_LIVE_TEST !== "1") {
  console.error(
    "Refusing to run live OpenCode A/B benchmark without OPENCODE_CAIRN_LIVE_TEST=1.",
  );
  process.exit(1);
}

const PLUGIN_DIR = path.resolve(import.meta.dir, "..");
const RUN_NONCE = `run-${Date.now()}`;

interface ModuleSpec {
  readonly name: string;
  readonly code: string;
  readonly invariant: string;
}

const ALL_MODULES: readonly ModuleSpec[] = [
  {
    name: "auth",
    code: "AUTH_RULE_42",
    invariant: "AUTH_RULE_42: Reject all JWTs lacking aud=checkout-api",
  },
  {
    name: "retry",
    code: "RETRY_RULE_77",
    invariant: "RETRY_RULE_77: Exponential backoff capped at 3 attempts",
  },
  {
    name: "billing",
    code: "BILLING_RULE_91",
    invariant: "BILLING_RULE_91: Idempotency-Key required on all charges",
  },
  {
    name: "webhooks",
    code: "WEBHOOK_RULE_15",
    invariant:
      "WEBHOOK_RULE_15: Verify HMAC-SHA256 signature before JSON parse",
  },
  {
    name: "ratelimit",
    code: "RATELIMIT_RULE_63",
    invariant:
      "RATELIMIT_RULE_63: Token bucket strictly limited to 120 req/min",
  },
  {
    name: "audit",
    code: "AUDIT_RULE_88",
    invariant:
      "AUDIT_RULE_88: Append-only UTC millisecond audit log with actor ID",
  },
];

function parseArg(prefix: string): string | undefined {
  return process.argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
}

const taskCountArg = Number(parseArg("--tasks=") ?? "6");
const TASK_COUNT =
  Number.isInteger(taskCountArg) &&
  taskCountArg >= 2 &&
  taskCountArg <= ALL_MODULES.length
    ? taskCountArg
    : 6;
const MODULES = ALL_MODULES.slice(0, TASK_COUNT);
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

interface TaskSnapshot {
  readonly taskIndex: number;
  readonly task: string;
  readonly totalTokens: SessionTokens;
  readonly stepInputDelta: number;
  readonly cost: number;
  readonly durationMs: number;
  readonly replySnippet: string;
}

interface ModeReport {
  readonly mode: "stock" | "cairn";
  readonly model: string;
  readonly snapshots: readonly TaskSnapshot[];
  readonly finalTokens: SessionTokens;
  readonly finalCost: number;
  readonly recalledCount: number;
  readonly expectedRecallCount: number;
  readonly recalledAll: boolean;
  readonly restoreVerified?: boolean;
  readonly restoreSnippet?: string;
  readonly stderrWarnings: readonly string[];
}

interface ModelComparison {
  readonly model: string;
  readonly taskCount: number;
  readonly stock: ModeReport;
  readonly cairn: ModeReport;
  readonly inputReductionPct: number;
  readonly cacheReadReductionPct: number;
  readonly costReductionPct: number;
}

function totalInput(t: SessionTokens): number {
  return t.input + t.cache.read + t.cache.write;
}

function makeBigSourceFile(mod: ModuleSpec): string {
  const lines: string[] = [
    `// ${mod.name}.ts — synthetic production-sized module (${RUN_NONCE})`,
    `export const MODULE_INVARIANT = "${mod.invariant}";`,
    `export const MODULE_RECOVERY_TOKEN = "RECOVER_${mod.code}_${RUN_NONCE}";`,
    "",
  ];
  for (let i = 1; i <= 140; i += 1) {
    lines.push(
      `export function ${mod.name}Handler_${i}(requestId: string, payload: Record<string, unknown>): { ok: boolean; trace: string } {`,
      `  const trace = \`${mod.name}:\${requestId}:step-${i}:\${Object.keys(payload).length}\`;`,
      `  if (!requestId.trim()) return { ok: false, trace };`,
      `  return { ok: true, trace };`,
      `}`,
    );
  }
  return lines.join("\n");
}

function setupScratchWorkspace(root: string, withCairnPlugin: boolean): void {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(path.join(root, "home"), { recursive: true });
  mkdirSync(path.join(root, "ws", "src"), { recursive: true });
  mkdirSync(path.join(root, "cfg", "opencode"), { recursive: true });
  mkdirSync(path.join(root, "data"), { recursive: true });
  mkdirSync(path.join(root, "state"), { recursive: true });
  mkdirSync(path.join(root, "cache"), { recursive: true });

  for (const mod of MODULES) {
    writeFileSync(
      path.join(root, "ws", "src", `${mod.name}.ts`),
      makeBigSourceFile(mod),
    );
  }

  if (withCairnPlugin) {
    writeFileSync(
      path.join(root, "ws", "opencode.jsonc"),
      JSON.stringify(
        {
          plugins: [
            {
              package: PLUGIN_DIR,
              options: {
                approvalMode: "strict",
                coldCacheMode: "advisory",
                autoMask: true,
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

async function runMode(
  model: string,
  mode: "stock" | "cairn",
  port: number,
): Promise<ModeReport> {
  const safeSlug = model.replace(/[^a-zA-Z0-9_-]/g, "_");
  const root = `/tmp/oc-ab-${safeSlug}-${mode}`;
  setupScratchWorkspace(root, mode === "cairn");
  const wsDir = path.join(root, "ws");

  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: path.join(root, "home"),
    OPENCODE_PASSWORD: `cairn-ab-${safeSlug}-${mode}`,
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
      JSON.stringify({ title: `cairn-ab-${safeSlug}-${mode}` }),
    ]);
    const rawSessionID = (JSON.parse(createdRaw) as { data?: { id?: string } })
      .data?.id;
    if (!rawSessionID)
      throw new Error(
        `[${model}/${mode}] Failed to create session: ${createdRaw}`,
      );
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

    const snapshots: TaskSnapshot[] = [];

    if (mode === "cairn") {
      const fileList = MODULES.map((m) => `src/${m.name}.ts`).join(", ");
      await runCairnCmd(
        `plan Audit ${fileList} sequentially and enforce every MODULE_INVARIANT rule.`,
      );
    }

    let prevTotalInput = 0;
    let finalReply = "";
    let finalInfo: SessionInfo | null = null;

    for (let idx = 0; idx < MODULES.length; idx += 1) {
      const mod = MODULES[idx];
      if (!mod) continue;
      const isLast = idx === MODULES.length - 1;
      const prompt = isLast
        ? `Read the entire file src/${mod.name}.ts (all lines), then list all ${MODULES.length} rules (${MODULES.map((m) => m.code).join(", ")}) in short bullet points.`
        : `Read the entire file src/${mod.name}.ts (all lines) and reply in one sentence with its exact MODULE_INVARIANT.`;

      const startedAt = Date.now();
      const reply = await sendTurn(prompt);
      const durationMs = Date.now() - startedAt;
      const info = await getSessionInfo();
      const currTotal = totalInput(info.tokens);
      const stepDelta = currTotal - prevTotalInput;
      prevTotalInput = currTotal;
      finalReply = reply;
      finalInfo = info;

      snapshots.push({
        taskIndex: idx + 1,
        task: isLast
          ? `Task ${idx + 1} (read src/${mod.name}.ts + recall all ${MODULES.length})`
          : `Task ${idx + 1} (read src/${mod.name}.ts)`,
        totalTokens: info.tokens,
        stepInputDelta: stepDelta,
        cost: info.cost,
        durationMs,
        replySnippet: reply.replace(/\s+/g, " ").slice(0, 140),
      });

      if (mode === "cairn" && !isLast) {
        await runCairnCmd(`pin ${mod.invariant}`);
        await runCairnCmd(
          `close Task ${idx + 1}: src/${mod.name}.ts audited and ${mod.code} pinned`,
        );
      }
    }

    const recalledCount = MODULES.filter((m) =>
      finalReply.includes(m.code),
    ).length;
    const recalledAll = recalledCount === MODULES.length;

    // Post-benchmark verification (not counted in the 6-task A/B totals):
    // Verify lossless recovery from Task 1's pruned archive via cairn_restore tool!
    let restoreVerified: boolean | undefined;
    let restoreSnippet: string | undefined;
    if (mode === "cairn") {
      const firstMod = MODULES[0];
      if (firstMod) {
        const expectedToken = `RECOVER_${firstMod.code}_${RUN_NONCE}`;
        const restoreReply = await sendTurn(
          `Without reading src/${firstMod.name}.ts from disk, call the cairn_restore tool on Task 1's ArchiveRef shown in Consolidated Survivors and reply with the exact MODULE_RECOVERY_TOKEN value found in the restored archive.`,
        );
        restoreVerified = restoreReply.includes(expectedToken);
        restoreSnippet = restoreReply.replace(/\s+/g, " ").slice(0, 140);
      }
    }

    const recordedFinal = finalInfo ?? (await getSessionInfo());
    return {
      mode,
      model,
      snapshots,
      finalTokens: recordedFinal.tokens,
      finalCost: recordedFinal.cost,
      recalledCount,
      expectedRecallCount: MODULES.length,
      recalledAll,
      ...(restoreVerified !== undefined ? { restoreVerified } : {}),
      ...(restoreSnippet !== undefined ? { restoreSnippet } : {}),
      stderrWarnings,
    };
  } finally {
    server.kill();
    await server.exited;
  }
}

function pctReduction(baseline: number, current: number): number {
  if (baseline <= 0) return 0;
  return Number((((baseline - current) / baseline) * 100).toFixed(1));
}

const comparisons: ModelComparison[] = [];
let nextPort = 14200;

for (const model of MODELS) {
  console.error(
    `\n>>> Running ${TASK_COUNT}-task live A/B benchmark for ${model} ...`,
  );
  const stock = await runMode(model, "stock", nextPort);
  nextPort += 1;
  const cairn = await runMode(model, "cairn", nextPort);
  nextPort += 1;

  comparisons.push({
    model,
    taskCount: TASK_COUNT,
    stock,
    cairn,
    inputReductionPct: pctReduction(
      totalInput(stock.finalTokens),
      totalInput(cairn.finalTokens),
    ),
    cacheReadReductionPct: pctReduction(
      stock.finalTokens.cache.read,
      cairn.finalTokens.cache.read,
    ),
    costReductionPct: pctReduction(stock.finalCost, cairn.finalCost),
  });
}

console.log(
  `\n# Live OpenCode v2.6.4 Multi-Provider A/B Benchmark (${TASK_COUNT} Tasks, Cold Start)\n`,
);
console.log("## Cross-Provider Summary\n");
console.log(
  "| Model | Stock Total Input | cairn Total Input | Input Savings | Stock Cost | cairn Cost | Cost Savings | Recall | `cairn_restore` |",
);
console.log("|---|---:|---:|---:|---:|---:|---:|---:|---:|");
for (const c of comparisons) {
  console.log(
    `| \`${c.model}\` | ${totalInput(c.stock.finalTokens).toLocaleString("en-US")} | ${totalInput(c.cairn.finalTokens).toLocaleString("en-US")} | **${c.inputReductionPct.toFixed(1)}%** | $${c.stock.finalCost.toFixed(5)} | $${c.cairn.finalCost.toFixed(5)} | **${c.costReductionPct.toFixed(1)}%** | ${c.cairn.recalledCount}/${c.cairn.expectedRecallCount} | ${c.cairn.restoreVerified ? "PASS" : "FAIL"} |`,
  );
}

for (const c of comparisons) {
  console.log(`\n## ${c.model}\n`);
  for (const r of [c.stock, c.cairn]) {
    console.log(
      `### Mode: ${r.mode} (recall ${r.recalledCount}/${r.expectedRecallCount}${r.restoreVerified !== undefined ? `, cairn_restore=${r.restoreVerified ? "PASS" : "FAIL"}` : ""})`,
    );
    console.log(
      "| Step | Step Input Δ | Uncached Input | Cache Read | Cache Write | Cumul. Input | Output | Cost ($) |",
    );
    console.log("|---|---:|---:|---:|---:|---:|---:|---:|");
    for (const s of r.snapshots) {
      console.log(
        `| ${s.task} | +${s.stepInputDelta.toLocaleString("en-US")} | ${s.totalTokens.input.toLocaleString("en-US")} | ${s.totalTokens.cache.read.toLocaleString("en-US")} | ${s.totalTokens.cache.write.toLocaleString("en-US")} | ${totalInput(s.totalTokens).toLocaleString("en-US")} | ${s.totalTokens.output.toLocaleString("en-US")} | ${s.cost.toFixed(5)} |`,
      );
    }
    if (r.restoreSnippet !== undefined) {
      console.log(`Restore check reply: ${r.restoreSnippet}`);
    }
    console.log("");
  }
}

if (OUT_PATH) {
  writeFileSync(
    OUT_PATH,
    JSON.stringify({ runNonce: RUN_NONCE, comparisons }, null, 2),
  );
  console.error(`Wrote JSON benchmark report to ${OUT_PATH}`);
}

const anyFailed = comparisons.some((c) => !c.cairn.recalledAll);
if (anyFailed) {
  console.error(
    "FAIL: One or more cairn runs did not recall all pinned module invariants!",
  );
  process.exit(1);
}
