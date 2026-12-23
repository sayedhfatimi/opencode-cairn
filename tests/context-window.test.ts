import { describe, expect, test } from "bun:test";
import type { Context } from "@opencode/plugin/promise/plugin";
import { ManualClock } from "@sayedhfatimi/cairn/adapters/memory";
import { createModelContextWindowResolver } from "../src/host-adapters.js";
import { createCairnPlugin } from "../src/plugin.js";
import { OpenCodeSummarizer } from "../src/provider-bridge.js";
import { CairnSessionManager } from "../src/session-manager.js";
import { OpenCodeStorageSessionStore } from "../src/storage-store.js";
import { createFakeHost, createMemoryStorage, userMsg } from "./helpers.js";

/** A catalog entry as `ctx.model.list()` returns it (only the fields cairn reads). */
const catalogModel = (providerID: string, id: string, context: number) => ({
  id,
  modelID: id,
  providerID,
  name: id,
  limit: { context, output: 32_000 },
});

const CATALOG = [
  catalogModel("anthropic", "claude-sonnet-5-5", 1_000_000),
  catalogModel("openai", "gpt-5.4-mini", 128_000),
  catalogModel("openrouter", "anthropic/claude-haiku-5", 300_000),
  catalogModel("broken", "zero-window", 0),
];

/** The window core compiled the next request with (telemetry of a direct prepareRequest). */
async function windowOf(
  manager: CairnSessionManager,
  sid: string,
  modelId?: string,
): Promise<number> {
  const session = await manager.getOrOpen(sid, modelId);
  const prepared = await session.prepareRequest({ systemPrompt: "sys" }, [], {
    autoCompact: false,
  });
  return prepared.telemetry.zoneTokens.maxContextWindow;
}

function managerWith(
  resolver: ((modelId: string) => Promise<number | null>) | undefined,
  defaultContextWindow?: number,
) {
  return new CairnSessionManager({
    store: new OpenCodeStorageSessionStore(createMemoryStorage().storage),
    summarizer: new OpenCodeSummarizer(),
    pluginOptions:
      defaultContextWindow !== undefined ? { defaultContextWindow } : {},
    clock: new ManualClock(1_000),
    ...(resolver !== undefined ? { resolveModelContextWindow: resolver } : {}),
  });
}

