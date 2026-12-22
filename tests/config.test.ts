import { describe, expect, test } from "bun:test";
import {
  DEFAULT_CACHE_TTL_MS,
  parsePluginOptions,
  resolveDefaultCacheTTLMs,
  resolvePluginOptions,
} from "../src/config.js";
import { toCairnSessionId } from "../src/ids.js";
import { formatInspection } from "../src/inspection-format.js";
import { OpenCodeSummarizer } from "../src/provider-bridge.js";
import { CairnSessionManager } from "../src/session-manager.js";
import { OpenCodeStorageSessionStore } from "../src/storage-store.js";
import { createMemoryStorage } from "./helpers.js";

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
