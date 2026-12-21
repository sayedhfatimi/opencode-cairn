import type { SessionRequestMessage } from "@opencode/plugin/promise/session";
import {
  type AtomicTurnGroup,
  asToolCallId,
  type ContextSession,
  type MaskableTurnClassifier,
  type RequestProjection,
  type TextBlock,
  type ToolResultBlock,
  type ToolUseBlock,
  type TurnId,
} from "@sayedhfatimi/cairn/core";
import { formatOpenCodeTurnId, toCairnToolCallIdSegment } from "./ids.js";
import { CAIRN_CONTROL_METADATA_KEY } from "./types.js";

export const BACKGROUND_RESULT_RE =
  /^\s*(?:<background-result(?:\s[^>]*)?>[\s\S]*?<\/background-result>\s*)+$/i;

/** Returns true when an OpenCode `user` message consists solely of synthetic `<background-result>` envelope(s). */
export function isOpenCodeBackgroundResultMessage(
  msg: SessionRequestMessage,
): boolean {
  if (msg.role !== "user") return false;
  const text = extractTextBlocks(msg)
    .map((b) => b.text)
    .join("\n");
  return BACKGROUND_RESULT_RE.test(text);
}

/**
 * Classifies OpenCode synthetic `<background-result>` subagent return envelopes
 * delivered as `user` messages so core cairn's Stage-1 masking can reclaim oversized
 * stale subagent outputs under Stage1CacheEconomics without touching human user turns.
 */
export const classifyOpenCodeSyntheticTurn: MaskableTurnClassifier = (turn) => {
  const fullText = turn.content.map((b) => b.text).join("\n");
  if (BACKGROUND_RESULT_RE.test(fullText)) {
    return { label: "background-result" };
  }
  return null;
};

/** A synthetic OpenCode `user` message holding one text part. */
export function syntheticUserMessage(text: string): SessionRequestMessage {
  return {
    role: "user" as const,
    content: [{ type: "text" as const, text }],
  } as unknown as SessionRequestMessage;
}

/** A copy of `msg` with a text part inserted before its existing content parts. */
export function prependTextPart(
  msg: SessionRequestMessage,
  text: string,
): SessionRequestMessage {
  return {
    ...msg,
    content: [{ type: "text" as const, text }, ...msg.content],
  } as unknown as SessionRequestMessage;
}

/** Returns true for synthetic status notices emitted by /cairn commands (never sent to LLM). */
export function isCairnControlMessage(msg: SessionRequestMessage): boolean {
  return msg.metadata?.[CAIRN_CONTROL_METADATA_KEY] === true;
}

/** OpenCode messages without the synthetic /cairn command notices (what the model sees). */
export function withoutCairnControlMessages(
  messages: readonly SessionRequestMessage[],
): SessionRequestMessage[] {
  return messages.filter((m) => !isCairnControlMessage(m));
}

/** cairn's model id for an OpenCode model ref: `<providerID>/<id>`. */
export function openCodeModelId(model: {
  readonly providerID: string;
  readonly id: string;
}): string {
  return `${model.providerID}/${model.id}`;
}

/** Returns true for OpenCode internal control markers (effort/tool-change system messages). */
export function isOpenCodeControlMarker(msg: SessionRequestMessage): boolean {
  if (msg.role !== "system") return false;
  return msg.content.every(
    (part) =>
      part.type === "effort" ||
      (part.type as string) === "tools" ||
      msg.content.length === 0,
  );
}

/** Extracts plain text blocks from an OpenCode message's content parts. */
export function extractTextBlocks(msg: SessionRequestMessage): TextBlock[] {
  const blocks: TextBlock[] = [];
  for (const part of msg.content) {
    if (part.type === "text" && part.text.trim().length > 0) {
      blocks.push({ kind: "text", text: part.text });
    }
  }
  return blocks;
}

