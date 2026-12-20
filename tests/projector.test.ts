import { describe, expect, test } from "bun:test";
import type {
  SessionContext,
  SessionRequestMessage,
} from "@opencode/plugin/promise/session";
import { ManualClock } from "@sayedhfatimi/cairn/adapters/memory";
import { type ArchiveRef, parseArchiveRef } from "@sayedhfatimi/cairn/core";
import {
  CAIRN_CONTROL_METADATA_KEY,
  projectOpenCodeContext,
  snapToAtomicBoundary,
} from "../src/projector.js";
import { OpenCodeSummarizer } from "../src/provider-bridge.js";
import { CairnSessionManager } from "../src/session-manager.js";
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

function userMsg(
  text: string,
  metadata?: Record<string, unknown>,
): SessionRequestMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    ...(metadata ? { metadata } : {}),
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

function toolResultMsg(
  id: string,
  name: string,
  text: string,
): SessionRequestMessage {
  return {
    role: "tool",
    content: [
      { type: "tool-result", id, name, result: { type: "text", value: text } },
    ],
  } as unknown as SessionRequestMessage;
}

function makeEvent(
  sessionID: string,
  messages: SessionRequestMessage[],
  systemText = "You are OpenCode.",
): SessionContext {
  return {
    sessionID,
    agent: "build",
    model: { providerID: "anthropic", id: "claude-sonnet-4-6" },
    system: [{ type: "text", text: systemText }],
    messages: messages.slice(),
    options: {},
    tools: {},
  } as unknown as SessionContext;
}

