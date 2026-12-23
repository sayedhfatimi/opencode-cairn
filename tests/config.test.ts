import { describe, expect, test } from "bun:test";
import type { Context } from "@opencode/plugin/promise/plugin";
import {
  DEFAULT_CACHE_TTL_MS,
  DEFAULT_CONTEXT_WINDOW,
  parsePluginOptions,
  resolveDefaultCacheTTLMs,
  resolveDefaultContextWindow,
  resolvePluginOptions,
} from "../src/config.js";
import { createOpenCodeTextGenerator } from "../src/host-adapters.js";
import { toCairnSessionId } from "../src/ids.js";
import { formatInspection } from "../src/inspection-format.js";
import { createCairnPlugin } from "../src/plugin.js";
import { OpenCodeSummarizer } from "../src/provider-bridge.js";
import { CairnSessionManager } from "../src/session-manager.js";
import { OpenCodeStorageSessionStore } from "../src/storage-store.js";
import type { CairnPluginOptions } from "../src/types.js";
import { createFakeHost, createMemoryStorage, userMsg } from "./helpers.js";

/** The TTL the real plugin entry point resolves from `ctx.options` plus a programmatic override. */
async function effectiveTtlLine(
  raw: unknown,
  override?: Record<string, unknown>,
): Promise<string | undefined> {
  const host = createFakeHost({ options: raw });
  const plugin = createCairnPlugin(
    override !== undefined ? { optionsOverride: override } : undefined,
  );
  const cleanup = await plugin.setup(host.ctx);
  const sid = "ttl-sess";
  await host.runCommand(sid, "pin TTL pin.");
  await host.runContext(host.makeContextEvent(sid, [userMsg("Hello.")]));
  const inspect = await host.runCommand(sid, "inspect");
  if (typeof cleanup === "function") {
    await cleanup();
  }
  return /idle \d+s \/ \d+s TTL/.exec(String(inspect))?.[0];
}

/** The `SessionOpened` event the real plugin entry point persists for `ctx.options` plus an override. */
async function openedEvent(
  raw: unknown,
  override?: Record<string, unknown>,
): Promise<Record<string, unknown> | undefined> {
  const host = createFakeHost({ options: raw });
  const plugin = createCairnPlugin(
    override !== undefined ? { optionsOverride: override } : undefined,
  );
  const cleanup = await plugin.setup(host.ctx);
  const sid = "override-sess";
  await host.runCommand(sid, "pin Override pin.");
  if (typeof cleanup === "function") {
    await cleanup();
  }
  const stream = host.storage.get(`cairn:stream:${sid}`) as
    | { readonly events: ReadonlyArray<Record<string, unknown>> }
    | undefined;
  return stream?.events[0];
}

/** The `SessionOpened` event a session manager given `pluginOptions` directly persists. */
async function managerOpenedEvent(
  pluginOptions: Record<string, unknown>,
): Promise<Record<string, unknown> | undefined> {
  const { storage, map } = createMemoryStorage();
  const manager = new CairnSessionManager({
    store: new OpenCodeStorageSessionStore(storage),
    summarizer: new OpenCodeSummarizer(),
    pluginOptions: pluginOptions as CairnPluginOptions,
  });
  await manager.getOrOpen("direct-sess");
  const stream = map.get("cairn:stream:direct-sess") as
    | { readonly events: ReadonlyArray<Record<string, unknown>> }
    | undefined;
  return stream?.events[0];
}

