import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  SessionCompaction,
  SessionRequestMessage,
} from "@opencode/plugin/promise/session";
import { ManualClock } from "@sayedhfatimi/cairn/adapters/memory";
import { ContextSession } from "@sayedhfatimi/cairn/core";
import { syncHostHistory } from "../src/history-sync.js";
import { createCairnPlugin } from "../src/plugin.js";
import { projectOpenCodeContext } from "../src/projector.js";
import { OpenCodeSummarizer } from "../src/provider-bridge.js";
import { CairnSessionManager } from "../src/session-manager.js";
import { OpenCodeStorageSessionStore } from "../src/storage-store.js";
import {
  OPENCODE_CONVERTER_VERSION,
  type OpenCodeSessionCursor,
} from "../src/types.js";
import {
  TASK1_MESSAGES,
  TASK2_MESSAGES,
  TASK3_PROMPT,
} from "./golden/scenario.js";
import {
  assistantMsg,
  assistantToolCallMsg,
  createFakeHost,
  createMemoryStorage,
  makeEvent,
  storedEvents,
  toolResultMsg,
  userMsg,
} from "./helpers.js";

// Phase 2 of the cairn review sweep: every recording path reconciles OpenCode's list with
// the recorded turns (the log is the truth, the cursor a hint). Decision:
// dev-vault projects/cairn/decisions/plugin-history-sync.md.

type FakeHost = ReturnType<typeof createFakeHost>;

interface StoredEvent {
  readonly type: string;
  readonly taskId?: string;
  readonly turnIds?: readonly string[];
  readonly turnGroup?: {
    readonly turnId: string;
    readonly kind: string;
    readonly content?: readonly { readonly text: string }[];
    readonly assistantPreamble?: readonly { readonly text: string }[];
  };
}

function eventsOf(host: FakeHost, sid: string): StoredEvent[] {
  return storedEvents<StoredEvent>(host.storage, sid) ?? [];
}

/** Text of every TurnRecorded event (text blocks or a tool exchange's preamble). */
function recordedTexts(host: FakeHost, sid: string): string[] {
  return eventsOf(host, sid)
    .filter((e) => e.type === "TurnRecorded")
    .map((e) =>
      [
        ...(e.turnGroup?.content ?? []),
        ...(e.turnGroup?.assistantPreamble ?? []),
      ]
        .map((b) => b.text)
        .join("\n"),
    );
}

function countOf(texts: readonly string[], text: string): number {
  return texts.filter((t) => t === text).length;
}

function withdrawnIds(host: FakeHost, sid: string): string[] {
  return eventsOf(host, sid)
    .filter((e) => e.type === "TurnsWithdrawn")
    .flatMap((e) => [...(e.turnIds ?? [])]);
}

function cursorOf(host: FakeHost, sid: string): OpenCodeSessionCursor {
  return host.storage.get(`cairn:cursor:${sid}`) as OpenCodeSessionCursor;
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) {
    await dispose();
  }
});

async function setup(params?: {
  readonly sessionContext?: () => Promise<readonly unknown[]>;
  readonly controllerMode?: "human" | "reversible" | "autonomous";
}) {
  const host = createFakeHost(
    params?.sessionContext !== undefined
      ? { sessionContext: params.sessionContext }
      : {},
  );
  const plugin = createCairnPlugin({
    clock: new ManualClock(1_000),
    ...(params?.controllerMode !== undefined
      ? { optionsOverride: { controllerMode: params.controllerMode } }
      : {}),
  });
  const dispose = await plugin.setup(host.ctx);
  disposers.push(async () => {
    await dispose?.();
  });
  const context = async (sid: string, messages: SessionRequestMessage[]) => {
    const event = host.makeContextEvent(sid, messages.slice());
    await host.runContext(event);
    return JSON.stringify(event.messages);
  };
  const close = async (sid: string, stub: string): Promise<string> => {
    const out = await host.runCommand(sid, `close ${stub}`);
    const ref = out.match(/ref: (cairn:\/\/[^,)\s]+)/)?.[1];
    if (ref === undefined) throw new Error(`close failed: ${out}`);
    return ref;
  };
  const restore = (sid: string, ref: string) =>
    host.runTool(sid, "cairn_restore", { archiveRef: ref });
  const compact = (sid: string, messages: SessionRequestMessage[]) =>
    host.runCompaction(
      host.makeContextEvent(
        sid,
        messages.slice(),
      ) as unknown as SessionCompaction,
    );
  return { host, context, close, restore, compact };
}

/** Makes the fake host's storage throw EIO on cursor writes while `failing.on` is set. */
function failCursorWrites(host: FakeHost): { on: boolean } {
  const failing = { on: false };
  const storage = (
    host.ctx as unknown as {
      storage: { set: (k: string, v: unknown) => Promise<void> };
    }
  ).storage;
  const set = storage.set;
  storage.set = async (key: string, value: unknown) => {
    if (failing.on && key.startsWith("cairn:cursor:")) {
      throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    }
    await set(key, value);
  };
  return failing;
}

function quietWarnings(): void {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  disposers.push(async () => {
    warn.mockRestore();
  });
}

describe("revert (R4-01, R4-02)", () => {
  test("a revert in the active task after a close: closed task stays pruned, reverted turns are withdrawn and left out of the next archive", async () => {
    const { host, context, close, restore } = await setup();
    const sid = "revert-after-close";
    await host.runCommand(sid, "plan Keep history straight.");
    const task1 = [userMsg("Q1"), assistantMsg("A1")];
    await context(sid, task1);
    const ref1 = await close(sid, "task 1 done");
    await context(sid, [...task1, userMsg("Q2"), assistantMsg("A2")]);
    await context(sid, [
      ...task1,
      userMsg("Q2"),
      assistantMsg("A2"),
      userMsg("Q3"),
    ]);

    // The user reverts to before Q2 and asks something else.
    const sent = await context(sid, [...task1, userMsg("Q2-RETYPED")]);
    expect(sent).not.toContain('"A1"');
    expect(sent).toContain("Q2-RETYPED");
    expect(withdrawnIds(host, sid)).toHaveLength(3);

    await context(sid, [
      ...task1,
      userMsg("Q2-RETYPED"),
      assistantMsg("A2-NEW"),
      userMsg("Q4"),
    ]);
    const ref2 = await close(sid, "task 2 done");
    const archive2 = await restore(sid, ref2);
    expect(archive2).toContain("Q2-RETYPED");
    expect(archive2).toContain("A2-NEW");
    expect(archive2).toContain("Q4");
    expect(archive2).not.toContain("Q3");
    expect(archive2).not.toContain('"A2"');
    expect(occurrences(archive2, "Q1")).toBe(0);
    // Nothing recorded twice.
    const texts = recordedTexts(host, sid);
    for (const text of ["Q1", "A1", "Q2-RETYPED", "A2-NEW", "Q4"]) {
      expect(countOf(texts, text)).toBe(1);
    }
    expect(await restore(sid, ref1)).toContain("A1");
  });

  test("a revert across a close moves the boundary back to the divergence; the closed task keeps its stub and archive", async () => {
    const { host, context, close, restore } = await setup();
    const sid = "revert-across-close";
    await host.runCommand(sid, "plan Keep history straight.");
    const task1 = [
      userMsg("Q1"),
      assistantMsg("A1"),
      userMsg("Q1B"),
      assistantMsg("A1B"),
    ];
    await context(sid, task1);
    const ref1 = await close(sid, "task 1 done");
    await context(sid, [...task1, userMsg("Q2"), assistantMsg("A2")]);

    // Revert to before Q1B (inside the closed task) and type something new.
    const reverted = [userMsg("Q1"), assistantMsg("A1"), userMsg("Q1C")];
    const sent = await context(sid, reverted);
    expect(sent).toContain("Q1C");
    expect(sent).not.toContain('"A1"');
    expect(cursorOf(host, sid).activeTaskStartIndex).toBe(2);
    // The active task's turns (Q2, A2) are withdrawn; the closed task's are not.
    expect(withdrawnIds(host, sid)).toHaveLength(2);

    // Settles: the next hook records only what is new.
    const sent2 = await context(sid, [
      ...reverted,
      assistantMsg("A1C"),
      userMsg("Q5"),
    ]);
    expect(sent2).toContain("Q1C");
    expect(withdrawnIds(host, sid)).toHaveLength(2);
    const texts = recordedTexts(host, sid);
    for (const text of ["Q1", "A1", "Q1B", "A1B", "Q1C", "A1C", "Q5"]) {
      expect(countOf(texts, text)).toBe(1);
    }
    const archive1 = await restore(sid, ref1);
    expect(archive1).toContain("A1B");
    const inspect = await host.runCommand(sid, "inspect");
    expect(inspect).toContain("Task Stubs: 1");
  });

  test("a same-length revert-and-retype withdraws the old prompt and records the new one", async () => {
    const { host, context, close, restore } = await setup();
    const sid = "same-length-retype";
    await host.runCommand(sid, "plan Keep history straight.");
    const base = [userMsg("Q1"), assistantMsg("A1")];
    await context(sid, [...base, userMsg("Q2-OLD")]);
    const sent = await context(sid, [...base, userMsg("Q2-NEW")]);
    expect(sent).toContain("Q2-NEW");
    expect(withdrawnIds(host, sid)).toHaveLength(1);
    const ref = await close(sid, "done");
    const archive = await restore(sid, ref);
    expect(archive).toContain("Q2-NEW");
    expect(archive).not.toContain("Q2-OLD");
  });

  test("a cleared revert (the list shrinks, then returns) records nothing twice and withdraws nothing", async () => {
    const { host, context } = await setup();
    const sid = "cleared-revert";
    await host.runCommand(sid, "plan Keep history straight.");
    const full = [
      userMsg("Q1"),
      assistantMsg("A1"),
      userMsg("Q2"),
      assistantMsg("A2"),
    ];
    await context(sid, full);
    await context(sid, full.slice(0, 2));
    await context(sid, [...full, userMsg("Q3")]);
    const texts = recordedTexts(host, sid);
    for (const text of ["Q1", "A1", "Q2", "A2", "Q3"]) {
      expect(countOf(texts, text)).toBe(1);
    }
    expect(withdrawnIds(host, sid)).toHaveLength(0);
  });
});

