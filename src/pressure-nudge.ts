import type { SessionRequestMessage } from "@opencode/plugin/promise/session";
import {
  isOpenCodeBackgroundResultMessage,
  isRunningToolPart,
} from "./opencode-messages.js";

/**
 * Anchors a deterministic once-per-task Zone 4 pressure advisory onto a single immutable
 * `user` or text/content `tool` message so prior cached turns are never mutated and
 * subsequent turns in the same task stay 100% byte-identical for provider KV caches.
 */
export function attachAnchoredNudgeToOpenCodeMessage(
  msg: SessionRequestMessage,
  nudgeMessage: string,
): SessionRequestMessage | null {
  const advisoryBlock = `<cairn_advisory>\n${nudgeMessage}\n</cairn_advisory>`;
  if (msg.role === "user") {
    return {
      ...msg,
      content: [...msg.content, { type: "text" as const, text: advisoryBlock }],
    } as unknown as SessionRequestMessage;
  }
  if (msg.role === "tool") {
    for (let idx = msg.content.length - 1; idx >= 0; idx -= 1) {
      const part = msg.content[idx];
      if (
        part === undefined ||
        part.type !== "tool-result" ||
        isRunningToolPart(part)
      ) {
        continue;
      }
      const res = part.result as unknown;
      let updatedResult: unknown = null;
      if (typeof res === "string") {
        updatedResult = `${res}\n\n${advisoryBlock}`;
      } else if (
        res !== null &&
        typeof res === "object" &&
        "type" in res &&
        "value" in res
      ) {
        const typed = res as { readonly type: string; readonly value: unknown };
        if (
          (typed.type === "text" || typed.type === "error") &&
          typeof typed.value === "string"
        ) {
          updatedResult = {
            ...typed,
            value: `${typed.value}\n\n${advisoryBlock}`,
          };
        } else if (typed.type === "content" && Array.isArray(typed.value)) {
          updatedResult = {
            ...typed,
            value: [
              ...typed.value,
              { type: "text" as const, text: advisoryBlock },
            ],
          };
        }
      }
      if (updatedResult !== null) {
        const nextContent = msg.content.slice();
        nextContent[idx] = {
          ...part,
          result: updatedResult,
        } as (typeof msg.content)[number];
        return {
          ...msg,
          content: nextContent,
        } as unknown as SessionRequestMessage;
      }
    }
    return null;
  }
  return null;
}

/**
 * Minimum number of post-user messages (assistant + tool turns) within a single
 * user turn before falling back to anchoring a Zone 4 pressure nudge on a `tool`
 * message. Preferring `role === "user"` boundaries avoids models treating advisories
 * appended to tool outputs as untrusted data, while still nudging long single-prompt loops.
 */
const SINGLE_TURN_TOOL_FALLBACK_MIN_MSGS = 6;

export const SINGLE_TURN_SUBPHASE_HINT =
  " (In a long single-turn investigation or subagent run, you can call cairn_close_task after completing an evidence-gathering or research sub-phase — you stay in the same turn with a clean window while pinned findings remain in Zone 3.)";

/** Returns true when the tail message of `messages` (within `[activeStart, length)`) can carry an anchored Zone 4 nudge. */
export function isNudgeableOpenCodeTail(
  messages: readonly SessionRequestMessage[],
  activeStart = 0,
): boolean {
  if (messages.length <= activeStart) return false;
  const tailIdx = messages.length - 1;
  const tailMsg = messages[tailIdx];
  if (
    tailMsg === undefined ||
    attachAnchoredNudgeToOpenCodeMessage(tailMsg, "check") === null
  ) {
    return false;
  }
  if (tailMsg.role === "user" && !isOpenCodeBackgroundResultMessage(tailMsg)) {
    return true;
  }
  let lastUserIdx = -1;
  for (let i = tailIdx - 1; i >= activeStart; i -= 1) {
    const m = messages[i];
    if (
      m !== undefined &&
      m.role === "user" &&
      !isOpenCodeBackgroundResultMessage(m)
    ) {
      lastUserIdx = i;
      break;
    }
  }
  const msgsSinceUser =
    lastUserIdx >= 0 ? tailIdx - lastUserIdx : tailIdx - activeStart + 1;
  return msgsSinceUser >= SINGLE_TURN_TOOL_FALLBACK_MIN_MSGS;
}
