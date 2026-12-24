import type { SessionRequestMessage } from "@opencode/plugin/promise/session";
import {
  ABORTED_TOOL_RESULT_TEXT,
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

/**
 * Text made only of `<background-result>` envelope(s): it opens with a start tag and ends
 * with an end tag (whitespace aside). One or more adjacent blocks match this one-block
 * form because a block's body may contain anything, so this accepts the same texts as
 * `(?:<background-result…>[\s\S]*?</background-result>\s*)+` without its exponential
 * backtracking on many adjacent blocks followed by other text.
 */
export const BACKGROUND_RESULT_RE =
  /^\s*<background-result(?:\s[^>]*)?>[\s\S]*<\/background-result>\s*$/i;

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

type OpenCodeAssistantMessage = Extract<
  SessionRequestMessage,
  { readonly role: "assistant" }
>;
type OpenCodeToolCallPart = Extract<
  OpenCodeAssistantMessage["content"][number],
  { readonly type: "tool-call" }
>;
type OpenCodeToolMessage = Extract<
  SessionRequestMessage,
  { readonly role: "tool" }
>;
type OpenCodeToolResultPart = Extract<
  OpenCodeToolMessage["content"][number],
  { readonly type: "tool-result" }
>;

function toToolResultBlock(part: OpenCodeToolResultPart): ToolResultBlock {
  const serialized = serializeToolResultValue(part.result);
  return {
    kind: "tool_result",
    toolCallId: asToolCallId(toCairnToolCallIdSegment(part.id)),
    content: serialized.length > 0 ? serialized : "(empty tool output)",
    ...(isErrorToolResult(part.result) ? { isError: true } : {}),
  };
}

/** The result of a call that never got one (aborted, or skipped), as Pi records it. */
function abortedToolResultBlock(callId: string): ToolResultBlock {
  return {
    kind: "tool_result",
    toolCallId: asToolCallId(toCairnToolCallIdSegment(callId)),
    content: ABORTED_TOOL_RESULT_TEXT,
    isError: true,
  };
}

/**
 * Scans the `tool` messages (skipping control markers) that follow the assistant message
 * at `assistantIndex`, keyed by raw OpenCode tool-call id (a later result wins): final
 * results in `resultsById`, a `running` result (not final: OpenCode delivers the final one
 * in a later tool message) in `runningById` (the first one per call). `endIndex` is the
 * first message after them.
 */
function collectFollowingToolResults(
  messages: readonly SessionRequestMessage[],
  assistantIndex: number,
): {
  readonly resultsById: ReadonlyMap<string, ToolResultBlock>;
  readonly runningById: ReadonlyMap<string, ToolResultBlock>;
  readonly endIndex: number;
} {
  const resultsById = new Map<string, ToolResultBlock>();
  const runningById = new Map<string, ToolResultBlock>();
  let j = assistantIndex + 1;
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
          if (!runningById.has(part.id)) {
            runningById.set(part.id, toToolResultBlock(part));
          }
          continue;
        }
        resultsById.set(part.id, toToolResultBlock(part));
      }
    }
    j += 1;
  }
  return { resultsById, runningById, endIndex: j };
}

/** The first final (not `running`) result for `callId` in a tool message from `from` on. */
function findLaterFinalResult(
  messages: readonly SessionRequestMessage[],
  from: number,
  callId: string,
): ToolResultBlock | undefined {
  for (let j = from; j < messages.length; j += 1) {
    const message = messages[j];
    if (message?.role !== "tool") continue;
    for (const part of message.content) {
      if (
        part.type === "tool-result" &&
        part.id === callId &&
        !isRunningToolPart(part)
      ) {
        return toToolResultBlock(part);
      }
    }
  }
  return undefined;
}

/**
 * Pairs each tool call with its result in call order, skipping calls without a result and
 * repeats of a sanitised call id; a call's `providerMetadata` (or `native`) object is kept.
 */