describe("compaction (R4-03)", () => {
  test("compaction requested but not applied: the flag clears, the floor stays, nothing is recorded twice", async () => {
    const { host, context, compact } = await setup();
    const sid = "compaction-not-applied";
    await host.runCommand(sid, "plan Survive compaction.");
    const before = [userMsg("Q1"), assistantMsg("A1"), userMsg("Q2")];
    await context(sid, before);
    await compact(sid, [...before, assistantMsg("A2")]);
    const pending = cursorOf(host, sid);
    expect(pending.compactionPending).toBe(true);
    expect(pending.turnSeqFloor ?? 0).toBe(0);

    await context(sid, [...before, assistantMsg("A2"), userMsg("Q3")]);
    const after = cursorOf(host, sid);
    expect(after.compactionPending).toBeUndefined();
    expect(after.turnSeqFloor).toBe(0);
    const texts = recordedTexts(host, sid);
    for (const text of ["Q1", "A1", "Q2", "A2", "Q3"]) {
      expect(countOf(texts, text)).toBe(1);
    }
  });

  test("compaction applied: the next hook starts a new era (floor raised there), the old turns stay recorded once", async () => {
    const { host, context, close, restore, compact } = await setup();
    const sid = "compaction-applied";
    await host.runCommand(sid, "plan Survive compaction.");
    const before = [userMsg("Q1"), assistantMsg("A1"), userMsg("Q2")];
    await context(sid, before);
    await compact(sid, [...before, assistantMsg("A2")]);
    // The hook leaves the floor and indices for the resolution.
    expect(cursorOf(host, sid).activeTaskStartIndex).toBe(0);
    expect(cursorOf(host, sid).syncedMessageCount).toBe(3);

    const compacted = [userMsg("<conversation-checkpoint>S"), userMsg("Q3")];
    await context(sid, compacted);
    const cursor = cursorOf(host, sid);
    expect(cursor.compactionPending).toBeUndefined();
    expect(cursor.turnSeqFloor).toBe(4);
    expect(cursor.activeTaskStartIndex).toBe(0);
    await context(sid, [...compacted, assistantMsg("A3")]);

    const texts = recordedTexts(host, sid);
    for (const text of [
      "Q1",
      "A1",
      "Q2",
      "A2",
      "<conversation-checkpoint>S",
      "Q3",
      "A3",
    ]) {
      expect(countOf(texts, text)).toBe(1);
    }
    expect(withdrawnIds(host, sid)).toHaveLength(0);
    const archive = await restore(sid, await close(sid, "done"));
    expect(occurrences(archive, "A2")).toBe(1);
  });

  test("compaction requested right after a human close but not applied: the closed task's unseen reply stays out of the next task", async () => {
    const { host, context, compact } = await setup();
    const sid = "compaction-after-close-not-applied";
    await host.runCommand(sid, "plan Survive compaction.");
    await context(sid, [userMsg("Q1")]);
    await host.runCommand(sid, "close task 1 done");
    const list = [userMsg("Q1"), assistantMsg("A1-UNSEEN"), userMsg("Q2")];
    await compact(sid, list);
    const sent = await context(sid, [
      ...list,
      assistantMsg("A2"),
      userMsg("Q3"),
    ]);
    expect(sent).not.toContain("A1-UNSEEN");
    const texts = recordedTexts(host, sid);
    expect(countOf(texts, "A1-UNSEEN")).toBe(0);
    for (const text of ["Q1", "Q2", "A2", "Q3"]) {
      expect(countOf(texts, text)).toBe(1);
    }
  });

  test("compaction applied while the cursor's boundary lies past the compacted list: still a new era", async () => {
    const { storage } = createMemoryStorage();
    const manager = new CairnSessionManager({
      store: new OpenCodeStorageSessionStore(storage),
      summarizer: new OpenCodeSummarizer(),
      pluginOptions: {},
    });
    const sid = "compaction-boundary-past-end";
    const session = await manager.getOrOpen(sid, "anthropic/claude-sonnet-5-5");
    await session.updatePlan("Survive compaction.", "Plan");
    const first = await projectOpenCodeContext({
      session,
      event: makeEvent(sid, [
        userMsg("Q1"),
        assistantMsg("A1"),
        userMsg("Q2"),
        assistantMsg("A2"),
        userMsg("Q3"),
      ]),
      cursor: await manager.loadCursor(sid),
      options: {},
      nowMs: 1_000,
    });
    const next = await projectOpenCodeContext({
      session,
      event: makeEvent(sid, [
        userMsg("<conversation-checkpoint>S"),
        userMsg("Q4"),
      ]),
      cursor: {
        ...first.cursor,
        activeTaskStartIndex: 4,
        compactionPending: true,
      },
      options: {},
      nowMs: 2_000,
    });
    expect(next.cursor.turnSeqFloor).toBe(5);
    expect(next.cursor.activeTaskStartIndex).toBe(0);
    const texts = [...session.state.turns.values()].map((t) =>
      t.turnGroup.kind === "tool_exchange"
        ? ""
        : t.turnGroup.content.map((b) => b.text).join("\n"),
    );
    expect(texts.slice(5)).toEqual(["<conversation-checkpoint>S", "Q4"]);
  });

  test("a user message that survives after the checkpoint (OpenCode's order) is archived once, with no churn after", async () => {
    const { host, context, close, restore, compact } = await setup();
    const sid = "compaction-survivor-after";
    await host.runCommand(sid, "plan Survive compaction.");
    await context(sid, [userMsg("Q1"), assistantMsg("A1")]);
    await compact(sid, [userMsg("Q1"), assistantMsg("A1"), userMsg("Q2")]);
    const compacted = [userMsg("<conversation-checkpoint>S"), userMsg("Q2")];
    await context(sid, compacted);
    await context(sid, [...compacted, assistantMsg("A2")]);
    await context(sid, [...compacted, assistantMsg("A2"), userMsg("Q3")]);
    // The old copy of Q2 is withdrawn once, when the new era records it in order.
    expect(withdrawnIds(host, sid)).toHaveLength(1);
    const archive = await restore(sid, await close(sid, "done"));
    expect(occurrences(archive, "Q2")).toBe(1);
    for (const text of ["<conversation-checkpoint>S", "A2", "Q3"]) {
      expect(occurrences(archive, text)).toBe(1);
    }
  });

  test("a user message that survives at the start of the compacted list is archived once (its old copy withdrawn)", async () => {
    const { host, context, close, restore, compact } = await setup();
    const sid = "compaction-survivor";
    await host.runCommand(sid, "plan Survive compaction.");
    await context(sid, [userMsg("Q1"), assistantMsg("A1")]);
    // The pre-compaction sync records Q2, which OpenCode then keeps.
    await compact(sid, [userMsg("Q1"), assistantMsg("A1"), userMsg("Q2")]);
    const compacted = [userMsg("Q2"), userMsg("<conversation-checkpoint>S")];
    await context(sid, compacted);
    await context(sid, [...compacted, assistantMsg("A2")]);
    expect(withdrawnIds(host, sid)).toHaveLength(1);
    const archive = await restore(sid, await close(sid, "done"));
    for (const text of ["Q1", "A1", "Q2", "<conversation-checkpoint>S", "A2"]) {
      expect(occurrences(archive, text)).toBe(1);
    }
  });

  test("a survivor at the start keeps one index space: later hooks anchor and record without reverting", async () => {
    const { host, context, close, restore, compact } = await setup();
    const sid = "compaction-survivor-index-space";
    await host.runCommand(sid, "plan Survive compaction.");
    const before = [
      userMsg("Q0"),
      assistantMsg("A0"),
      userMsg("Q1"),
      assistantMsg("A1"),
    ];
    await context(sid, before);
    // The pre-compaction sync records Q2 at index 4; OpenCode keeps it first.
    await compact(sid, [...before, userMsg("Q2")]);
    const compacted = [userMsg("Q2"), userMsg("<conversation-checkpoint>S")];
    await context(sid, compacted);
    const withTool = [
      ...compacted,
      assistantToolCallMsg("c1", "read", { path: "a" }),
      toolResultMsg("c1", "read", "F"),
    ];
    await context(sid, withTool);
    await context(sid, [...withTool, assistantMsg("A2"), userMsg("Q3")]);
    expect(withdrawnIds(host, sid)).toHaveLength(1);
    const archive = await restore(sid, await close(sid, "done"));
    for (const text of ["Q2", "<conversation-checkpoint>S", "A2", "Q3"]) {
      expect(occurrences(archive, text)).toBe(1);
    }
  });
});

describe("lost cursor write (RX-03)", () => {
  test("on the context hook: the next hook records nothing twice", async () => {
    quietWarnings();
    const { host, context } = await setup();
    const sid = "lost-write-hook";
    await host.runCommand(sid, "plan Keep history straight.");
    const failing = failCursorWrites(host);
    await context(sid, [userMsg("Q1")]);
    failing.on = true;
    await context(sid, [userMsg("Q1"), assistantMsg("A1"), userMsg("Q2")]);
    failing.on = false;
    await context(sid, [
      userMsg("Q1"),
      assistantMsg("A1"),
      userMsg("Q2"),
      assistantMsg("A2"),
    ]);
    const texts = recordedTexts(host, sid);
    for (const text of ["Q1", "A1", "Q2", "A2"]) {
      expect(countOf(texts, text)).toBe(1);
    }
  });

  test("on a close: the closed task's messages stay out of the next task", async () => {
    quietWarnings();
    const { host, context, close, restore } = await setup();
    const sid = "lost-write-close";
    await host.runCommand(sid, "plan Keep history straight.");
    const task1 = [userMsg("Q1"), assistantMsg("A1")];
    await context(sid, task1);
    const failing = failCursorWrites(host);
    failing.on = true;
    const out = await host.runCommand(sid, "close task 1 done");
    failing.on = false;
    expect(out).toContain("EIO");
    expect(await host.runCommand(sid, "inspect")).toContain("Task Stubs: 1");

    const sent = await context(sid, [...task1, userMsg("Q2")]);
    expect(sent).toContain("Q2");
    expect(sent).not.toContain('"A1"');
    const ref2 = await close(sid, "task 2 done");
    const archive2 = await restore(sid, ref2);
    expect(archive2).toContain("Q2");
    expect(archive2).not.toContain("A1");
    const texts = recordedTexts(host, sid);
    for (const text of ["Q1", "A1", "Q2"]) {
      expect(countOf(texts, text)).toBe(1);
    }
  });

  test("on the pre-compaction sync: the reply is recorded once, applied or not", async () => {
    quietWarnings();
    for (const applied of [false, true]) {
      const { host, context, compact } = await setup();
      const sid = `lost-write-compaction-${applied}`;
      await host.runCommand(sid, "plan Survive compaction.");
      const before = [userMsg("Q1"), assistantMsg("A1"), userMsg("Q2")];
      await context(sid, before);
      const failing = failCursorWrites(host);
      failing.on = true;
      await compact(sid, [...before, assistantMsg("A2")]);
      failing.on = false;
      // The flag was lost too: an unclear list is treated as a compaction.
      await context(
        sid,
        applied
          ? [userMsg("<conversation-checkpoint>S"), userMsg("Q3")]
          : [...before, assistantMsg("A2"), userMsg("Q3")],
      );
      const texts = recordedTexts(host, sid);
      for (const text of ["Q1", "A1", "Q2", "A2", "Q3"]) {
        expect(countOf(texts, text)).toBe(1);
      }
      expect(cursorOf(host, sid).turnSeqFloor ?? 0).toBe(applied ? 4 : 0);
    }
  });
});

describe("a lost cursor write after an era change (R4-02)", () => {
  const CHECKPOINT = "<conversation-checkpoint>S";

  /** Q1 A1 Q2 A2 recorded, a compaction, then the hook that resolves it loses its write. */
  async function compactedWithLostWrite(sid: string) {
    quietWarnings();
    const harness = await setup();
    const { host, context, compact } = harness;
    await host.runCommand(sid, "plan Survive compaction.");
    const before = [
      userMsg("Q1"),
      assistantMsg("A1"),
      userMsg("Q2"),
      assistantMsg("A2"),
    ];
    await context(sid, before);
    await compact(sid, before);
    const failing = failCursorWrites(host);
    failing.on = true;
    await context(sid, [userMsg(CHECKPOINT), userMsg("Q3")]);
    failing.on = false;
    return harness;
  }

  test("T3: a model close right after it records the new era once", async () => {
    const sid = "r4-02-t3";
    const { host, restore } = await compactedWithLostWrite(sid);
    const out = await host.runTool(sid, "cairn_close_task", {
      stubLine: "compacted task done",
    });
    const ref = out.match(/(cairn:\/\/[^\s,)"]+)/)?.[1] ?? "";
    const archive = await restore(sid, ref);
    expect(occurrences(archive, CHECKPOINT)).toBe(1);
    const texts = recordedTexts(host, sid);
    for (const text of ["Q1", "A1", "Q2", "A2", CHECKPOINT, "Q3"]) {
      expect(countOf(texts, text)).toBe(1);
    }
  });

  test("T3b: a human close right after it records the new era once", async () => {
    const sid = "r4-02-t3b";
    const { host, close, restore, context } = await compactedWithLostWrite(sid);
    const ref = await close(sid, "compacted task done");
    const archive = await restore(sid, ref);
    for (const text of ["Q1", "Q2", CHECKPOINT, "Q3"]) {
      expect(occurrences(archive, text)).toBe(1);
    }
    const sent = await context(sid, [
      userMsg(CHECKPOINT),
      userMsg("Q3"),
      assistantMsg("A3"),
      userMsg("Q4"),
    ]);
    expect(sent).toContain("Q4");
    const texts = recordedTexts(host, sid);
    for (const text of ["Q1", "A1", "Q2", "A2", CHECKPOINT, "Q3", "Q4"]) {
      expect(countOf(texts, text)).toBe(1);
    }
  });

  test("T3c: a second compaction right after it records the new era once", async () => {
    const sid = "r4-02-t3c";
    const { host, compact, context } = await compactedWithLostWrite(sid);
    await compact(sid, [
      userMsg(CHECKPOINT),
      userMsg("Q3"),
      assistantMsg("A3"),
    ]);
    await context(sid, [userMsg("<conversation-checkpoint>S2"), userMsg("Q4")]);
    const texts = recordedTexts(host, sid);
    for (const text of ["Q1", "A1", "Q2", "A2", CHECKPOINT, "Q3", "A3", "Q4"]) {
      expect(countOf(texts, text)).toBe(1);
    }
  });

  test("T4: an edited first prompt (a new era) whose hook loses its write is recorded once", async () => {
    quietWarnings();
    const { host, context } = await setup();
    const sid = "r4-02-t4";
    await host.runCommand(sid, "plan Edit the first prompt.");
    const call = assistantToolCallMsg("c1", "read", { path: "a.ts" });
    const result = toolResultMsg("c1", "read", "contents");
    await context(sid, [userMsg("Q1")]);
    await context(sid, [userMsg("Q1"), call, result]);
    const failing = failCursorWrites(host);
    failing.on = true;
    await context(sid, [userMsg("Q1-EDITED")]);
    failing.on = false;
    await context(sid, [
      userMsg("Q1-EDITED"),
      call,
      result,
      assistantMsg("A2"),
      userMsg("Q3"),
    ]);
    expect(recordedTexts(host, sid)).toEqual([
      "Q1",
      "Calling read",
      "Q1-EDITED",
      "Calling read",
      "A2",
      "Q3",
    ]);
  });

  test("T4b: the same edit with every write kept (unchanged)", async () => {
    const { host, context } = await setup();
    const sid = "r4-02-t4b";
    await host.runCommand(sid, "plan Edit the first prompt.");
    const call = assistantToolCallMsg("c1", "read", { path: "a.ts" });
    const result = toolResultMsg("c1", "read", "contents");
    await context(sid, [userMsg("Q1")]);
    await context(sid, [userMsg("Q1"), call, result]);
    await context(sid, [userMsg("Q1-EDITED")]);
    await context(sid, [
      userMsg("Q1-EDITED"),
      call,
      result,
      assistantMsg("A2"),
      userMsg("Q3"),
    ]);
    expect(recordedTexts(host, sid)).toEqual([
      "Q1",
      "Calling read",
      "Q1-EDITED",
      "Calling read",
      "A2",
      "Q3",
    ]);
  });
});

describe("a revert across a compaction span (RX-01, RX-02)", () => {
  /**
   * u1 a1 u2 a2 u3 recorded by a first plugin process; a `CompactionRecorded` over a1 and
   * u2 is appended to its log (as opencode-cairn 0.2.x wrote it); a second process resumes.
   */
  async function compactedLog(sid: string) {
    const host = createFakeHost();
    const first = createCairnPlugin({ clock: new ManualClock(1_000) });
    const disposeFirst = await first.setup(host.ctx);
    await host.runCommand(sid, "plan Survive a legacy compaction.");
    const run = async (messages: SessionRequestMessage[]) => {
      const event = host.makeContextEvent(sid, messages.slice());
      await host.runContext(event);
      return event;
    };
    await run([userMsg("u1")]);
    await run([userMsg("u1"), assistantMsg("a1"), userMsg("u2")]);
    await run([
      userMsg("u1"),
      assistantMsg("a1"),
      userMsg("u2"),
      assistantMsg("a2"),
      userMsg("u3"),
    ]);
    await disposeFirst?.();

    const events = storedEvents<{
      readonly seq: number;
      readonly type: string;
      readonly taskId?: string;
      readonly timestamp: number;
      readonly schemaVersion: number;
    }>(host.storage, sid) as NonNullable<
      ReturnType<typeof storedEvents<{ readonly seq: number }>>
    > as unknown as Array<{
      readonly seq: number;
      readonly type: string;
      readonly taskId?: string;
      readonly timestamp: number;
      readonly schemaVersion: number;
    }>;
    const last = events[events.length - 1] as (typeof events)[number];
    const taskId = events.find((e) => e.type === "TaskStarted")?.taskId;
    const store = new OpenCodeStorageSessionStore(
      (host.ctx as unknown as { storage: never }).storage,
    );
    await store.appendEvents(sid as never, last.seq, [
      {
        type: "CompactionRecorded",
        eventId: "evt-legacy-compaction",
        seq: last.seq + 1,
        timestamp: last.timestamp + 1,
        schemaVersion: last.schemaVersion,
        compactionId: "cmp-legacy-1",
        taskId,
        replacedTurnIds: ["oc-t2-m1", "oc-t3-m2"],
        summaryText: "a1 and u2, summarised",
        provenanceTurnIds: ["oc-t2-m1", "oc-t3-m2"],
      } as never,
    ]);

    const second = createCairnPlugin({ clock: new ManualClock(2_000) });
    const dispose = await second.setup(host.ctx);
    disposers.push(async () => {
      await dispose?.();
    });
    return { host, run };
  }

  test("an edit at a compacted turn: the hooks no longer fail open, the edit is recorded, the close succeeds, and later hooks withdraw nothing more", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    disposers.push(async () => {
      warn.mockRestore();
    });
    const sid = "rx-01-compacted-revert";
    const { host, run } = await compactedLog(sid);
    const edited = [userMsg("u1"), assistantMsg("a1"), userMsg("u2 RETYPED")];
    await run(edited);
    await run([...edited, assistantMsg("a2b")]);
    await run([...edited, assistantMsg("a2b"), userMsg("u3b")]);
    await run([
      ...edited,
      assistantMsg("a2b"),
      userMsg("u3b"),
      assistantMsg("a3b"),
    ]);
    const failedOpen = warn.mock.calls.filter((call) =>
      String(call[0]).includes("failed open"),
    );
    expect(failedOpen).toEqual([]);
    expect(withdrawnIds(host, sid)).toEqual(["oc-t4-m3", "oc-t5-m4"]);
    const texts = recordedTexts(host, sid);
    for (const text of ["u2 RETYPED", "a2b", "u3b", "a3b"]) {
      expect(countOf(texts, text)).toBe(1);
    }
    const out = await host.runCommand(sid, "close edited");
    expect(out.startsWith("[cairn error]")).toBe(false);
    expect(out).toContain("ref: cairn://");
  });

  test("the close sync goes ahead when core refuses a withdrawal", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    disposers.push(async () => {
      warn.mockRestore();
    });
    const { host, context, restore } = await setup();
    const sid = "rx-01-close-refusal";
    await host.runCommand(sid, "plan Close through a refusal.");
    await context(sid, [userMsg("Q1"), assistantMsg("A1"), userMsg("Q2")]);
    const refuse = spyOn(
      ContextSession.prototype,
      "withdrawTurns",
    ).mockImplementation(async () => {
      throw new Error("refused by core");
    });
    disposers.push(async () => {
      refuse.mockRestore();
    });
    // The revert's hook fails open (its withdrawal is refused); the close then syncs the
    // same list, and goes ahead.
    await context(sid, [
      userMsg("Q1"),
      assistantMsg("A1"),
      userMsg("Q2 EDITED"),
    ]);
    const out = await host.runCommand(sid, "close edited");
    refuse.mockRestore();
    expect(out.startsWith("[cairn error]")).toBe(false);
    const ref = out.match(/ref: (cairn:\/\/[^,)\s]+)/)?.[1] ?? "";
    expect(await restore(sid, ref)).toContain("Q2 EDITED");
    expect(
      warn.mock.calls.some((call) =>
        String(call[0]).includes("close sync could not withdraw"),
      ),
    ).toBe(true);
  });

  test("RX-02: a failed hook still strips /cairn control notices from the request", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    disposers.push(async () => {
      warn.mockRestore();
    });
    const { host } = await setup();
    const sid = "rx-02-control";
    await host.runCommand(sid, "plan Fail open cleanly.");
    const storage = (
      host.ctx as unknown as {
        storage: { get: (k: string) => Promise<unknown> };
      }
    ).storage;
    const get = storage.get;
    storage.get = async (key: string) => {
      if (key.startsWith("cairn:cursor:")) {
        throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      }
      return get(key);
    };
    const event = host.makeContextEvent(sid, [
      userMsg("Q1"),
      userMsg("cairn state: SECRET-INSPECT-DUMP", { cairnControl: true }),
      assistantMsg("A1"),
    ]);
    await host.runContext(event);
    storage.get = get;
    expect(
      warn.mock.calls.some((call) => String(call[0]).includes("failed open")),
    ).toBe(true);
    const sent = JSON.stringify(event.messages);
    expect(sent).not.toContain("SECRET-INSPECT-DUMP");
    expect(sent).toContain("Q1");
    expect(sent).toContain("A1");
  });
});

