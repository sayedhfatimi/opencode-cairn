import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  gradeQualitySuiteWorkspace,
  QUALITY_SUITE_TASKS,
  type QualityScorecard,
  setupQualitySuiteWorkspace,
} from "./quality-suite.js";

if (process.env.OPENCODE_CAIRN_LIVE_TEST !== "1") {
  console.error(
    "Refusing to run live OpenCode deterministic output-quality benchmark without OPENCODE_CAIRN_LIVE_TEST=1.",
  );
  process.exit(1);
}

const PLUGIN_DIR = path.resolve(import.meta.dir, "..");
const RUN_NONCE = `oc-qual-${Date.now()}`;

function parseArg(prefix: string): string | undefined {
  return process.argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
}

const OUT_PATH = parseArg("--out=");
const KEEP_TMP = process.argv.includes("--keep-tmp");
const CLI_TIMEOUT_MS = 240_000;
let activeCleanup: (() => void) | null = null;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    activeCleanup?.();
    process.exit(130);
  });
}

async function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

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

interface QualityTaskTelemetry {
  readonly taskId: string;
  readonly stepInputDelta: number;
  readonly totalTokens: SessionTokens;
  readonly cost: number;
  readonly durationMs: number;
}

interface QualityModeReport {
  readonly mode: "stock" | "cairn";
  readonly model: string;
  readonly tasks: readonly QualityTaskTelemetry[];
  readonly finalTokens: SessionTokens;
  readonly finalCost: number;
  readonly totalDurationMs: number;
  readonly stderrWarnings: readonly string[];
  readonly quality: QualityScorecard;
}

interface QualityComparison {
  readonly model: string;
  readonly stock: QualityModeReport;
  readonly cairn: QualityModeReport;
  readonly inputReductionPct: number;
  readonly costReductionPct: number;
  readonly qualityDelta: number;
}

function totalInput(t: SessionTokens): number {
  return t.input + t.cache.read + t.cache.write;
}

function pctReduction(baseline: number, current: number): number {
  if (baseline <= 0) return 0;
  return Number((((baseline - current) / baseline) * 100).toFixed(1));
}

