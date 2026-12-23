import { describe, expect, test } from "bun:test";
import type {
  SessionCompaction,
  SessionContext,
  SessionRequestMessage,
} from "@opencode/plugin/promise/session";
import { ManualClock } from "@sayedhfatimi/cairn/adapters/memory";
import type { ArchiveRef } from "@sayedhfatimi/cairn/core";
import { executeCairnCommand } from "../src/commands.js";
import { toCairnSessionId } from "../src/ids.js";
import { formatInspection } from "../src/inspection-format.js";
import {
  convertOpenCodeMessagesToTurns,
  snapToAtomicBoundary,
} from "../src/opencode-messages.js";
import { createCairnPlugin } from "../src/plugin.js";
import { projectOpenCodeContext } from "../src/projector.js";
import {
  inferCacheWriteToReadRatio,
  OpenCodeSummarizer,
} from "../src/provider-bridge.js";
import { CairnSessionManager } from "../src/session-manager.js";
import { OpenCodeStorageSessionStore } from "../src/storage-store.js";
import { registerCairnTools } from "../src/tools.js";
import { renderCairnSystemPartsFromSnapshot } from "../src/zone-render.js";
import {
  assistantMsg,
  assistantToolCallMsg,
  createFakeHost,
  createMemoryStorage,
  makeEvent as makeBaseEvent,
  userMsg,
} from "./helpers.js";

const makeEvent = (
  sessionID: string,
  messages: SessionRequestMessage[],
): SessionContext => makeBaseEvent(sessionID, messages, "OpenCode System");

