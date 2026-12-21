import type { SessionRequestMessage } from "@opencode/plugin/promise/session";
import { CAIRN_TOOL_NAMES } from "@sayedhfatimi/cairn/core";
import {
  isOpenCodeBackgroundResultMessage,
  isRunningToolPart,
} from "./opencode-messages.js";

/** True for tool results that can carry an appended advisory (string, text/error, content). */
function canCarryAdvisory(result: unknown): boolean {
  if (typeof result === "string") return true;
  if (
    result === null ||
    typeof result !== "object" ||
    !("type" in result) ||
    !("value" in result)
  ) {
    return false;
  }
  const typed = result as { readonly type: string; readonly value: unknown };
  return (
    ((typed.type === "text" || typed.type === "error") &&
      typeof typed.value === "string") ||
    (typed.type === "content" && Array.isArray(typed.value))
  );
}

/** `result` (which canCarryAdvisory accepts) with `advisoryBlock` appended. */
function withAdvisory(result: unknown, advisoryBlock: string): unknown {
  if (typeof result === "string") {
    return `${result}\n\n${advisoryBlock}`;
  }
  const typed = result as { readonly type: string; readonly value: unknown };
  if (typed.type === "content" && Array.isArray(typed.value)) {
    return {
      ...typed,
      value: [...typed.value, { type: "text" as const, text: advisoryBlock }],
    };
  }
  return { ...typed, value: `${String(typed.value)}\n\n${advisoryBlock}` };
}

/** Index of the last finished tool-result part of `msg` that can carry an advisory, or -1. */
function lastNudgeableToolResultIndex(msg: SessionRequestMessage): number {
  for (let idx = msg.content.length - 1; idx >= 0; idx -= 1) {
    const part = msg.content[idx];
    if (
      part !== undefined &&
      part.type === "tool-result" &&
      !isRunningToolPart(part) &&
      canCarryAdvisory(part.result)
    ) {
      return idx;
    }
  }
  return -1;
}

/** True when an anchored nudge can be attached to `msg` (a `user` or nudgeable `tool` message). */
function canCarryAnchoredNudge(msg: SessionRequestMessage): boolean {
  if (msg.role === "user") return true;
  if (msg.role === "tool") return lastNudgeableToolResultIndex(msg) >= 0;
  return false;
}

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
  if (msg.role !== "tool") {
    return null;
  }
  const idx = lastNudgeableToolResultIndex(msg);
  const part = msg.content[idx];
  if (part === undefined || part.type !== "tool-result") {
    return null;
  }
  const nextContent = msg.content.slice();
  nextContent[idx] = {
    ...part,
    result: withAdvisory(part.result, advisoryBlock),
  } as (typeof msg.content)[number];
  return {
    ...msg,
    content: nextContent,
  } as unknown as SessionRequestMessage;
}

/**
 * Minimum number of post-user messages (assistant + tool turns) within a single
 * user turn before falling back to anchoring a Zone 4 pressure nudge on a `tool`
 * message. Preferring `role === "user"` boundaries avoids models treating advisories
 * appended to tool outputs as untrusted data, while still nudging long single-prompt loops.
 */
const SINGLE_TURN_TOOL_FALLBACK_MIN_MSGS = 6;

export const SINGLE_TURN_SUBPHASE_HINT = ` (In a long single-turn investigation or subagent run, you can call ${CAIRN_TOOL_NAMES.closeTask} after completing an evidence-gathering or research sub-phase — you stay in the same turn with a clean window while pinned findings remain in Zone 3.)`;

/** Returns true when the tail message of `messages` (within `[activeStart, length)`) can carry an anchored Zone 4 nudge. */
export function isNudgeableOpenCodeTail(
  messages: readonly SessionRequestMessage[],
  activeStart = 0,
): boolean {
  if (messages.length <= activeStart) return false;
  const tailIdx = messages.length - 1;
  const tailMsg = messages[tailIdx];
  if (tailMsg === undefined || !canCarryAnchoredNudge(tailMsg)) {
    return false;
  }
  if (tailMsg.role === "user" && !isOpenCodeBackgroundResultMessage(tailMsg)) {
    return true;
  }
  let lastUserIdx = -1;
  for (let i = tailIdx - 1; i >= activeStart; i -= 1) {
    const candidate = messages[i];
    if (
      candidate !== undefined &&
      candidate.role === "user" &&
      !isOpenCodeBackgroundResultMessage(candidate)
    ) {
      lastUserIdx = i;
      break;
    }
  }
  const msgsSinceUser =
    lastUserIdx >= 0 ? tailIdx - lastUserIdx : tailIdx - activeStart + 1;
  return msgsSinceUser >= SINGLE_TURN_TOOL_FALLBACK_MIN_MSGS;
}