describe("partly answered and running tool calls (R4-03)", () => {
  function callMsg(
    text: string,
    ids: readonly string[],
  ): SessionRequestMessage {
    return {
      role: "assistant",
      content: [
        { type: "text", text },
        ...ids.map((id) => ({
          type: "tool-call",
          id,
          name: "bash",
          input: { id },
        })),
      ],
    } as unknown as SessionRequestMessage;
  }
  function resultMsg(
    id: string,
    value: string,
    running = false,
  ): SessionRequestMessage {
    return {
      role: "tool",
      content: [
        {
          type: "tool-result",
          id,
          name: "bash",
          ...(running ? { running: true } : {}),
          result: { type: "text", value },
        },
      ],
    } as unknown as SessionRequestMessage;
  }
  const ABORTED = "Tool execution was aborted or skipped.";

  test("a partly answered exchange keeps its result; the missing one gets the aborted placeholder", async () => {
    const { host, context, close, restore } = await setup();
    const sid = "r4-03-partial";
    await host.runCommand(sid, "plan Keep partial results.");
    await context(sid, [
      userMsg("Q1"),
      callMsg("Calling two", ["c1", "c2"]),
      resultMsg("c1", "RESULT-ONE"),
      userMsg("Q2"),
    ]);
    const archive = await restore(sid, await close(sid, "partial"));
    expect(archive).toContain("RESULT-ONE");
    expect(archive).toContain(ABORTED);
    expect(occurrences(archive, "Calling two")).toBe(1);
  });

  test("a running call whose final result is in view when recorded is recorded once, with the final result", async () => {
    const { host, context, close, restore } = await setup();
    const sid = "r4-03-final-in-view";
    await host.runCommand(sid, "plan Async tools.");
    const head = [
      userMsg("Q1"),
      callMsg("Starting a long tool.", ["c-run"]),
      resultMsg("c-run", "STARTED", true),
    ];
    await context(sid, head);
    const full = [
      ...head,
      assistantMsg("Meanwhile."),
      resultMsg("c-run", "FINAL-DONE"),
      assistantMsg("Done."),
    ];
    await context(sid, full);
    await context(sid, [...full, userMsg("Q2")]);
    const archive = await restore(sid, await close(sid, "async"));
    expect(occurrences(archive, "FINAL-DONE")).toBe(1);
    expect(archive).not.toContain("STARTED");
    expect(occurrences(archive, "Starting a long tool.")).toBe(1);
    expect(withdrawnIds(host, sid)).toEqual([]);
    const texts = recordedTexts(host, sid);
    for (const text of ["Starting a long tool.", "Meanwhile.", "Done."]) {
      expect(countOf(texts, text)).toBe(1);
    }
  });

  test("a running exchange whose final result arrives while a compaction is pending (not applied): nothing is archived twice", async () => {
    const { host, context, close, restore, compact } = await setup();
    const sid = "r4-03-pending-compaction";
    await host.runCommand(sid, "plan Async tools and compaction.");
    const list1 = [
      userMsg("Q1"),
      callMsg("Starting a long tool.", ["c-run"]),
      resultMsg("c-run", "STARTED", true),
      callMsg("Second call.", ["c2"]),
    ];
    await context(sid, list1);
    await compact(sid, list1);
    // The compaction was not applied; the async final result arrives.
    const list2 = [
      ...list1,
      resultMsg("c2", "R2"),
      resultMsg("c-run", "FINAL"),
      assistantMsg("Done."),
    ];
    await context(sid, list2);
    await context(sid, [...list2, userMsg("Q2")]);
    const archive = await restore(sid, await close(sid, "async"));
    expect(occurrences(archive, "Q1")).toBe(1);
    expect(occurrences(archive, "Starting a long tool.")).toBe(1);
    expect(occurrences(archive, "Second call.")).toBe(1);
    expect(cursorOf(host, sid).turnSeqFloor ?? 0).toBe(0);
  });

  test("a running call recorded before its final result keeps the running content, once (documented limit)", async () => {
    const { host, context, close, restore } = await setup();
    const sid = "r4-03-forced";
    await host.runCommand(sid, "plan Async tools.");
    const head = [
      userMsg("Q1"),
      callMsg("Starting a long tool.", ["c-run"]),
      resultMsg("c-run", "STARTED", true),
      assistantMsg("Meanwhile."),
    ];
    await context(sid, head);
    const full = [
      ...head,
      resultMsg("c-run", "FINAL-DONE"),
      assistantMsg("Done."),
    ];
    await context(sid, full);
    await context(sid, [...full, userMsg("Q2")]);
    const archive = await restore(sid, await close(sid, "async"));
    expect(occurrences(archive, "STARTED")).toBe(1);
    expect(archive).not.toContain("FINAL-DONE");
    expect(occurrences(archive, "Starting a long tool.")).toBe(1);
    expect(withdrawnIds(host, sid)).toEqual([]);
    const texts = recordedTexts(host, sid);
    for (const text of ["Starting a long tool.", "Meanwhile.", "Done.", "Q2"]) {
      expect(countOf(texts, text)).toBe(1);
    }
  });
});

