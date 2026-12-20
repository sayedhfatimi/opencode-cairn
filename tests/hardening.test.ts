import { describe, expect, test } from "bun:test";
import type {
  SessionContext,
  SessionRequestMessage,
} from "@opencode/plugin/promise/session";
import { ManualClock } from "@sayedhfatimi/cairn/adapters/memory";
import type { ArchiveRef } from "@sayedhfatimi/cairn/core";
import { executeCairnCommand } from "../src/commands.js";
import {
  convertOpenCodeMessagesToTurns,
  projectOpenCodeContext,
  renderCairnSystemPartsFromSnapshot,
  snapToAtomicBoundary,
} from "../src/projector.js";
import { OpenCodeSummarizer } from "../src/provider-bridge.js";
import {
  CairnSessionManager,
  formatInspection,
  toCairnSessionId,
} from "../src/session-manager.js";
import { OpenCodeStorageSessionStore } from "../src/storage-store.js";
import { registerCairnTools } from "../src/tools.js";
import type { StorageLike } from "../src/types.js";

function createMemoryStorage(): {
  readonly storage: StorageLike;
  readonly map: Map<string, unknown>;
} {
  const map = new Map<string, unknown>();
  return {
    map,
    storage: {
      get: async (key) => map.get(key),
      set: async (key, value) => {
        map.set(key, structuredClone(value));
      },
      remove: async (key) => {
        map.delete(key);
      },
    },
  };
}

function userMsg(text: string): SessionRequestMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
  } as unknown as SessionRequestMessage;
}

function assistantMsg(text: string): SessionRequestMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
  } as unknown as SessionRequestMessage;
}

function assistantToolCallMsg(
  id: string,
  name: string,
  input: unknown,
): SessionRequestMessage {
  return {
    role: "assistant",
    content: [
      { type: "text", text: `Calling ${name}` },
      { type: "tool-call", id, name, input },
    ],
  } as unknown as SessionRequestMessage;
}

function makeEvent(
  sessionID: string,
  messages: SessionRequestMessage[],
): SessionContext {
  return {
    sessionID,
    agent: "build",
    model: { providerID: "anthropic", id: "claude-sonnet-4-6" },
    system: [{ type: "text", text: "OpenCode System" }],
    messages: messages.slice(),
    options: {},
    tools: {},
  } as unknown as SessionContext;
}

