import { describe, expect, test } from "bun:test";
import type { CanonicalSessionState } from "@sayedhfatimi/cairn/core";
import { collectActiveTaskMasks } from "../src/stage1-masks.js";

describe("collectActiveTaskMasks (blocked-request fallback)", () => {
  test("skips mask targets on withdrawn turns (a revert withdrew them)", () => {
    const userTurn = (text: string) => ({
      taskId: "task-1",
      seq: 1,
      turnGroup: {
        kind: "user_turn",
        turnId: "x",
        content: [{ kind: "text", text }],
        timestamp: 0,
      },
    });
    const state = {
      activeTaskId: "task-1",
      turns: new Map<string, unknown>([
        ["oc-t1-m0", { ...userTurn("kept"), seq: 1 }],
        ["oc-t2-m1", { ...userTurn("gone"), seq: 2, withdrawn: true }],
        ["oc-t3-m2", { ...userTurn("tool"), seq: 3 }],
        ["oc-t4-m3", { ...userTurn("tool gone"), seq: 4, withdrawn: true }],
      ]),
      maskBatches: [
        {
          taskId: "task-1",
          targets: [
            {
              turnId: "oc-t1-m0",
              targetKind: "user_turn",
              placeholder: "[masked kept]",
            },
            {
              turnId: "oc-t2-m1",
              targetKind: "user_turn",
              placeholder: "[masked gone]",
            },
            {
              turnId: "oc-t3-m2",
              targetKind: "tool_result",
              toolCallId: "call-kept",
              placeholder: "[masked tool]",
            },
            {
              turnId: "oc-t4-m3",
              targetKind: "tool_result",
              toolCallId: "call-gone",
              placeholder: "[masked tool gone]",
            },
          ],
        },
      ],
    } as unknown as CanonicalSessionState;
    const masks = collectActiveTaskMasks(state, 0);
    expect([...masks.userTurnsByMsgIndex.keys()]).toEqual([0]);
    expect([...masks.toolOutputs.keys()]).toEqual(["call-kept"]);
  });
});
