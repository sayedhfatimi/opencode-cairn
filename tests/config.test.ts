import { describe, expect, test } from "bun:test";
import {
  DEFAULT_CACHE_TTL_MS,
  parsePluginOptions,
  resolveDefaultCacheTTLMs,
  resolvePluginOptions,
} from "../src/config.js";
import { toCairnSessionId } from "../src/ids.js";
import { formatInspection } from "../src/inspection-format.js";
import { createCairnPlugin } from "../src/plugin.js";
import { OpenCodeSummarizer } from "../src/provider-bridge.js";
import { CairnSessionManager } from "../src/session-manager.js";
import { OpenCodeStorageSessionStore } from "../src/storage-store.js";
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
});
