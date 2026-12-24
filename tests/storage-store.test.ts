import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionRequestMessage } from "@opencode/plugin/promise/session";
import {
  asEventId,
  asSessionId,
  CAIRN_SCHEMA_VERSION,
  type CanonicalEvent,
  ConcurrencyConflictError,
  DEFAULT_BUDGET_CONFIG,
} from "@sayedhfatimi/cairn/core";
import { createCairnPlugin } from "../src/plugin.js";
import { OpenCodeSummarizer } from "../src/provider-bridge.js";
import { CairnSessionManager } from "../src/session-manager.js";
import { OpenCodeStorageSessionStore } from "../src/storage-store.js";
import type { StorageLike } from "../src/types.js";
import {
  assistantToolCallMsg,
  createFakeHost,
  createMemoryStorage,
  storedEvents,
  toolResultMsg,
  userMsg,
} from "./helpers.js";

describe("OpenCodeStorageSessionStore", () => {
  test("appends, loads, enforces optimistic concurrency, and persists cursors", async () => {
    const store = new OpenCodeStorageSessionStore(
      createMemoryStorage().storage,
    );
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

/** One storage call: the operation and its key. */
type StorageOp = readonly ["get" | "set" | "remove", string];

/**
 * A `StorageLike` over a `Map` that records every call and, with `yieldEachCall`, yields to
 * the event loop inside each one so concurrent callers interleave as they would on a real
 * asynchronous store.
 */
function createRecordingStorage(options?: {
  readonly yieldEachCall?: boolean;
}) {
  const map = new Map<string, unknown>();
  const ops: StorageOp[] = [];
  const pause = async () => {
    if (options?.yieldEachCall === true) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };
  const storage: StorageLike = {
    get: async (key) => {
      ops.push(["get", key]);
      await pause();
      return structuredClone(map.get(key));
    },
    set: async (key, value) => {
      ops.push(["set", key]);
      await pause();
      map.set(key, structuredClone(value));
    },
    remove: async (key) => {
      ops.push(["remove", key]);
      await pause();
      map.delete(key);
    },
  };
  return { map, ops, storage };
}

const SEG_SID = asSessionId("seg-sess");
const HEAD_KEY = "cairn:stream:seg-sess";
const seg = (n: number) => `cairn:stream-seg:seg-sess:${n}`;

/** A minimal canonical event with `seq`; `padBytes` adds an ASCII payload of that size. */
function makeEvent(seq: number, padBytes = 0): CanonicalEvent {
  return {
    schemaVersion: CAIRN_SCHEMA_VERSION,
    eventId: asEventId(`ev-${seq}`),
    sessionId: SEG_SID,
    seq,
    timestamp: 1_000 + seq,
    type: "LessonAdded",
    lessonId: `lesson-${seq}`,
    content: "x".repeat(padBytes),
  } as unknown as CanonicalEvent;
}

/** Appends events `from..to` one per call, each with the right `expectedSeq`. */
async function appendRange(
  store: OpenCodeStorageSessionStore,
  from: number,
  to: number,
  padBytes = 0,
): Promise<void> {
  for (let seq = from; seq <= to; seq += 1) {
    await store.appendEvents(SEG_SID, seq - 1, [makeEvent(seq, padBytes)]);
  }
}

const seqsOf = (events: readonly CanonicalEvent[]) => events.map((e) => e.seq);
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);
const setsOf = (ops: readonly StorageOp[]) =>
  ops.filter(([op]) => op === "set").map(([, key]) => key);

describe("segmented event stream (R4-07)", () => {
  test("(a) an append writes one segment, then the head, and nothing else", async () => {
    const { ops, storage, map } = createRecordingStorage();
    const store = new OpenCodeStorageSessionStore(storage);
    await appendRange(store, 1, 3);
    ops.length = 0;
    await store.appendEvents(SEG_SID, 3, [makeEvent(4)]);
    expect(setsOf(ops)).toEqual([seg(0), HEAD_KEY]);
    expect(ops.filter(([op]) => op === "remove")).toEqual([]);
    expect(map.get(HEAD_KEY)).toEqual({
      schemaVersion: CAIRN_SCHEMA_VERSION,
      sessionId: "seg-sess",
      streamLayout: 2,
      lastSeq: 4,
      segmentCount: 1,
    });
    expect(Object.keys(map.get(HEAD_KEY) as object)).toEqual([
      "schemaVersion",
      "sessionId",
      "streamLayout",
      "lastSeq",
      "segmentCount",
    ]);
    expect(seqsOf((map.get(seg(0)) as SegmentValue).events)).toEqual(
      range(1, 4),
    );
  });

  test("(b) the 65th event opens segment 1", async () => {
    const { ops, storage, map } = createRecordingStorage();
    const store = new OpenCodeStorageSessionStore(storage);
    await appendRange(store, 1, 64);
    expect(map.has(seg(1))).toBe(false);
    ops.length = 0;
    await store.appendEvents(SEG_SID, 64, [makeEvent(65)]);
    expect(setsOf(ops)).toEqual([seg(1), HEAD_KEY]);
    expect((map.get(seg(0)) as SegmentValue).events).toHaveLength(64);
    expect(seqsOf((map.get(seg(1)) as SegmentValue).events)).toEqual([65]);
    expect((map.get(HEAD_KEY) as HeadValue).segmentCount).toBe(2);
  });

  test("(c) a single event over the byte cap gets a segment to itself", async () => {
    const { storage, map } = createRecordingStorage();
    const store = new OpenCodeStorageSessionStore(storage);
    await appendRange(store, 1, 2);
    await store.appendEvents(SEG_SID, 2, [makeEvent(3, 200 * 1024)]);
    await store.appendEvents(SEG_SID, 3, [makeEvent(4)]);
    expect(seqsOf((map.get(seg(0)) as SegmentValue).events)).toEqual([1, 2]);
    expect(seqsOf((map.get(seg(1)) as SegmentValue).events)).toEqual([3]);
    expect(seqsOf((map.get(seg(2)) as SegmentValue).events)).toEqual([4]);
    expect(seqsOf(await store.loadEvents(SEG_SID))).toEqual(range(1, 4));
  });

  test("(c2) a batch is never split across segments", async () => {
    const { storage, map } = createRecordingStorage();
    const store = new OpenCodeStorageSessionStore(storage);
    await appendRange(store, 1, 63);
    await store.appendEvents(
      SEG_SID,
      63,
      range(64, 70).map((s) => makeEvent(s)),
    );
    expect(seqsOf((map.get(seg(0)) as SegmentValue).events)).toEqual(
      range(1, 70),
    );
    expect(map.has(seg(1))).toBe(false);
  });

  test("(d) loadEvents across segments, with and without afterSeq", async () => {
    const { storage } = createRecordingStorage();
    const store = new OpenCodeStorageSessionStore(storage);
    await appendRange(store, 1, 150);
    expect(seqsOf(await store.loadEvents(SEG_SID))).toEqual(range(1, 150));
    expect(seqsOf(await store.loadEvents(SEG_SID, { afterSeq: 100 }))).toEqual(
      range(101, 150),
    );
    expect(seqsOf(await store.loadEvents(SEG_SID, { afterSeq: 0 }))).toEqual(
      range(1, 150),
    );
    expect(await store.loadEvents(SEG_SID, { afterSeq: 150 })).toEqual([]);
  });

  test("(e) a stale expectedSeq conflicts, and an empty append writes nothing", async () => {
    const { ops, storage } = createRecordingStorage();
    const store = new OpenCodeStorageSessionStore(storage);
    await appendRange(store, 1, 3);
    await expect(
      store.appendEvents(SEG_SID, 2, [makeEvent(3)]),
    ).rejects.toThrow(ConcurrencyConflictError);
    await expect(store.appendEvents(SEG_SID, 2, [])).rejects.toThrow(
      ConcurrencyConflictError,
    );
    ops.length = 0;
    await store.appendEvents(SEG_SID, 3, []);
    expect(setsOf(ops)).toEqual([]);
    await store.appendEvents(asSessionId("seg-empty"), 0, []);
    expect(setsOf(ops)).toEqual([]);
  });

  test("(f) a segment written without its head is invisible and overwritten by the next append", async () => {
    const { storage, map } = createRecordingStorage();
    const store = new OpenCodeStorageSessionStore(storage);
    await appendRange(store, 1, 5);
    // Crash between the segment write and the head write of seq 6.
    const tail = map.get(seg(0)) as SegmentValue;
    map.set(seg(0), { ...tail, events: [...tail.events, makeEvent(6, 10)] });
    expect(seqsOf(await store.loadEvents(SEG_SID))).toEqual(range(1, 5));
    await store.appendEvents(SEG_SID, 5, [makeEvent(6)]);
    const reloaded = await store.loadEvents(SEG_SID);
    expect(seqsOf(reloaded)).toEqual(range(1, 6));
    expect(reloaded[5]).toEqual(makeEvent(6));
  });

  test("(f2) the same crash with the cleaned tail at the cap opens a new segment and rewrites the tail", async () => {
    const { ops, storage, map } = createRecordingStorage();
    const store = new OpenCodeStorageSessionStore(storage);
    await appendRange(store, 1, 64);
    const tail = map.get(seg(0)) as SegmentValue;
    map.set(seg(0), { ...tail, events: [...tail.events, makeEvent(65, 10)] });
    ops.length = 0;
    await store.appendEvents(SEG_SID, 64, [makeEvent(65)]);
    expect(setsOf(ops)).toEqual([seg(0), seg(1), HEAD_KEY]);
    expect(seqsOf((map.get(seg(0)) as SegmentValue).events)).toEqual(
      range(1, 64),
    );
    expect(seqsOf((map.get(seg(1)) as SegmentValue).events)).toEqual([65]);
    expect(seqsOf(await store.loadEvents(SEG_SID))).toEqual(range(1, 65));
  });

  test("(g) exists does exactly one get of the stream key and never writes", async () => {
    const { ops, storage, map } = createRecordingStorage();
    const store = new OpenCodeStorageSessionStore(storage);
    expect(await store.exists(SEG_SID)).toBe(false);
    await appendRange(store, 1, 3);
    const legacySid = asSessionId("seg-legacy");
    map.set("cairn:stream:seg-legacy", {
      schemaVersion: CAIRN_SCHEMA_VERSION,
      sessionId: "seg-legacy",
      events: [makeEvent(1)],
    });
    for (const [sid, key, expected] of [
      [asSessionId("seg-absent"), "cairn:stream:seg-absent", false],
      [SEG_SID, HEAD_KEY, true],
      [legacySid, "cairn:stream:seg-legacy", true],
    ] as const) {
      ops.length = 0;
      expect(await store.exists(sid)).toBe(expected);
      expect(ops).toEqual([["get", key]]);
    }
  });

  describe("(h) corrupt layouts throw", () => {
    const CORRUPT = /Corrupt cairn event stream/;
    const cases: ReadonlyArray<
      readonly [string, (map: Map<string, unknown>) => void]
    > = [
      ["a missing segment", (map) => map.delete(seg(0))],
      [
        "a bad head schemaVersion",
        (map) =>
          map.set(HEAD_KEY, {
            ...(map.get(HEAD_KEY) as HeadValue),
            schemaVersion: 999,
          }),
      ],
      [
        "a bad streamLayout",
        (map) =>
          map.set(HEAD_KEY, {
            ...(map.get(HEAD_KEY) as HeadValue),
            streamLayout: 3,
          }),
      ],
      [
        "a bad segment schemaVersion",
        (map) =>
          map.set(seg(1), {
            ...(map.get(seg(1)) as SegmentValue),
            schemaVersion: 999,
          }),
      ],
      [
        "a seq gap",
        (map) => {
          const s1 = map.get(seg(1)) as SegmentValue;
          map.set(seg(1), { ...s1, events: s1.events.slice(1) });
        },
      ],
      [
        "a head lastSeq beyond the last stored event",
        (map) =>
          map.set(HEAD_KEY, {
            ...(map.get(HEAD_KEY) as HeadValue),
            lastSeq: 71,
          }),
      ],
      [
        "a value that is neither a head nor a legacy stream",
        (map) => map.set(HEAD_KEY, { schemaVersion: CAIRN_SCHEMA_VERSION }),
      ],
    ];
    for (const [label, corrupt] of cases) {
      test(label, async () => {
        const { storage, map } = createRecordingStorage();
        const store = new OpenCodeStorageSessionStore(storage);
        await appendRange(store, 1, 70);
        corrupt(map);
        await expect(store.loadEvents(SEG_SID)).rejects.toThrow(CORRUPT);
      });
    }
  });

  test("(i) clearSession leaves no stream key, including an orphan at segmentCount", async () => {
    const { storage, map } = createRecordingStorage();
    const store = new OpenCodeStorageSessionStore(storage);
    await appendRange(store, 1, 70);
    map.set(seg(2), {
      schemaVersion: CAIRN_SCHEMA_VERSION,
      sessionId: "seg-sess",
      events: [makeEvent(71)],
    });
    await store.clearSession(SEG_SID);
    expect([...map.keys()].filter((k) => k.startsWith("cairn:stream"))).toEqual(
      [],
    );
    expect(await store.exists(SEG_SID)).toBe(false);
  });

  test("(i2) a crash during clearSession never leaves a head without its segments", async () => {
    const { storage, map } = createRecordingStorage();
    const store = new OpenCodeStorageSessionStore(storage);
    await appendRange(store, 1, 140);
    expect((map.get(HEAD_KEY) as HeadValue).segmentCount).toBe(3);
    // The process dies while removing segment 1.
    const crashing: StorageLike = {
      ...storage,
      remove: async (key) => {
        if (key === seg(1)) {
          throw new Error("simulated crash");
        }
        await storage.remove(key);
      },
    };
    await expect(
      new OpenCodeStorageSessionStore(crashing).clearSession(SEG_SID),
    ).rejects.toThrow("simulated crash");
    const restarted = new OpenCodeStorageSessionStore(storage);
    expect(await restarted.exists(SEG_SID)).toBe(false);
    expect(await restarted.loadEvents(SEG_SID)).toEqual([]);
    await restarted.appendEvents(SEG_SID, 0, [makeEvent(1)]);
    expect(seqsOf(await restarted.loadEvents(SEG_SID))).toEqual([1]);
  });

  test("R6-01: clearSession removes the cursor and snapshot before the stream", async () => {
    const { storage, map } = createRecordingStorage();
    const store = new OpenCodeStorageSessionStore(storage);
    await appendRange(store, 1, 70);
    await store.saveCursor("seg-sess", {
      activeTaskStartIndex: 4,
      syncedMessageCount: 6,
      lastObservedMessageCount: 6,
      nextTurnSeq: 6,
    });
    map.set("cairn:snapshot:seg-sess", { stale: true });
    // The process dies while removing the stream head.
    const crashing: StorageLike = {
      ...storage,
      remove: async (key) => {
        if (key === HEAD_KEY) {
          throw new Error("simulated crash");
        }
        await storage.remove(key);
      },
    };
    await expect(
      new OpenCodeStorageSessionStore(crashing).clearSession(
        SEG_SID,
        "seg-sess",
      ),
    ).rejects.toThrow("simulated crash");
    expect(map.has("cairn:cursor:seg-sess")).toBe(false);
    expect(map.has("cairn:snapshot:seg-sess")).toBe(false);
  });

  test("the storedEvents test helper reads the layout and notices a lost segment", async () => {
    const { storage, map } = createRecordingStorage();
    const store = new OpenCodeStorageSessionStore(storage);
    await appendRange(store, 1, 70);
    expect(seqsOf(storedEvents<CanonicalEvent>(map, "seg-sess") ?? [])).toEqual(
      range(1, 70),
    );
    map.delete(seg(0));
    expect(() => storedEvents(map, "seg-sess")).toThrow(
      "cairn:stream-seg:seg-sess:0",
    );
  });

  test("(j) concurrent appends, loads and a clear on one session serialize", async () => {
    const { storage, map } = createRecordingStorage({ yieldEachCall: true });
    const store = new OpenCodeStorageSessionStore(storage);
    const work: Promise<unknown>[] = [];
    const loads: Promise<readonly CanonicalEvent[]>[] = [];
    for (let seq = 1; seq <= 80; seq += 1) {
      work.push(store.appendEvents(SEG_SID, seq - 1, [makeEvent(seq)]));
      if (seq % 10 === 0) {
        loads.push(store.loadEvents(SEG_SID));
      }
    }
    await Promise.all(work);
    for (const [i, load] of (await Promise.all(loads)).entries()) {
      expect(seqsOf(load)).toEqual(range(1, (i + 1) * 10));
    }
    const finalLoad = store.loadEvents(SEG_SID);
    const clear = store.clearSession(SEG_SID);
    const afterClear = store.loadEvents(SEG_SID);
    expect(seqsOf(await finalLoad)).toEqual(range(1, 80));
    await clear;
    expect(await afterClear).toEqual([]);
    expect([...map.keys()].filter((k) => k.startsWith("cairn:stream"))).toEqual(
      [],
    );
  });

  test("(j2) a legacy migration triggered from inside appendEvents does not deadlock", async () => {
    const { storage, map } = createRecordingStorage({ yieldEachCall: true });
    const store = new OpenCodeStorageSessionStore(storage);
    map.set(HEAD_KEY, {
      schemaVersion: CAIRN_SCHEMA_VERSION,
      sessionId: "seg-sess",
      events: range(1, 3).map((s) => makeEvent(s)),
    });
    const done = Promise.all([
      store.appendEvents(SEG_SID, 3, [makeEvent(4)]),
      store.loadEvents(SEG_SID),
    ]);
    const timeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("deadlock")), 2_000),
    );
    const [, loaded] = (await Promise.race([done, timeout])) as [
      unknown,
      readonly CanonicalEvent[],
    ];
    expect(seqsOf(loaded)).toEqual(range(1, 4));
  });
});