describe("converter edges (PR #9 review 2)", () => {
  function call(text: string, ids: readonly string[]): SessionRequestMessage {
    return {
      role: "assistant",
      content: [
        { type: "text", text },
        ...ids.map((id) => ({
          type: "tool-call",
          id,
          name: "bash",
          input: { id },
        })),
      ],
    } as unknown as SessionRequestMessage;
  }
  function result(
    id: string,
    value: string,
    form: "final" | "running" | "error" = "final",
  ): SessionRequestMessage {
    return {
      role: "tool",
      content: [
        {
          type: "tool-result",
          id,
          name: "bash",
          ...(form === "running" ? { running: true } : {}),
          result: { type: form === "error" ? "error" : "text", value },
        },
      ],
    } as unknown as SessionRequestMessage;
  }
  /** Strips the cursor's converterVersion: the log reads as v0.11's from here on. */
  function asV011Cursor(host: FakeHost, sid: string): void {
    const { converterVersion: _v, ...cursor } = cursorOf(host, sid);
    host.storage.set(`cairn:cursor:${sid}`, cursor);
  }
  /**
   * What the 0.8.3-0.11.0 converter recorded for [Q, call(text), running, …]: the call
   * as its preamble text only (the same turns as this text-only list gives).
   */
  const oldForm = (list: SessionRequestMessage[]): SessionRequestMessage[] =>
    list.map((m) => {
      const parts = (
        m as unknown as { content: { type: string; text?: string }[] }
      ).content;
      return m.role === "assistant" && parts.some((p) => p.type === "tool-call")
        ? assistantMsg(parts.find((p) => p.type === "text")?.text ?? "")
        : m;
    });

  test("1: an exchange recorded with one call final and another still running is not taken for a compaction", async () => {
    const { host, context, close, restore, compact } = await setup();
    const sid = "review2-mixed-timing";
    await host.runCommand(sid, "plan Mixed timing.");
    const list1 = [
      userMsg("Q1"),
      call("Two async calls.", ["a", "b"]),
      result("a", "A-RUN", "running"),
      result("b", "B-RUN", "running"),
      call("Third call.", ["c"]),
      result("a", "A-FINAL"),
    ];
    await context(sid, list1);
    await compact(sid, list1);
    // Not applied; c's result and b's final arrive.
    const list2 = [
      ...list1,
      result("c", "RC"),
      result("b", "B-FINAL"),
      assistantMsg("Done."),
    ];
    await context(sid, list2);
    await context(sid, [...list2, userMsg("Q2")]);
    const archive = await restore(sid, await close(sid, "mixed"));
    expect(occurrences(archive, "Q1")).toBe(1);
    expect(occurrences(archive, "Two async calls.")).toBe(1);
    expect(withdrawnIds(host, sid)).toEqual([]);
    expect(cursorOf(host, sid).turnSeqFloor ?? 0).toBe(0);
  });

  test("3: a running call whose final result is an error keeps its recorded form, once", async () => {
    const { host, context, close, restore } = await setup();
    const sid = "review2-running-error";
    await host.runCommand(sid, "plan Running then error.");
    const list = [
      userMsg("Q1"),
      call("Starting a long tool.", ["r"]),
      result("r", "STARTED", "running"),
      assistantMsg("Meanwhile."),
    ];
    await context(sid, list);
    const full = [...list, result("r", "BOOM", "error"), assistantMsg("Done.")];
    await context(sid, full);
    await context(sid, [...full, userMsg("Q2")]);
    expect(withdrawnIds(host, sid)).toEqual([]);
    const archive = await restore(sid, await close(sid, "errored"));
    expect(occurrences(archive, "STARTED")).toBe(1);
    expect(occurrences(archive, "Starting a long tool.")).toBe(1);
  });

  /** Task 1 closed before the upgrade with an old-format running call in it. */
  async function closedOldTask(
    sid: string,
    more: readonly SessionRequestMessage[] = [],
  ) {
    const harness = await setup();
    const { host, context, close } = harness;
    await host.runCommand(sid, "plan Upgrade with closed history.");
    const task1 = [
      userMsg("Q1"),
      call("Starting a long tool.", ["r"]),
      result("r", "STARTED", "running"),
      assistantMsg("A1"),
      ...more,
    ];
    await context(sid, oldForm(task1));
    await close(sid, "task 1 done");
    asV011Cursor(host, sid);
    return { ...harness, task1 };
  }

  test("2a: a revert across a close after the upgrade never re-records the old-format closed task", async () => {
    const sid = "review2-closed-revert";
    const { host, context, close, restore, task1 } = await closedOldTask(sid, [
      userMsg("Q1B"),
      assistantMsg("A1B"),
    ]);
    await context(sid, [...task1, userMsg("Q2")]);
    await context(sid, [...task1, userMsg("Q2"), assistantMsg("A2")]);
    // A revert at Q1B (inside closed task 1, before the active task's first turn).
    const base = task1.slice(0, 4);
    const sent = await context(sid, [...base, userMsg("Q1B-EDITED")]);
    expect(sent).toContain("Q1B-EDITED");
    const archive2 = await restore(sid, await close(sid, "task 2 done"));
    expect(archive2).toContain("Q1B-EDITED");
    for (const gone of ["Q1", "A1", "Starting a long tool.", "A2"]) {
      expect(archive2.split("\n")).not.toContain(gone);
    }
    expect(countOf(recordedTexts(host, sid), "Starting a long tool.")).toBe(1);
  });

  test("2b: a lost close-cursor write after the upgrade keeps the closed task's turns out of the next task", async () => {
    quietWarnings();
    const sid = "review2-closed-lost-write";
    const { host, context, close, restore, task1 } = await closedOldTask(sid);
    const task2 = [...task1, userMsg("Q2"), assistantMsg("A2")];
    await context(sid, [...task1, userMsg("Q2")]);
    await context(sid, task2);
    const failing = failCursorWrites(host);
    failing.on = true;
    const out = await host.runCommand(sid, "close task 2 done");
    failing.on = false;
    expect(out).toContain("EIO");
    const sent = await context(sid, [...task2, userMsg("Q3")]);
    expect(sent).toContain("Q3");
    expect(sent).not.toContain('"A2"');
    const archive3 = await restore(sid, await close(sid, "task 3 done"));
    expect(archive3).toContain("Q3");
    for (const gone of ["Q2", "A2", "A1"]) {
      expect(archive3).not.toContain(gone);
    }
    const texts = recordedTexts(host, sid);
    for (const text of ["Q2", "A2", "Q3"]) {
      expect(countOf(texts, text)).toBe(1);
    }
  });

  test("2c: a lost close-cursor write after the upgrade, with a closed task whose first turn is an old-format exchange, records nothing twice", async () => {
    quietWarnings();
    const { host, context, close } = await setup({
      controllerMode: "autonomous",
    });
    const sid = "s13";
    await host.runCommand(sid, "plan x.");
    const t1 = [userMsg("Q1"), call("Looking.", ["t"]), result("t", "LOOKED")];
    await context(sid, t1);
    // The model closes task 1 in the next assistant message (the run's tool result was the last thing it saw).
    const out = await host.runTool(sid, "cairn_close_task", {
      stubLine: "t1 done",
    });
    expect(out).toContain("cairn://");
    // That message also started an async call: k1 (close) + r (running).
    const closingNew = call("Closing.", ["k1", "r"]);
    const closingTool = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          id: "k1",
          name: "bash",
          result: { type: "text", value: out },
        },
        {
          type: "tool-result",
          id: "r",
          name: "bash",
          running: true,
          result: { type: "text", value: "STARTED" },
        },
      ],
    } as unknown as SessionRequestMessage;
    const task2New = [
      closingNew,
      closingTool,
      assistantMsg("Meanwhile."),
      userMsg("Q2b"),
      assistantMsg("A2b"),
    ];
    // Old build: the closing message recorded as its preamble only.
    const task2Old = [
      assistantMsg("Closing."),
      closingTool,
      assistantMsg("Meanwhile."),
      userMsg("Q2b"),
      assistantMsg("A2b"),
    ];
    await context(sid, [...t1, ...task2Old]);
    await close(sid, "t2 done");
    asV011Cursor(host, sid);
    // Upgrade. Task 3.
    const base = [...t1, ...task2New];
    await context(sid, [...base, userMsg("Q3")]);
    await context(sid, [...base, userMsg("Q3"), assistantMsg("A3")]);
    const before = recordedTexts(host, sid);
    expect(countOf(before, "Q3")).toBe(1);
    expect(countOf(before, "Closing.")).toBe(1);
    const failing = failCursorWrites(host);
    failing.on = true;
    const o = await host.runCommand(sid, "close t3 done");
    failing.on = false;
    expect(o).toContain("EIO");
    const sent = await context(sid, [
      ...base,
      userMsg("Q3"),
      assistantMsg("A3"),
      userMsg("Q4"),
    ]);
    const texts = recordedTexts(host, sid);
    expect(sent.includes('"A3"')).toBe(false);
    for (const t of ["Q3", "A3", "Q4"]) expect(countOf(texts, t)).toBe(1);
  });

  test("2c control: the same with the new format throughout", async () => {
    quietWarnings();
    const { host, context, close } = await setup({
      controllerMode: "autonomous",
    });
    const sid = "s13c";
    await host.runCommand(sid, "plan x.");
    const t1 = [userMsg("Q1"), call("Looking.", ["t"]), result("t", "LOOKED")];
    await context(sid, t1);
    const out = await host.runTool(sid, "cairn_close_task", {
      stubLine: "t1 done",
    });
    const closingNew = call("Closing.", ["k1", "r"]);
    const closingTool = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          id: "k1",
          name: "bash",
          result: { type: "text", value: out },
        },
        {
          type: "tool-result",
          id: "r",
          name: "bash",
          running: true,
          result: { type: "text", value: "STARTED" },
        },
      ],
    } as unknown as SessionRequestMessage;
    const task2New = [
      closingNew,
      closingTool,
      assistantMsg("Meanwhile."),
      userMsg("Q2b"),
      assistantMsg("A2b"),
    ];
    await context(sid, [...t1, ...task2New]);
    await close(sid, "t2 done");
    const base = [...t1, ...task2New];
    await context(sid, [...base, userMsg("Q3")]);
    await context(sid, [...base, userMsg("Q3"), assistantMsg("A3")]);
    const failing = failCursorWrites(host);
    failing.on = true;
    await host.runCommand(sid, "close t3 done");
    failing.on = false;
    await context(sid, [
      ...base,
      userMsg("Q3"),
      assistantMsg("A3"),
      userMsg("Q4"),
    ]);
    const texts = recordedTexts(host, sid);
    for (const t of ["Q3", "A3", "Q4"]) expect(countOf(texts, t)).toBe(1);
  });
  test("2d: a revert across a close into an old-format closed task whose first turn is an old-format exchange records only the edit", async () => {
    const { host, context } = await setup({ controllerMode: "autonomous" });
    const sid = "s15";
    await host.runCommand(sid, "plan x.");
    const t1 = [userMsg("Q1"), call("Looking.", ["t"]), result("t", "LOOKED")];
    await context(sid, t1);
    const out = await host.runTool(sid, "cairn_close_task", {
      stubLine: "t1 done",
    });
    const closingTool = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          id: "k1",
          name: "bash",
          result: { type: "text", value: out },
        },
        {
          type: "tool-result",
          id: "r",
          name: "bash",
          running: true,
          result: { type: "text", value: "STARTED" },
        },
      ],
    } as unknown as SessionRequestMessage;
    const rest2 = [
      assistantMsg("Meanwhile."),
      userMsg("Q2b"),
      assistantMsg("A2b"),
      userMsg("Q2c"),
      assistantMsg("A2c"),
    ];
    const task2Old = [assistantMsg("Closing."), closingTool, ...rest2];
    const task2New = [call("Closing.", ["k1", "r"]), closingTool, ...rest2];
    await context(sid, [...t1, ...task2Old]);
    await host.runCommand(sid, "close t2");
    asV011Cursor(host, sid);
    await context(sid, [...t1, ...task2New, userMsg("Q3")]);
    await context(sid, [...t1, ...task2New, userMsg("Q3"), assistantMsg("A3")]);
    // Revert inside closed task 2, at Q2c.
    const reverted = [
      ...t1,
      call("Closing.", ["k1", "r"]),
      closingTool,
      assistantMsg("Meanwhile."),
      userMsg("Q2b"),
      assistantMsg("A2b"),
      userMsg("Q2c-EDITED"),
    ];
    const sent = await context(sid, reverted);
    const texts = recordedTexts(host, sid);
    expect(countOf(texts, "Q2c-EDITED")).toBe(1);
    expect(sent).toContain("Q2c-EDITED");
    expect(countOf(texts, "Q2b")).toBe(1);
    expect(countOf(texts, "A2b")).toBe(1);
  });
  test("4: a compaction pending at the upgrade whose kept tail holds an old-format turn archives it once", async () => {
    const { host, context, compact, close, restore } = await setup();
    const sid = "review2-pending-at-upgrade";
    await host.runCommand(sid, "plan Compaction across the upgrade.");
    const tail = [
      call("Starting a long tool.", ["r"]),
      result("r", "STARTED", "running"),
      assistantMsg("Meanwhile."),
    ];
    await context(sid, [userMsg("Q1")]);
    // The old build's compaction hook recorded the tail in the old form.
    await compact(sid, oldForm([userMsg("Q1"), ...tail]));
    asV011Cursor(host, sid);
    const compacted = [userMsg("<conversation-checkpoint>S"), ...tail];
    await context(sid, compacted);
    await context(sid, [...compacted, userMsg("Q2")]);
    const archive = await restore(sid, await close(sid, "compacted"));
    expect(occurrences(archive, "Starting a long tool.")).toBe(1);
    expect(occurrences(archive, "Meanwhile.")).toBe(1);
    expect(archive).toContain("<conversation-checkpoint>S");
  });
});

