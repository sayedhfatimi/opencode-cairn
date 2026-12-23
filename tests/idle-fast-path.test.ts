import { describe, expect, test } from "bun:test";
import { ManualClock } from "@sayedhfatimi/cairn/adapters/memory";
import type { ControllerMode } from "@sayedhfatimi/cairn/core";
import { createCairnPlugin } from "../src/plugin.js";
import {
  assistantMsg,
  assistantToolCallMsg,
  createFakeHost,
  toolResultMsg,
  userMsg,
} from "./helpers.js";

/** A transcript whose stale tool output alone passes a 500-token compaction threshold. */
function pressuredTranscript() {
  const big = "stale output line\n".repeat(800);
  return [
    userMsg("Run the audit."),
    assistantToolCallMsg("call-big", "bash", { command: "cat big.log" }),
    toolResultMsg("call-big", "bash", big),
    assistantMsg("Audit summarised."),
    userMsg("Next step."),
    assistantMsg("Working."),
    userMsg("And the next."),
  ];
}

async function runIdleSession(params: {
  readonly controllerMode: ControllerMode;
  readonly autoMask?: boolean;
  readonly zone4NudgeThreshold?: number;
}) {
  const host = createFakeHost();
  const plugin = createCairnPlugin({
    clock: new ManualClock(1_000),
    optionsOverride: {
      controllerMode: params.controllerMode,
      ...(params.autoMask !== undefined ? { autoMask: params.autoMask } : {}),
      budget: {
        compactionThreshold: 500,
        minMaskTargetTokens: 10,
        maskRecencyTurns: 1,
        ...(params.zone4NudgeThreshold !== undefined
          ? { zone4NudgeThreshold: params.zone4NudgeThreshold }
          : {}),
      },
    },
  });
  const dispose = await plugin.setup(host.ctx);
  try {
    const event = host.makeContextEvent(
      "idle-automask",
      pressuredTranscript(),
      "anthropic",
      "claude-3-7-sonnet",
    );
    await host.runContext(event);
    return { host, sent: JSON.stringify(event.messages) };
  } finally {
    await dispose?.();
  }
}

describe("idle fast path (RX-01)", () => {
  test("human mode wakes an unused session past compactionThreshold and auto-masks stale tool output", async () => {
    const { host, sent } = await runIdleSession({ controllerMode: "human" });
    expect(sent.includes("[Masked tool output")).toBe(true);
    expect(sent.includes("stale output line\\nstale output line")).toBe(false);
    expect(host.storage.size).toBeGreaterThan(0);
  });

  test("autonomous mode with nudges off (zone4NudgeThreshold 0) still auto-masks past compactionThreshold", async () => {
    const { sent } = await runIdleSession({
      controllerMode: "autonomous",
      zone4NudgeThreshold: 0,
    });
    expect(sent.includes("[Masked tool output")).toBe(true);
  });

  test("autoMask false keeps the fast path write-free in human mode", async () => {
    const { host, sent } = await runIdleSession({
      controllerMode: "human",
      autoMask: false,
    });
    expect(sent.includes("[Masked tool output")).toBe(false);
    expect(host.storage.size).toBe(0);
  });
});
