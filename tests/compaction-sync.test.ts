import { describe, expect, spyOn, test } from "bun:test";
import type { SessionCompaction } from "@opencode/plugin/promise/session";
import { ManualClock } from "@sayedhfatimi/cairn/adapters/memory";
import { createCairnPlugin } from "../src/plugin.js";
import {
  assistantMsg,
  assistantToolCallMsg,
  createFakeHost,
  toolResultMsg,
  userMsg,
} from "./helpers.js";

describe("compaction hook syncs the transcript first (R5-02 twin)", () => {
  test("a final reply no context hook saw reaches the archive before OpenCode compacts", async () => {
    const host = createFakeHost();
    const plugin = createCairnPlugin({ clock: new ManualClock(1_000) });
    const dispose = await plugin.setup(host.ctx);
    try {
      const sid = "compact-final-reply";
      await host.runCommand(sid, "plan Keep the archive lossless.");
      const before = [
        userMsg("Question 1"),
        assistantToolCallMsg("c1", "read", { path: "a.ts" }),
        toolResultMsg("c1", "read", "contents of a.ts"),
      ];
      await host.runContext(host.makeContextEvent(sid, before.slice()));
      // The model's final reply arrives; OpenCode then compacts with no context hook between.
      const compaction = host.makeContextEvent(sid, [
        ...before,
        assistantMsg("FINAL_ANSWER_MARKER"),
      ]) as unknown as SessionCompaction;
      await host.runCompaction(compaction);
      await host.runContext(
        host.makeContextEvent(sid, [
          userMsg("[compacted summary]"),
          userMsg("Question 2"),
        ]),
      );

      const closed = await host.runCommand(sid, "close Questions answered");
      const ref = closed.match(/ref: (cairn:\/\/[^,)\s]+)/)?.[1] ?? "";
      const restored = await host.runTool(sid, "cairn_restore", {
        archiveRef: ref,
      });
      expect(restored.includes("FINAL_ANSWER_MARKER")).toBe(true);
      // Recorded once: the already-synced turns are not recorded again.
      expect(restored.split("Question 1").length - 1).toBe(1);
      expect(restored.split("FINAL_ANSWER_MARKER").length - 1).toBe(1);
      expect(restored.includes("Question 2")).toBe(true);
    } finally {
      await dispose?.();
    }
  });

  test("a compaction right after a human close keeps the closed task's reply out of the new task", async () => {
    // OpenCode's stored transcript: the final reply arrived after the last hook.
    let stored: unknown[] = [
      { type: "user", text: "Question 1" },
      {
        type: "assistant",
        content: [{ type: "text", text: "FINAL_ANSWER_MARKER" }],
      },
    ];
    const host = createFakeHost({ sessionContext: async () => stored });
    const plugin = createCairnPlugin({ clock: new ManualClock(1_000) });
    const dispose = await plugin.setup(host.ctx);
    try {
      const sid = "compact-after-close";
      await host.runCommand(sid, "plan Keep the archive lossless.");
      const before = [
        userMsg("Question 1"),
        assistantToolCallMsg("c1", "read", { path: "a.ts" }),
        toolResultMsg("c1", "read", "contents of a.ts"),
      ];
      await host.runContext(host.makeContextEvent(sid, before.slice()));
      const close1 = await host.runCommand(sid, "close Question 1 answered");
      const ref1 = close1.match(/ref: (cairn:\/\/[^,)\s]+)/)?.[1] ?? "";

      // OpenCode compacts before any hook sees the next prompt.
      const compaction = host.makeContextEvent(sid, [
        ...before,
        assistantMsg("FINAL_ANSWER_MARKER"),
        userMsg("Question 2"),
      ]) as unknown as SessionCompaction;
      await host.runCompaction(compaction);
      await host.runContext(
        host.makeContextEvent(sid, [
          userMsg("[compacted summary]"),
          userMsg("Question 2"),
        ]),
      );
      stored = [
        { type: "user", text: "Question 2" },
        { type: "assistant", content: [{ type: "text", text: "ANSWER_2" }] },
      ];
      const close2 = await host.runCommand(sid, "close Question 2 answered");
      const ref2 = close2.match(/ref: (cairn:\/\/[^,)\s]+)/)?.[1] ?? "";

      const task1 = await host.runTool(sid, "cairn_restore", {
        archiveRef: ref1,
      });
      const task2 = await host.runTool(sid, "cairn_restore", {
        archiveRef: ref2,
      });
      expect(task1.split("FINAL_ANSWER_MARKER").length - 1).toBe(1);
      expect(task2.includes("FINAL_ANSWER_MARKER")).toBe(false);
      expect(task2.includes("Question 2")).toBe(true);
      expect(task2.includes("ANSWER_2")).toBe(true);
    } finally {
      await dispose?.();
    }
  });

  test("a cursor write that fails in the compaction hook still leaves Zones 2–3 and the guard in the prompt", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const host = createFakeHost();
    const plugin = createCairnPlugin({ clock: new ManualClock(1_000) });
    const dispose = await plugin.setup(host.ctx);
    try {
      const sid = "compact-cursor-write-fails";
      await host.runCommand(sid, "plan Survive compaction.");
      await host.runContext(host.makeContextEvent(sid, [userMsg("Q1")]));
      const storage = (
        host.ctx as unknown as {
          storage: { set: (k: string, v: unknown) => Promise<void> };
        }
      ).storage;
      const set = storage.set;
      storage.set = async (key: string, value: unknown) => {
        if (key.startsWith("cairn:cursor:")) {
          throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
        }
        await set(key, value);
      };
      const event = await host.runCompaction(
        host.makeContextEvent(sid, [
          userMsg("Q1"),
          assistantMsg("A1"),
        ]) as unknown as SessionCompaction,
      );
      const system = JSON.stringify(event.system);
      expect(system).toContain("Survive compaction.");
      expect(system).toContain("compaction-guard");
    } finally {
      warn.mockRestore();
      await dispose?.();
    }
  });
});