describe("converter version", () => {
  async function seeded() {
    const { storage, map } = createMemoryStorage();
    const manager = new CairnSessionManager({
      store: new OpenCodeStorageSessionStore(storage),
      summarizer: new OpenCodeSummarizer(),
      pluginOptions: {},
    });
    const sid = "converter-version";
    const session = await manager.getOrOpen(sid, "anthropic/claude-sonnet-5-5");
    await session.updatePlan("Adopt old logs.", "Plan");
    // Recorded by "another converter": same messages, other content.
    const first = await projectOpenCodeContext({
      session,
      event: makeEvent(sid, [userMsg("Q1"), assistantMsg("A1")]),
      cursor: await manager.loadCursor(sid),
      options: {},
      nowMs: 1_000,
    });
    return { manager, session, sid, map, cursor: first.cursor };
  }

  test("a stored version that differs from the running converter: the log is reconciled like any other (a prompt rewritten in place is drift), nothing withdrawn", async () => {
    const { manager, session, sid, cursor } = await seeded();
    const result = await projectOpenCodeContext({
      session,
      // Equal length, different content: a mismatch would read as a revert.
      event: makeEvent(sid, [
        userMsg("Q1 (converted differently)"),
        assistantMsg("A1"),
        userMsg("Q2"),
      ]),
      cursor: { ...cursor, converterVersion: 2 },
      options: {},
      nowMs: 2_000,
    });
    await manager.saveCursor(sid, result.cursor);
    expect(
      [...session.state.turns.values()].some((t) => t.withdrawn === true),
    ).toBe(false);
    const texts = [...session.state.turns.values()].map((t) =>
      t.turnGroup.kind === "tool_exchange"
        ? ""
        : t.turnGroup.content.map((b) => b.text).join("\n"),
    );
    expect(texts).toEqual(["Q1", "A1", "Q2"]);
    // The running converter's version is written back.
    expect(result.cursor.converterVersion).toBe(OPENCODE_CONVERTER_VERSION);
  });

  test("a running converter with a new version reconciles an unversioned log and writes its version", async () => {
    const { session, sid, cursor } = await seeded();
    const result = await projectOpenCodeContext({
      session,
      event: makeEvent(sid, [
        userMsg("Q1 (converted differently)"),
        assistantMsg("A1"),
        userMsg("Q2"),
      ]),
      cursor,
      options: {},
      nowMs: 2_000,
      converterVersion: 2,
    });
    expect(result.cursor.converterVersion).toBe(2);
    expect(
      [...session.state.turns.values()].some((t) => t.withdrawn === true),
    ).toBe(false);
    const next = await projectOpenCodeContext({
      session,
      event: makeEvent(sid, [
        userMsg("Q1 (converted differently)"),
        assistantMsg("A1"),
        userMsg("Q2"),
        assistantMsg("A2"),
      ]),
      cursor: result.cursor,
      options: {},
      nowMs: 3_000,
      converterVersion: 2,
    });
    // Same version now: nothing is withdrawn and nothing recorded twice.
    expect(next.cursor.converterVersion).toBe(2);
    expect(
      [...session.state.turns.values()].some((t) => t.withdrawn === true),
    ).toBe(false);
    const texts = [...session.state.turns.values()].map((t) =>
      t.turnGroup.kind === "tool_exchange"
        ? ""
        : t.turnGroup.content.map((b) => b.text).join("\n"),
    );
    expect(texts).toEqual(["Q1", "A1", "Q2", "A2"]);
  });

  test("a v0.11 log under converter 1 never reuses a turn id already in the log", async () => {
    const fixture = JSON.parse(
      readFileSync(
        join(
          import.meta.dir,
          "golden",
          "__fixtures__",
          "persisted-storage-v0.11.golden",
        ),
        "utf8",
      ),
    ) as Record<string, unknown>;
    const sid = "oc-gold-store";
    // As stored, and with a cursor whose later writes were lost (turn sequence behind).
    for (const lagging of [false, true]) {
      const { host, context } = await setup();
      for (const [key, value] of Object.entries(fixture)) {
        host.storage.set(key, structuredClone(value));
      }
      const cursorKey = `cairn:cursor:${sid}`;
      const stored = host.storage.get(cursorKey) as OpenCodeSessionCursor;
      expect("converterVersion" in stored).toBe(false);
      if (lagging) {
        host.storage.set(cursorKey, { ...stored, nextTurnSeq: 2 });
      }
      const idsBefore = eventsOf(host, sid)
        .filter((e) => e.type === "TurnRecorded")
        .map((e) => e.turnGroup?.turnId ?? "");
      const maxSeqBefore = Math.max(
        ...idsBefore.map((id) => Number(/^oc-t(\d+)-/.exec(id)?.[1] ?? 0)),
      );

      // The reload golden's one-message list first (a new era: it shares nothing with
      // the log), then the host's full list as it grows, a close, and more.
      await context(sid, [userMsg("Task 4 after reload.")]);
      const filler = Array.from({ length: 8 }, (_, i) =>
        i % 2 === 0 ? userMsg(`old Q${i}`) : assistantMsg(`old A${i}`),
      );
      const grown = [
        ...filler,
        userMsg("Q-new-1"),
        assistantMsg("A-new-1"),
        userMsg("Q-new-2"),
      ];
      await context(sid, grown.slice(0, 9));
      await context(sid, grown.slice(0, 10));
      await context(sid, grown);
      await host.runCommand(sid, "close after the upgrade");
      await context(sid, [
        ...grown,
        assistantMsg("A-new-2"),
        userMsg("Q-new-3"),
      ]);

      const ids = eventsOf(host, sid)
        .filter((e) => e.type === "TurnRecorded")
        .map((e) => e.turnGroup?.turnId ?? "");
      expect(ids.length).toBeGreaterThan(idsBefore.length);
      expect(new Set(ids).size).toBe(ids.length);
      for (const id of ids.slice(idsBefore.length)) {
        const seq = Number(/^oc-t(\d+)-/.exec(id)?.[1] ?? -1);
        expect(seq).toBeGreaterThan(maxSeqBefore);
      }
      expect(cursorOf(host, sid).converterVersion).toBe(
        OPENCODE_CONVERTER_VERSION,
      );
    }
  });

  /** The storage v0.11.0 wrote (cursor without `converterVersion`), and its host list. */
  function v011Storage(): Record<string, unknown> {
    return JSON.parse(
      readFileSync(
        join(
          import.meta.dir,
          "golden",
          "__fixtures__",
          "persisted-storage-v0.11.golden",
        ),
        "utf8",
      ),
    ) as Record<string, unknown>;
  }
  const V011_LIST = [...TASK1_MESSAGES, ...TASK2_MESSAGES, TASK3_PROMPT];

  test("F3: a lost cursor write on the first hook after the upgrade records nothing twice", async () => {
    quietWarnings();
    const { host, context, close, restore } = await setup();
    const sid = "oc-gold-store";
    for (const [key, value] of Object.entries(v011Storage())) {
      host.storage.set(key, structuredClone(value));
    }
    const failing = failCursorWrites(host);
    failing.on = true;
    await context(sid, [...V011_LIST, userMsg("Q-NEW-1")]);
    failing.on = false;
    await context(sid, [
      ...V011_LIST,
      userMsg("Q-NEW-1"),
      assistantMsg("A-NEW-1"),
    ]);
    await context(sid, [
      ...V011_LIST,
      userMsg("Q-NEW-1"),
      assistantMsg("A-NEW-1"),
      userMsg("Q-NEW-2"),
    ]);
    const archive = await restore(sid, await close(sid, "after the upgrade"));
    expect(occurrences(archive, "Q-NEW-1")).toBe(1);
    expect(occurrences(archive, "A-NEW-1")).toBe(1);
    const texts = recordedTexts(host, sid);
    for (const text of ["Q-NEW-1", "A-NEW-1", "Q-NEW-2"]) {
      expect(countOf(texts, text)).toBe(1);
    }
    expect(cursorOf(host, sid).converterVersion).toBe(
      OPENCODE_CONVERTER_VERSION,
    );
  });

  test("F4: a first list after the upgrade that is shorter (a revert) records the new prompt", async () => {
    const { host, context, close, restore } = await setup();
    const sid = "oc-gold-store";
    for (const [key, value] of Object.entries(v011Storage())) {
      host.storage.set(key, structuredClone(value));
    }
    const reverted = [...TASK1_MESSAGES, ...TASK2_MESSAGES, userMsg("RETYPED")];
    await context(sid, reverted);
    await context(sid, [...reverted, assistantMsg("A-R")]);
    await context(sid, [...reverted, assistantMsg("A-R"), userMsg("Q-NEXT")]);
    const archive = await restore(sid, await close(sid, "after the revert"));
    expect(occurrences(archive, "RETYPED")).toBe(1);
    expect(occurrences(archive, "A-R")).toBe(1);
    const texts = recordedTexts(host, sid);
    for (const text of ["RETYPED", "A-R", "Q-NEXT"]) {
      expect(countOf(texts, text)).toBe(1);
    }
  });

  test("a text-only running turn the old converter wrote in the active task is withdrawn and recorded again once, then nothing churns", async () => {
    const { host, context, close, restore } = await setup();
    const sid = "converter-1-running";
    await host.runCommand(sid, "plan Upgrade an async log.");
    const call = {
      role: "assistant",
      content: [
        { type: "text", text: "Starting a long tool." },
        { type: "tool-call", id: "c-run", name: "bash", input: {} },
      ],
    } as unknown as SessionRequestMessage;
    const running = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          id: "c-run",
          name: "bash",
          running: true,
          result: { type: "text", value: "STARTED" },
        },
      ],
    } as unknown as SessionRequestMessage;
    // What the 0.8.3-0.11.0 converter recorded for [Q1, call, running, Meanwhile.]: the
    // call as its preamble text only (the same turns as this text-only list gives).
    await context(sid, [
      userMsg("Q1"),
      assistantMsg("Starting a long tool."),
      running,
      assistantMsg("Meanwhile."),
    ]);
    const { converterVersion: _v, ...v011Cursor } = cursorOf(host, sid);
    host.storage.set(`cairn:cursor:${sid}`, v011Cursor);
    expect(withdrawnIds(host, sid)).toEqual([]);

    const list = [userMsg("Q1"), call, running, assistantMsg("Meanwhile.")];
    await context(sid, list);
    const withdrawn = withdrawnIds(host, sid);
    expect(withdrawn).toEqual(["oc-t2-m1", "oc-t3-m3"]);
    await context(sid, [...list, assistantMsg("Done.")]);
    await context(sid, [...list, assistantMsg("Done."), userMsg("Q2")]);
    await context(sid, [
      ...list,
      assistantMsg("Done."),
      userMsg("Q2"),
      assistantMsg("A2"),
    ]);
    expect(withdrawnIds(host, sid)).toEqual(withdrawn);
    const archive = await restore(sid, await close(sid, "upgraded"));
    expect(archive).toContain("tool_result:c-run:STARTED");
    for (const text of ["Q1", "Starting a long tool.", "Meanwhile.", "Done."]) {
      expect(occurrences(archive, text)).toBe(1);
    }
  });

  test("the cursor keeps converterVersion and compactionPending through storage", async () => {
    const { storage } = createMemoryStorage();
    const store = new OpenCodeStorageSessionStore(storage);
    await store.saveCursor("s", {
      activeTaskStartIndex: 1,
      syncedMessageCount: 2,
      lastObservedMessageCount: 2,
      converterVersion: 3,
      compactionPending: true,
    });
    const loaded = await store.loadCursor("s");
    expect(loaded.converterVersion).toBe(3);
    expect(loaded.compactionPending).toBe(true);
  });
});

describe("close-final replies (no false revert)", () => {
  const STORED_PREFIX = [{ type: "user", text: "Q1" }];

  test("a multi-part reply a human close fetched matches the hook's assistant message", async () => {
    let stored: unknown[] = [
      ...STORED_PREFIX,
      {
        type: "assistant",
        content: [
          { type: "text", text: "P1" },
          { type: "text", text: "P2" },
        ],
      },
    ];
    const { host, context, close, restore } = await setup({
      sessionContext: async () => stored,
    });
    const sid = "close-final-multipart";
    await host.runCommand(sid, "plan Keep history straight.");
    await context(sid, [userMsg("Q1")]);
    const ref1 = await close(sid, "task 1 done");
    const reply = {
      role: "assistant",
      content: [
        { type: "text", text: "P1" },
        { type: "text", text: "P2" },
      ],
    } as unknown as SessionRequestMessage;
    await context(sid, [userMsg("Q1"), reply, userMsg("Q2")]);
    const sent = await context(sid, [
      userMsg("Q1"),
      reply,
      userMsg("Q2"),
      assistantMsg("A2"),
      userMsg("Q3"),
    ]);
    expect(sent).toContain("Q2");
    expect(sent).not.toContain("P1");
    expect(withdrawnIds(host, sid)).toHaveLength(0);
    expect(countOf(recordedTexts(host, sid), "Q2")).toBe(1);
    expect(await restore(sid, ref1)).toContain("P1\nP2");
    stored = [{ type: "user", text: "Q3" }];
    const archive2 = await restore(sid, await close(sid, "task 2 done"));
    expect(archive2).not.toContain("P1");
    expect(archive2).toContain("Q3");
  });

  test("a reply with a tool call a human close fetched does not read as a revert", async () => {
    let stored: unknown[] = [
      ...STORED_PREFIX,
      {
        type: "assistant",
        content: [
          { type: "text", text: "PRE" },
          {
            type: "tool",
            id: "c1",
            name: "read",
            state: {
              status: "completed",
              input: { path: "a.ts" },
              content: [{ type: "text", text: "FILE" }],
            },
          },
        ],
      },
      { type: "assistant", content: [{ type: "text", text: "DONE" }] },
    ];
    const { host, context, close, restore } = await setup({
      sessionContext: async () => stored,
    });
    const sid = "close-final-tool";
    await host.runCommand(sid, "plan Keep history straight.");
    await context(sid, [userMsg("Q1")]);
    await close(sid, "task 1 done");
    const reply = [
      {
        role: "assistant",
        content: [
          { type: "text", text: "PRE" },
          {
            type: "tool-call",
            id: "c1",
            name: "read",
            input: { path: "a.ts" },
          },
        ],
      },
      toolResultMsg("c1", "read", "FILE"),
      assistantMsg("DONE"),
    ] as unknown as SessionRequestMessage[];
    await context(sid, [userMsg("Q1"), ...reply, userMsg("Q2")]);
    const sent = await context(sid, [
      userMsg("Q1"),
      ...reply,
      userMsg("Q2"),
      assistantMsg("A2"),
      userMsg("Q3"),
    ]);
    expect(sent).toContain("Q2");
    expect(sent).not.toContain("DONE");
    expect(withdrawnIds(host, sid)).toHaveLength(0);
    expect(countOf(recordedTexts(host, sid), "Q2")).toBe(1);
    stored = [{ type: "user", text: "Q3" }];
    const archive2 = await restore(sid, await close(sid, "task 2 done"));
    expect(archive2).not.toContain("DONE");
    expect(archive2).not.toContain("FILE");
  });
});