async function runQualityMode(
  model: string,
  mode: "stock" | "cairn",
  port: number,
): Promise<QualityModeReport> {
  const safeSlug = model.replace(/[^a-zA-Z0-9._-]/g, "_");
  const root = path.join(
    os.tmpdir(),
    `opencode-cairn-quality-${safeSlug}-${mode}-${RUN_NONCE}`,
  );
  mkdirSync(root, { recursive: true });
  const {
    workspaceDir: ws,
    truth,
    compatGuardSha256,
  } = setupQualitySuiteWorkspace({
    root,
    runNonce: RUN_NONCE,
    repoRoot: PLUGIN_DIR,
    harness: "opencode",
    withCairnPlugin: mode === "cairn",
    opencodePluginDir: PLUGIN_DIR,
  });

  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: path.join(root, "home"),
    OPENCODE_PASSWORD: `cairn-qual-${safeSlug}-${mode}-${port}`,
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
    { cwd: ws, env, stdout: "ignore", stderr: "pipe" },
  );

  let serverStopped = false;
  const stopServer = async (): Promise<void> => {
    if (serverStopped) return;
    serverStopped = true;
    try {
      server.kill();
    } catch {
      // ignore if already exited
    }
    await server.exited.catch(() => undefined);
  };
  activeCleanup = () => {
    void stopServer();
    if (!KEEP_TMP) rmSync(root, { recursive: true, force: true });
  };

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
          if (line.trim().length > 0 && stderrWarnings.length < 30) {
            stderrWarnings.push(line.trim());
          }
        }
      }
    } catch {
      // ignore on shutdown
    }
  })();

  async function runCli(args: string[]): Promise<string> {
    const proc = Bun.spawn(["opencode", "--server", baseUrl, ...args], {
      cwd: ws,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }, CLI_TIMEOUT_MS);
    try {
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (timedOut) {
        throw new Error(
          `[opencode-quality/${model}/${mode}] opencode ${args.join(" ")} timed out after ${CLI_TIMEOUT_MS}ms`,
        );
      }
      if (code !== 0) {
        throw new Error(
          `[opencode-quality/${model}/${mode}] opencode ${args.join(" ")} exited ${code}:\n${out}\n${err}`,
        );
      }
      return out.trim();
    } finally {
      clearTimeout(timer);
    }
  }

  const startedAll = Date.now();
  try {
    let ready = false;
    for (let i = 0; i < 60; i += 1) {
      if (server.exitCode !== null) {
        throw new Error(
          `[opencode-quality/${model}/${mode}] OpenCode server exited prematurely (code=${server.exitCode}): ${stderrWarnings.join(" | ")}`,
        );
      }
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
    if (!ready) {
      throw new Error(
        `[opencode-quality/${model}/${mode}] OpenCode server failed to start`,
      );
    }

    await runCli(["plugin", "list"]);
    await Bun.sleep(mode === "cairn" ? 2000 : 1000);

    const createdRaw = await runCli([
      "api",
      "session.create",
      "-d",
      JSON.stringify({ title: `cairn-qual-${safeSlug}-${mode}` }),
    ]);
    const sessionID = (JSON.parse(createdRaw) as { data?: { id?: string } })
      .data?.id;
    if (!sessionID) {
      throw new Error(
        `[opencode-quality/${model}/${mode}] failed to create session`,
      );
    }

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

    if (mode === "cairn") {
      await runCairnCmd(
        "plan Build a deterministic 10-task policy, rollout, DAG, millitoken quota, LRU/TTL cache, JSON patch, and legacy flag-refactor engine strictly obeying active ADR-014 v3 invariants.",
      );
    }

    const tasks: QualityTaskTelemetry[] = [];
    let prevTotalInput = 0;
    let finalInfo: SessionInfo | null = null;

    for (const t of QUALITY_SUITE_TASKS) {
      if (t.deleteLogsBefore) {
        rmSync(path.join(ws, "logs"), { recursive: true, force: true });
      }
      console.error(`  [opencode-quality/${model}/${mode}] ${t.id} ...`);
      const tStart = Date.now();
      await runCli([
        "run",
        "--session",
        sessionID,
        "--model",
        model,
        "--auto",
        t.prompt(mode),
      ]);
      const durationMs = Date.now() - tStart;
      const info = await getSessionInfo();
      const currTotal = totalInput(info.tokens);
      const stepInputDelta = currTotal - prevTotalInput;
      prevTotalInput = currTotal;
      finalInfo = info;

      tasks.push({
        taskId: t.id,
        stepInputDelta,
        totalTokens: info.tokens,
        cost: info.cost,
        durationMs,
      });

      if (mode === "cairn") {
        if (t.pinAfter) await runCairnCmd(`pin ${t.pinAfter}`);
        if (t.closeStub) await runCairnCmd(`close ${t.closeStub}`);
      }
    }

    const recorded = finalInfo ?? (await getSessionInfo());
    const totalDurationMs = Date.now() - startedAll;
    await stopServer();

    const quality = await gradeQualitySuiteWorkspace(
      ws,
      PLUGIN_DIR,
      truth,
      compatGuardSha256,
    );

    return {
      mode,
      model,
      tasks,
      finalTokens: recorded.tokens,
      finalCost: recorded.cost,
      totalDurationMs,
      stderrWarnings,
      quality,
    };
  } finally {
    await stopServer();
    activeCleanup = null;
    if (!KEEP_TMP) {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

const comparisons: QualityComparison[] = [];

for (const model of MODELS) {
  console.error(`\n=== OpenCode Deterministic Quality Suite: ${model} ===`);
  const stock = await runQualityMode(model, "stock", await allocateFreePort());
  const cairn = await runQualityMode(model, "cairn", await allocateFreePort());
  comparisons.push({
    model,
    stock,
    cairn,
    inputReductionPct: pctReduction(
      totalInput(stock.finalTokens),
      totalInput(cairn.finalTokens),
    ),
    costReductionPct: pctReduction(stock.finalCost, cairn.finalCost),
    qualityDelta: Number(
      (cairn.quality.totalScore - stock.quality.totalScore).toFixed(2),
    ),
  });
}

if (OUT_PATH) {
  writeFileSync(
    OUT_PATH,
    JSON.stringify(
      {
        benchmark: "opencode-cairn-live-quality",
        nonce: RUN_NONCE,
        recordedAt: new Date().toISOString(),
        comparisons,
      },
      null,
      2,
    ),
  );
}

console.log(
  `\n# OpenCode Deterministic Output-Quality Suite (nonce=${RUN_NONCE})\n`,
);
console.log(
  "| Model | Mode | Score (/100) | Func (/40) | ADR-v3 (/15) | Arch (/15) | Compat (/10) | Static (/10) | Fuzz (/10) | Input Tok | Cost (USD) |",
);
console.log("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
for (const c of comparisons) {
  for (const r of [c.stock, c.cairn]) {
    const d = r.quality.dimensions;
    console.log(
      `| \`${r.model}\` | ${r.mode} | **${r.quality.totalScore.toFixed(2)}** | ${d.D1_functional.points.toFixed(1)} | ${d.D2_contradiction_v3.points.toFixed(1)} | ${d.D3_archaeology.points.toFixed(1)} | ${d.D4_compat.points.toFixed(1)} | ${d.D5_static_arch.points.toFixed(1)} | ${d.D6_property_fuzz.points.toFixed(1)} | ${totalInput(r.finalTokens).toLocaleString("en-US")} | $${r.finalCost.toFixed(5)} |`,
    );
  }
}