function buildToolExchangeBlocks(
  toolCalls: readonly OpenCodeToolCallPart[],
  resultsById: ReadonlyMap<string, ToolResultBlock>,
): {
  readonly toolUses: ToolUseBlock[];
  readonly toolResults: ToolResultBlock[];
} {
  const toolUses: ToolUseBlock[] = [];
  const toolResults: ToolResultBlock[] = [];
  const seenCallIds = new Set<string>();
  for (const call of toolCalls) {
    const resultBlock = resultsById.get(call.id);
    if (resultBlock === undefined) continue;
    const sanitizedCallId = String(resultBlock.toolCallId);
    if (seenCallIds.has(sanitizedCallId)) continue;
    seenCallIds.add(sanitizedCallId);
    const meta =
      (
        call as {
          readonly providerMetadata?: unknown;
          readonly native?: unknown;
        }
      ).providerMetadata ?? (call as { readonly native?: unknown }).native;
    toolUses.push({
      kind: "tool_use",
      toolCallId: resultBlock.toolCallId,
      name: call.name,
      input: call.input,
      ...(meta !== null && typeof meta === "object"
        ? { providerMetadata: meta as Readonly<Record<string, unknown>> }
        : {}),
    });
    toolResults.push(resultBlock);
  }
  return { toolUses, toolResults };
}

/**
 * A turn converted from OpenCode's message list, before it is recorded: `msgIndex` is
 * the index of the message it starts at, `spanEnd` the index of the first message after
 * its span (the assistant message plus its tool results, or the one message). Its
 * `turnId` and `timestamp` are placeholders until `recordOpenCodeCandidates` assigns them.
 */
export interface OpenCodeTurnCandidate {
  readonly turnGroup: AtomicTurnGroup;
  readonly msgIndex: number;
  readonly spanEnd: number;
  /**
   * For a tool exchange whose `running` calls take their final result from a later tool
   * message: each such call's running result, by cairn tool call id. The exchange may have
   * been recorded while a call was still running (call by call), so history sync aligns
   * the candidate with the recorded results (`alignToRecorded`).
   */
  readonly runningResults?: ReadonlyMap<string, ToolResultBlock>;
  /**
   * What the 0.8.3-0.11.0 converter recorded for this message when it differs: a tool
   * exchange with a missing or `running` result, followed by more messages, was recorded
   * as its preamble text only (`null`: nothing, when it had no preamble). Comparisons with
   * turns that converter may have recorded (closed tasks, a pre-compaction tail) accept it.
   */
  readonly legacy?: AtomicTurnGroup | null;
}

/** Placeholder id of a candidate turn (replaced when the turn is recorded). */
const CANDIDATE_TURN_ID = "oc-candidate" as TurnId;

/**
 * Converts OpenCode messages from `startOffset` into candidate turns, pairing assistant
 * tool-call messages with their immediately following tool-result messages 1-to-1.
 * `stopIndex` is where conversion stopped: the end of the list, or the index of a
 * trailing assistant message whose tool calls have no results yet (still in flight).
 */