describe("close duplication (Task 4)", () => {
  test("a model close keeps the prompt for the next task: archive 1 ends before it, archive 2 starts with it", async () => {
    const { host, context, close, restore } = await setup({
      controllerMode: "autonomous",
    });
    const sid = "model-close-kept-prompt";
    await host.runCommand(sid, "plan Phase the work.");
    const msgs = [
      userMsg("Do phase 1"),
      assistantMsg("phase 1 work"),
      userMsg("NEXT: phase 2"),
    ];
    await context(sid, msgs);
    const out = await host.runTool(sid, "cairn_close_task", {
      stubLine: "phase 1 done",
    });
    const ref1 = out.match(/ref: (cairn:\/\/[^,)\s]+)/)?.[1] ?? "";
    const after = [
      ...msgs,
      assistantToolCallMsg("k1", "cairn_close_task", {
        stubLine: "phase 1 done",
      }),
      toolResultMsg("k1", "cairn_close_task", out),
    ];
    const sent = await context(sid, after);
    expect(sent).toContain("NEXT: phase 2");
    await context(sid, [...after, assistantMsg("phase 2 work")]);
    const archive1 = await restore(sid, ref1);
    const archive2 = await restore(sid, await close(sid, "phase 2 done"));
    expect(archive1).toContain("phase 1 work");
    expect(archive1).not.toContain("NEXT: phase 2");
    expect(archive2).toContain("NEXT: phase 2");
    expect(archive2.indexOf("NEXT: phase 2")).toBeLessThan(
      archive2.indexOf("phase 2 work"),
    );
    expect(countOf(recordedTexts(host, sid), "NEXT: phase 2")).toBe(2);
    expect(withdrawnIds(host, sid)).toHaveLength(1);
  });

  test("a close whose withdrawal fails goes ahead and logs the duplicate", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { storage } = createMemoryStorage();
      const manager = new CairnSessionManager({
        store: new OpenCodeStorageSessionStore(storage),
        summarizer: new OpenCodeSummarizer(),
        pluginOptions: { controllerMode: "autonomous" },
        clock: new ManualClock(1_000),
      });
      const sid = "model-close-withdraw-fails";
      const session = await manager.getOrOpen(sid);
      const msgs = [
        userMsg("Do phase 1"),
        assistantMsg("phase 1 work"),
        userMsg("NEXT: phase 2"),
      ];
      const event = makeEvent(sid, msgs);
      manager.recordObservedMessages(sid, msgs);
      const r = await projectOpenCodeContext({
        session,
        event,
        cursor: await manager.loadCursor(sid),
        options: {},
        nowMs: 1_000,
      });
      await manager.saveCursor(sid, r.cursor);
      session.withdrawTurns = async () => {
        throw new Error("refused");
      };
      const closed = await manager.closeAndAdvanceTask(sid, {
        outcome: "completed",
        stubLine: "phase 1 done",
        actor: "model_autonomous",
      });
      expect(session.state.stubs.has(closed.stubId)).toBe(true);
      expect(
        warn.mock.calls.some((c) => String(c[0]).includes("withdraw")),
      ).toBe(true);
      // The kept prompt still opens the next task in Zone 4 (archived twice, as logged).
      const next = makeEvent(sid, [
        ...msgs,
        assistantToolCallMsg("k1", "cairn_close_task", {
          stubLine: "phase 1 done",
        }),
        toolResultMsg("k1", "cairn_close_task", "Task completed"),
      ]);
      await projectOpenCodeContext({
        session,
        event: next,
        cursor: await manager.loadCursor(sid),
        options: {},
        nowMs: 2_000,
      });
      expect(JSON.stringify(next.messages)).toContain("NEXT: phase 2");
      expect(JSON.stringify(next.messages)).not.toContain("phase 1 work");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("OpenCode leftovers from the opencode-cairn#6 review", () => {
  test("(a) an unobserved close saves the transcript's length; the closed task's trailing prompt is not recorded into the next task", async () => {
    const stored = [
      { type: "user", text: "Q1" },
      { type: "assistant", content: [{ type: "text", text: "A1" }] },
      { type: "user", text: "Q1B" },
    ];
    const host = createFakeHost({ sessionContext: async () => stored });
    const first = createCairnPlugin({ clock: new ManualClock(1_000) });
    const disposeFirst = await first.setup(host.ctx);
    const sid = "leftover-a";
    await host.runCommand(sid, "plan Keep history straight.");
    await disposeFirst?.();
    // OpenCode restarts; the human closes before any hook.
    const second = createCairnPlugin({ clock: new ManualClock(2_000) });
    const dispose = await second.setup(host.ctx);
    disposers.push(async () => {
      await dispose?.();
    });
    const out = await host.runCommand(sid, "close task 1 done");
    expect(out).toContain("ref:");
    expect(cursorOf(host, sid).lastObservedMessageCount).toBe(3);

    const event = host.makeContextEvent(sid, [
      userMsg("Q1"),
      assistantMsg("A1"),
      userMsg("Q1B"),
      assistantMsg("A1B"),
    ]);
    await host.runContext(event);
    expect(countOf(recordedTexts(host, sid), "Q1B")).toBe(1);
  });

  test("(a) a hook list longer than the stored transcript (a control marker) still keeps the closed task's prompt out of the next task", async () => {
    const stored = [
      { type: "user", text: "Q1" },
      { type: "assistant", content: [{ type: "text", text: "A1" }] },
      { type: "user", text: "Q1B" },
    ];
    const host = createFakeHost({ sessionContext: async () => stored });
    const first = createCairnPlugin({ clock: new ManualClock(1_000) });
    const disposeFirst = await first.setup(host.ctx);
    const sid = "leftover-a-marker";
    await host.runCommand(sid, "plan Keep history straight.");
    await disposeFirst?.();
    const second = createCairnPlugin({ clock: new ManualClock(2_000) });
    const dispose = await second.setup(host.ctx);
    disposers.push(async () => {
      await dispose?.();
    });
    await host.runCommand(sid, "close task 1 done");
    const marker = {
      role: "system",
      content: [{ type: "effort", value: "high" }],
    } as unknown as SessionRequestMessage;
    const event = host.makeContextEvent(sid, [
      marker,
      userMsg("Q1"),
      assistantMsg("A1"),
      userMsg("Q1B"),
      assistantMsg("A1B"),
    ]);
    await host.runContext(event);
    expect(countOf(recordedTexts(host, sid), "Q1B")).toBe(1);
    expect(JSON.stringify(event.messages)).not.toContain("Q1B");
  });

  test("(b) restart–close–restart–close archives the host transcript once, and what is new after it", async () => {
    let stored: unknown[] = [
      { type: "user", text: "Q1" },
      { type: "assistant", content: [{ type: "text", text: "A1" }] },
    ];
    const host = createFakeHost({ sessionContext: async () => stored });
    const sid = "leftover-b";
    const restart = async (at: number) => {
      const plugin = createCairnPlugin({ clock: new ManualClock(at) });
      return plugin.setup(host.ctx);
    };
    let dispose = await restart(1_000);
    await host.runCommand(sid, "plan Keep history straight.");
    await dispose?.();
    dispose = await restart(2_000);
    const out1 = await host.runCommand(sid, "close first");
    await dispose?.();
    stored = [
      ...stored,
      { type: "user", text: "Q2" },
      { type: "assistant", content: [{ type: "text", text: "A2" }] },
    ];
    dispose = await restart(3_000);
    disposers.push(async () => {
      await dispose?.();
    });
    const out2 = await host.runCommand(sid, "close second");
    const ref = (out: string) => out.match(/ref: (cairn:\/\/[^,)\s]+)/)?.[1];
    const archive1 = await host.runTool(sid, "cairn_restore", {
      archiveRef: ref(out1),
    });
    const archive2 = await host.runTool(sid, "cairn_restore", {
      archiveRef: ref(out2),
    });
    expect(archive1).toContain("A1");
    expect(archive2).not.toContain("A1");
    expect(archive2).toContain("Q2");
    expect(archive2).toContain("A2");
    const texts = recordedTexts(host, sid);
    for (const text of ["Q1", "A1", "Q2", "A2"]) {
      expect(countOf(texts, text)).toBe(1);
    }
  });
});

describe("history sync review round 2", () => {
  /** OpenCode restarts; a human closes before any hook (the stored transcript is archived). */
  async function restartThenClose(stored: readonly unknown[], sid: string) {
    const host = createFakeHost({ sessionContext: async () => stored });
    const first = createCairnPlugin({ clock: new ManualClock(1_000) });
    const disposeFirst = await first.setup(host.ctx);
    await host.runCommand(sid, "plan Keep history straight.");
    await disposeFirst?.();
    const second = createCairnPlugin({ clock: new ManualClock(2_000) });
    const dispose = await second.setup(host.ctx);
    disposers.push(async () => {
      await dispose?.();
    });
    const out = await host.runCommand(sid, "close task 1 done");
    expect(out).toContain("ref:");
    return host;
  }

  const MARKER = {
    role: "system",
    content: [{ type: "effort", value: "high" }],
  } as unknown as SessionRequestMessage;

  for (const withMarker of [true, false]) {
    test(`a transcript-archived multi-step reply split by the hook is not a revert across a close (${withMarker ? "with" : "without"} a control marker)`, async () => {
      // OpenCode stores the multi-step reply as ONE assistant message.
      const stored = [
        { type: "user", text: "Q1" },
        {
          type: "assistant",
          content: [
            { type: "text", text: "PRE" },
            {
              type: "tool",
              id: "c1",
              name: "read",
              state: {
                status: "completed",
                input: { path: "a.ts" },
                content: [{ type: "text", text: "FILE" }],
              },
            },
            { type: "text", text: "FINAL" },
          ],
        },
      ];
      const sid = `artefact-${withMarker}`;
      const host = await restartThenClose(stored, sid);
      // The hook's list splits it into call, result and final reply.
      const closedPart = [
        ...(withMarker ? [MARKER] : []),
        userMsg("Q1"),
        {
          role: "assistant",
          content: [
            { type: "text", text: "PRE" },
            {
              type: "tool-call",
              id: "c1",
              name: "read",
              input: { path: "a.ts" },
            },
          ],
        } as unknown as SessionRequestMessage,
        toolResultMsg("c1", "read", "FILE"),
        assistantMsg("FINAL"),
      ];
      let list = [...closedPart, userMsg("Q2")];
      const counts: number[] = [];
      for (let hook = 0; hook < 4; hook += 1) {
        const event = host.makeContextEvent(sid, list.slice());
        await host.runContext(event);
        const sent = JSON.stringify(event.messages);
        expect(sent).not.toContain("FINAL");
        expect(sent).toContain("Q2");
        counts.push(recordedTexts(host, sid).length);
        list = [...list, assistantMsg(`A${hook}`), userMsg(`N${hook}`)];
      }
      expect(withdrawnIds(host, sid)).toHaveLength(0);
      // 2 transcript turns, then Q2, then 2 new turns per hook.
      expect(counts).toEqual([3, 5, 7, 9]);
      expect(countOf(recordedTexts(host, sid), "FINAL")).toBe(0);
    });
  }

  test("a revert across a close, then a close: the next task does not record the reverted-to turns again", async () => {
    const { host, context, close, restore } = await setup();
    const sid = "revert-across-then-close";
    await host.runCommand(sid, "plan Keep history straight.");
    const task1 = [
      userMsg("Q1"),
      assistantMsg("A1"),
      userMsg("Q1B"),
      assistantMsg("A1B"),
    ];
    await context(sid, task1);
    await close(sid, "task 1 done");
    await context(sid, [...task1, userMsg("Q2"), assistantMsg("A2")]);
    const reverted = [
      userMsg("Q1"),
      assistantMsg("A1"),
      userMsg("Q1C"),
      assistantMsg("A1C"),
    ];
    await context(sid, reverted);
    const ref2 = await close(sid, "task 2 done");
    const sent = await context(sid, [...reverted, userMsg("Q3")]);
    expect(sent).not.toContain("Q1C");
    expect(sent).toContain("Q3");
    const texts = recordedTexts(host, sid);
    for (const text of ["Q1C", "A1C", "Q3"]) {
      expect(countOf(texts, text)).toBe(1);
    }
    expect(await restore(sid, ref2)).toContain("A1C");
  });

  test("a human close withdraws nothing, even after a compaction a survivor came through", async () => {
    const { host, context, close, restore, compact } = await setup();
    const sid = "human-close-adopted";
    await host.runCommand(sid, "plan Survive compaction.");
    await context(sid, [
      userMsg("Q0"),
      assistantMsg("A0"),
      userMsg("Q1"),
      assistantMsg("A1"),
    ]);
    // Q2 is recorded by the pre-compaction sync (index 4) and survives the compaction.
    await compact(sid, [
      userMsg("Q0"),
      assistantMsg("A0"),
      userMsg("Q1"),
      assistantMsg("A1"),
      userMsg("Q2"),
    ]);
    const compacted = [userMsg("Q2"), userMsg("<conversation-checkpoint>S")];
    await context(sid, compacted);
    const withdrawnBefore = withdrawnIds(host, sid).length;
    const ref = await close(sid, "done");
    expect(withdrawnIds(host, sid)).toHaveLength(withdrawnBefore);
    expect(occurrences(await restore(sid, ref), "Q2")).toBe(1);
  });

  test("drift: an earlier plugin tagging the latest user message on every request is not a revert", async () => {
    const { host, context, close } = await setup();
    const sid = "drift-tagging";
    await host.runCommand(sid, "plan Coexist with other plugins.");
    await context(sid, [userMsg("Q0"), assistantMsg("A0")]);
    await close(sid, "task 1 done");
    const tag = (text: string) => userMsg(`${text} [tagged]`);
    // Each prompt runs a tool loop (one request per step); the latest prompt is tagged.
    const history: SessionRequestMessage[] = [
      userMsg("Q0"),
      assistantMsg("A0"),
    ];
    for (let i = 1; i <= 3; i += 1) {
      const exchange = [
        assistantToolCallMsg(`c${i}`, "read", { path: `f${i}` }),
        toolResultMsg(`c${i}`, "read", `F${i}`),
      ];
      const sent1 = await context(sid, [...history, tag(`Q${i}`)]);
      expect(sent1).not.toContain('"A0"');
      await context(sid, [...history, tag(`Q${i}`), ...exchange]);
      history.push(userMsg(`Q${i}`), ...exchange, assistantMsg(`A${i}`));
    }
    await context(sid, [...history, tag("Q4")]);
    expect(withdrawnIds(host, sid)).toHaveLength(0);
    const texts = recordedTexts(host, sid);
    for (const i of [1, 2, 3, 4]) {
      expect(countOf(texts, `Q${i} [tagged]`)).toBe(1);
      expect(countOf(texts, `Q${i}`)).toBe(0);
    }
    expect(countOf(texts, "Q0")).toBe(1);
  });

  test("drift: old tool outputs cleared in place (closed and active tasks) are not a revert or a new era", async () => {
    const { host, context } = await setup();
    const sid = "drift-cleared-outputs";
    await host.runCommand(sid, "plan Coexist with output pruning.");
    // Task 1 ends with its tool exchange, so the clear is seen inside the closed task.
    const task1 = [
      userMsg("Q1"),
      assistantToolCallMsg("c1", "read", { path: "a.ts" }),
      toolResultMsg("c1", "read", "BIG OUTPUT 1"),
    ];
    await context(sid, task1);
    await host.runCommand(sid, "close task 1 done");
    const task2 = [
      userMsg("Q2"),
      assistantToolCallMsg("c2", "read", { path: "b.ts" }),
      toolResultMsg("c2", "read", "BIG OUTPUT 2"),
      assistantMsg("A2"),
    ];
    await context(sid, [...task1, ...task2]);
    const cleared = (msgs: SessionRequestMessage[], id: string) =>
      msgs.map((m) =>
        m.role === "tool"
          ? toolResultMsg(id, "read", "[Old tool result content cleared]")
          : m,
      );
    const sent = await context(sid, [
      ...cleared(task1, "c1"),
      ...cleared(task2, "c2"),
      userMsg("Q3"),
    ]);
    expect(sent).not.toContain('"Q1"');
    expect(sent).toContain("Q3");
    expect(withdrawnIds(host, sid)).toHaveLength(0);
    expect(cursorOf(host, sid).turnSeqFloor ?? 0).toBe(0);
    const texts = recordedTexts(host, sid);
    for (const text of ["Q1", "Q2", "A2", "Q3"]) {
      expect(countOf(texts, text)).toBe(1);
    }
  });

  test("a lost close-cursor write with no close-final reply keeps the unseen reply out of the next task", async () => {
    quietWarnings();
    const { host, context } = await setup();
    const sid = "lost-close-write-no-final";
    await host.runCommand(sid, "plan Keep history straight.");
    await context(sid, [userMsg("Q1")]);
    const failing = failCursorWrites(host);
    failing.on = true;
    await host.runCommand(sid, "close task 1 done");
    failing.on = false;
    const sent = await context(sid, [
      userMsg("Q1"),
      assistantMsg("A1-UNSEEN"),
      userMsg("Q2"),
    ]);
    expect(sent).not.toContain("A1-UNSEEN");
    expect(countOf(recordedTexts(host, sid), "A1-UNSEEN")).toBe(0);
  });
});

describe("history sync review round 3", () => {
  const MARKER_FREE_STORED = [
    { type: "user", text: "Q1" },
    {
      type: "assistant",
      content: [
        { type: "text", text: "PRE" },
        {
          type: "tool",
          id: "c1",
          name: "read",
          state: {
            status: "completed",
            input: { path: "a.ts" },
            content: [{ type: "text", text: "FILE" }],
          },
        },
        { type: "text", text: "FINAL" },
      ],
    },
  ];
  const SPLIT_REPLY = [
    userMsg("Q1"),
    {
      role: "assistant",
      content: [
        { type: "text", text: "PRE" },
        { type: "tool-call", id: "c1", name: "read", input: { path: "a.ts" } },
      ],
    } as unknown as SessionRequestMessage,
    toolResultMsg("c1", "read", "FILE"),
    assistantMsg("FINAL"),
  ];

  test("a real revert after drift withdraws only from the revert, keeping the drifted turns (and their original output)", async () => {
    const { host, context, close, restore } = await setup();
    const sid = "revert-after-drift";
    await host.runCommand(sid, "plan Keep history straight.");
    await context(sid, [userMsg("Q0"), assistantMsg("A0")]);
    await close(sid, "task 1 done");
    const head = [userMsg("Q0"), assistantMsg("A0")];
    const task = (output: string) => [
      userMsg("Q1"),
      assistantToolCallMsg("c1", "read", { path: "a.ts" }),
      toolResultMsg("c1", "read", output),
      assistantMsg("A1"),
      userMsg("Q2"),
      assistantMsg("A2"),
    ];
    await context(sid, [...head, ...task("BIG1"), userMsg("Q3")]);
    // OpenCode clears c1's output; the user reverts Q3 and retypes it.
    await context(sid, [...head, ...task("[cleared]"), userMsg("Q3-NEW")]);
    expect(withdrawnIds(host, sid)).toHaveLength(1);
    const ref = await close(sid, "task 2 done");
    const archive = await restore(sid, ref);
    expect(archive).toContain("BIG1");
    expect(archive).not.toContain("[cleared]");
    expect(archive).toContain("Q3-NEW");
    const texts = recordedTexts(host, sid);
    for (const text of ["Q1", "A1", "Q2", "A2", "Q3-NEW"]) {
      expect(countOf(texts, text)).toBe(1);
    }
  });

  test("tagged-prompt drift at the start of a session without a close is not a new era", async () => {
    const { host, context } = await setup();
    const sid = "drift-at-start";
    await host.runCommand(sid, "plan Coexist with other plugins.");
    await context(sid, [
      userMsg("Q1 [t]"),
      assistantToolCallMsg("c1", "read", { path: "a" }),
      toolResultMsg("c1", "read", "F1"),
    ]);
    await context(sid, [
      userMsg("Q1"),
      assistantToolCallMsg("c1", "read", { path: "a" }),
      toolResultMsg("c1", "read", "F1"),
      assistantMsg("A1"),
      userMsg("Q2 [t]"),
    ]);
    expect(cursorOf(host, sid).turnSeqFloor ?? 0).toBe(0);
    expect(withdrawnIds(host, sid)).toHaveLength(0);
    const texts = recordedTexts(host, sid);
    expect(countOf(texts, "Q1 [t]")).toBe(1);
    expect(countOf(texts, "Q1")).toBe(0);
    expect(countOf(texts, "A1")).toBe(1);
  });

  test("a tagged first prompt with a plain reply (no close) is not a new era and records each prompt once", async () => {
    const { host, context, close, restore } = await setup();
    const sid = "tagged-first-plain";
    await host.runCommand(sid, "plan Coexist with other plugins.");
    await context(sid, [userMsg("Q1 [t]")]);
    await context(sid, [userMsg("Q1"), assistantMsg("A1"), userMsg("Q2 [t]")]);
    expect(cursorOf(host, sid).turnSeqFloor ?? 0).toBe(0);
    const archive = await restore(sid, await close(sid, "done"));
    expect(occurrences(archive, "Q1")).toBe(1);
    expect(occurrences(archive, "A1")).toBe(1);
  });

  test("after a transcript-archived close, a revert in the active task keeps the closed task pruned", async () => {
    const host = createFakeHost({
      sessionContext: async () => MARKER_FREE_STORED,
    });
    const first = createCairnPlugin({ clock: new ManualClock(1_000) });
    const disposeFirst = await first.setup(host.ctx);
    const sid = "transcript-close-then-revert";
    await host.runCommand(sid, "plan Keep history straight.");
    await disposeFirst?.();
    const second = createCairnPlugin({ clock: new ManualClock(2_000) });
    const dispose = await second.setup(host.ctx);
    disposers.push(async () => {
      await dispose?.();
    });
    await host.runCommand(sid, "close task 1 done");
    const hook = async (messages: SessionRequestMessage[]) => {
      const event = host.makeContextEvent(sid, messages.slice());
      await host.runContext(event);
      return JSON.stringify(event.messages);
    };
    await hook([...SPLIT_REPLY, userMsg("Q2")]);
    await hook([
      ...SPLIT_REPLY,
      userMsg("Q2"),
      assistantMsg("A2"),
      userMsg("Q3"),
    ]);
    const sent = await hook([
      ...SPLIT_REPLY,
      userMsg("Q2"),
      assistantMsg("A2"),
      userMsg("Q3-NEW"),
    ]);
    expect(sent).not.toContain("FINAL");
    expect(cursorOf(host, sid).activeTaskStartIndex).toBe(4);
    expect(withdrawnIds(host, sid)).toHaveLength(1);
    const texts = recordedTexts(host, sid);
    expect(countOf(texts, "FINAL")).toBe(0);
    for (const text of ["Q2", "A2", "Q3-NEW"]) {
      expect(countOf(texts, text)).toBe(1);
    }
  });

  test("a lost cursor write on the hook that handled a revert across a close: the next hooks take the boundary from the log", async () => {
    quietWarnings();
    const { host, context } = await setup();
    const sid = "lost-write-after-revert-across";
    await host.runCommand(sid, "plan Keep history straight.");
    const task1 = [
      userMsg("Q1"),
      assistantMsg("A1"),
      userMsg("Q1B"),
      assistantMsg("A1B"),
    ];
    await context(sid, task1);
    await host.runCommand(sid, "close task 1 done");
    await context(sid, [...task1, userMsg("Q2"), assistantMsg("A2")]);
    const failing = failCursorWrites(host);
    failing.on = true;
    await context(sid, [userMsg("Q1"), assistantMsg("A1"), userMsg("Q1C")]);
    failing.on = false;
    const reverted = [
      userMsg("Q1"),
      assistantMsg("A1"),
      userMsg("Q1C"),
      assistantMsg("A1C"),
      userMsg("Q5"),
    ];
    const sent1 = await context(sid, reverted);
    const sent2 = await context(sid, [
      ...reverted,
      assistantMsg("A5"),
      userMsg("Q6"),
    ]);
    for (const sent of [sent1, sent2]) {
      expect(sent).toContain("Q1C");
      expect(sent).not.toContain('"A1"');
    }
    expect(cursorOf(host, sid).activeTaskStartIndex).toBe(2);
    const texts = recordedTexts(host, sid);
    for (const text of ["Q1C", "A1C", "Q5", "A5", "Q6"]) {
      expect(countOf(texts, text)).toBe(1);
    }
    // Only the active task's Q2 and A2 were withdrawn (by the revert).
    expect(withdrawnIds(host, sid)).toHaveLength(2);
  });

  test("a converter change with a compaction pending resolves the compaction first (a new era) and records the compacted list", async () => {
    const { storage } = createMemoryStorage();
    const manager = new CairnSessionManager({
      store: new OpenCodeStorageSessionStore(storage),
      summarizer: new OpenCodeSummarizer(),
      pluginOptions: {},
    });
    const sid = "adoption-with-compaction";
    const session = await manager.getOrOpen(sid, "anthropic/claude-sonnet-5-5");
    await session.updatePlan("Survive compaction.", "Plan");
    const first = await projectOpenCodeContext({
      session,
      event: makeEvent(sid, [
        userMsg("Q1"),
        assistantMsg("A1"),
        userMsg("Q2"),
        assistantMsg("A2"),
      ]),
      cursor: await manager.loadCursor(sid),
      options: {},
      nowMs: 1_000,
    });
    const event = makeEvent(sid, [
      userMsg("<conversation-checkpoint>S"),
      userMsg("Q3"),
    ]);
    const next = await projectOpenCodeContext({
      session,
      event,
      cursor: { ...first.cursor, compactionPending: true },
      options: {},
      nowMs: 2_000,
      converterVersion: 2,
    });
    expect(next.cursor.turnSeqFloor).toBe(4);
    expect(next.cursor.activeTaskStartIndex).toBe(0);
    expect(JSON.stringify(event.messages)).toContain("Q3");
    const texts = [...session.state.turns.values()].map((t) =>
      t.turnGroup.kind === "tool_exchange"
        ? ""
        : t.turnGroup.content.map((b) => b.text).join("\n"),
    );
    expect(texts.slice(4)).toEqual(["<conversation-checkpoint>S", "Q3"]);
  });
});

describe("another converter's log on the close and pre-compaction paths", () => {
  test("a close on another converter's log reconciles it (no era cut) and writes the running version", async () => {
    const { host, context, close, restore } = await setup();
    const sid = "adoption-on-close";
    await host.runCommand(sid, "plan Adopt old logs.");
    await context(sid, [userMsg("Q1"), assistantMsg("A1")]);
    host.storage.set(`cairn:cursor:${sid}`, {
      ...cursorOf(host, sid),
      converterVersion: 7,
    });
    const ref1 = await close(sid, "task 1 done");
    const cursor = cursorOf(host, sid);
    expect(cursor.turnSeqFloor ?? 0).toBe(0);
    expect(cursor.converterVersion).toBe(OPENCODE_CONVERTER_VERSION);
    const sent = await context(sid, [
      userMsg("Q1"),
      assistantMsg("A1"),
      userMsg("Q2"),
    ]);
    expect(sent).not.toContain('"A1"');
    expect(await restore(sid, ref1)).toContain("A1");
    const texts = recordedTexts(host, sid);
    for (const text of ["Q1", "A1", "Q2"]) {
      expect(countOf(texts, text)).toBe(1);
    }
  });

  test("a pre-compaction sync on another converter's log reconciles it (no era cut)", async () => {
    const { host, context, compact } = await setup();
    const sid = "adoption-on-compaction";
    await host.runCommand(sid, "plan Adopt old logs.");
    await context(sid, [userMsg("Q1"), assistantMsg("A1")]);
    host.storage.set(`cairn:cursor:${sid}`, {
      ...cursorOf(host, sid),
      converterVersion: 7,
    });
    await compact(sid, [userMsg("Q1"), assistantMsg("A1"), userMsg("Q2")]);
    const cursor = cursorOf(host, sid);
    expect(cursor.turnSeqFloor ?? 0).toBe(0);
    expect(cursor.converterVersion).toBe(OPENCODE_CONVERTER_VERSION);
    expect(cursor.compactionPending).toBe(true);
    expect(countOf(recordedTexts(host, sid), "Q2")).toBe(1);
  });
});

describe("history sync review round 4: compaction resolution", () => {
  test("(a) a compacted list whose survivor matches the active task's first turn is a new era, not a shorter list", async () => {
    const { host, context, close, compact } = await setup();
    const sid = "round4-a";
    await host.runCommand(sid, "plan Survive compaction.");
    await context(sid, [userMsg("Q0"), assistantMsg("A0")]);
    await close(sid, "task 1 done");
    const head = [userMsg("Q0"), assistantMsg("A0")];
    const task2 = [userMsg("continue"), assistantMsg("B1"), userMsg("Q3")];
    await context(sid, [...head, ...task2]);
    await compact(sid, [...head, ...task2, assistantMsg("B3")]);
    const compacted = [
      userMsg("<conversation-checkpoint>S1"),
      userMsg("continue"),
    ];
    const sent = await context(sid, compacted);
    expect(sent).toContain("S1");
    expect(cursorOf(host, sid).turnSeqFloor).toBeGreaterThan(0);
    await context(sid, [...compacted, assistantMsg("C1"), userMsg("Q4")]);
    expect(withdrawnIds(host, sid)).toHaveLength(0);
    const texts = recordedTexts(host, sid);
    for (const text of [
      "<conversation-checkpoint>S1",
      "B1",
      "Q3",
      "B3",
      "C1",
      "Q4",
    ]) {
      expect(countOf(texts, text)).toBe(1);
    }
  });

  test("(b) two compactions, each followed by the same prompt: two new eras, nothing withdrawn", async () => {
    const { host, context, compact } = await setup();
    const sid = "round4-b";
    await host.runCommand(sid, "plan Survive compaction.");
    const before = [userMsg("Q1"), assistantMsg("A1"), userMsg("Q2")];
    await context(sid, before);
    await compact(sid, [...before, assistantMsg("A2")]);
    const era1 = [userMsg("<conversation-checkpoint>S1"), userMsg("continue")];
    await context(sid, era1);
    const floor1 = cursorOf(host, sid).turnSeqFloor ?? 0;
    expect(floor1).toBeGreaterThan(0);
    await context(sid, [...era1, assistantMsg("A3"), userMsg("Q4")]);
    await compact(sid, [
      ...era1,
      assistantMsg("A3"),
      userMsg("Q4"),
      assistantMsg("A4"),
    ]);
    const era2 = [userMsg("<conversation-checkpoint>S2"), userMsg("continue")];
    const sent = await context(sid, era2);
    expect(sent).toContain("S2");
    expect(cursorOf(host, sid).turnSeqFloor ?? 0).toBeGreaterThan(floor1);
    const texts = recordedTexts(host, sid);
    for (const text of ["<conversation-checkpoint>S2", "A3", "A4"]) {
      expect(countOf(texts, text)).toBe(1);
    }
    expect(withdrawnIds(host, sid)).toHaveLength(0);
  });

  test("(c) a model close on the first prompt, then a compaction: the checkpoint is a new era and shown", async () => {
    const { host, context, compact } = await setup({
      controllerMode: "autonomous",
    });
    const sid = "round4-c";
    await host.runCommand(sid, "plan Survive compaction.");
    const msgs = [userMsg("Q0"), assistantMsg("A0"), userMsg("Q1")];
    await context(sid, msgs);
    const out = await host.runTool(sid, "cairn_close_task", {
      stubLine: "task 0 done",
    });
    await compact(sid, [
      ...msgs,
      assistantToolCallMsg("k1", "cairn_close_task", {
        stubLine: "task 0 done",
      }),
      toolResultMsg("k1", "cairn_close_task", out),
    ]);
    const sent = await context(sid, [
      userMsg("<conversation-checkpoint>S1"),
      userMsg("Q1"),
    ]);
    expect(sent).toContain("S1");
    expect(cursorOf(host, sid).turnSeqFloor ?? 0).toBeGreaterThan(0);
    expect(
      countOf(recordedTexts(host, sid), "<conversation-checkpoint>S1"),
    ).toBe(1);
  });

  test("a lost cursor write on the hook that resolved a compaction: the next hook records nothing twice", async () => {
    quietWarnings();
    const { host, context, compact } = await setup();
    const sid = "round4-lost-resolution";
    await host.runCommand(sid, "plan Survive compaction.");
    const before = [userMsg("Q1"), assistantMsg("A1"), userMsg("Q2")];
    await context(sid, before);
    await compact(sid, [...before, assistantMsg("A2")]);
    const failing = failCursorWrites(host);
    failing.on = true;
    const compacted = [userMsg("<conversation-checkpoint>S"), userMsg("Q3")];
    await context(sid, compacted);
    failing.on = false;
    await context(sid, [...compacted, assistantMsg("A3"), userMsg("Q4")]);
    const texts = recordedTexts(host, sid);
    for (const text of ["<conversation-checkpoint>S", "Q3", "A3", "Q4"]) {
      expect(countOf(texts, text)).toBe(1);
    }
    expect(withdrawnIds(host, sid)).toHaveLength(0);
    expect(cursorOf(host, sid).compactionPending).toBeUndefined();
  });

  test("a revert across a close whose new prompt repeats the active task's first prompt is not anchored inside the closed task", async () => {
    const { host, context, close } = await setup();
    const sid = "round4-repeated-prompt";
    await host.runCommand(sid, "plan Keep history straight.");
    const task1 = [
      userMsg("continue"),
      assistantMsg("A1"),
      userMsg("Q1B"),
      assistantMsg("A1B"),
    ];
    await context(sid, task1);
    await close(sid, "task 1 done");
    await context(sid, [...task1, userMsg("continue"), assistantMsg("B1")]);
    // Revert to before Q1B (inside the closed task) and type something new.
    const sent = await context(sid, [
      userMsg("continue"),
      assistantMsg("A1"),
      userMsg("X"),
    ]);
    expect(sent).toContain("X");
    expect(sent).not.toContain('"A1"');
    expect(cursorOf(host, sid).activeTaskStartIndex).toBe(2);
    expect(countOf(recordedTexts(host, sid), "A1")).toBe(1);
  });

  test("right after a human close, a revert into the closed task records the new prompt as the next task's start", async () => {
    const { host, context, close } = await setup();
    const sid = "round4-revert-empty-active";
    await host.runCommand(sid, "plan Keep history straight.");
    await context(sid, [
      userMsg("Q1"),
      assistantMsg("A1"),
      userMsg("Q1B"),
      assistantMsg("A1B"),
    ]);
    await close(sid, "task 1 done");
    const sent = await context(sid, [
      userMsg("Q1"),
      assistantMsg("A1"),
      userMsg("Q1C"),
    ]);
    expect(sent).toContain("Q1C");
    expect(sent).not.toContain('"A1"');
    expect(cursorOf(host, sid).activeTaskStartIndex).toBe(2);
    expect(countOf(recordedTexts(host, sid), "Q1C")).toBe(1);
    expect(countOf(recordedTexts(host, sid), "A1")).toBe(1);
  });

  test("a compaction right after a human close with no user message in view records nothing into the next task", async () => {
    const { host, context, close, compact } = await setup();
    const sid = "round4-no-user-in-view";
    await host.runCommand(sid, "plan Survive compaction.");
    await context(sid, [userMsg("Q1")]);
    await close(sid, "task 1 done");
    await compact(sid, [assistantMsg("ORPHAN")]);
    expect(countOf(recordedTexts(host, sid), "ORPHAN")).toBe(0);
  });
});

describe("history sync final round", () => {
  test("a lost compaction-hook cursor write after a one-message task: the compacted list is a new era, the checkpoint recorded and shown", async () => {
    quietWarnings();
    const { host, context, close, compact } = await setup();
    const sid = "final-lost-flag";
    await host.runCommand(sid, "plan Survive compaction.");
    await context(sid, [userMsg("P")]);
    await close(sid, "task 1 done");
    const list = [
      userMsg("P"),
      userMsg("U1"),
      assistantMsg("A1"),
      userMsg("U2"),
      assistantMsg("A2"),
    ];
    await context(sid, list);
    const failing = failCursorWrites(host);
    failing.on = true;
    await compact(sid, list);
    failing.on = false;
    const sent = await context(sid, [
      userMsg("<conversation-checkpoint>S"),
      userMsg("U3"),
    ]);
    expect(sent).toContain("<conversation-checkpoint>S");
    expect(withdrawnIds(host, sid)).toHaveLength(0);
    expect(cursorOf(host, sid).turnSeqFloor ?? 0).toBeGreaterThan(0);
    expect(
      countOf(recordedTexts(host, sid), "<conversation-checkpoint>S"),
    ).toBe(1);
  });

  test("the recovery cut after a lost compaction-resolution write is reported as a new era", async () => {
    const { storage } = createMemoryStorage();
    const manager = new CairnSessionManager({
      store: new OpenCodeStorageSessionStore(storage),
      summarizer: new OpenCodeSummarizer(),
      pluginOptions: {},
    });
    const sid = "final-recovery-cut";
    const session = await manager.getOrOpen(sid, "anthropic/claude-sonnet-5-5");
    await session.updatePlan("Survive compaction.", "Plan");
    const first = await projectOpenCodeContext({
      session,
      event: makeEvent(sid, [userMsg("Q1"), assistantMsg("A1"), userMsg("Q2")]),
      cursor: await manager.loadCursor(sid),
      options: {},
      nowMs: 1_000,
    });
    const pending = { ...first.cursor, compactionPending: true as const };
    const compacted = [userMsg("<conversation-checkpoint>S"), userMsg("Q3")];
    // The hook that resolves it records the new era; its cursor write is lost.
    await projectOpenCodeContext({
      session,
      event: makeEvent(sid, compacted),
      cursor: pending,
      options: {},
      nowMs: 2_000,
    });
    const sync = await syncHostHistory({
      session,
      visible: [...compacted, assistantMsg("A3")],
      cursor: pending,
      nowMs: 3_000,
      resolveCompaction: true,
      advanceFallback: "keep",
    });
    expect(sync.eraChanged).toBe(true);
    expect(sync.turnSeqFloor).toBe(3);
    expect(sync.recordedCount).toBe(1);
  });
});

describe("history sync: reverts on another converter's log, closed survivors", () => {
  test("C1: after a hook on another converter's log, retyping the active task's first prompt is a revert", async () => {
    const { storage } = createMemoryStorage();
    const manager = new CairnSessionManager({
      store: new OpenCodeStorageSessionStore(storage),
      summarizer: new OpenCodeSummarizer(),
      pluginOptions: {},
    });
    const sid = "c1-adoption-revert";
    const session = await manager.getOrOpen(sid, "anthropic/claude-sonnet-5-5");
    await session.updatePlan("Adopt old logs.", "Plan");
    const project = async (
      messages: SessionRequestMessage[],
      cursor: OpenCodeSessionCursor,
      nowMs: number,
    ) =>
      (
        await projectOpenCodeContext({
          session,
          event: makeEvent(sid, messages),
          cursor,
          options: {},
          nowMs,
        })
      ).cursor;
    const c1 = await project(
      [userMsg("Q1"), assistantMsg("A1")],
      await manager.loadCursor(sid),
      1_000,
    );
    // The next hook reconciles a log written by converter version 2 (no era cut).
    const c2 = await project(
      [
        userMsg("Q1"),
        assistantMsg("A1"),
        userMsg("Q2"),
        assistantMsg("A2"),
        userMsg("Q3"),
      ],
      { ...c1, converterVersion: 2 },
      2_000,
    );
    expect(c2.turnSeqFloor).toBe(0);
    const c3 = await project(
      [userMsg("Q1"), assistantMsg("A1"), userMsg("Q2X")],
      c2,
      3_000,
    );
    expect(c3.turnSeqFloor).toBe(0);
    const withdrawn = [...session.state.turns.values()].filter(
      (t) => t.withdrawn === true,
    );
    expect(withdrawn).toHaveLength(3);
  });

  test("C2: after a close on another converter's log, a revert of the next task's first prompt keeps the closed task pruned", async () => {
    const { host, context, close, restore } = await setup();
    const sid = "c2-close-adoption-revert";
    await host.runCommand(sid, "plan Adopt old logs.");
    await context(sid, [userMsg("Q1"), assistantMsg("A1")]);
    host.storage.set(`cairn:cursor:${sid}`, {
      ...cursorOf(host, sid),
      converterVersion: 7,
    });
    await close(sid, "task 1 done");
    const base = [userMsg("Q1"), assistantMsg("A1")];
    await context(sid, [...base, userMsg("Q2")]);
    await context(sid, [
      ...base,
      userMsg("Q2"),
      assistantMsg("A2"),
      userMsg("Q3"),
    ]);
    const sent = await context(sid, [...base, userMsg("Q2X")]);
    expect(sent).not.toContain('"A1"');
    expect(sent).toContain("Q2X");
    expect(withdrawnIds(host, sid)).toHaveLength(3);
    const archive2 = await restore(sid, await close(sid, "task 2 done"));
    expect(archive2).toContain("Q2X");
    for (const gone of ["Q3", "A2", "A1"]) {
      expect(archive2).not.toContain(gone);
    }
  });

  test("S1: a survivor whose old copy is in a closed task is archived once", async () => {
    const { host, context, close, compact } = await setup();
    const sid = "s1-closed-survivor";
    await host.runCommand(sid, "plan Survive compaction.");
    await context(sid, [userMsg("Q1"), assistantMsg("A1")]);
    // The pre-compaction sync records Q2; a human close follows before any hook.
    await compact(sid, [userMsg("Q1"), assistantMsg("A1"), userMsg("Q2")]);
    await close(sid, "task 1 done");
    const compacted = [userMsg("Q2"), userMsg("<conversation-checkpoint>S")];
    await context(sid, compacted);
    await context(sid, [...compacted, assistantMsg("A2")]);
    const texts = recordedTexts(host, sid);
    expect(countOf(texts, "Q2")).toBe(1);
    expect(countOf(texts, "<conversation-checkpoint>S")).toBe(1);
    expect(countOf(texts, "A2")).toBe(1);
    expect(withdrawnIds(host, sid)).toHaveLength(0);
  });
});
