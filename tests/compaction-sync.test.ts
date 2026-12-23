import { describe, expect, test } from "bun:test";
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
});
