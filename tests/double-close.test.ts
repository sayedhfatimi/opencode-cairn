import { describe, expect, test } from "bun:test";
import type { SessionRequestMessage } from "@opencode/plugin/promise/session";
import { ManualClock } from "@sayedhfatimi/cairn/adapters/memory";
import { createCairnPlugin } from "../src/plugin.js";
import { assistantMsg, createFakeHost, userMsg } from "./helpers.js";

/** One assistant message carrying several tool calls, and the tool message with their results. */
function closeCallsAndResults(
  calls: readonly {
    id: string;
    name: string;
    stubLine: string;
    output: string;
  }[],
): SessionRequestMessage[] {
  return [
    {
      role: "assistant",
      content: calls.map((c) => ({
        type: "tool-call",
        id: c.id,
        name: c.name,
        input: { stubLine: c.stubLine },
      })),
    },
    {
      role: "tool",
      content: calls.map((c) => ({
        type: "tool-result",
        id: c.id,
        name: c.name,
        result: { type: "text", value: c.output },
      })),
    },
  ] as unknown as SessionRequestMessage[];
}

describe("two model closes in one assistant message (R5-05 twin)", () => {
  test("the second close is rejected with a tool error; the user's next instruction stays in view", async () => {
    const host = createFakeHost();
    const plugin = createCairnPlugin({ clock: new ManualClock(1_000) });
    const dispose = await plugin.setup(host.ctx);
    try {
      const sid = "double-close";
      const msgs = [
        userMsg("Do phase 1"),
        assistantMsg("phase 1 work"),
        userMsg("NEXT_INSTRUCTION: now phase 2"),
      ];
      await host.runContext(host.makeContextEvent(sid, msgs.slice()));
      const out1 = await host.runTool(sid, "cairn_close_task", {
        stubLine: "phase 1 done",
      });
      const out2 = await host.runTool(sid, "cairn_close_task", {
        stubLine: "phase 1 done (again)",
      });
      expect(out1.startsWith("Task completed")).toBe(true);
      expect(out2).toStartWith("Error:");

      const next = host.makeContextEvent(sid, [
        ...msgs,
        ...closeCallsAndResults([
          {
            id: "k1",
            name: "cairn_close_task",
            stubLine: "phase 1 done",
            output: out1,
          },
          {
            id: "k2",
            name: "cairn_close_task",
            stubLine: "phase 1 done (again)",
            output: out2,
          },
        ]),
      ]);
      await host.runContext(next);
      expect(JSON.stringify(next.system).includes("phase 1 done (again)")).toBe(
        false,
      );
      expect(
        JSON.stringify(next.messages).includes("NEXT_INSTRUCTION: now phase 2"),
      ).toBe(true);

      // After the next context hook the model may close again (a new assistant message).
      const out3 = await host.runTool(sid, "cairn_abandon_task", {
        stubLine: "phase 2 abandoned",
      });
      expect(out3.startsWith("Task abandoned")).toBe(true);
    } finally {
      await dispose?.();
    }
  });
});