describe("plugin config validation", () => {
  test("invalid approvalMode / coldCacheMode from config fall back to the defaults, so the session's snapshot stays loadable", async () => {
    const { storage, map } = createMemoryStorage();
    const store = new OpenCodeStorageSessionStore(storage);
    const pluginOptions = resolvePluginOptions({
      approvalMode: "loose",
      coldCacheMode: "sometimes",
      zone23Placement: "nowhere",
    });
    const first = new CairnSessionManager({
      store,
      summarizer: new OpenCodeSummarizer(),
      pluginOptions,
    });
    const session = await first.getOrOpen("cfg-sess");
    await session.saveSnapshot();

    // The persisted SessionOpened event carries the defaults, not the invalid values.
    const stream = map.get("cairn:stream:cfg-sess") as {
      readonly events: ReadonlyArray<Record<string, unknown>>;
    };
    expect(stream.events[0]?.approvalMode).toBe("strict");
    expect(stream.events[0]?.coldCacheMode).toBe("advisory");

    // Core's snapshot validator accepts the snapshot, so a resume starts from it
    // instead of replaying the whole event log.
    expect(map.has("cairn:snapshot:cfg-sess")).toBe(true);
    expect(
      await store.loadSnapshot(toCairnSessionId("cfg-sess")),
    ).not.toBeNull();
    const loads: Array<{ readonly afterSeq?: number } | undefined> = [];
    const loadEvents = store.loadEvents.bind(store);
    store.loadEvents = async (sessionId, options) => {
      loads.push(options);
      return loadEvents(sessionId, options);
    };
    const second = new CairnSessionManager({
      store,
      summarizer: new OpenCodeSummarizer(),
      pluginOptions,
    });
    await second.getOrOpen("cfg-sess");
    expect(loads.length).toBeGreaterThan(0);
    expect(loads.every((o) => o?.afterSeq !== undefined)).toBe(true);

    const { snapshot, cursor } = await second.inspect("cfg-sess");
    expect(formatInspection(snapshot, cursor)).toContain(
      "mode=strict, controller=autonomous, coldCache=advisory)",
    );
  });

  describe("parsePluginOptions", () => {
    const cases = [
      {
        key: "approvalMode",
        valid: ["strict", "provisional"],
        invalid: ["loose", "STRICT", "", 1, true, null, {}],
      },
      {
        key: "coldCacheMode",
        valid: ["advisory", "confirm"],
        invalid: ["sometimes", "Confirm", "", 0, false, null, []],
      },
      {
        key: "zone23Placement",
        valid: ["auto", "system", "leading-message"],
        invalid: ["nowhere", "leading_message", "", 2, false, null, {}],
      },
    ] as const;

    for (const { key, valid, invalid } of cases) {
      test(`keeps a valid ${key}`, () => {
        for (const value of valid) {
          expect(parsePluginOptions({ [key]: value })).toEqual({
            [key]: value,
          });
        }
      });

      test(`drops an invalid ${key} so the default applies`, () => {
        for (const value of invalid) {
          const parsed = parsePluginOptions({ [key]: value, autoMask: false });
          expect(parsed).toEqual({ autoMask: false });
          expect(key in parsed).toBe(false);
        }
      });
    }

    test("leaves an absent key absent", () => {
      expect(parsePluginOptions({})).toEqual({});
    });
  });

  describe("resolveDefaultCacheTTLMs", () => {
    test("accepts a finite number > 0", () => {
      for (const value of [1, 0.5, 60_000, 3_600_000]) {
        expect(resolveDefaultCacheTTLMs({ defaultCacheTTLMs: value })).toBe(
          value,
        );
      }
    });

    const INVALID_TTLS: readonly unknown[] = [
      0,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "60000",
      null,
    ];

    test("an invalid programmatic override is dropped so a valid ctx.options value still applies", async () => {
      for (const value of INVALID_TTLS) {
        expect(
          await effectiveTtlLine(
            { defaultCacheTTLMs: 60_000 },
            { defaultCacheTTLMs: value },
          ),
        ).toBe("idle 0s / 60s TTL");
      }
    });

    test("a null optionsOverride from an untyped caller is ignored, as in 0.8.1", async () => {
      expect(
        await effectiveTtlLine(
          { defaultCacheTTLMs: 60_000 },
          null as unknown as Record<string, unknown>,
        ),
      ).toBe("idle 0s / 60s TTL");
    });

    test("an invalid value on every layer gives the 5-minute default; a valid override wins over ctx.options", async () => {
      for (const value of INVALID_TTLS) {
        expect(await effectiveTtlLine({}, { defaultCacheTTLMs: value })).toBe(
          "idle 0s / 300s TTL",
        );
        expect(await effectiveTtlLine({ defaultCacheTTLMs: value })).toBe(
          "idle 0s / 300s TTL",
        );
        expect(
          await effectiveTtlLine(
            { defaultCacheTTLMs: value },
            { defaultCacheTTLMs: 120_000 },
          ),
        ).toBe("idle 0s / 120s TTL");
      }
      expect(
        await effectiveTtlLine(
          { defaultCacheTTLMs: 60_000 },
          { defaultCacheTTLMs: 120_000 },
        ),
      ).toBe("idle 0s / 120s TTL");
    });

    test("a session manager given an invalid defaultCacheTTLMs directly uses the 5-minute default and still opens sessions", async () => {
      for (const value of INVALID_TTLS) {
        const manager = new CairnSessionManager({
          store: new OpenCodeStorageSessionStore(createMemoryStorage().storage),
          summarizer: new OpenCodeSummarizer(),
          pluginOptions: { defaultCacheTTLMs: value as number },
        });
        expect(manager.getDefaultCacheTTLMs()).toBe(DEFAULT_CACHE_TTL_MS);
        const session = await manager.getOrOpen("ttl-mgr");
        expect(session.inspect().sessionId).toBe(toCairnSessionId("ttl-mgr"));
      }
    });

    test("resolvePluginOptions drops an invalid defaultCacheTTLMs from either layer", () => {
      for (const value of INVALID_TTLS) {
        expect(
          resolvePluginOptions(
            { defaultCacheTTLMs: 60_000 },
            { defaultCacheTTLMs: value as number },
          ),
        ).toEqual({ defaultCacheTTLMs: 60_000 });
        expect(resolvePluginOptions({ defaultCacheTTLMs: value }, {})).toEqual(
          {},
        );
      }
    });

    test("falls back to the 5-minute default for 0, negatives, non-finite and non-numbers", () => {
      expect(DEFAULT_CACHE_TTL_MS).toBe(300_000);
      const invalid: unknown[] = [
        0,
        -0,
        -1,
        -300_000,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        "300000",
        null,
        true,
        undefined,
      ];
      for (const value of invalid) {
        expect(
          resolveDefaultCacheTTLMs({ defaultCacheTTLMs: value as number }),
        ).toBe(DEFAULT_CACHE_TTL_MS);
      }
      expect(resolveDefaultCacheTTLMs({})).toBe(DEFAULT_CACHE_TTL_MS);
    });
  });
  describe("programmatic overrides follow the config rules", () => {
    const MODE_CASES = [
      { key: "approvalMode", valid: "provisional", invalid: "loose" },
      { key: "controllerMode", valid: "human", invalid: "boss" },
      { key: "coldCacheMode", valid: "confirm", invalid: "sometimes" },
      { key: "inheritParentContext", valid: "off", invalid: "always" },
      { key: "zone23Placement", valid: "system", invalid: "nowhere" },
    ] as const;

    for (const { key, valid, invalid } of MODE_CASES) {
      test(`an invalid ${key} override falls back to the opencode.jsonc value, else the default`, () => {
        expect(
          resolvePluginOptions({ [key]: valid }, { [key]: invalid } as never),
        ).toEqual({ [key]: valid });
        const noConfig = resolvePluginOptions({}, { [key]: invalid } as never);
        expect(noConfig).toEqual({});
        expect(key in noConfig).toBe(false);
      });
    }

    const PERSISTED_MODE_CASES = [
      {
        key: "approvalMode",
        config: "provisional",
        invalid: "loose",
        fallback: "strict",
      },
      {
        key: "controllerMode",
        config: "reversible",
        invalid: "boss",
        fallback: "autonomous",
      },
      {
        key: "coldCacheMode",
        config: "confirm",
        invalid: "sometimes",
        fallback: "advisory",
      },
    ] as const;

    for (const { key, config, invalid, fallback } of PERSISTED_MODE_CASES) {
      test(`an invalid ${key} override is never persisted: the opencode.jsonc value, else the default, opens the session`, async () => {
        expect(
          (await openedEvent({ [key]: config }, { [key]: invalid }))?.[key],
        ).toBe(config);
        expect((await openedEvent({}, { [key]: invalid }))?.[key]).toBe(
          fallback,
        );
      });
    }

    test("a valid override still wins over the opencode.jsonc value", async () => {
      const opened = await openedEvent(
        { approvalMode: "strict", coldCacheMode: "advisory" },
        { approvalMode: "provisional", coldCacheMode: "confirm" },
      );
      expect(opened?.approvalMode).toBe("provisional");
      expect(opened?.coldCacheMode).toBe("confirm");
    });

    const INVALID_WINDOWS: readonly unknown[] = [
      0,
      -0,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "128000",
      null,
      true,
    ];

    test("an invalid defaultContextWindow override falls back to the opencode.jsonc value, else the default", () => {
      for (const value of INVALID_WINDOWS) {
        const overConfig = resolvePluginOptions(
          { defaultContextWindow: 128_000 },
          { defaultContextWindow: value as number },
        );
        expect(overConfig).toEqual({ defaultContextWindow: 128_000 });
        expect(resolveDefaultContextWindow(overConfig)).toBe(128_000);

        const noConfig = resolvePluginOptions(
          {},
          { defaultContextWindow: value as number },
        );
        expect(noConfig).toEqual({});
        expect(resolveDefaultContextWindow(noConfig)).toBe(
          DEFAULT_CONTEXT_WINDOW,
        );
      }
      expect(
        resolvePluginOptions(
          { defaultContextWindow: 128_000 },
          { defaultContextWindow: 64_000 },
        ),
      ).toEqual({ defaultContextWindow: 64_000 });
    });

    test("parsePluginOptions drops an invalid defaultContextWindow and keeps a valid one", () => {
      for (const value of INVALID_WINDOWS) {
        expect(
          parsePluginOptions({ defaultContextWindow: value, autoMask: false }),
        ).toEqual({ autoMask: false });
      }
      for (const value of [1, 0.5, 200_000, 1_000_000]) {
        expect(parsePluginOptions({ defaultContextWindow: value })).toEqual({
          defaultContextWindow: value,
        });
      }
    });

    test("a null or undefined optionsOverride leaves the opencode.jsonc options as parsed", async () => {
      const raw = { approvalMode: "provisional", coldCacheMode: "nope" };
      for (const override of [null, undefined]) {
        expect(
          resolvePluginOptions(raw, override as unknown as CairnPluginOptions),
        ).toEqual({ approvalMode: "provisional" });
      }
      const opened = await openedEvent(
        { approvalMode: "provisional" },
        null as unknown as Record<string, unknown>,
      );
      expect(opened?.approvalMode).toBe("provisional");
      expect(
        (await openedEvent({ approvalMode: "provisional" }))?.approvalMode,
      ).toBe("provisional");
    });
  });

  describe("boolean options must be booleans on every path", () => {
    const BOOLEAN_KEYS = ["autoMask", "setCacheAffinity"] as const;
    const INVALID_BOOLEANS: readonly unknown[] = [
      "false",
      "true",
      "yes",
      "",
      0,
      1,
      null,
      {},
      [],
    ];

    for (const key of BOOLEAN_KEYS) {
      test(`parsePluginOptions keeps a boolean ${key} and drops anything else`, () => {
        for (const value of [true, false]) {
          expect(parsePluginOptions({ [key]: value })).toEqual({
            [key]: value,
          });
        }
        for (const value of INVALID_BOOLEANS) {
          const parsed = parsePluginOptions({
            [key]: value,
            approvalMode: "strict",
          });
          expect(parsed).toEqual({ approvalMode: "strict" });
          expect(key in parsed).toBe(false);
        }
      });

      test(`an invalid ${key} override falls back to the opencode.jsonc value, else the default`, () => {
        for (const value of INVALID_BOOLEANS) {
          for (const config of [true, false]) {
            expect(
              resolvePluginOptions({ [key]: config }, {
                [key]: value,
              } as never),
            ).toEqual({ [key]: config });
          }
          const noConfig = resolvePluginOptions({}, { [key]: value } as never);
          expect(noConfig).toEqual({});
          expect(key in noConfig).toBe(false);
        }
        expect(resolvePluginOptions({ [key]: true }, { [key]: false })).toEqual(
          { [key]: false },
        );
      });
    }

    test('autoMask: "false" from config leaves masking at its default; an override of "false" over config false gives false', () => {
      expect(parsePluginOptions({ autoMask: "false" }).autoMask ?? true).toBe(
        true,
      );
      expect(
        resolvePluginOptions({ autoMask: false }, {
          autoMask: "false",
        } as never).autoMask,
      ).toBe(false);
    });

    test('a setCacheAffinity: "yes" override over config true gives true', () => {
      expect(
        resolvePluginOptions({ setCacheAffinity: true }, {
          setCacheAffinity: "yes",
        } as never).setCacheAffinity,
      ).toBe(true);
    });
  });

  describe("a budget override merges field by field over the opencode.jsonc budget", () => {
    test("an override field wins, a field it leaves out keeps the config value", () => {
      expect(
        resolvePluginOptions(
          {
            budget: {
              compactionThreshold: 40_000,
              zone4NudgeThreshold: 30_000,
            },
          },
          { budget: { compactionThreshold: 20_000 } },
        ).budget,
      ).toEqual({ compactionThreshold: 20_000, zone4NudgeThreshold: 30_000 });
    });

    test("an invalid override field keeps the config value, else core's default", () => {
      expect(
        resolvePluginOptions(
          { budget: { compactionThreshold: 40_000 } },
          {
            budget: {
              compactionThreshold: -1,
              zone4NudgeThreshold: Number.NaN,
            },
          },
        ).budget,
      ).toEqual({ compactionThreshold: 40_000 });
      expect(
        resolvePluginOptions({ budget: { compactionThreshold: 40_000 } }, {
          budget: "big",
        } as never).budget,
      ).toEqual({ compactionThreshold: 40_000 });
    });

    test("no valid budget field on either layer gives no budget key", () => {
      const resolved = resolvePluginOptions(
        { budget: { compactionThreshold: -5, bogus: 1 } },
        { budget: null } as never,
      );
      expect("budget" in resolved).toBe(false);
      expect("budget" in resolvePluginOptions({}, {})).toBe(false);
    });

    test("a valid single-layer budget is unchanged", () => {
      const budget = { compactionThreshold: 40_000, zone4NudgeThreshold: 0 };
      expect(resolvePluginOptions({ budget }).budget).toEqual(budget);
      expect(resolvePluginOptions({}, { budget }).budget).toEqual(budget);
    });

    test("the session opens with the override field and the config field it left out", async () => {
      const opened = await openedEvent(
        {
          budget: { compactionThreshold: 40_000, zone4NudgeThreshold: 30_000 },
        },
        { budget: { compactionThreshold: 20_000 } },
      );
      const budget = opened?.budget as Record<string, unknown>;
      expect(budget.compactionThreshold).toBe(20_000);
      expect(budget.zone4NudgeThreshold).toBe(30_000);
    });
  });

  describe("an undefined override value falls back like an invalid one", () => {
    const CASES = [
      { key: "approvalMode", config: "provisional" },
      { key: "zone23Placement", config: "system" },
      { key: "defaultContextWindow", config: 128_000 },
      { key: "defaultCacheTTLMs", config: 60_000 },
      { key: "autoMask", config: false },
      { key: "setCacheAffinity", config: true },
    ] as const;

    for (const { key, config } of CASES) {
      test(`an override of ${key}: undefined keeps the opencode.jsonc value`, () => {
        const resolved = resolvePluginOptions({ [key]: config }, {
          [key]: undefined,
        } as never);
        expect(resolved).toEqual({ [key]: config });
      });
    }

    test("parsePluginOptions drops undefined-valued keys", () => {
      const parsed = parsePluginOptions({
        approvalMode: undefined,
        autoMask: undefined,
        summarizerModel: undefined,
      });
      expect(parsed).toEqual({});
      expect(Object.keys(parsed)).toEqual([]);
    });

    test("an approvalMode: undefined override opens the session with the opencode.jsonc value", async () => {
      expect(
        (
          await openedEvent(
            { approvalMode: "provisional" },
            { approvalMode: undefined },
          )
        )?.approvalMode,
      ).toBe("provisional");
    });
  });

  describe("options handed straight to the session manager follow the config rules", () => {
    const DIRECT_MODE_CASES = [
      { key: "approvalMode", invalid: "loose", fallback: "strict" },
      { key: "controllerMode", invalid: "boss", fallback: "autonomous" },
      { key: "coldCacheMode", invalid: "sometimes", fallback: "advisory" },
    ] as const;

    for (const { key, invalid, fallback } of DIRECT_MODE_CASES) {
      test(`an invalid ${key} is not persisted in SessionOpened; the default applies`, async () => {
        expect((await managerOpenedEvent({ [key]: invalid }))?.[key]).toBe(
          fallback,
        );
      });
    }

    test("an invalid controllerMode is not reported as an idle session's effective mode", async () => {
      const manager = new CairnSessionManager({
        store: new OpenCodeStorageSessionStore(createMemoryStorage().storage),
        summarizer: new OpenCodeSummarizer(),
        pluginOptions: {
          controllerMode: "boss",
        } as unknown as CairnPluginOptions,
      });
      expect(await manager.getEffectiveControllerMode("idle-sess")).toBe(
        "autonomous",
      );
    });

    test("valid options and a sanitised budget still reach the session unchanged", async () => {
      const opened = await managerOpenedEvent({
        approvalMode: "provisional",
        controllerMode: "human",
        coldCacheMode: "confirm",
        budget: { compactionThreshold: 12_345, bogus: 1 },
      });
      expect(opened?.approvalMode).toBe("provisional");
      expect(opened?.controllerMode).toBe("human");
      expect(opened?.coldCacheMode).toBe("confirm");
      const budget = opened?.budget as Record<string, unknown>;
      expect(budget.compactionThreshold).toBe(12_345);
      expect("bogus" in budget).toBe(false);
    });

    test("null or undefined pluginOptions from an untyped caller still open sessions with the defaults", async () => {
      for (const options of [null, undefined]) {
        const opened = await managerOpenedEvent(
          options as unknown as Record<string, unknown>,
        );
        expect(opened?.approvalMode).toBe("strict");
      }
    });
  });

  describe("summarizerModel must be { providerID, id } on every path", () => {
    const VALID = { providerID: "provider-a", id: "model-a" };
    const OTHER = { providerID: "provider-b", id: "model-b" };
    const INVALID_MODELS: readonly unknown[] = [
      null,
      "provider-a/model-a",
      42,
      true,
      [],
      ["provider-a", "model-a"],
      {},
      { providerID: "provider-a" },
      { id: "model-a" },
      { providerID: "", id: "model-a" },
      { providerID: "provider-a", id: "" },
      { providerID: 1, id: "model-a" },
      { providerID: "provider-a", id: null },
      Object.assign(new (class ModelRef {})(), VALID),
      { providerID: "   ", id: "model-a" },
      { providerID: "provider-a", id: " \t\n" },
      { ...VALID, variant: "" },
      { ...VALID, variant: "  " },
      { ...VALID, variant: 1 },
      { ...VALID, variant: null },
      { ...VALID, variant: { name: "fast" } },
    ];

    /**
     * The `model` OpenCode's text generator receives when the summarizer runs, with the
     * text generator built as the plugin builds it: `createOpenCodeTextGenerator` over
     * `resolvePluginOptions(ctx.options, optionsOverride)`. `[]` when no generator is built.
     */
    async function generatorModels(
      raw: unknown,
      override?: Record<string, unknown>,
    ): Promise<unknown[]> {
      const models: unknown[] = [];
      const ctx = {
        options: raw,
        experimental: {
          generate: {
            text: async (input: { readonly model?: unknown }) => {
              models.push(input.model);
              return { text: "Summary." };
            },
          },
        },
      } as unknown as Context;
      const generate = createOpenCodeTextGenerator(
        ctx,
        resolvePluginOptions(ctx.options, override as CairnPluginOptions),
      );
      await generate?.({ prompt: "Summarize.", system: "Be brief." });
      return models;
    }

    test("parsePluginOptions keeps a valid model ref, extra keys included, and drops anything else", () => {
      expect(parsePluginOptions({ summarizerModel: VALID })).toEqual({
        summarizerModel: VALID,
      });
      const withExtra = { ...VALID, variant: "fast" };
      expect(parsePluginOptions({ summarizerModel: withExtra })).toEqual({
        summarizerModel: withExtra,
      } as never);
      for (const value of INVALID_MODELS) {
        const parsed = parsePluginOptions({
          summarizerModel: value,
          approvalMode: "strict",
        });
        expect(parsed).toEqual({ approvalMode: "strict" });
        expect("summarizerModel" in parsed).toBe(false);
      }
    });

    test("an invalid override falls back to the opencode.jsonc value, else no summarizer model", () => {
      for (const value of INVALID_MODELS) {
        expect(
          resolvePluginOptions({ summarizerModel: VALID }, {
            summarizerModel: value,
          } as never),
        ).toEqual({ summarizerModel: VALID });
        const noConfig = resolvePluginOptions({}, {
          summarizerModel: value,
        } as never);
        expect(noConfig).toEqual({});
        expect("summarizerModel" in noConfig).toBe(false);
      }
      expect(
        resolvePluginOptions(
          { summarizerModel: VALID },
          { summarizerModel: OTHER },
        ),
      ).toEqual({ summarizerModel: OTHER });
    });

    test("an invalid opencode.jsonc value builds no text generator, so it never reaches OpenCode", async () => {
      for (const value of INVALID_MODELS) {
        expect(await generatorModels({ summarizerModel: value })).toEqual([]);
      }
    });

    test("an invalid override over a valid opencode.jsonc value sends the opencode.jsonc model", async () => {
      for (const value of INVALID_MODELS) {
        expect(
          await generatorModels(
            { summarizerModel: VALID },
            { summarizerModel: value },
          ),
        ).toEqual([VALID]);
      }
    });

    test("a valid model ref reaches the text generator unchanged; a valid override wins", async () => {
      expect(await generatorModels({ summarizerModel: VALID })).toEqual([
        VALID,
      ]);
      const withExtra = { ...VALID, variant: "fast" };
      expect(await generatorModels({ summarizerModel: withExtra })).toEqual([
        withExtra,
      ]);
      expect(
        await generatorModels(
          { summarizerModel: VALID },
          { summarizerModel: OTHER },
        ),
      ).toEqual([OTHER]);
    });

    test("an absent or non-empty string variant is valid; other extra keys are ignored; values pass through unchanged", async () => {
      const KEPT = [
        { ...VALID, variant: "fast" },
        { ...VALID, variant: undefined },
        { ...VALID, label: 7 },
        { providerID: " provider-a ", id: " model-a ", variant: " fast " },
      ];
      for (const value of KEPT) {
        expect(parsePluginOptions({ summarizerModel: value })).toEqual({
          summarizerModel: value,
        } as never);
        expect(
          (
            parsePluginOptions({ summarizerModel: value }) as never as {
              summarizerModel: unknown;
            }
          ).summarizerModel,
        ).toBe(value);
        expect(await generatorModels({ summarizerModel: value })).toEqual([
          value,
        ]);
      }
    });

    test("the exported type accepts an optional variant (type-checked by tsc)", () => {
      const typed: CairnPluginOptions = {
        summarizerModel: { ...VALID, variant: "fast" },
      };
      expect(parsePluginOptions(typed)).toEqual(typed);
    });

    test("createOpenCodeTextGenerator builds no generator for a malformed value that skipped parsing", () => {
      const ctx = {} as unknown as Context;
      for (const value of INVALID_MODELS) {
        expect(
          createOpenCodeTextGenerator(ctx, {
            summarizerModel: value,
          } as never),
        ).toBeUndefined();
      }
      expect(
        createOpenCodeTextGenerator(ctx, { summarizerModel: VALID }),
      ).toBeDefined();
    });
  });
});