describe("projectOpenCodeContext", () => {
  test("zero-harm baseline: passes system & messages through untouched when no cairn features are used", async () => {
    const store = new OpenCodeStorageSessionStore(createMemoryStorage());
    const clock = new ManualClock(1_000);
    const manager = new CairnSessionManager({
      store,
      summarizer: new OpenCodeSummarizer(),
      pluginOptions: {},
      clock,
    });

    const session = await manager.getOrOpen(
      "sess-zero",
      "anthropic/claude-sonnet-4-6",
    );
    const event = makeEvent("sess-zero", [
      userMsg("Hello"),
      userMsg("status notice", { [CAIRN_CONTROL_METADATA_KEY]: true }),
    ]);
    const res = await projectOpenCodeContext({
      session,
      event,
      cursor: await manager.loadCursor("sess-zero"),
      options: {},
      nowMs: clock.now(),
    });

    expect(res.applied).toBe(false);
    expect(event.system).toHaveLength(1);
    expect(event.messages).toHaveLength(1);
    expect(event.messages[0]?.role).toBe("user");
  });

  test("preserves byte-identical event.system mid-task, prunes closed task on closeTask, and supports Stage-1 masking + restore", async () => {
    const store = new OpenCodeStorageSessionStore(createMemoryStorage());
    const clock = new ManualClock(10_000);
    const manager = new CairnSessionManager({
      store,
      summarizer: new OpenCodeSummarizer(),
      pluginOptions: {
        budget: {
          compactionThreshold: 1_200,
          maskRecencyTurns: 1,
          minMaskTargetTokens: 200,
          minReclaimTokens: 300,
        },
      },
      clock,
    });

    const sid = "sess-full";
    const session = await manager.getOrOpen(sid, "anthropic/claude-sonnet-4-6");
    await session.updatePlan(
      "Ship OpenCode cairn integration cleanly.",
      "Initial plan",
    );

    // Turn 1: user + tool exchange + assistant + user2 (triggers Stage-1 masking on old large tool output)
    const bigToolPayload = "X".repeat(6_000);
    const historyTurn1: SessionRequestMessage[] = [
      userMsg("Read big file"),
      assistantToolCallMsg("call-big-1", "read", { path: "big.ts" }),
      toolResultMsg("call-big-1", "read", bigToolPayload),
      assistantMsg("Finished reading big.ts"),
      userMsg("Now pin a decision and continue"),
    ];

    const ev1 = makeEvent(sid, historyTurn1);
    const r1 = await projectOpenCodeContext({
      session,
      event: ev1,
      cursor: await manager.loadCursor(sid),
      options: { autoMask: true },
      nowMs: clock.advance(1_000),
    });
    await manager.saveCursor(sid, r1.cursor);

    expect(r1.applied).toBe(true);
    expect(r1.maskedToolCount).toBe(1);
    expect(ev1.options.promptCacheKey).toBeUndefined();
    // Tool result payload was masked in place while preserving tool-result id and name
    const toolPart = ev1.messages.find((m) => m.role === "tool")?.content[0];
    expect(toolPart?.type).toBe("tool-result");
    if (toolPart?.type === "tool-result") {
      expect(toolPart.id).toBe("call-big-1");
      expect((toolPart.result as { value: string }).value).toContain(
        "cairn://",
      );
    }

    const systemAfterTurn1 = JSON.stringify(ev1.system);

    // Mid-task in-place Pin MUST NOT mutate event.system (preserves 100% prefix cache hit!)
    await session.pin({
      kind: "verbatim",
      content: "PIN_MARKER: Always validate JWT audience.",
    });

    const historyTurn2: SessionRequestMessage[] = [
      ...historyTurn1,
      assistantMsg("Noted."),
      userMsg("Check JWT rules"),
    ];
    const ev2 = makeEvent(sid, historyTurn2);
    const r2 = await projectOpenCodeContext({
      session,
      event: ev2,
      cursor: await manager.loadCursor(sid),
      options: { autoMask: true },
      nowMs: clock.advance(1_000),
    });
    await manager.saveCursor(sid, r2.cursor);

    expect(JSON.stringify(ev2.system)).toBe(systemAfterTurn1);
    expect(r2.prefixFingerprint).toBe(r1.prefixFingerprint);
    const serializedZone4 = JSON.stringify(ev2.messages);
    expect(serializedZone4).toContain(
      "PIN_MARKER: Always validate JWT audience.",
    );

    // Close task -> promotes Pin into Zone 3 (event.system) and prunes ALL Task 1 messages from event.messages!
    const closed = await manager.closeAndAdvanceTask(sid, {
      outcome: "completed",
      stubLine: "Task 1: big.ts audited and JWT rule pinned",
    });
    expect(closed.promotedCount).toBe(1);

    const historyTurn3: SessionRequestMessage[] = [
      ...historyTurn2,
      assistantMsg("Task 1 final reply that should be pruned too."),
      userMsg("Start Task 2 fresh"),
    ];
    const ev3 = makeEvent(sid, historyTurn3);
    const r3 = await projectOpenCodeContext({
      session,
      event: ev3,
      cursor: await manager.loadCursor(sid),
      options: { autoMask: true },
      nowMs: clock.advance(1_000),
    });
    await manager.saveCursor(sid, r3.cursor);

    // All 8 Task 1 messages (including the final assistant reply!) were pruned!
    expect(r3.prunedMessageCount).toBe(8);
    expect(ev3.messages).toHaveLength(1);
    expect(JSON.stringify(ev3.messages[0])).toContain("Start Task 2 fresh");

    // Promoted Pin + Task 1 Stub now live stably in Zone 3 (event.system)
    const systemAfterClose = JSON.stringify(ev3.system);
    expect(systemAfterClose).toContain(
      "PIN_MARKER: Always validate JWT audience.",
    );
    expect(systemAfterClose).toContain(
      "Task 1: big.ts audited and JWT rule pinned",
    );
    expect(r3.prefixFingerprint).not.toBe(r1.prefixFingerprint);

    // Restore archived Task 1 into Zone 4 WITHOUT changing event.system!
    const ref = closed.archiveRef;
    parseArchiveRef(asArchiveRef(ref));
    await session.restore(asArchiveRef(ref));

    const historyTurn4: SessionRequestMessage[] = [
      ...historyTurn3,
      assistantMsg("Ready for Task 2."),
      userMsg("Verify restored archive"),
    ];
    const ev4 = makeEvent(sid, historyTurn4);
    const r4 = await projectOpenCodeContext({
      session,
      event: ev4,
      cursor: await manager.loadCursor(sid),
      options: { autoMask: true },
      nowMs: clock.advance(1_000),
    });
    await manager.saveCursor(sid, r4.cursor);

    expect(JSON.stringify(ev4.system)).toBe(systemAfterClose);
    expect(JSON.stringify(ev4.messages)).toContain("RESTORED ARCHIVE");
  });

  test("snapToAtomicBoundary never orphans a tool-result message", () => {
    const msgs: SessionRequestMessage[] = [
      userMsg("u1"),
      assistantToolCallMsg("c1", "read", {}),
      toolResultMsg("c1", "read", "data"),
      userMsg("u2"),
    ];
    // Landing directly on index 2 (the tool message) snaps forward to index 3 (u2)
    expect(snapToAtomicBoundary(msgs, 2)).toBe(3);
    expect(snapToAtomicBoundary(msgs, 1)).toBe(1);
  });

  test("keeps event.system 100% immutable on google/Gemini models and places Zones 2–3 in leading message", async () => {
    const store = new OpenCodeStorageSessionStore(createMemoryStorage());
    const clock = new ManualClock(20_000);
    const manager = new CairnSessionManager({
      store,
      summarizer: new OpenCodeSummarizer(),
      pluginOptions: {},
      clock,
    });

    const sid = "sess-gemini";
    const session = await manager.getOrOpen(
      sid,
      "google/gemini-3.5-flash-lite",
    );
    await session.updatePlan(
      "Keep Gemini systemInstruction immutable.",
      "Gemini cache test",
    );
    await session.pin({
      kind: "verbatim",
      content: "GEMINI_PIN: integer cents only",
    });
    await manager.closeAndAdvanceTask(sid, {
      outcome: "completed",
      stubLine: "Task 1: pricing audited",
    });

    const geminiEvent = {
      sessionID: sid,
      agent: "build",
      model: { providerID: "google", id: "gemini-3.5-flash-lite" },
      system: [{ type: "text", text: "OpenCode immutable Zone 1" }],
      messages: [userMsg("Start Task 2")],
      options: {},
      tools: {},
    } as unknown as SessionContext;

    const systemBefore = JSON.stringify(geminiEvent.system);
    const res = await projectOpenCodeContext({
      session,
      event: geminiEvent,
      cursor: await manager.loadCursor(sid),
      options: {},
      nowMs: clock.advance(1_000),
    });

    expect(res.applied).toBe(true);
    // Zone 1 systemInstruction stays 100% byte-identical!
    expect(JSON.stringify(geminiEvent.system)).toBe(systemBefore);
    // Zones 2–3 are prepended cleanly into the leading user message (no consecutive user messages)
    expect(geminiEvent.messages).toHaveLength(1);
    expect(geminiEvent.messages[0]?.role).toBe("user");
    const serialized = JSON.stringify(geminiEvent.messages[0]);
    expect(serialized).toContain("<cairn_session_context>");
    expect(serialized).toContain("Keep Gemini systemInstruction immutable.");
    expect(serialized).toContain("GEMINI_PIN: integer cents only");
    expect(serialized).toContain("Start Task 2");
  });

  test("deduplicates cairn_restore tool-result archives from moving Zone 4 envelope", async () => {
    const store = new OpenCodeStorageSessionStore(createMemoryStorage());
    const clock = new ManualClock(30_000);
    const manager = new CairnSessionManager({
      store,
      summarizer: new OpenCodeSummarizer(),
      pluginOptions: {},
      clock,
    });

    const sid = "sess-restore-dedup";
    const session = await manager.getOrOpen(sid, "anthropic/claude-sonnet-4-6");
    await session.updatePlan("Verify restore deduplication.", "Dedup test");

    const task1History: SessionRequestMessage[] = [
      userMsg("Audit task 1"),
      assistantMsg("Found RECOVERY_TOKEN_999 in task 1."),
    ];
    const ev1 = makeEvent(sid, task1History);
    const r1 = await projectOpenCodeContext({
      session,
      event: ev1,
      cursor: await manager.loadCursor(sid),
      options: {},
      nowMs: clock.advance(1_000),
    });
    await manager.saveCursor(sid, r1.cursor);

    const closed = await manager.closeAndAdvanceTask(sid, {
      outcome: "completed",
      stubLine: "Task 1: archived with RECOVERY_TOKEN_999",
    });

    // Turn 2a: user starts Task 2 (advances cursor past Task 1)
    const task2PromptHistory: SessionRequestMessage[] = [
      ...task1History,
      userMsg("Recover task 1 token"),
    ];
    const ev2a = makeEvent(sid, task2PromptHistory);
    const r2a = await projectOpenCodeContext({
      session,
      event: ev2a,
      cursor: await manager.loadCursor(sid),
      options: {},
      nowMs: clock.advance(1_000),
    });
    await manager.saveCursor(sid, r2a.cursor);

    // Turn 2b: model invokes cairn_restore -> verbatim restored content is in tool-result
    const ref = asArchiveRef(closed.archiveRef);
    const restoreId = await session.restore(ref);
    const task2AfterRestoreHistory: SessionRequestMessage[] = [
      ...task2PromptHistory,
      assistantToolCallMsg("call-restore-1", "cairn_restore", {
        archiveRef: ref,
      }),
      toolResultMsg(
        "call-restore-1",
        "cairn_restore",
        `Restored ${ref} (restoreId=${restoreId}):\nFound RECOVERY_TOKEN_999 in task 1.`,
      ),
    ];
    const ev2b = makeEvent(sid, task2AfterRestoreHistory);
    const r2b = await projectOpenCodeContext({
      session,
      event: ev2b,
      cursor: await manager.loadCursor(sid),
      options: {},
      nowMs: clock.advance(1_000),
    });

    expect(r2b.applied).toBe(true);
    const serialized = JSON.stringify(ev2b.messages);
    // Verbatim tool-result stays once at its immutable turn position
    expect(serialized).toContain("RECOVERY_TOKEN_999");
    // Moving Zone 4 envelope does NOT duplicate the restored archive
    expect(serialized).not.toContain("[RESTORED ARCHIVE");
    expect(serialized).not.toContain("<cairn_working_context>");
  });
});

function asArchiveRef(value: string): ArchiveRef {
  return value as ArchiveRef;
}