describe("context window from OpenCode's model catalog (R4-12)", () => {
  test("the resolver reads limit.context for the model's providerID/id", async () => {
    let calls = 0;
    const resolve = createModelContextWindowResolver({
      model: {
        list: async () => {
          calls += 1;
          return { data: CATALOG };
        },
      },
    } as unknown as Context);
    expect(await resolve("anthropic/claude-sonnet-5-5")).toBe(1_000_000);
    expect(await resolve("openai/gpt-5.4-mini")).toBe(128_000);
    expect(await resolve("openrouter/anthropic/claude-haiku-5")).toBe(300_000);
    expect(await resolve("anthropic/unknown-model")).toBeNull();
    expect(await resolve("broken/zero-window")).toBeNull();
    expect(calls).toBe(5);
  });

  test("the resolver prefers limit.input when the model accepts less input than its context", async () => {
    const resolve = createModelContextWindowResolver({
      model: {
        list: async () => ({
          data: [
            {
              id: "gpt-5.5",
              providerID: "openai",
              limit: { context: 400_000, input: 272_000, output: 128_000 },
            },
            {
              id: "bad-input",
              providerID: "openai",
              limit: { context: 128_000, input: 0, output: 16_000 },
            },
          ],
        }),
      },
    } as unknown as Context);
    expect(await resolve("openai/gpt-5.5")).toBe(272_000);
    // An invalid input limit falls back to the context limit.
    expect(await resolve("openai/bad-input")).toBe(128_000);
  });

  test("the resolver returns null on hosts without a model catalog", async () => {
    const resolve = createModelContextWindowResolver({} as unknown as Context);
    expect(await resolve("anthropic/claude-sonnet-5-5")).toBeNull();
  });

  test("each model gets its catalog window; unknown models and failures fall back to defaultContextWindow", async () => {
    const windows = new Map<string, number>([
      ["anthropic/claude-sonnet-5-5", 1_000_000],
      ["openai/gpt-5.4-mini", 128_000],
    ]);
    let lookups = 0;
    const manager = managerWith(async (modelId) => {
      lookups += 1;
      if (modelId === "flaky/model") throw new Error("catalog unavailable");
      return windows.get(modelId) ?? null;
    }, 150_000);

    expect(await windowOf(manager, "s1", "anthropic/claude-sonnet-5-5")).toBe(
      1_000_000,
    );
    // Same session on another model: the provider switches to that model's window.
    expect(await windowOf(manager, "s1", "openai/gpt-5.4-mini")).toBe(128_000);
    expect(await windowOf(manager, "s2", "anthropic/unknown")).toBe(150_000);
    expect(await windowOf(manager, "s3", "flaky/model")).toBe(150_000);
    // Each model is looked up once (a failed lookup is retried).
    const before = lookups;
    expect(await windowOf(manager, "s4", "anthropic/claude-sonnet-5-5")).toBe(
      1_000_000,
    );
    expect(await windowOf(manager, "s5", "anthropic/unknown")).toBe(150_000);
    expect(lookups).toBe(before);
    expect(await windowOf(manager, "s6", "flaky/model")).toBe(150_000);
    expect(lookups).toBe(before + 1);
  });

  test("a session first opened without a model (a command or tool) gets the catalog window once the hook names the model", async () => {
    const manager = managerWith(async () => 1_000_000);
    const session = await manager.getOrOpen("s-cmd");
    await session.prepareRequest({ systemPrompt: "sys" }, [], {
      autoCompact: false,
    });
    expect(
      await windowOf(manager, "s-cmd", "anthropic/claude-sonnet-5-5"),
    ).toBe(1_000_000);
    // Resumed after a restart, its state already names the model: still switched.
    const store = new OpenCodeStorageSessionStore(
      createMemoryStorage().storage,
    );
    const first = new CairnSessionManager({
      store,
      summarizer: new OpenCodeSummarizer(),
      pluginOptions: {},
      resolveModelContextWindow: async () => 1_000_000,
    });
    expect(
      await windowOf(first, "s-restart", "anthropic/claude-sonnet-5-5"),
    ).toBe(1_000_000);
    const restarted = new CairnSessionManager({
      store,
      summarizer: new OpenCodeSummarizer(),
      pluginOptions: {},
      resolveModelContextWindow: async () => 1_000_000,
    });
    await restarted.getOrOpen("s-restart");
    expect(
      await windowOf(restarted, "s-restart", "anthropic/claude-sonnet-5-5"),
    ).toBe(1_000_000);
  });

  test("a catalog miss is retried after a minute: a model listed later gets its window, in new and cached sessions", async () => {
    let listed = false;
    let lookups = 0;
    const clock = new ManualClock(1_000);
    const manager = new CairnSessionManager({
      store: new OpenCodeStorageSessionStore(createMemoryStorage().storage),
      summarizer: new OpenCodeSummarizer(),
      pluginOptions: {},
      clock,
      resolveModelContextWindow: async () => {
        lookups += 1;
        return listed ? 1_000_000 : null;
      },
    });
    const model = "anthropic/claude-sonnet-5-5";
    expect(await windowOf(manager, "s-early", model)).toBe(200_000);
    listed = true;
    // Within a minute the miss is kept (no catalog call per request).
    expect(await windowOf(manager, "s-early", model)).toBe(200_000);
    expect(lookups).toBe(1);
    clock.advance(61_000);
    expect(await windowOf(manager, "s-late", model)).toBe(1_000_000);
    // The cached session built on the miss switches to the catalog window too.
    expect(await windowOf(manager, "s-early", model)).toBe(1_000_000);
    expect(lookups).toBe(2);
  });

  test("without a resolver the window stays defaultContextWindow (200 000 by default)", async () => {
    expect(
      await windowOf(
        managerWith(undefined),
        "s",
        "anthropic/claude-sonnet-5-5",
      ),
    ).toBe(200_000);
  });

  test("plugin: a 1M-context catalog model does not report overflow at ~250K tokens", async () => {
    const run = async (modelList?: () => Promise<unknown>) => {
      const host = createFakeHost(modelList !== undefined ? { modelList } : {});
      const plugin = createCairnPlugin({
        clock: new ManualClock(1_000),
        optionsOverride: { autoMask: false },
      });
      const dispose = await plugin.setup(host.ctx);
      try {
        await host.runCommand("s-big", "pin Keep the API stable.");
        const event = host.makeContextEvent("s-big", [
          userMsg(`Review this dump:\n${"x".repeat(1_000_000)}`),
        ]);
        await host.runContext(event);
        return JSON.stringify(event.messages).includes(
          "Unpin stale pins or run",
        );
      } finally {
        await dispose?.();
      }
    };
    // Guard: the fallback window (200K) does report the overflow.
    expect(await run()).toBe(true);
    expect(await run(async () => ({ data: CATALOG }))).toBe(false);
  });
});