describe("opencode-cairn audit hardening", () => {
  test("history shrinkage (compaction/revert) resets cursor cleanly without Duplicate TurnId or empty event.messages", async () => {
    const { storage } = createMemoryStorage();
    const store = new OpenCodeStorageSessionStore(storage);
    const clock = new ManualClock(1_000);
    const manager = new CairnSessionManager({
      store,
      summarizer: new OpenCodeSummarizer(),
      pluginOptions: {},
      clock,
    });

    const sid = "sess-compact-shrink";
    const session = await manager.getOrOpen(sid, "anthropic/claude-sonnet-4-6");
    await session.updatePlan("Survive OpenCode compaction", "Plan");

    const preCompact = [
      userMsg("Turn 1"),
      assistantMsg("Reply 1"),
      userMsg("Turn 2"),
      assistantMsg("Reply 2"),
      userMsg("Turn 3"),
    ];
    const ev1 = makeEvent(sid, preCompact);
    const r1 = await projectOpenCodeContext({
      session,
      event: ev1,
      cursor: await manager.loadCursor(sid),
      options: {},
      nowMs: clock.advance(1_000),
    });
    await manager.saveCursor(sid, r1.cursor);

    // Simulate OpenCode compaction shrinking transcript from 5 msgs to 2 msgs
    const postCompact = [
      userMsg("[Compacted summary]"),
      userMsg("Continue task"),
    ];
    const ev2 = makeEvent(sid, postCompact);
    const r2 = await projectOpenCodeContext({
      session,
      event: ev2,
      cursor: await manager.loadCursor(sid),
      options: {},
      nowMs: clock.advance(1_000),
    });
    await manager.saveCursor(sid, r2.cursor);

    expect(ev2.messages.length).toBeGreaterThan(0);
    expect(r2.cursor.activeTaskStartIndex).toBe(0);
    expect(r2.cursor.nextTurnSeq).toBeGreaterThan(r1.cursor.nextTurnSeq ?? 0);
  });

  test("closeAndAdvanceTask syncs trailing final assistant reply for lossless cairn_restore and warns on pending proposals", async () => {
    const { storage } = createMemoryStorage();
    const store = new OpenCodeStorageSessionStore(storage);
    const clock = new ManualClock(1_000);
    const manager = new CairnSessionManager({
      store,
      summarizer: new OpenCodeSummarizer(),
      pluginOptions: {},
      clock,
      fetchTrailingAssistantText: async () =>
        "FINAL_CONCLUSION_42: All migrations passed.",
    });

    const sid = "sess/with/slashes";
    const session = await manager.getOrOpen(sid, "anthropic/claude-sonnet-4-6");
    await session.updatePlan("Archive final reply", "Plan");
    await session.proposePin({ kind: "distilled", content: "Unapproved note" });

    // Only user prompt was seen by context hook before model produced final reply
    const ev1 = makeEvent(sid, [userMsg("Run migrations")]);
    const r1 = await projectOpenCodeContext({
      session,
      event: ev1,
      cursor: await manager.loadCursor(sid),
      options: {},
      nowMs: clock.advance(1_000),
    });
    await manager.saveCursor(sid, r1.cursor);

    const closeMsg = await executeCairnCommand(
      manager,
      sid,
      "close Task 1 migrations done",
    );
    expect(closeMsg).toContain("Warning: 1 pending proposal");

    const stub = [...session.state.stubs.values()][0];
    const ref = stub?.archiveRefs[0] as ArchiveRef;
    expect(ref).toBeDefined();
    const restoreId = await session.restore(ref);
    const restored = session.state.restoredSpans.find(
      (s) => s.restoreId === restoreId,
    );
    expect(restored?.content).toContain("FINAL_CONCLUSION_42");
  });

  test("parallel tool calls serialize via runExclusive, validate empty inputs, and read-only inspect leaves unused sessions inactive", async () => {
    const { storage, map } = createMemoryStorage();
    const store = new OpenCodeStorageSessionStore(storage);
    const manager = new CairnSessionManager({
      store,
      summarizer: new OpenCodeSummarizer(),
      pluginOptions: {},
    });

    // Read-only inspect and typo commands do NOT pollute storage
    const inspectInactive = await executeCairnCommand(
      manager,
      "unused-sess",
      "inspect",
    );
    expect(inspectInactive).toContain("inactive");
    expect(map.size).toBe(0);
    await executeCairnCommand(manager, "unused-sess", "unknown-cmd");
    expect(map.size).toBe(0);

    // Register tools and invoke 3 concurrent tool calls on one session
    const registered = new Map<
      string,
      (
        input: unknown,
        ctx: { readonly sessionID: string },
      ) => Promise<{ readonly content: string }>
    >();
    registerCairnTools(
      {
        add: (def: {
          readonly name: string;
          readonly execute: (
            input: unknown,
            ctx: { readonly sessionID: string },
          ) => Promise<{ readonly content: string }>;
        }) => {
          registered.set(def.name, def.execute);
        },
      } as never,
      manager,
    );

    const proposePin = registered.get("cairn_propose_pin");
    const proposeLesson = registered.get("cairn_propose_lesson");
    const proposePlan = registered.get("cairn_propose_plan_update");
    if (!proposePin || !proposeLesson || !proposePlan) {
      throw new Error("Expected cairn tools to be registered");
    }

    // Empty inputs rejected cleanly
    expect(
      (await proposePin({ content: "   " }, { sessionID: "par-sess" })).content,
    ).toContain("Error:");
    expect(
      (await proposeLesson({ content: "" }, { sessionID: "par-sess" })).content,
    ).toContain("Error:");

    // Parallel mutations succeed with zero ConcurrencyConflictError
    const [p1, p2, p3] = await Promise.all([
      proposePin({ content: "Pin A" }, { sessionID: "par-sess" }),
      proposeLesson({ content: "Lesson B" }, { sessionID: "par-sess" }),
      proposePlan(
        { content: "Plan C", reason: "Need C" },
        { sessionID: "par-sess" },
      ),
    ]);
    expect(p1.content).toContain("Proposed Pin");
    expect(p2.content).toContain("Proposed Lesson");
    expect(p3.content).toContain("Proposed Living Plan");

    // Multiline /cairn plan + lesson displayed in formatInspection
    await executeCairnCommand(manager, "par-sess", "plan\nLine 1\nLine 2");
    await executeCairnCommand(
      manager,
      "par-sess",
      "lesson Always verify SQLite migrations.",
    );
    const { snapshot, cursor } = await manager.inspect("par-sess");
    const formatted = formatInspection(snapshot, cursor);
    expect(formatted).toContain("Active Lessons (Zone 3):");
    expect(formatted).toContain("Always verify SQLite migrations.");

    // Snapshot saved & cleared cleanly on reset
    const sess = await manager.getOrOpen("par-sess");
    await sess.saveSnapshot();
    expect(
      await store.loadSnapshot(toCairnSessionId("par-sess")),
    ).not.toBeNull();
    await executeCairnCommand(manager, "par-sess", "reset");
    expect(await store.loadSnapshot(toCairnSessionId("par-sess"))).toBeNull();
    expect(await store.exists(toCairnSessionId("par-sess"))).toBe(false);
  });

  test("blocked ColdCacheConfirmation preserves Zones 2-3 and Stage-1 masks, unpaired aborted tool calls never wedge sync, and Zone 4 merges into trailing user message", async () => {
    const { storage } = createMemoryStorage();
    const store = new OpenCodeStorageSessionStore(storage);
    const clock = new ManualClock(1_000);
    const manager = new CairnSessionManager({
      store,
      summarizer: new OpenCodeSummarizer(),
      pluginOptions: {
        coldCacheMode: "confirm",
        defaultCacheTTLMs: 5_000,
        budget: { coldCacheThresholdTokens: 1 },
      },
      clock,
    });

    const sid = "sess-blocked-preserve";
    const session = await manager.getOrOpen(sid, "anthropic/claude-sonnet-4-6");
    await session.updatePlan("Critical plan that must survive cold-cache", "P");
    await session.pin({
      kind: "verbatim",
      content: "In-place rule stays visible",
    });

    // Turn 1: seeds lastRequestAt and working material
    const ev1 = makeEvent(sid, [
      userMsg("First substantial message in task 1"),
    ]);
    const r1 = await projectOpenCodeContext({
      session,
      event: ev1,
      cursor: await manager.loadCursor(sid),
      options: {},
      nowMs: clock.now(),
    });
    await manager.saveCursor(sid, r1.cursor);

    // Zone 4 envelope merged into trailing user message (no consecutive user messages!)
    expect(ev1.messages).toHaveLength(1);
    expect(ev1.messages[0]?.role).toBe("user");
    expect(JSON.stringify(ev1.messages[0])).toContain(
      "In-place rule stays visible",
    );

    // Advance past cacheTTL -> triggers ColdCacheConfirmation
    clock.advance(60_000);
    const ev2 = makeEvent(sid, [
      userMsg("First substantial message in task 1"),
      assistantMsg("Reply"),
      userMsg("Next day turn"),
    ]);
    await projectOpenCodeContext({
      session,
      event: ev2,
      cursor: await manager.loadCursor(sid),
      options: {},
      nowMs: clock.now(),
    });

    // Zones 2-3 and in-place pin were NOT stripped despite blocked status!
    expect(JSON.stringify(ev2.system)).toContain(
      "Critical plan that must survive cold-cache",
    );
    expect(JSON.stringify(ev2.messages)).toContain(
      "In-place rule stays visible",
    );
    expect(JSON.stringify(ev2.messages)).toContain("/cairn ack");

    // Compaction preservation helper includes in-place pins read-only
    const compParts = renderCairnSystemPartsFromSnapshot(session.inspect(), {
      includeInPlacePins: true,
    });
    expect(JSON.stringify(compParts)).toContain("In-place rule stays visible");

    // Unpaired aborted tool call followed by a new user turn does NOT wedge syncedMessageCount
    const abortedConv = convertOpenCodeMessagesToTurns(
      [
        userMsg("Start"),
        assistantToolCallMsg("aborted/call", "read", { path: "a.ts" }),
        userMsg("Never mind, do something else"),
      ],
      0,
      1_000,
    );
    expect(abortedConv.nextSyncedCount).toBe(3);
    expect(abortedConv.turns).toHaveLength(3);
  });

  test("mid-session /cairn close from idle prunes all pre-close turns, control markers preserve tool pairing, and closing an empty task does not duplicate prior reply", async () => {
    const { storage } = createMemoryStorage();
    const store = new OpenCodeStorageSessionStore(storage);
    let latestAssistantReply = "Final Task 1 answer";
    const manager = new CairnSessionManager({
      store,
      summarizer: new OpenCodeSummarizer(),
      pluginOptions: {},
      fetchTrailingAssistantText: async () => latestAssistantReply,
    });

    const sid = "sess-mid-close";
    // User chatted for 3 turns without ever calling /cairn -> no cursor persisted yet (lastObservedMessageCount=0)
    await executeCairnCommand(
      manager,
      sid,
      "close Finished Task 1 mid-session",
    );

    // Next turn arrives with Task 1 history + new Task 2 user message
    const ev = makeEvent(sid, [
      userMsg("Task 1 prompt 1"),
      assistantMsg("Task 1 reply 1"),
      userMsg("Task 1 prompt 2"),
      assistantMsg("Final Task 1 answer"),
      userMsg("Task 2 fresh prompt"),
    ]);
    const session = await manager.getOrOpen(sid, "anthropic/claude-sonnet-4-6");
    const res = await projectOpenCodeContext({
      session,
      event: ev,
      cursor: await manager.loadCursor(sid),
      options: {},
      nowMs: 2_000,
    });
    expect(res.prunedMessageCount).toBe(4);
    expect(ev.messages).toHaveLength(1);
    expect(JSON.stringify(ev.messages[0])).toContain("Task 2 fresh prompt");
    expect(JSON.stringify(ev.messages[0])).not.toContain("Task 1 prompt 1");

    // Closing an empty task immediately after another close must NOT copy prior assistant reply into it
    await manager.saveCursor(sid, res.cursor);
    const closed1 = await manager.closeAndAdvanceTask(sid, {
      outcome: "completed",
      stubLine: "Task 2 done",
    });
    const closedEmpty = await manager.closeAndAdvanceTask(sid, {
      outcome: "abandoned",
      stubLine: "Empty Task 3 abandoned",
    });
    const refreshed = await manager.getOrOpen(sid);
    await expect(
      refreshed.restore(closedEmpty.archiveRef as ArchiveRef),
    ).rejects.toThrow("no recorded turns");
    expect(closed1.archiveRef).not.toBe(closedEmpty.archiveRef);

    // Consecutive control markers before tool results and between assistant(tool-call) and tool(tool-result)
    const effortMarker = {
      role: "system",
      content: [],
      metadata: { effort: "high" },
    } as unknown as SessionRequestMessage;
    const toolsMarker = {
      role: "system",
      content: [],
      metadata: { tools: [] },
    } as unknown as SessionRequestMessage;
    const toolResultMsg = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          id: "tc_ctrl_1",
          result: { type: "text", value: "ok" },
        },
      ],
    } as unknown as SessionRequestMessage;

    const withMarkers: SessionRequestMessage[] = [
      userMsg("Run tool"),
      assistantToolCallMsg("tc_ctrl_1", "read", { path: "x.ts" }),
      effortMarker,
      toolsMarker,
      toolResultMsg,
      userMsg("Next"),
    ];
    expect(snapToAtomicBoundary(withMarkers, 2)).toBe(5);
    const convMarkers = convertOpenCodeMessagesToTurns(withMarkers, 0, 1_000);
    expect(convMarkers.nextSyncedCount).toBe(6);
    expect(convMarkers.turns[1]?.kind).toBe("tool_exchange");
    latestAssistantReply = "unused";
  });
});