/** Serializes an OpenCode ToolResultValue into a string for cairn canonical archival. */
export function serializeToolResultValue(result: unknown): string {
  if (typeof result === "string") return result;
  if (
    result !== null &&
    typeof result === "object" &&
    "type" in result &&
    "value" in result
  ) {
    const typed = result as { readonly type: string; readonly value: unknown };
    if (typeof typed.value === "string") return typed.value;
    if (typed.type === "content" && Array.isArray(typed.value)) {
      const textParts: string[] = [];
      for (const item of typed.value) {
        if (
          item !== null &&
          typeof item === "object" &&
          (item as { readonly type?: unknown }).type === "text" &&
          typeof (item as { readonly text?: unknown }).text === "string"
        ) {
          textParts.push((item as { readonly text: string }).text);
        }
      }
      if (textParts.length > 0) {
        return textParts.join("\n");
      }
    }
    try {
      return JSON.stringify(typed.value) ?? "";
    } catch {
      return String(typed.value);
    }
  }
  try {
    return JSON.stringify(result) ?? "";
  } catch {
    return String(result);
  }
}

export function isErrorToolResult(result: unknown): boolean {
  return (
    result !== null &&
    typeof result === "object" &&
    "type" in result &&
    (result as { readonly type: string }).type === "error"
  );
}

export function isRunningToolPart(part: unknown): boolean {
  return (
    part !== null &&
    typeof part === "object" &&
    (part as { readonly running?: unknown }).running === true
  );
}

function isProviderExecutedCall(part: unknown): boolean {
  return (
    part !== null &&
    typeof part === "object" &&
    (part as { readonly providerExecuted?: unknown }).providerExecuted === true
  );
}

/**
 * Given a slice start index in OpenCode's non-control messages array, snaps forward
 * so we NEVER slice inside an assistant(tool-call) + tool(tool-result) exchange.
 */
export function snapToAtomicBoundary(
  messages: readonly SessionRequestMessage[],
  rawStartIndex: number,
): number {
  let start = Math.max(0, Math.min(rawStartIndex, messages.length));
  while (start < messages.length) {
    const msg = messages[start];
    if (msg === undefined) break;
    if (msg.role === "tool") {
      start += 1;
      continue;
    }
    if (isOpenCodeControlMarker(msg)) {
      let peek = start + 1;
      while (peek < messages.length) {
        const next = messages[peek];
        if (next !== undefined && isOpenCodeControlMarker(next)) {
          peek += 1;
          continue;
        }
        break;
      }
      if (messages[peek]?.role === "tool") {
        start = peek;
        continue;
      }
    }
    break;
  }
  return start;
}

/**
 * Converts a slice of OpenCode messages into cairn AtomicTurnGroups, pairing assistant
 * tool-call messages with their immediately following tool-result messages 1-to-1.
 */
