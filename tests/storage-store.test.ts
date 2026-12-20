import { describe, expect, test } from "bun:test";
import {
  asEventId,
  asSessionId,
  CAIRN_SCHEMA_VERSION,
  ConcurrencyConflictError,
  DEFAULT_BUDGET_CONFIG,
} from "@sayedhfatimi/cairn/core";
import { OpenCodeStorageSessionStore } from "../src/storage-store.js";
import type { StorageLike } from "../src/types.js";

function createMemoryStorage(): StorageLike {
  const map = new Map<string, unknown>();
  return {
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, structuredClone(value));
    },
    remove: async (key) => {
      map.delete(key);
    },
  };
}

describe("OpenCodeStorageSessionStore", () => {
  test("appends, loads, enforces optimistic concurrency, and persists cursors", async () => {
    const store = new OpenCodeStorageSessionStore(createMemoryStorage());
    const sid = asSessionId("oc-sess-1");

    expect(await store.exists(sid)).toBe(false);
    expect(await store.loadEvents(sid)).toEqual([]);

    await store.appendEvents(sid, 0, [
      {
        schemaVersion: CAIRN_SCHEMA_VERSION,
        eventId: asEventId("ev-1"),
        sessionId: sid,
        seq: 1,
        timestamp: 1_000,
        type: "SessionOpened",
        approvalMode: "strict",
        coldCacheMode: "advisory",
        budget: DEFAULT_BUDGET_CONFIG,
      },
    ]);

    expect(await store.exists(sid)).toBe(true);
    const loaded = await store.loadEvents(sid);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.seq).toBe(1);

    await expect(store.appendEvents(sid, 0, [])).rejects.toThrow(
      ConcurrencyConflictError,
    );

    await store.saveCursor("oc-sess-1", {
      activeTaskStartIndex: 4,
      syncedMessageCount: 4,
      lastObservedMessageCount: 6,
      pendingBoundaryAdvance: true,
      lastModelId: "anthropic/claude-sonnet-5-5",
    });

    const cursor = await store.loadCursor("oc-sess-1");
    expect(cursor.activeTaskStartIndex).toBe(4);
    expect(cursor.pendingBoundaryAdvance).toBe(true);
    expect(cursor.lastModelId).toBe("anthropic/claude-sonnet-5-5");

    await store.clearSession(sid);
    expect(await store.exists(sid)).toBe(false);
  });
});
