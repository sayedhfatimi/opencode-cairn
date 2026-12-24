import { describe, expect, type Mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { OpenCodeStorageSessionStore } from "../../src/index.js";
import {
  createMemoryStorage,
  dump,
  expectGolden,
  userMsg,
} from "../helpers.js";
import {
  buildRichSession,
  runContextDump,
  setupGoldenHost,
  useDeterministicRuntime,
} from "./scenario.js";

useDeterministicRuntime();

/** `cairn:cursor:*` records as written by earlier releases (only the fields each one knew). */
const STORED_CURSORS: Record<string, unknown> = {
  "v0.2 (no turn sequence, no nudge anchor)": {
    activeTaskStartIndex: 4,
    syncedMessageCount: 6,
    lastObservedMessageCount: 6,
    pendingBoundaryAdvance: true,
    acknowledgeNextColdCache: false,
    lastModelId: "anthropic/claude-sonnet-4-5",
  },
  "v0.5 (turn sequence and floor, no nudge anchor)": {
    activeTaskStartIndex: 2,
    syncedMessageCount: 5,
    lastObservedMessageCount: 5,
    nextTurnSeq: 7,
    turnSeqFloor: 3,
    pendingBoundaryAdvance: false,
    acknowledgeNextColdCache: true,
    lastModelId: "openai/gpt-5",
  },
  "v0.6 (complete nudge anchor)": {
    activeTaskStartIndex: 1,
    syncedMessageCount: 3,
    lastObservedMessageCount: 3,
    nextTurnSeq: 3,
    turnSeqFloor: 0,
    pendingBoundaryAdvance: false,
    acknowledgeNextColdCache: false,
    lastModelId: "google/gemini-2.5-flash",
    nudgedTaskId: "task-abc",
    nudgedMsgIndex: 2,
    nudgedMessage: "Context window management (autonomous mode): nudge.",
  },
  "partial nudge anchor (dropped)": {
    activeTaskStartIndex: 0,
    syncedMessageCount: 1,
    lastObservedMessageCount: 1,
    nudgedTaskId: "task-abc",
    nudgedMsgIndex: 0,
    nudgedMessage: "   ",
  },
  "junk values": {
    activeTaskStartIndex: -1,
    syncedMessageCount: 2.5,
    lastObservedMessageCount: "3",
    nextTurnSeq: null,
    turnSeqFloor: -2,
    pendingBoundaryAdvance: "yes",
    acknowledgeNextColdCache: 1,
    lastModelId: 42,
    nudgedTaskId: "task-abc",
    nudgedMsgIndex: 1.5,
    nudgedMessage: "nudge",
    extraField: "ignored",
  },
  "unknown keys only": { foo: 1 },
  "array record": [1, 2, 3],
  "string record": "cursor",
  "null record": null,
};

describe("golden: persisted OpenCode storage", () => {
  test("stored cursors from earlier releases load unchanged (key order and presence pinned)", async () => {
    const { storage } = createMemoryStorage();
    const store = new OpenCodeStorageSessionStore(storage);
    const output: Record<string, unknown> = {};
    for (const [label, record] of Object.entries(STORED_CURSORS)) {
      await storage.set(`cairn:cursor:${label}`, record);
      output[label] = await store.loadCursor(label);
    }
    output["missing record"] = await store.loadCursor("missing");
    expectGolden("persisted-cursors.golden", dump(output));
  });

  test("storage written by a rich session (event streams, snapshots, cursors)", async () => {
    const harness = await setupGoldenHost();
    const { allMessages } = await buildRichSession(harness, "oc-gold-store");
    await runContextDump(harness, "oc-gold-store", allMessages);
    await harness.host.runCommand("oc-gold-store", "close Task 3 done");
    const entries = [...harness.host.storage.entries()].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    await harness.cleanup();
    expectGolden("persisted-storage.golden", dump(Object.fromEntries(entries)));
  });

  /**
   * `persisted-storage.golden` is the storage this release writes;
   * `persisted-storage-v0.11.golden` and `persisted-storage-v0.10.golden` are frozen byte
   * copies of what v0.11.0 and v0.10.0 wrote (v0.10: one `events` array per stream), never
   * regenerated. Their cursors carry no `converterVersion`, so both are adopted by the
   * running converter (R4-03) and reload to the same state; this release's reloads as is.
   */
  for (const [fixture, golden] of [
    ["persisted-storage.golden", "persisted-reload.golden"],
    ["persisted-storage-v0.11.golden", "persisted-reload-adopted.golden"],
    ["persisted-storage-v0.10.golden", "persisted-reload-adopted.golden"],
  ] as const) {
    test(`storage from ${fixture} reloads: inspect, inherit and project`, async () => {
      const storage = await expectReloadGolden(fixture, golden);
      for (const [key, value] of storage) {
        if (key.startsWith("cairn:stream:")) {
          expect(Array.isArray((value as { events?: unknown }).events)).toBe(
            false,
          );
        }
      }
    });
  }

  test("legacy v0.10 stream migrated: storage keys before and after the first load", async () => {
    const stored = readFixture("persisted-storage-v0.10.golden");
    const harness = await setupGoldenHost();
    for (const [key, value] of Object.entries(stored)) {
      harness.host.storage.set(key, value);
    }
    const sortedKeys = () => [...harness.host.storage.keys()].sort();
    const before = sortedKeys();
    await harness.host.runCommand("oc-gold-store", "inspect");
    const after = sortedKeys();
    const head = harness.host.storage.get("cairn:stream:oc-gold-store");
    await harness.cleanup();
    expectGolden(
      "persisted-migration.golden",
      dump({ "keys before": before, "keys after": after, head }),
    );
  });
});

/** A golden fixture parsed as a storage map (`key -> value`). */
function readFixture(fixture: string): Record<string, unknown> {
  const raw = readFileSync(
    join(import.meta.dir, "__fixtures__", fixture),
    "utf8",
  );
  expect(raw.includes("<undefined>")).toBe(false);
  return JSON.parse(raw) as Record<string, unknown>;
}

/**
 * Loads `fixture` into a fresh host, then pins inspect, child and parent projections in
 * `golden`. Returns the host storage as it stands afterwards.
 */
async function expectReloadGolden(
  fixture: string,
  golden: string,
): Promise<Map<string, unknown>> {
  (Math.random as Mock<() => number>).mockReturnValue(0.25);
  const stored = readFixture(fixture);
  const harness = await setupGoldenHost({
    parents: new Map([["oc-gold-store-child", "oc-gold-store"]]),
  });
  for (const [key, value] of Object.entries(stored)) {
    harness.host.storage.set(key, value);
  }
  const sid = "oc-gold-store";
  harness.log.push({
    step: "/cairn inspect",
    output: await harness.host.runCommand(sid, "inspect"),
  });
  harness.log.push({
    step: "child context",
    output: await runContextDump(harness, "oc-gold-store-child", [
      userMsg("Child after reload."),
    ]),
  });
  harness.log.push({
    step: "context",
    output: await runContextDump(harness, sid, [
      userMsg("Task 4 after reload."),
    ]),
  });
  harness.log.push({
    step: "cursor",
    output: harness.host.storage.get(`cairn:cursor:${sid}`),
  });
  await harness.cleanup();
  expectGolden(golden, dump(harness.log));
  return harness.host.storage;
}