/** A deep copy of `value` without the Zone 4 anchor fields cairn 0.13 adds to state. */
function withoutZone4Anchors(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (key, v: unknown) =>
      key === "zone4AnchorFromSeq" || key === "unsentZone4EntrySeq"
        ? undefined
        : v instanceof Map
          ? [...v.entries()]
          : v instanceof Set
            ? [...v]
            : v,
    ),
  );
}

interface SegmentValue {
  readonly schemaVersion: number;
  readonly sessionId: string;
  readonly events: CanonicalEvent[];
}

interface HeadValue {
  readonly schemaVersion: number;
  readonly sessionId: string;
  readonly streamLayout: number;
  readonly lastSeq: number;
  readonly segmentCount: number;
}

/** The v0.10.0 storage fixture (frozen): one `events` array per stream, plus a snapshot. */
function legacyFixture(): Record<string, unknown> {
  return JSON.parse(
    readFileSync(
      join(
        import.meta.dir,
        "golden",
        "__fixtures__",
        "persisted-storage-v0.10.golden",
      ),
      "utf8",
    ),
  ) as Record<string, unknown>;
}

/** A v0.10-style stream value holding events `1..n`. */
function legacyValue(n: number) {
  return {
    schemaVersion: CAIRN_SCHEMA_VERSION,
    sessionId: "seg-sess",
    events: range(1, n).map((s) => makeEvent(s)),
  };
}