describe("opencode-cairn audit hardening", () => {
  test("a list that diverges at its start (OpenCode compacted) begins a new era: recorded once, floor raised, nothing withdrawn (R4-13)", async () => {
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
    const session = await manager.getOrOpen(sid, "anthropic/claude-sonnet-5-5");
    await session.updatePlan("Survive OpenCode compaction", "Plan");
    const project = async (messages: SessionRequestMessage[]) => {
      const event = makeEvent(sid, messages);
      const result = await projectOpenCodeContext({
        session,
        event,
        cursor: await manager.loadCursor(sid),
        options: {},
        nowMs: clock.advance(1_000),
      });
      await manager.saveCursor(sid, result.cursor);
      return { event, cursor: result.cursor };
    };
    const texts = () =>
      [...session.state.turns.values()].map((t) =>
        t.turnGroup.kind === "tool_exchange"
          ? ""
          : t.turnGroup.content.map((b) => b.text).join("\n"),
      );

    const r1 = await project([
      userMsg("Turn 1"),
      assistantMsg("Reply 1"),
      userMsg("Turn 2"),
      assistantMsg("Reply 2"),
      userMsg("Turn 3"),
    ]);
    expect(r1.cursor.nextTurnSeq).toBe(5);

    // OpenCode compacted the transcript from 5 messages to 2.
    const postCompact = [
      userMsg("[Compacted summary]"),
      userMsg("Continue task"),
    ];
    const r2 = await project(postCompact);
    expect(r2.event.messages.length).toBeGreaterThan(0);
    expect(r2.cursor.activeTaskStartIndex).toBe(0);
    expect(r2.cursor.turnSeqFloor).toBe(5);
    expect(r2.cursor.nextTurnSeq).toBe(7);
    expect(texts()).toEqual([
      "Turn 1",
      "Reply 1",
      "Turn 2",
      "Reply 2",
      "Turn 3",
      "[Compacted summary]",
      "Continue task",
    ]);
    expect(
      [...session.state.turns.values()].some((t) => t.withdrawn === true),
    ).toBe(false);

    // The same list again records nothing; the new era continues where it left off.
    const r3 = await project(postCompact);
    expect(r3.cursor.nextTurnSeq).toBe(7);
    expect(r3.cursor.turnSeqFloor).toBe(5);
    expect(session.state.turns.size).toBe(7);
  });

  test("through the hooks: a real revert withdraws and re-records, a real compaction starts a new era (R4-13)", async () => {
    const host = createFakeHost();
    const plugin = createCairnPlugin({ clock: new ManualClock(1_000) });
    const dispose = await plugin.setup(host.ctx);
    try {
      const sid = "hooks-revert-compaction";
      await host.runCommand(sid, "plan Survive reverts and compaction.");
      const context = (messages: SessionRequestMessage[]) =>
        host.runContext(host.makeContextEvent(sid, messages.slice()));
      const events = () =>
        (
          host.storage.get(`cairn:stream:${sid}`) as {
            readonly events: readonly {
              readonly type: string;
              readonly turnIds?: readonly string[];
              readonly turnGroup?: {
                readonly content?: readonly { readonly text: string }[];
              };
            }[];
          }
        ).events;
      const recorded = (text: string) =>
        events().filter(
          (e) =>
            e.type === "TurnRecorded" &&
            e.turnGroup?.content?.map((b) => b.text).join("\n") === text,
        ).length;
      const withdrawn = () =>
        events()
          .filter((e) => e.type === "TurnsWithdrawn")
          .flatMap((e) => [...(e.turnIds ?? [])]);

      // A same-length revert-and-retype (R4-02).
      const base = [userMsg("Q1"), assistantMsg("A1")];
      await context([...base, userMsg("Q2-OLD")]);
      await context([...base, userMsg("Q2-NEW")]);
      expect(withdrawn()).toHaveLength(1);
      expect(recorded("Q2-NEW")).toBe(1);

      // A real compaction: the hook syncs and marks it pending, the next hook resolves it.
      const before = [...base, userMsg("Q2-NEW"), assistantMsg("A2")];
      await host.runCompaction(
        host.makeContextEvent(
          sid,
          before.slice(),
        ) as unknown as SessionCompaction,
      );
      const pending = host.storage.get(`cairn:cursor:${sid}`) as {
        readonly compactionPending?: boolean;
        readonly turnSeqFloor?: number;
      };
      expect(pending.compactionPending).toBe(true);
      expect(pending.turnSeqFloor ?? 0).toBe(0);
      await context([userMsg("<conversation-checkpoint>S"), userMsg("Q3")]);
      const after = host.storage.get(`cairn:cursor:${sid}`) as {
        readonly compactionPending?: boolean;
        readonly turnSeqFloor?: number;
        readonly activeTaskStartIndex: number;
      };
      expect(after.compactionPending).toBeUndefined();
      expect(after.turnSeqFloor).toBe(5);
      expect(after.activeTaskStartIndex).toBe(0);
      for (const text of ["Q1", "A1", "Q2-NEW", "A2", "Q3"]) {
        expect(recorded(text)).toBe(1);
      }
      expect(withdrawn()).toHaveLength(1);
    } finally {
      await dispose?.();
    }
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
    const session = await manager.getOrOpen(sid, "anthropic/claude-sonnet-5-5");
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
    const session = await manager.getOrOpen(sid, "anthropic/claude-sonnet-5-5");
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
      // The host's stored transcript, archived by a close that observed nothing yet.
      fetchHostTranscript: async () => [
        userMsg("Task 1 prompt 1"),
        assistantMsg("Task 1 reply 1"),
        userMsg("Task 1 prompt 2"),
        assistantMsg("Final Task 1 answer"),
      ],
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
    const session = await manager.getOrOpen(sid, "anthropic/claude-sonnet-5-5");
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

  test("cost fixes: cairn_restore supports surgical query/maxChars and Stage-1 autoMask never masks cairn_restore or unamortized 25:1 suffixes", async () => {
    const store = new OpenCodeStorageSessionStore(
      createMemoryStorage().storage,
    );
    const manager = new CairnSessionManager({
      store,
      summarizer: new OpenCodeSummarizer(),
      pluginOptions: {
        autoMask: true,
        budget: {
          compactionThreshold: 1_000,
          maskRecencyTurns: 1,
          minMaskTargetTokens: 100,
          minReclaimTokens: 200,
        },
      },
    });

    const sid = "sess-cost-fixes";
    const bigLog = [
      ...Array.from({ length: 120 }, (_, i) => `INFO row=${i} noise`),
      "CRITICAL MARKER=SHADOW_SYNC_9012 status=OK",
      ...Array.from({ length: 120 }, (_, i) => `INFO tail=${i} noise`),
    ].join("\n");

    const session = await manager.getOrOpen(sid, "anthropic/claude-sonnet-5-5");
    await session.updatePlan("Cost verification plan", "init");

    // Task 1: read big log (small suffix -> would mask if cheap, but check 25:1 cache-economics guard when suffix is large)
    const ev1 = makeEvent(sid, [
      userMsg("Read big log"),
      assistantToolCallMsg("tc-read-big", "read", { path: "app.log" }),
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            id: "tc-read-big",
            name: "read",
            result: { type: "text", value: bigLog },
          },
        ],
      } as unknown as SessionRequestMessage,
      assistantToolCallMsg("tc-write-big", "write", { path: "out.ts" }),
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            id: "tc-write-big",
            name: "write",
            result: { type: "text", value: "W".repeat(4_000) },
          },
        ],
      } as unknown as SessionRequestMessage,
    ]);
    const res1 = await projectOpenCodeContext({
      session,
      event: ev1,
      cursor: await manager.loadCursor(sid),
      options: { autoMask: true },
      nowMs: 1_000,
    });
    // Under 25:1 cacheWrite:cacheRead, rewriting 1,000+ suffix tokens (25k+ write-eq) > reclaiming ~1.3k * 4 = 5.2k -> MUST skip!
    expect(res1.maskedToolCount).toBe(0);
    await manager.saveCursor(sid, res1.cursor);

    const closed = await manager.closeAndAdvanceTask(sid, {
      outcome: "completed",
      stubLine: "Task 1 done",
    });

    // Register actual cairn tools and execute cairn_restore end-to-end (pure read-only!)
    const registeredTools = new Map<
      string,
      {
        readonly execute: (
          input: unknown,
          ctx: { readonly sessionID: string },
        ) => Promise<{ readonly content?: string }>;
      }
    >();
    registerCairnTools(
      {
        add(tool: {
          readonly name: string;
          readonly execute: (
            input: unknown,
            ctx: { readonly sessionID: string },
          ) => Promise<{ readonly content?: string }>;
        }) {
          registeredTools.set(tool.name, tool);
        },
      } as never,
      manager,
    );

    const restoreTool = registeredTools.get("cairn_restore");
    const inspectTool = registeredTools.get("cairn_inspect");
    expect(restoreTool).toBeDefined();
    expect(inspectTool).toBeDefined();

    // 1. Surgical query restore via tool returns compact (read-only) output and persists ZERO SpanRestored events
    const toolQueryRes = await restoreTool?.execute(
      {
        archiveRef: closed.archiveRef,
        query: "SHADOW_SYNC_9012",
        contextLines: 1,
        maxChars: 4_000,
      },
      { sessionID: sid },
    );
    expect(toolQueryRes?.content).toContain("(read-only)");
    expect(toolQueryRes?.content).toContain("SHADOW_SYNC_9012");
    expect((toolQueryRes?.content ?? "").length).toBeLessThan(600);

    // 2. includeToolOutputs: false and invalid ref error handling return clean strings
    const toolCompactRes = await restoreTool?.execute(
      { archiveRef: closed.archiveRef, includeToolOutputs: false },
      { sessionID: sid },
    );
    expect(toolCompactRes?.content).toContain("tool output omitted");
    expect(toolCompactRes?.content).not.toContain("INFO row=50");

    const invalidRefRes = await restoreTool?.execute(
      { archiveRef: "not-a-valid-ref" },
      { sessionID: sid },
    );
    expect(invalidRefRes?.content).toContain("Error:");

    // 3. cairn_inspect shows Window & Cache telemetry and 0 persisted restored spans
    const inspectRes = await inspectTool?.execute({}, { sessionID: sid });
    expect(inspectRes?.content).toContain("Window & Cache:");
    expect(inspectRes?.content).toContain("Restored Spans: 0");

    // 4. Codemode `execute` wrapping read-only `cairn_restore` MUST NOT be Stage-1 masked
    // AND MUST NOT suppress a subsequent human `/cairn restore <sameRef>` in the same task!
    const refreshed = await manager.getOrOpen(
      sid,
      "anthropic/claude-sonnet-5-5",
    );
    const humanRestoreId = await refreshed.restore(
      closed.archiveRef as ArchiveRef,
      {
        query: "SHADOW_SYNC_9012",
        contextLines: 1,
      },
    );
    expect(humanRestoreId).toBeTruthy();

    const ev2 = makeEvent(sid, [
      ...ev1.messages,
      userMsg("Task 2 restore via codemode execute"),
      assistantToolCallMsg("tc-exec-1", "execute", {
        code: `return await tools.cairn_restore({ archiveRef: "${closed.archiveRef}" });`,
      }),
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            id: "tc-exec-1",
            name: "execute",
            result: {
              type: "json",
              value: {
                r1: {
                  content: `Restored ${closed.archiveRef} (read-only):\n${"RESTORED_KEEP ".repeat(400)}`,
                },
              },
            },
          },
        ],
      } as unknown as SessionRequestMessage,
      assistantToolCallMsg("tc-ok", "bash", { command: "true" }),
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            id: "tc-ok",
            name: "bash",
            result: { type: "text", value: "ok" },
          },
        ],
      } as unknown as SessionRequestMessage,
    ]);
    const res2 = await projectOpenCodeContext({
      session: refreshed,
      event: ev2,
      cursor: await manager.loadCursor(sid),
      options: { autoMask: true },
      nowMs: 2_000,
    });
    expect(res2.maskedToolCount).toBe(0);
    const serializedEv2 = JSON.stringify(ev2.messages);
    expect(serializedEv2).toContain("RESTORED_KEEP");
    // Human `/cairn restore` MUST still appear in <cairn_working_context> (NOT suppressed by read-only tool result!)
    expect(serializedEv2).toContain(`[RESTORED ARCHIVE ${closed.archiveRef}]`);
    expect(serializedEv2).toContain("SHADOW_SYNC_9012");
  });

  test("inferCacheWriteToReadRatio covers Anthropic 5.x/4.x, Vertex/Bedrock, OpenAI, and Gemini tiers", () => {
    expect(inferCacheWriteToReadRatio("anthropic/claude-sonnet-5-5")).toBe(25);
    expect(inferCacheWriteToReadRatio("claude-haiku-5-20260514")).toBe(25);
    expect(
      inferCacheWriteToReadRatio(
        "publishers/anthropic/models/claude-opus-5@20261201",
      ),
    ).toBe(25);
    expect(inferCacheWriteToReadRatio("anthropic.claude-sonnet-5:0")).toBe(25);
    expect(inferCacheWriteToReadRatio("anthropic/claude-sonnet-4-6")).toBe(
      12.5,
    );
    expect(inferCacheWriteToReadRatio("openai/gpt-5.4-mini")).toBe(10);
    expect(inferCacheWriteToReadRatio("google/gemini-3.5-flash-lite")).toBe(10);
    expect(inferCacheWriteToReadRatio("openai/gpt-4o")).toBe(2);
    expect(inferCacheWriteToReadRatio("openai/gpt-4.1")).toBe(4);
  });
});
