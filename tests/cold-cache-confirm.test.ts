import { describe, expect, test } from "bun:test";
import type { SessionRequestMessage } from "@opencode/plugin/promise/session";
import { ManualClock } from "@sayedhfatimi/cairn/adapters/memory";
import { createCairnPlugin } from "../src/plugin.js";
import {
  assistantMsg,
  assistantToolCallMsg,
  createFakeHost,
  toolResultMsg,
  userMsg,
} from "./helpers.js";

const SID = "cold-confirm";

async function setUp(budget: Record<string, number>) {
  const clock = new ManualClock(1_000_000);
  const host = createFakeHost();
  const plugin = createCairnPlugin({
    clock,
    optionsOverride: { coldCacheMode: "confirm", budget },
  });
  const dispose = await plugin.setup(host.ctx);
  const send = async (messages: SessionRequestMessage[]) => {
    const event = host.makeContextEvent(
      SID,
      messages.slice(),
      "anthropic",
      "claude-3-7-sonnet",
    );
    await host.runContext(event);
    return JSON.stringify(event.messages);
  };
  return { clock, host, send, dispose };
}

describe("confirm cold-cache mode (R4-09)", () => {
  test("a request sent despite ColdCacheConfirmation counts as acknowledged: later steps are warm", async () => {
    const { clock, host, send, dispose } = await setUp({
      coldCacheThresholdTokens: 1,
    });
    try {
      await host.runCommand(SID, "pin Keep the API stable.");
      const transcript = [
        userMsg("Task: refactor the client."),
        assistantMsg("Reading the client."),
        userMsg("Go on."),
      ];
      await send(transcript);
      clock.advance(10 * 60 * 1_000);
      transcript.push(
        assistantMsg("Paused."),
        userMsg("Resuming after lunch."),
      );
      // The cold request OpenCode sends anyway (it cannot hold the prompt).
      const cold = await send(transcript);
      expect(cold.includes("Session idle for")).toBe(true);

      clock.advance(2_000);
      transcript.push(
        assistantToolCallMsg("call-1", "read", { path: "client.ts" }),
        toolResultMsg("call-1", "read", "export const client = 1;"),
      );
      const step2 = await send(transcript);
      clock.advance(2_000);
      transcript.push(assistantMsg("Done."), userMsg("Next."));
      const step3 = await send(transcript);

      // Only recorded telemetry moves lastRequestAt: without it step 2 is still "idle 10 min".
      expect(step2.includes("Session idle for")).toBe(false);
      expect(step3.includes("Session idle for")).toBe(false);
    } finally {
      await dispose?.();
    }
  });

  test("Stage-1 auto-masking runs on the cold request instead of being skipped", async () => {
    const { clock, host, send, dispose } = await setUp({
      coldCacheThresholdTokens: 1,
      compactionThreshold: 500,
      minMaskTargetTokens: 10,
      maskRecencyTurns: 1,
    });
    try {
      await host.runCommand(SID, "pin Keep the API stable.");
      const transcript = [userMsg("Run the audit.")];
      await send(transcript);
      clock.advance(10 * 60 * 1_000);
      transcript.push(
        assistantToolCallMsg("call-big", "bash", { command: "cat big.log" }),
        toolResultMsg("call-big", "bash", "stale output line\n".repeat(800)),
        assistantMsg("Audit summarised."),
        userMsg("Next step."),
        assistantMsg("Working."),
        userMsg("And the next."),
      );
      const cold = await send(transcript);
      expect(cold.includes("[Masked tool output")).toBe(true);
    } finally {
      await dispose?.();
    }
  });
});
