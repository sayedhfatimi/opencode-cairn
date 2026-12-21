import {
  afterEach,
  beforeEach,
  type Mock,
  setSystemTime,
  spyOn,
} from "bun:test";
import type { SessionRequestMessage } from "@opencode/plugin/promise/session";
import { ManualClock } from "@sayedhfatimi/cairn/adapters/memory";
import { createCairnPlugin } from "../../src/index.js";
import type { CairnPluginOptions } from "../../src/types.js";
import {
  assistantMsg,
  assistantToolCallMsg,
  createFakeHost,
  toolResultMsg,
  userMsg,
} from "../helpers.js";

/** Wall-clock time every golden test runs at (also the plugin's ManualClock start). */
export const GOLDEN_NOW_MS = 1_800_000_000_000;

/**
 * Pins `Date.now()` and `Math.random()` for the duration of each test so cairn's default
 * id generator (`<prefix>-<time36>-<counter36>-<rand36>`) and the inspect "idle" clock are
 * deterministic. Every session in a golden test is opened once and stays cached, so ids
 * never repeat.
 */
export function useDeterministicRuntime(): void {
  let randomSpy: Mock<() => number> | undefined;
  beforeEach(() => {
    setSystemTime(new Date(GOLDEN_NOW_MS));
    randomSpy = spyOn(Math, "random").mockReturnValue(0.5);
  });
  afterEach(() => {
    randomSpy?.mockRestore();
    setSystemTime();
  });
}

export type FakeHost = ReturnType<typeof createFakeHost>;

export interface GoldenHarness {
  readonly host: FakeHost;
  readonly clock: ManualClock;
  readonly log: Array<{ readonly step: string; readonly output: unknown }>;
  readonly cleanup: () => Promise<void>;
}

export async function setupGoldenHost(params?: {
  readonly options?: CairnPluginOptions;
  readonly parents?: ReadonlyMap<string, string | undefined>;
  readonly host?: Parameters<typeof createFakeHost>[0];
}): Promise<GoldenHarness> {
  const clock = new ManualClock(GOLDEN_NOW_MS);
  const host = createFakeHost({
    ...params?.host,
    ...(params?.parents !== undefined ? { parents: params.parents } : {}),
  });
  const plugin = createCairnPlugin({
    clock,
    ...(params?.options !== undefined
      ? { optionsOverride: params.options }
      : {}),
  });
  const cleanup = await plugin.setup(host.ctx);
  return {
    host,
    clock,
    log: [],
    cleanup: async () => {
      if (typeof cleanup === "function") {
        await cleanup();
      }
    },
  };
}

/** Runs the `context` hook and returns what OpenCode would send (system + messages + options). */
export async function runContextDump(
  harness: GoldenHarness,
  sessionID: string,
  messages: SessionRequestMessage[],
  providerID = "anthropic",
  modelId = "claude-sonnet-5-5",
): Promise<unknown> {
  const event = harness.host.makeContextEvent(
    sessionID,
    messages.slice(),
    providerID,
    modelId,
  );
  await harness.host.runContext(event);
  return {
    system: event.system,
    messages: event.messages,
    options: event.options,
    tools: Object.keys(event.tools ?? {}),
  };
}

export function extractArchiveRef(text: string): string {
  const m = text.match(/ref: (cairn:\/\/[^,)\s]+)/);
  if (m?.[1] === undefined) {
    throw new Error(`No ArchiveRef in: ${text}`);
  }
  return m[1];
}

export const TASK1_MESSAGES: SessionRequestMessage[] = [
  userMsg("Task 1: design the webhook handler."),
  assistantToolCallMsg("call-1", "read", { path: "src/webhooks.ts" }),
  toolResultMsg(
    "call-1",
    "read",
    "export function handle(req) {\n  return verify(req);\n}",
  ),
  assistantMsg("Webhook design: verify HMAC, then enqueue."),
];

export const TASK2_MESSAGES: SessionRequestMessage[] = [
  userMsg("Task 2: try a synchronous retry loop."),
  assistantToolCallMsg("call-2", "bash", { command: "bun test retries" }),
  toolResultMsg("call-2", "bash", "1 fail: retry loop blocks the worker"),
];

export const TASK3_PROMPT = userMsg("Task 3: implement exponential backoff.");

/**
 * Builds a session with every Zone 2–4 feature through the plugin host: a Living Plan,
 * human and [MODEL] pins (consolidated and in-place), a lesson, a completed human stub,
 * an abandoned [MODEL] stub, a restored span and a provisional proposal. Each command,
 * tool and hook output is appended to `harness.log`.
 */
export async function buildRichSession(
  harness: GoldenHarness,
  sid: string,
): Promise<{
  readonly task1Ref: string;
  readonly allMessages: SessionRequestMessage[];
}> {
  const { host, log } = harness;
  const cmd = async (text: string) => {
    const output = await host.runCommand(sid, text);
    log.push({ step: `/cairn ${text}`, output });
    return output;
  };
  const tool = async (name: string, input: Record<string, unknown>) => {
    const output = await host.runTool(sid, name, input);
    log.push({ step: `${name} ${JSON.stringify(input)}`, output });
    return output;
  };
  const context = async (label: string, messages: SessionRequestMessage[]) => {
    log.push({
      step: `context ${label}`,
      output: await runContextDump(harness, sid, messages),
    });
  };

  await cmd("plan Ship the checkout service.\n- Keep webhooks idempotent.");
  await context("task1 start", TASK1_MESSAGES.slice(0, 1));
  await cmd("pin Webhooks verify HMAC-SHA256 before parsing.");
  await tool("cairn_pin", {
    content: "Retry budget is 3 attempts.",
    kind: "verbatim",
  });
  await cmd("lesson Always verify signatures before parsing JSON.");
  await context("task1 tool loop", TASK1_MESSAGES);
  const closeOut = await cmd("close Task 1: webhook design settled");
  const task1Ref = extractArchiveRef(closeOut);

  const task2 = [...TASK1_MESSAGES, ...TASK2_MESSAGES];
  await context("task2 tool loop", task2);
  await tool("cairn_abandon_task", {
    stubLine: "Task 2: synchronous retry loop blocks the worker",
  });

  const task3 = [...task2, TASK3_PROMPT];
  await context("task3 start", task3);
  await cmd("mode provisional");
  await tool("cairn_propose_pin", { content: "Use exponential backoff." });
  await cmd(`restore ${task1Ref}`);
  await cmd("pin Backoff caps at 30 seconds.");
  await tool("cairn_pin", { content: "Jitter is +/- 20 percent." });
  return { task1Ref, allMessages: task3 };
}
