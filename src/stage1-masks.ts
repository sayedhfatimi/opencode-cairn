import type { SessionRequestMessage } from "@opencode/plugin/promise/session";
import type { CanonicalSessionState, TurnId } from "@sayedhfatimi/cairn/core";
import { parseOpenCodeTurnId, toCairnToolCallIdSegment } from "./ids.js";
import {
  BACKGROUND_RESULT_RE,
  extractTextBlocks,
  isErrorToolResult,
} from "./opencode-messages.js";

export interface MaskedUserTurnEntry {
  readonly placeholder: string;
  readonly expectedText: string;
}

export interface ActiveTaskMasks {
  readonly toolOutputs: Map<string, string>;
  readonly userTurnsByMsgIndex: Map<number, MaskedUserTurnEntry[]>;
}

function getRecordedUserTurnText(
  state: CanonicalSessionState,
  turnId: TurnId,
): string | null {
  const recorded = state.turns.get(turnId);
  if (recorded?.turnGroup.kind !== "user_turn") return null;
  return recorded.turnGroup.content.map((b) => b.text).join("\n");
}

export function pushUserTurnMask(
  map: Map<number, MaskedUserTurnEntry[]>,
  state: CanonicalSessionState,
  turnId: TurnId,
  placeholder: string,
  turnSeqFloor: number,
): void {
  const parsed = parseOpenCodeTurnId(String(turnId));
  if (parsed === null || parsed.turnSeq <= turnSeqFloor) return;
  const expectedText = getRecordedUserTurnText(state, turnId);
  if (expectedText === null) return;
  const list = map.get(parsed.msgIndex);
  const entry: MaskedUserTurnEntry = { placeholder, expectedText };
  if (list !== undefined) {
    list.push(entry);
  } else {
    map.set(parsed.msgIndex, [entry]);
  }
}

/**
 * Collects all active Stage-1 mask placeholders for the current task directly from state,
 * skipping targets on withdrawn turns.
 */
export function collectActiveTaskMasks(
  state: CanonicalSessionState,
  turnSeqFloor: number,
): ActiveTaskMasks {
  const toolOutputs = new Map<string, string>();
  const userTurnsByMsgIndex = new Map<number, MaskedUserTurnEntry[]>();
  if (state.activeTaskId === null) {
    return { toolOutputs, userTurnsByMsgIndex };
  }
  for (const batch of state.maskBatches) {
    if (batch.taskId !== state.activeTaskId) continue;
    for (const target of batch.targets) {
      // A revert withdrew the turn: its mask no longer applies (a re-recorded turn
      // may carry the same tool-call id).
      if (state.turns.get(target.turnId)?.withdrawn === true) continue;
      if (target.targetKind === "user_turn") {
        pushUserTurnMask(
          userTurnsByMsgIndex,
          state,
          target.turnId,
          target.placeholder,
          turnSeqFloor,
        );
      } else if (target.toolCallId !== undefined) {
        toolOutputs.set(target.toolCallId, target.placeholder);
      }
    }
  }
  return { toolOutputs, userTurnsByMsgIndex };
}

/**
 * Applies cairn's Stage-1 masked tool outputs and masked synthetic user turns onto
 * OpenCode's outbound message array in place, preserving tool-call / tool-result IDs
 * and OpenCode's ToolResultValue schema.
 */
export function applyStage1Masks(
  messages: readonly SessionRequestMessage[],
  sliceStartIndex: number,
  masks: ActiveTaskMasks,
): {
  readonly messages: SessionRequestMessage[];
  readonly maskedCount: number;
} {
  if (masks.toolOutputs.size === 0 && masks.userTurnsByMsgIndex.size === 0) {
    return { messages: messages.slice(), maskedCount: 0 };
  }

  let maskedCount = 0;
  const updated = messages.map((msg, relIdx) => {
    if (msg.role === "user" && masks.userTurnsByMsgIndex.size > 0) {
      const absIdx = sliceStartIndex + relIdx;
      const candidates = masks.userTurnsByMsgIndex.get(absIdx);
      if (candidates !== undefined && candidates.length > 0) {
        const text = extractTextBlocks(msg)
          .map((b) => b.text)
          .join("\n");
        if (BACKGROUND_RESULT_RE.test(text)) {
          const match = candidates.find((c) => c.expectedText === text);
          if (match !== undefined) {
            maskedCount += 1;
            return {
              ...msg,
              content: [{ type: "text" as const, text: match.placeholder }],
            } as unknown as SessionRequestMessage;
          }
        }
      }
      return msg;
    }

    if (msg.role !== "tool" || masks.toolOutputs.size === 0) return msg;
    let changed = false;
    const nextContent = msg.content.map((part) => {
      if (part.type !== "tool-result") return part;
      const sanitizedId = toCairnToolCallIdSegment(part.id);
      const placeholder =
        masks.toolOutputs.get(sanitizedId) ?? masks.toolOutputs.get(part.id);
      if (placeholder === undefined) return part;
      changed = true;
      maskedCount += 1;
      return {
        ...part,
        result: {
          type: isErrorToolResult(part.result)
            ? ("error" as const)
            : ("text" as const),
          value: placeholder,
        },
      };
    });
    return changed
      ? ({ ...msg, content: nextContent } as SessionRequestMessage)
      : msg;
  });

  return { messages: updated, maskedCount };
}