export function convertOpenCodeMessagesToTurns(
  messages: readonly SessionRequestMessage[],
  startOffset: number,
  nowMs: number,
  initialTurnSeq = 0,
): {
  readonly turns: readonly AtomicTurnGroup[];
  readonly nextSyncedCount: number;
  readonly nextTurnSeq: number;
} {
  const turns: AtomicTurnGroup[] = [];
  let i = startOffset;
  let ts = nowMs;
  let turnSeq = initialTurnSeq;

  const allocTurnId = (msgIndex: number): TurnId => {
    turnSeq += 1;
    return formatOpenCodeTurnId(turnSeq, msgIndex);
  };

  while (i < messages.length) {
    const msg = messages[i];
    if (msg === undefined) break;

    if (isOpenCodeControlMarker(msg)) {
      i += 1;
      continue;
    }

    if (msg.role === "user") {
      const content = extractTextBlocks(msg);
      if (content.length > 0) {
        turns.push({
          kind: "user_turn",
          turnId: allocTurnId(i),
          content,
          timestamp: ts,
        });
        ts += 1;
      }
      i += 1;
      continue;
    }

    if (msg.role === "assistant") {
      const toolCalls = msg.content.filter(
        (part) => part.type === "tool-call" && !isProviderExecutedCall(part),
      );
      if (toolCalls.length === 0) {
        const content = extractTextBlocks(msg);
        if (content.length > 0) {
          turns.push({
            kind: "assistant_turn",
            turnId: allocTurnId(i),
            content,
            timestamp: ts,
          });
          ts += 1;
        }
        i += 1;
        continue;
      }

      const toolResultsById = new Map<string, ToolResultBlock>();
      let hasRunningToolResult = false;
      let j = i + 1;
      while (j < messages.length) {
        const candidate = messages[j];
        if (candidate === undefined) break;
        if (isOpenCodeControlMarker(candidate)) {
          j += 1;
          continue;
        }
        if (candidate.role !== "tool") break;
        for (const part of candidate.content) {
          if (part.type === "tool-result") {
            if (isRunningToolPart(part)) {
              hasRunningToolResult = true;
              continue;
            }
            const sanitizedId = toCairnToolCallIdSegment(part.id);
            const serialized = serializeToolResultValue(part.result);
            toolResultsById.set(part.id, {
              kind: "tool_result",
              toolCallId: asToolCallId(sanitizedId),
              content:
                serialized.length > 0 ? serialized : "(empty tool output)",
              ...(isErrorToolResult(part.result) ? { isError: true } : {}),
            });
          }
        }
        j += 1;
      }

      const allPaired =
        !hasRunningToolResult &&
        toolCalls.every(
          (tc) => tc.type === "tool-call" && toolResultsById.has(tc.id),
        );
      if (!allPaired) {
        // Only wait when at the tail of the message list (tool execution still in flight).
        // If subsequent messages already arrived, treat the orphaned call as aborted so
        // syncedMessageCount never wedges permanently.
        if (j >= messages.length) {
          break;
        }
        const preamble = extractTextBlocks(msg);
        if (preamble.length > 0) {
          turns.push({
            kind: "assistant_turn",
            turnId: allocTurnId(i),
            content: preamble,
            timestamp: ts,
          });
          ts += 1;
        }
        i = j;
        continue;
      }

      const preamble = extractTextBlocks(msg);
      const toolUses: ToolUseBlock[] = [];
      const toolResults: ToolResultBlock[] = [];
      const seenCallIds = new Set<string>();
      for (const tc of toolCalls) {
        if (tc.type !== "tool-call") continue;
        const resultBlock = toolResultsById.get(tc.id);
        if (resultBlock === undefined) continue;
        const sanitizedCallId = String(resultBlock.toolCallId);
        if (seenCallIds.has(sanitizedCallId)) continue;
        seenCallIds.add(sanitizedCallId);
        const meta =
          (
            tc as {
              readonly providerMetadata?: unknown;
              readonly native?: unknown;
            }
          ).providerMetadata ?? (tc as { readonly native?: unknown }).native;
        toolUses.push({
          kind: "tool_use",
          toolCallId: resultBlock.toolCallId,
          name: tc.name,
          input: tc.input,
          ...(meta !== null && typeof meta === "object"
            ? { providerMetadata: meta as Readonly<Record<string, unknown>> }
            : {}),
        });
        toolResults.push(resultBlock);
      }

      if (toolUses.length > 0) {
        turns.push({
          kind: "tool_exchange",
          turnId: allocTurnId(i),
          ...(preamble.length > 0 ? { assistantPreamble: preamble } : {}),
          toolUses,
          toolResults,
          timestamp: ts,
        });
        ts += 1;
      }
      i = j;
      continue;
    }

    i += 1;
  }

  return { turns, nextSyncedCount: i, nextTurnSeq: turnSeq };
}

/** Records converted turns in order: assistant turns as responses, the rest as turns. */
export async function recordConvertedTurns(
  session: ContextSession<RequestProjection>,
  turns: readonly AtomicTurnGroup[],
): Promise<void> {
  for (const turn of turns) {
    if (turn.kind === "assistant_turn") {
      await session.recordResponse(turn);
    } else {
      await session.recordTurn(turn);
    }
  }
}

/** Cheap in-memory token estimator for idle-session threshold checks (zero storage writes). */
export function estimateOpenCodeMessagesTokens(
  messages: readonly SessionRequestMessage[],
): number {
  let chars = 0;
  for (const msg of messages) {
    if (msg.role === "system") continue;
    for (const part of msg.content) {
      if (part.type === "text" && typeof part.text === "string") {
        chars += part.text.length;
      } else if (part.type === "tool-call") {
        chars += part.name.length;
        try {
          chars += JSON.stringify(part.input ?? {}).length;
        } catch {
          // ignore non-serializable tool inputs
        }
      } else if (part.type === "tool-result" && !isRunningToolPart(part)) {
        chars += serializeToolResultValue(part.result).length;
      }
    }
  }
  return Math.ceil(chars / 4);
}