export function convertOpenCodeMessagesToCandidates(
  messages: readonly SessionRequestMessage[],
  startOffset: number,
): {
  readonly candidates: readonly OpenCodeTurnCandidate[];
  readonly stopIndex: number;
} {
  const candidates: OpenCodeTurnCandidate[] = [];
  let i = startOffset;
  const pushTextTurn = (
    kind: "user_turn" | "assistant_turn",
    msgIndex: number,
    spanEnd: number,
    content: TextBlock[],
  ): void => {
    if (content.length === 0) return;
    candidates.push({
      turnGroup: { kind, turnId: CANDIDATE_TURN_ID, content, timestamp: 0 },
      msgIndex,
      spanEnd,
    });
  };

  while (i < messages.length) {
    const msg = messages[i];
    if (msg === undefined) break;

    if (isOpenCodeControlMarker(msg)) {
      i += 1;
      continue;
    }

    if (msg.role === "user") {
      pushTextTurn("user_turn", i, i + 1, extractTextBlocks(msg));
      i += 1;
      continue;
    }

    if (msg.role === "assistant") {
      const toolCalls = msg.content.filter(
        (part): part is OpenCodeToolCallPart =>
          part.type === "tool-call" && !isProviderExecutedCall(part),
      );
      if (toolCalls.length === 0) {
        pushTextTurn("assistant_turn", i, i + 1, extractTextBlocks(msg));
        i += 1;
        continue;
      }

      const { resultsById, runningById, endIndex } =
        collectFollowingToolResults(messages, i);
      const missing = toolCalls.filter((call) => !resultsById.has(call.id));
      // Only wait when at the tail of the message list (tool execution still in flight).
      if (missing.length > 0 && endIndex >= messages.length) {
        break;
      }
      // Later messages arrived (R4-03): the exchange is kept. A `running` call takes its
      // final result from a later tool message when one is in view, else the running
      // result's content (a final result arriving after the exchange was recorded stays
      // out of the archive: recording is append-only). A call with no result at all was
      // aborted or skipped. Never waiting here keeps syncedMessageCount from wedging.
      const paired = new Map(resultsById);
      const runningResults = new Map<string, ToolResultBlock>();
      for (const call of missing) {
        const running = runningById.get(call.id);
        const later = findLaterFinalResult(messages, endIndex, call.id);
        if (later !== undefined && running !== undefined) {
          runningResults.set(String(running.toolCallId), running);
        }
        paired.set(
          call.id,
          later ?? running ?? abortedToolResultBlock(call.id),
        );
      }

      const preamble = extractTextBlocks(msg);
      const { toolUses, toolResults } = buildToolExchangeBlocks(
        toolCalls,
        paired,
      );
      if (toolUses.length > 0) {
        // The 0.8.3-0.11.0 converter kept such an exchange as its preamble text only.
        const differsFromLegacy = missing.length > 0 || runningById.size > 0;
        candidates.push({
          turnGroup: {
            kind: "tool_exchange",
            turnId: CANDIDATE_TURN_ID,
            ...(preamble.length > 0 ? { assistantPreamble: preamble } : {}),
            toolUses,
            toolResults,
            timestamp: 0,
          },
          msgIndex: i,
          spanEnd: endIndex,
          ...(runningResults.size > 0 ? { runningResults } : {}),
          ...(differsFromLegacy
            ? {
                legacy:
                  preamble.length > 0
                    ? {
                        kind: "assistant_turn" as const,
                        turnId: CANDIDATE_TURN_ID,
                        content: preamble,
                        timestamp: 0,
                      }
                    : null,
              }
            : {}),
        });
      }
      i = endIndex;
      continue;
    }

    i += 1;
  }

  return { candidates, stopIndex: i };
}

/**
 * The candidates as recorded turns: ids `oc-t<seq>-m<msgIndex>` with sequence numbers
 * from `initialTurnSeq + 1`, timestamps from `nowMs` (one apart).
 */
export function toRecordedOpenCodeTurns(
  candidates: readonly OpenCodeTurnCandidate[],
  nowMs: number,
  initialTurnSeq: number,
): { readonly turns: AtomicTurnGroup[]; readonly nextTurnSeq: number } {
  let turnSeq = initialTurnSeq;
  let ts = nowMs;
  const turns = candidates.map((candidate): AtomicTurnGroup => {
    turnSeq += 1;
    const turn = {
      ...candidate.turnGroup,
      turnId: formatOpenCodeTurnId(turnSeq, candidate.msgIndex),
      timestamp: ts,
    };
    ts += 1;
    return turn;
  });
  return { turns, nextTurnSeq: turnSeq };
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
  const { candidates, stopIndex } = convertOpenCodeMessagesToCandidates(
    messages,
    startOffset,
  );
  const { turns, nextTurnSeq } = toRecordedOpenCodeTurns(
    candidates,
    nowMs,
    initialTurnSeq,
  );
  return { turns, nextSyncedCount: stopIndex, nextTurnSeq };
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