describe("legacy v0.10 stream migration (R4-07)", () => {
  test("a legacy value is migrated on loadEvents", async () => {
    const { storage, map } = createRecordingStorage();
    map.set(HEAD_KEY, legacyValue(70));
    const store = new OpenCodeStorageSessionStore(storage);
    expect(seqsOf(await store.loadEvents(SEG_SID))).toEqual(range(1, 70));
    expect(map.get(HEAD_KEY)).toEqual({
      schemaVersion: CAIRN_SCHEMA_VERSION,
      sessionId: "seg-sess",
      streamLayout: 2,
      lastSeq: 70,
      segmentCount: 2,
    });
    expect(seqsOf((map.get(seg(0)) as SegmentValue).events)).toEqual(
      range(1, 64),
    );
    expect(seqsOf((map.get(seg(1)) as SegmentValue).events)).toEqual(
      range(65, 70),
    );
  });

  test("migration packs segments by the same byte measure as appends: no segment over the cap", async () => {
    const { storage, map } = createRecordingStorage();
    // 32 events whose sizes sum to 10 bytes under 128 KiB: their segment's JSON (wrapper,
    // commas) is over it, so the last event must start segment 1.
    const eventBytes = (e: CanonicalEvent) =>
      new TextEncoder().encode(JSON.stringify(e)).length;
    const events = range(1, 31).map((s) => makeEvent(s, 4_000));
    const used = events.reduce((a, e) => a + eventBytes(e), 0);
    const last = makeEvent(32, 0);
    events.push(makeEvent(32, 128 * 1024 - 10 - used - eventBytes(last)));
    expect(events.reduce((a, e) => a + eventBytes(e), 0)).toBe(128 * 1024 - 10);
    map.set(HEAD_KEY, { ...legacyValue(0), events });
    const store = new OpenCodeStorageSessionStore(storage);
    await store.loadEvents(SEG_SID);
    for (let n = 0; n < (map.get(HEAD_KEY) as HeadValue).segmentCount; n += 1) {
      const bytes = new TextEncoder().encode(
        JSON.stringify(map.get(seg(n))),
      ).length;
      expect(bytes).toBeLessThanOrEqual(128 * 1024);
    }
    expect((map.get(HEAD_KEY) as HeadValue).segmentCount).toBe(2);
  });

  test("a legacy value is migrated on appendEvents, then appended to", async () => {
    const { storage, map } = createRecordingStorage();
    map.set(HEAD_KEY, legacyValue(3));
    const store = new OpenCodeStorageSessionStore(storage);
    await store.appendEvents(SEG_SID, 3, [makeEvent(4)]);
    expect((map.get(HEAD_KEY) as HeadValue).lastSeq).toBe(4);
    expect("events" in (map.get(HEAD_KEY) as object)).toBe(false);
    expect(seqsOf(await store.loadEvents(SEG_SID))).toEqual(range(1, 4));
  });

  test("exists reports a legacy value without migrating it", async () => {
    const { ops, storage, map } = createRecordingStorage();
    map.set(HEAD_KEY, legacyValue(3));
    const store = new OpenCodeStorageSessionStore(storage);
    expect(await store.exists(SEG_SID)).toBe(true);
    expect(setsOf(ops)).toEqual([]);
    expect(map.get(HEAD_KEY)).toEqual(legacyValue(3));
  });

  test("a crash before the head write keeps the legacy value, and the migration is redone", async () => {
    const { storage, map } = createRecordingStorage();
    map.set(HEAD_KEY, legacyValue(70));
    let failHeadWrite = true;
    const crashing: StorageLike = {
      ...storage,
      set: async (key, value) => {
        if (key === HEAD_KEY && failHeadWrite) {
          failHeadWrite = false;
          throw new Error("simulated crash");
        }
        await storage.set(key, value);
      },
    };
    await expect(
      new OpenCodeStorageSessionStore(crashing).loadEvents(SEG_SID),
    ).rejects.toThrow("simulated crash");
    expect(map.get(HEAD_KEY)).toEqual(legacyValue(70));
    const store = new OpenCodeStorageSessionStore(crashing);
    expect(seqsOf(await store.loadEvents(SEG_SID))).toEqual(range(1, 70));
    expect((map.get(HEAD_KEY) as HeadValue).segmentCount).toBe(2);
  });

  test("two concurrent first touches migrate once", async () => {
    const { ops, storage, map } = createRecordingStorage({
      yieldEachCall: true,
    });
    map.set(HEAD_KEY, legacyValue(10));
    const store = new OpenCodeStorageSessionStore(storage);
    const [a, b] = await Promise.all([
      store.loadEvents(SEG_SID),
      store
        .appendEvents(SEG_SID, 10, [makeEvent(11)])
        .then(() => store.loadEvents(SEG_SID)),
    ]);
    expect(seqsOf(a)).toEqual(range(1, 10));
    expect(seqsOf(b)).toEqual(range(1, 11));
    // One migration (segment 0, head), then one append (segment 0, head).
    expect(setsOf(ops)).toEqual([seg(0), HEAD_KEY, seg(0), HEAD_KEY]);
  });

  test("a migrated session resumes to the same state (snapshot plus tail, and full replay)", async () => {
    const sid = "oc-gold-store";
    const stateOf = async (entries: Record<string, unknown>) => {
      const { storage, map } = createMemoryStorage();
      for (const [key, value] of Object.entries(entries)) {
        map.set(key, structuredClone(value));
      }
      const manager = new CairnSessionManager({
        store: new OpenCodeStorageSessionStore(storage),
        summarizer: new OpenCodeSummarizer(),
        pluginOptions: {},
      });
      const session = await manager.getOrOpen(sid);
      const state = session.state;
      manager.dispose();
      return { state, map };
    };
    const legacy = legacyFixture();
    expect(
      Array.isArray((legacy[`cairn:stream:${sid}`] as SegmentValue).events),
    ).toBe(true);
    expect(legacy[`cairn:snapshot:${sid}`]).toBeDefined();
    const fromLegacy = await stateOf(legacy);
    const migrated = Object.fromEntries(fromLegacy.map);
    expect("events" in (migrated[`cairn:stream:${sid}`] as object)).toBe(false);
    const withSnapshot = await stateOf(migrated);
    const { [`cairn:snapshot:${sid}`]: _snapshot, ...noSnapshot } = migrated;
    const fullReplay = await stateOf(noSnapshot);
    expect(withSnapshot.state).toEqual(fromLegacy.state);
    // A full replay computes cairn 0.13's Zone 4 anchor fields (`zone4AnchorFromSeq`,
    // `unsentZone4EntrySeq`), which a snapshot written by an older cairn cannot carry (the
    // fixture's snapshot predates them); the owner accepted that difference (review 2
    // sweep, answer B). Every other field must still match.
    expect(withoutZone4Anchors(fullReplay.state)).toEqual(
      withoutZone4Anchors(fromLegacy.state),
    );
  });

  test("the head has no events array, so a v0.10-style reader rejects it (downgrade fails open)", async () => {
    const { storage, map } = createRecordingStorage();
    map.set(HEAD_KEY, legacyValue(3));
    await new OpenCodeStorageSessionStore(storage).loadEvents(SEG_SID);
    const head = map.get(HEAD_KEY) as {
      schemaVersion?: unknown;
      events?: unknown;
    };
    // opencode-cairn 0.3.0–0.10.0 `loadEvents` accepts a value only when this holds.
    const v010Accepts =
      head.schemaVersion === CAIRN_SCHEMA_VERSION && Array.isArray(head.events);
    expect(v010Accepts).toBe(false);
  });
});

describe("automatic snapshots are off (R4-07, owner question 6a)", () => {
  test("a 60-event session writes no snapshot key", async () => {
    const host = createFakeHost();
    const plugin = createCairnPlugin();
    const cleanup = await plugin.setup(host.ctx);
    const sid = "no-snap";
    await host.runCommand(sid, "plan Many events.");
    const messages: SessionRequestMessage[] = [userMsg("Start.")];
    for (let step = 1; step <= 30; step += 1) {
      messages.push(
        assistantToolCallMsg(`c${step}`, "read", { path: `f${step}` }),
        toolResultMsg(`c${step}`, "read", `output ${step}`),
      );
      await host.runContext(host.makeContextEvent(sid, messages.slice()));
    }
    if (typeof cleanup === "function") {
      await cleanup();
    }
    expect((storedEvents(host.storage, sid) ?? []).length).toBeGreaterThan(60);
    expect(
      [...host.storage.keys()].filter((k) => k.startsWith("cairn:snapshot:")),
    ).toEqual([]);
  });

  test("a session carrying a v0.10 snapshot still resumes from it", async () => {
    const sid = "oc-gold-store";
    const { storage, map } = createMemoryStorage();
    for (const [key, value] of Object.entries(legacyFixture())) {
      map.set(key, structuredClone(value));
    }
    const snapshotSeq = (map.get(`cairn:snapshot:${sid}`) as { seq: number })
      .seq;
    const store = new OpenCodeStorageSessionStore(storage);
    const loads: (number | undefined)[] = [];
    const loadEvents = store.loadEvents.bind(store);
    store.loadEvents = async (sessionId, options) => {
      loads.push(options?.afterSeq);
      return loadEvents(sessionId, options);
    };
    const manager = new CairnSessionManager({
      store,
      summarizer: new OpenCodeSummarizer(),
      pluginOptions: {},
    });
    await manager.getOrOpen(sid);
    manager.dispose();
    expect(loads).toEqual([snapshotSeq - 1]);
    expect(map.has(`cairn:snapshot:${sid}`)).toBe(true);
  });
});
