import type {
  SessionContext,
  SessionRequestMessage,
} from "@opencode/plugin/promise/session";
import {
  type AtomicTurnGroup,
  asToolCallId,
  asTurnId,
  type CanonicalSessionState,
  type ContextSession,
  type HarnessHeader,
  type MaskableTurnClassifier,
  type RequestProjection,
  resolveZone4NudgeThreshold,
  type SessionSnapshot,
  type TextBlock,
  type ToolResultBlock,
  type ToolUseBlock,
  type TurnId,
} from "@sayedhfatimi/cairn/core";
import { inferCacheWriteToReadRatio } from "./provider-bridge.js";
import { sanitizeCairnIdSegment } from "./session-manager.js";
import type { CairnPluginOptions, OpenCodeSessionCursor } from "./types.js";

export type SystemPart = SessionContext["system"][number];

export const CAIRN_SYSTEM_METADATA_KEY = "cairnZone";
export const CAIRN_CONTROL_METADATA_KEY = "cairnControl";

const BACKGROUND_RESULT_RE =
  /^\s*(?:<background-result(?:\s[^>]*)?>[\s\S]*?<\/background-result>\s*)+$/i;
const OPENCODE_TURN_ID_RE = /^oc-t(\d+)-m(\d+)$/;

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

/** Returns true for synthetic status notices emitted by /cairn commands (never sent to LLM). */
export function isCairnControlMessage(msg: SessionRequestMessage): boolean {
  return msg.metadata?.[CAIRN_CONTROL_METADATA_KEY] === true;
}

/** Returns true for OpenCode internal control markers (effort/tool-change system messages). */
function isOpenCodeControlMarker(msg: SessionRequestMessage): boolean {
  if (msg.role !== "system") return false;
  return msg.content.every(
    (part) =>
      part.type === "effort" ||
      (part.type as string) === "tools" ||
      msg.content.length === 0,
  );
}

/** Extracts plain text blocks from an OpenCode message's content parts. */
function extractTextBlocks(msg: SessionRequestMessage): TextBlock[] {
  const blocks: TextBlock[] = [];
  for (const part of msg.content) {
    if (part.type === "text" && part.text.trim().length > 0) {
      blocks.push({ kind: "text", text: part.text });
    }
  }
  return blocks;
}

/** Serializes an OpenCode ToolResultValue into a string for cairn canonical archival. */
function serializeToolResultValue(result: unknown): string {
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

function isErrorToolResult(result: unknown): boolean {
  return (
    result !== null &&
    typeof result === "object" &&
    "type" in result &&
    (result as { readonly type: string }).type === "error"
  );
}

function isRunningToolPart(part: unknown): boolean {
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

  const allocTurnId = (msgIndex: number): ReturnType<typeof asTurnId> => {
    turnSeq += 1;
    return asTurnId(`oc-t${turnSeq}-m${msgIndex}`);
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
            const sanitizedId = sanitizeCairnIdSegment(part.id, "tool");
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

/**
 * Renders cairn Zones 2 and 3 into stable SystemPart[] blocks suitable for appending
 * to OpenCode's `event.system`. OpenCode's cache-policy automatically places a cache
 * breakpoint on `system[0]` and `system[last]`, keeping Zones 1–3 cache-warm mid-task.
 */
export function renderCairnSystemParts(
  projection: RequestProjection,
): SystemPart[] {
  const parts: SystemPart[] = [];

  if (projection.zone2LivingPlan !== null) {
    parts.push({
      type: "text",
      text: [
        `## Living Plan (rev ${projection.zone2LivingPlan.revision})`,
        projection.zone2LivingPlan.content,
      ].join("\n"),
      metadata: { [CAIRN_SYSTEM_METADATA_KEY]: 2 },
    });
  }

  const z3 = projection.zone3Survivors;
  if (z3 !== null) {
    const sections: string[] = [];
    if (z3.activePins.length > 0) {
      sections.push(
        "### Active Pins (Authoritative Decisions)",
        ...z3.activePins.map(
          (pin) =>
            `- [${pin.pinId}] (${pin.kind}, ${pin.epistemicStatus}${pin.authority === "model_autonomous" ? ", MODEL" : ""}) ${pin.content}`,
        ),
      );
    }
    if (z3.activeLessons.length > 0) {
      sections.push(
        "### Lessons Learned",
        ...z3.activeLessons.map(
          (lesson) => `- [${lesson.lessonId}] ${lesson.content}`,
        ),
      );
    }
    if (z3.taskStubs.length > 0) {
      sections.push(
        "### Completed / Archived Tasks (Restorable via cairn_restore)",
        ...z3.taskStubs.map(
          (stub) =>
            `- [${stub.outcome}${stub.authority === "model_autonomous" ? ", MODEL" : ""}] ${stub.summaryLine} (ref: ${stub.archiveRefs.join(", ")})`,
        ),
      );
    }
    if (sections.length > 0) {
      parts.push({
        type: "text",
        text: ["## Consolidated Survivors (cairn)", ...sections].join("\n"),
        metadata: { [CAIRN_SYSTEM_METADATA_KEY]: 3 },
      });
    }
  }

  return parts;
}

/**
 * Renders Zones 2–3 from a read-only `SessionSnapshot` without running `prepareRequest()`
 * (used both for blocked-request fallback and for OpenCode's `compaction` hook).
 */
export function renderCairnSystemPartsFromSnapshot(
  snapshot: SessionSnapshot,
  options?: {
    readonly includeInPlacePins?: boolean;
    readonly inheritedFromSessionId?: string | null;
  },
): SystemPart[] {
  const parts: SystemPart[] = [];
  const inheritedLabel =
    options?.inheritedFromSessionId !== undefined &&
    options.inheritedFromSessionId !== null
      ? ` (inherited read-only from parent session ${options.inheritedFromSessionId})`
      : "";

  if (snapshot.livingPlan !== null) {
    parts.push({
      type: "text",
      text: [
        `## Living Plan (rev ${snapshot.livingPlan.revision})${inheritedLabel}`,
        snapshot.livingPlan.content,
      ].join("\n"),
      metadata: { [CAIRN_SYSTEM_METADATA_KEY]: 2 },
    });
  }

  const sections: string[] = [];
  if (snapshot.consolidatedPins.length > 0) {
    sections.push(
      "### Active Pins (Authoritative Decisions)",
      ...snapshot.consolidatedPins.map(
        (pin) =>
          `- [${pin.pinId}] (${pin.kind}, ${pin.epistemicStatus}${pin.authority === "model_autonomous" ? ", MODEL" : ""}) ${pin.content}`,
      ),
    );
  }
  if (options?.includeInPlacePins === true && snapshot.inPlacePins.length > 0) {
    sections.push(
      "### Active Mid-Task Pins (In-Place Authoritative Decisions)",
      ...snapshot.inPlacePins.map(
        (pin) =>
          `- [${pin.pinId}] (${pin.kind}, ${pin.epistemicStatus}${pin.authority === "model_autonomous" ? ", MODEL" : ""}) ${pin.content}`,
      ),
    );
  }
  if (snapshot.activeLessons.length > 0) {
    sections.push(
      "### Lessons Learned",
      ...snapshot.activeLessons.map(
        (lesson) => `- [${lesson.lessonId}] ${lesson.content}`,
      ),
    );
  }
  if (snapshot.activeStubs.length > 0) {
    sections.push(
      "### Completed / Archived Tasks (Restorable via cairn_restore)",
      ...snapshot.activeStubs.map(
        (stub) =>
          `- [${stub.outcome}${stub.authority === "model_autonomous" ? ", MODEL" : ""}] ${stub.summaryLine} (ref: ${stub.archiveRefs.join(", ")})`,
      ),
    );
  }

  if (sections.length > 0) {
    parts.push({
      type: "text",
      text: [
        `## Consolidated Survivors (cairn)${inheritedLabel}`,
        ...sections,
      ].join("\n"),
      metadata: { [CAIRN_SYSTEM_METADATA_KEY]: 3 },
    });
  }

  return parts;
}

interface MaskedUserTurnEntry {
  readonly placeholder: string;
  readonly expectedText: string;
}

interface ActiveTaskMasks {
  readonly toolOutputs: Map<string, string>;
  readonly userTurnsByMsgIndex: Map<number, MaskedUserTurnEntry[]>;
}

function parseOpenCodeTurnId(
  turnId: string,
): { readonly turnSeq: number; readonly msgIndex: number } | null {
  const m = OPENCODE_TURN_ID_RE.exec(turnId);
  if (m === null || m[1] === undefined || m[2] === undefined) return null;
  const turnSeq = Number.parseInt(m[1], 10);
  const msgIndex = Number.parseInt(m[2], 10);
  if (
    !Number.isSafeInteger(turnSeq) ||
    turnSeq < 0 ||
    !Number.isSafeInteger(msgIndex) ||
    msgIndex < 0
  ) {
    return null;
  }
  return { turnSeq, msgIndex };
}

function getRecordedUserTurnText(
  state: CanonicalSessionState,
  turnId: TurnId,
): string | null {
  const recorded = state.turns.get(turnId);
  if (recorded?.turnGroup.kind !== "user_turn") return null;
  return recorded.turnGroup.content.map((b) => b.text).join("\n");
}

function pushUserTurnMask(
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

/** Collects all active Stage-1 mask placeholders for the current task directly from state. */
function collectActiveTaskMasks(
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
 * Builds an optional Zone 4 context envelope for mid-task in-place Pins, restored archive
 * spans, provisional proposals, and non-blocking advisories without mutating Zones 1–3.
 */
function buildZone4Envelope(
  projection: RequestProjection | null,
  state: CanonicalSessionState,
  advisories: readonly string[],
  suppressedRestoreIds: ReadonlySet<string>,
): string | null {
  const lines: string[] = [];
  const emittedRestoreRefs = new Set<string>();

  if (projection !== null) {
    for (const entry of projection.zone4WorkingMaterial) {
      if (entry.kind === "in_place_pin") {
        const authTag = entry.authority === "model_autonomous" ? ", MODEL" : "";
        lines.push(
          `[ACTIVE PIN (in-place, ${entry.pinId}, ${entry.pinKind}${authTag})]: ${entry.content}`,
        );
      } else if (entry.kind === "restored_span") {
        if (
          suppressedRestoreIds.has(entry.restoreId) ||
          emittedRestoreRefs.has(entry.archiveRef)
        ) {
          continue;
        }
        emittedRestoreRefs.add(entry.archiveRef);
        lines.push(`[RESTORED ARCHIVE ${entry.archiveRef}]:`, entry.content);
      } else if (entry.kind === "provisional_proposal") {
        lines.push(
          `${entry.marker} (${entry.proposalId}, ${entry.proposalKind}): ${entry.content}`,
        );
      }
    }
  } else if (state.activeTaskId !== null) {
    // Fallback when prepareRequest returned blocked: preserve in-place pins,
    // restored spans, and provisional proposals (when in provisional mode).
    for (const pin of state.pins.values()) {
      if (
        pin.status === "active" &&
        pin.placement === "in-place" &&
        pin.createdTaskId === state.activeTaskId
      ) {
        const authTag = pin.authority === "model_autonomous" ? ", MODEL" : "";
        lines.push(
          `[ACTIVE PIN (in-place, ${pin.pinId}, ${pin.kind}${authTag})]: ${pin.content}`,
        );
      }
    }
    for (let i = state.restoredSpans.length - 1; i >= 0; i -= 1) {
      const span = state.restoredSpans[i];
      if (
        span !== undefined &&
        span.taskId === state.activeTaskId &&
        !suppressedRestoreIds.has(span.restoreId) &&
        !emittedRestoreRefs.has(span.archiveRef)
      ) {
        emittedRestoreRefs.add(span.archiveRef);
        lines.push(`[RESTORED ARCHIVE ${span.archiveRef}]:`, span.content);
      }
    }
    if (state.approvalMode === "provisional") {
      for (const prop of state.proposals.values()) {
        if (prop.status === "proposed") {
          lines.push(
            `[PROVISIONAL — UNAPPROVED] (${prop.proposalId}, ${prop.kind}): ${prop.payload.content}`,
          );
        }
      }
    }
  }

  for (const note of advisories) {
    lines.push(`[cairn advisory]: ${note}`);
  }

  if (lines.length === 0) return null;
  return ["<cairn_working_context>", ...lines, "</cairn_working_context>"].join(
    "\n",
  );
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

/**
 * Anchors a deterministic once-per-task Zone 4 pressure advisory onto a single immutable
 * `user` or text/content `tool` message so prior cached turns are never mutated and
 * subsequent turns in the same task stay 100% byte-identical for provider KV caches.
 */
function attachAnchoredNudgeToOpenCodeMessage(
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

const SINGLE_TURN_SUBPHASE_HINT =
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

/**
 * Applies cairn's Stage-1 masked tool outputs and masked synthetic user turns onto
 * OpenCode's outbound message array in place, preserving tool-call / tool-result IDs
 * and OpenCode's ToolResultValue schema.
 */
function applyStage1Masks(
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
      const sanitizedId = sanitizeCairnIdSegment(part.id, "tool");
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

function hasAnyCairnFeatures(
  session: ContextSession<RequestProjection>,
  cursor: OpenCodeSessionCursor,
): boolean {
  const snap = session.inspect();
  return (
    cursor.activeTaskStartIndex > 0 ||
    cursor.pendingBoundaryAdvance === true ||
    snap.coldCacheMode === "confirm" ||
    snap.livingPlan !== null ||
    snap.consolidatedPins.length > 0 ||
    snap.inPlacePins.length > 0 ||
    snap.activeLessons.length > 0 ||
    snap.activeStubs.length > 0 ||
    snap.pendingProposals.length > 0 ||
    snap.restoredSpanCount > 0 ||
    snap.maskBatchCount > 0 ||
    snap.compactionCount > 0
  );
}

function resolveZone23Placement(
  providerID: string,
  configured: CairnPluginOptions["zone23Placement"],
): "system" | "leading-message" {
  if (configured === "system" || configured === "leading-message") {
    return configured;
  }
  // Gemini's implicit cache invalidates systemInstruction when any part mutates; keeping
  // event.system immutable preserves 100% Zone 1 cache hits across /cairn close boundaries.
  if (providerID === "google" || providerID === "google-vertex") {
    return "leading-message";
  }
  return "system";
}

export interface ProjectContextResult {
  readonly cursor: OpenCodeSessionCursor;
  readonly prunedMessageCount: number;
  readonly maskedToolCount: number;
  readonly prefixFingerprint: string | null;
  readonly applied: boolean;
}

/**
 * Synchronizes OpenCode's messages into cairn and projects Zones 2–4 onto `event.system`
 * and `event.messages` without mutating OpenCode's underlying persisted history.
 */
export async function projectOpenCodeContext(params: {
  readonly session: ContextSession<RequestProjection>;
  readonly event: SessionContext;
  readonly cursor: OpenCodeSessionCursor;
  readonly options: CairnPluginOptions;
  readonly inheritedParent?: {
    readonly parentSessionId: string;
    readonly snapshot: SessionSnapshot;
  } | null;
  readonly nowMs?: number;
}): Promise<ProjectContextResult> {
  const { session, event, options } = params;
  const nowMs = params.nowMs ?? Date.now();

  const visibleMessages = event.messages.filter(
    (m) => !isCairnControlMessage(m),
  );

  // Detect OpenCode compaction or revert (message history shrank below our synced cursor)
  const historyShrank =
    visibleMessages.length < params.cursor.syncedMessageCount;
  let activeTaskStartIndex = historyShrank
    ? 0
    : Math.min(params.cursor.activeTaskStartIndex, visibleMessages.length);
  let syncedMessageCount = historyShrank
    ? 0
    : Math.min(params.cursor.syncedMessageCount, visibleMessages.length);
  let nextTurnSeq = Math.max(
    params.cursor.nextTurnSeq ?? 0,
    session.state.turns.size,
  );
  const turnSeqFloor = historyShrank
    ? nextTurnSeq
    : (params.cursor.turnSeqFloor ?? 0);

  if (params.cursor.pendingBoundaryAdvance === true && !historyShrank) {
    // When cairn already observed prior turns (lastObservedMessageCount > 0), scan forward
    // from lastObservedMessageCount past any closing assistant/tool/system messages to the
    // first new user message of the next task (never slicing to []).
    // When lastObservedMessageCount === 0 (e.g. cairn activated mid-session right before
    // /cairn close, or right after compaction), scan backward from the end to the trailing
    // user message so prior task history is properly pruned.
    let boundary = -1;
    if (params.cursor.lastObservedMessageCount > 0) {
      const searchFrom = Math.min(
        params.cursor.lastObservedMessageCount,
        visibleMessages.length,
      );
      for (let idx = searchFrom; idx < visibleMessages.length; idx += 1) {
        if (visibleMessages[idx]?.role === "user") {
          boundary = idx;
          break;
        }
      }
    }
    if (boundary === -1) {
      for (let idx = visibleMessages.length - 1; idx >= 0; idx -= 1) {
        if (visibleMessages[idx]?.role === "user") {
          boundary = idx;
          break;
        }
      }
    }
    if (boundary >= 0) {
      activeTaskStartIndex = snapToAtomicBoundary(visibleMessages, boundary);
    }
    syncedMessageCount = Math.max(syncedMessageCount, activeTaskStartIndex);
  }

  const converted = convertOpenCodeMessagesToTurns(
    visibleMessages,
    syncedMessageCount,
    nowMs,
    nextTurnSeq,
  );
  for (const turn of converted.turns) {
    if (turn.kind === "assistant_turn") {
      await session.recordResponse(turn);
    } else {
      await session.recordTurn(turn);
    }
  }
  syncedMessageCount = converted.nextSyncedCount;
  nextTurnSeq = converted.nextTurnSeq;

  const baseSystem = event.system.filter(
    (part) => part.metadata?.[CAIRN_SYSTEM_METADATA_KEY] === undefined,
  );

  const inheritedSystemParts =
    params.inheritedParent !== undefined && params.inheritedParent !== null
      ? renderCairnSystemPartsFromSnapshot(params.inheritedParent.snapshot, {
          includeInPlacePins: true,
          inheritedFromSessionId: params.inheritedParent.parentSessionId,
        })
      : [];

  activeTaskStartIndex = snapToAtomicBoundary(
    visibleMessages,
    activeTaskStartIndex,
  );
  const activeTaskId = session.state.activeTaskId;
  const autoMask = options.autoMask ?? true;
  const activeFeatures =
    hasAnyCairnFeatures(session, params.cursor) ||
    inheritedSystemParts.length > 0;
  const nudgeEnabled =
    session.state.controllerMode !== "human" &&
    resolveZone4NudgeThreshold(session.state.budget) > 0;

  const carriedNudgeValid =
    nudgeEnabled &&
    !historyShrank &&
    params.cursor.pendingBoundaryAdvance !== true &&
    activeTaskId !== null &&
    params.cursor.nudgedTaskId === activeTaskId &&
    params.cursor.nudgedMsgIndex !== undefined &&
    params.cursor.nudgedMessage !== undefined &&
    params.cursor.nudgedMsgIndex >= activeTaskStartIndex &&
    params.cursor.nudgedMsgIndex < visibleMessages.length &&
    !(
      session.state.controllerMode === "reversible" &&
      params.cursor.nudgedMessage.includes("cairn_pin")
    );

  let nudgedTaskId: string | undefined = carriedNudgeValid
    ? params.cursor.nudgedTaskId
    : undefined;
  let nudgedMsgIndex: number | undefined = carriedNudgeValid
    ? params.cursor.nudgedMsgIndex
    : undefined;
  let nudgedMessage: string | undefined = carriedNudgeValid
    ? params.cursor.nudgedMessage
    : undefined;

  const modelId = `${event.model.providerID}/${event.model.id}`;
  const buildUpdatedCursor = (): OpenCodeSessionCursor => ({
    activeTaskStartIndex,
    syncedMessageCount,
    lastObservedMessageCount: visibleMessages.length,
    nextTurnSeq,
    turnSeqFloor,
    pendingBoundaryAdvance: false,
    acknowledgeNextColdCache: false,
    lastModelId: modelId,
    ...(nudgedTaskId !== undefined &&
    nudgedMsgIndex !== undefined &&
    nudgedMessage !== undefined
      ? { nudgedTaskId, nudgedMsgIndex, nudgedMessage }
      : {}),
  });

  const header: HarnessHeader = {
    systemPrompt:
      baseSystem.map((p) => p.text).join("\n\n") || "OpenCode coding assistant",
  };

  if (!activeFeatures && !autoMask && !nudgeEnabled) {
    event.messages = visibleMessages;
    return {
      cursor: buildUpdatedCursor(),
      prunedMessageCount: 0,
      maskedToolCount: 0,
      prefixFingerprint: null,
      applied: false,
    };
  }

  // Avoid double-counting the trailing user message when it was already recorded into activeTask.
  const lastMsg = visibleMessages[visibleMessages.length - 1];
  const trailingUserAlreadySynced =
    lastMsg !== undefined &&
    lastMsg.role === "user" &&
    syncedMessageCount >= visibleMessages.length;
  const pendingInput: TextBlock[] =
    lastMsg !== undefined &&
    lastMsg.role === "user" &&
    !trailingUserAlreadySynced
      ? extractTextBlocks(lastMsg)
      : [];

  // Run Stage-1 deterministic masking explicitly when autoMask is enabled (never silently
  // triggering unprojected Stage-2 LLM compaction inside prepareRequest).
  let prepared = await session.prepareRequest(header, pendingInput, {
    autoCompact: false,
    acknowledgeColdCache: params.cursor.acknowledgeNextColdCache === true,
  });

  const zone4TotalTokens =
    prepared.telemetry.zoneTokens.zone4WorkingMaterial +
    prepared.telemetry.zoneTokens.pendingInput;
  const shouldRunStage1 =
    autoMask &&
    ((prepared.status === "ready" &&
      zone4TotalTokens > session.state.budget.compactionThreshold) ||
      (prepared.status === "blocked" &&
        prepared.reason.kind === "BudgetConflict" &&
        prepared.reason.cause === "working_material_overflow"));

  const initialAdvisories = prepared.advisories;
  if (shouldRunStage1) {
    const isHardOverflow =
      prepared.status === "blocked" &&
      prepared.reason.kind === "BudgetConflict" &&
      prepared.reason.cause === "working_material_overflow";
    const masked = await session.compactWorkingMaterial({
      runStage1: true,
      runStage2: false,
      maskableTurnClassifier: classifyOpenCodeSyntheticTurn,
      cacheEconomics: {
        cacheWriteToReadRatio: inferCacheWriteToReadRatio(modelId),
        expectedRemainingTurns: 4,
        forceForOverflow: isHardOverflow,
      },
    });
    if (masked.stage1MaskedCount > 0) {
      prepared = await session.prepareRequest(header, pendingInput, {
        autoCompact: false,
        acknowledgeColdCache: params.cursor.acknowledgeNextColdCache === true,
      });
    }
  }

  // Anchor Zone4PressureAdvisory at most once per task onto the brand-new tail message
  // (user or text/content tool) so earlier cached turns stay untouched and subsequent
  // turns stay byte-identical without repeating the nudge.
  // Also verify the live active slice is actually near the threshold (e.g. not right after
  // OpenCode compacted the live transcript while canonical turns remain archived in cairn).
  const pressureAdvisory = prepared.advisories.find(
    (a) => a.kind === "Zone4PressureAdvisory",
  );
  let newlyAnchored = false;
  if (
    nudgedTaskId === undefined &&
    activeTaskId !== null &&
    pressureAdvisory !== undefined &&
    visibleMessages.length > activeTaskStartIndex &&
    estimateOpenCodeMessagesTokens(
      visibleMessages.slice(activeTaskStartIndex),
    ) >= Math.floor(pressureAdvisory.nudgeThreshold * 0.85)
  ) {
    const tailIdx = visibleMessages.length - 1;
    const isFreshTail =
      historyShrank ||
      params.cursor.lastObservedMessageCount === 0 ||
      tailIdx >= params.cursor.lastObservedMessageCount;
    if (
      isFreshTail &&
      isNudgeableOpenCodeTail(visibleMessages, activeTaskStartIndex)
    ) {
      const tailMsg = visibleMessages[tailIdx];
      const isSingleTurnFallback =
        tailMsg === undefined ||
        tailMsg.role !== "user" ||
        isOpenCodeBackgroundResultMessage(tailMsg);
      nudgedTaskId = activeTaskId;
      nudgedMsgIndex = tailIdx;
      nudgedMessage = isSingleTurnFallback
        ? `${pressureAdvisory.message}${SINGLE_TURN_SUBPHASE_HINT}`
        : pressureAdvisory.message;
      newlyAnchored = true;
    }
  }

  const hasAnchoredNudge =
    nudgedMsgIndex !== undefined && nudgedMessage !== undefined;
  if (
    !activeFeatures &&
    session.state.maskBatches.length === 0 &&
    !hasAnchoredNudge
  ) {
    event.messages = visibleMessages;
    return {
      cursor: buildUpdatedCursor(),
      prunedMessageCount: 0,
      maskedToolCount: 0,
      prefixFingerprint:
        prepared.status === "ready"
          ? prepared.projection.prefixFingerprint
          : null,
      applied: false,
    };
  }

  const advisories: string[] = [];
  const seenAdvisoryKeys = new Set<string>();
  for (const adv of [...prepared.advisories, ...initialAdvisories]) {
    if (adv.kind === "Zone4PressureAdvisory") continue;
    const key = `${adv.kind}:${adv.message}`;
    if (seenAdvisoryKeys.has(key)) continue;
    seenAdvisoryKeys.add(key);
    advisories.push(adv.message);
  }

  let projection: RequestProjection | null = null;
  if (prepared.status === "ready") {
    projection = prepared.projection;
  } else if (prepared.reason.kind === "ColdCacheConfirmation") {
    advisories.push(
      `${prepared.reason.message} Run "/cairn ack" or "/cairn close <stub>" to trim context.`,
    );
  } else if (prepared.reason.kind === "BudgetConflict") {
    advisories.push(
      `${prepared.reason.message} Unpin stale pins or run "/cairn close <stub>".`,
    );
  }

  const placement = resolveZone23Placement(
    event.model.providerID,
    options.zone23Placement,
  );
  // Even when prepareRequest is blocked (ColdCacheConfirmation / BudgetConflict), NEVER strip
  // authoritative Zones 2–3 from the outbound request. Preserve inherited parent Zones 2–3
  // ahead of the child's own Zones 2–3 when a child session also activates its own cairn state.
  const ownSystemParts =
    projection !== null
      ? renderCairnSystemParts(projection)
      : renderCairnSystemPartsFromSnapshot(session.inspect());
  const cairnSystemParts = [...inheritedSystemParts, ...ownSystemParts];

  if (placement === "system" && cairnSystemParts.length > 0) {
    event.system = [...baseSystem, ...cairnSystemParts];
  } else {
    event.system = baseSystem;
  }

  const prunedMessageCount = activeTaskStartIndex;
  const slicedMessages = visibleMessages.slice(activeTaskStartIndex);

  // Collect Stage-1 masks (falling back to session.state.maskBatches when prepareRequest blocked)
  const activeMasks: ActiveTaskMasks =
    projection !== null
      ? (() => {
          const toolOutputs = new Map<string, string>();
          const userTurnsByMsgIndex = new Map<number, MaskedUserTurnEntry[]>();
          for (const entry of projection.zone4WorkingMaterial) {
            if (entry.kind !== "turn_group") continue;
            if (entry.maskedToolOutputs !== undefined) {
              for (const mask of entry.maskedToolOutputs) {
                toolOutputs.set(mask.toolCallId, mask.placeholder);
              }
            }
            if (entry.maskedUserTurn !== undefined) {
              pushUserTurnMask(
                userTurnsByMsgIndex,
                session.state,
                entry.turnId,
                entry.maskedUserTurn.placeholder,
                turnSeqFloor,
              );
            }
          }
          return { toolOutputs, userTurnsByMsgIndex };
        })()
      : collectActiveTaskMasks(session.state, turnSeqFloor);

  // Legacy dedup: suppress ONLY specific `restoreId`s that were already emitted (or masked)
  // by pre-readArchive versions of `cairn_restore` (directly or via OpenCode V2 `execute`).
  // Read-only `cairn_restore` results never append SpanRestored events and MUST NEVER
  // suppress a subsequent human `/cairn restore <sameRef>` in the same task.
  const isRestoreCarrierTool = (name: string): boolean =>
    name === "execute" || /(?:^|[._:/-])cairn_restore$/i.test(name);

  const extractLegacyRestoreIds = (rawText: string): string[] => {
    const ids: string[] = [];
    const re = /Restored cairn:\/\/[^\s"'\\,})\]]+ \(restoreId=([^\s)]+)\)/g;
    let m: RegExpExecArray | null = re.exec(rawText);
    while (m !== null) {
      if (m[1] !== undefined) ids.push(m[1]);
      m = re.exec(rawText);
    }
    return ids;
  };

  const suppressedRestoreIds = new Set<string>();
  for (const msg of slicedMessages) {
    if (msg.role !== "tool") continue;
    for (const part of msg.content) {
      if (
        part.type !== "tool-result" ||
        !isRestoreCarrierTool(part.name) ||
        isErrorToolResult(part.result) ||
        isRunningToolPart(part)
      ) {
        continue;
      }
      const rawText = serializeToolResultValue(part.result);
      for (const restoreId of extractLegacyRestoreIds(rawText)) {
        suppressedRestoreIds.add(restoreId);
      }
    }
  }

  const maskedResult = applyStage1Masks(
    slicedMessages,
    activeTaskStartIndex,
    activeMasks,
  );
  let projectedMessages = maskedResult.messages;

  // Apply anchored once-per-task Zone 4 pressure nudge at its exact active-slice index
  // BEFORE any leading-message Zone 2–3 insertion so indices remain 100% aligned.
  let nudgeApplied = false;
  if (nudgedMsgIndex !== undefined && nudgedMessage !== undefined) {
    const relIdx = nudgedMsgIndex - activeTaskStartIndex;
    const targetMsg = projectedMessages[relIdx];
    if (
      relIdx >= 0 &&
      relIdx < projectedMessages.length &&
      targetMsg !== undefined &&
      targetMsg === slicedMessages[relIdx]
    ) {
      const annotated = attachAnchoredNudgeToOpenCodeMessage(
        targetMsg,
        nudgedMessage,
      );
      if (annotated !== null) {
        projectedMessages = projectedMessages.slice();
        projectedMessages[relIdx] = annotated;
        nudgeApplied = true;
      }
    }
  }
  if (newlyAnchored && !nudgeApplied) {
    nudgedTaskId = undefined;
    nudgedMsgIndex = undefined;
    nudgedMessage = undefined;
  }

  // For providers with atomic systemInstruction caching (e.g. Gemini), prepend Zones 2–3
  // into the leading user message so Zone 1 (event.system) stays 100% immutable across closeTask.
  if (placement === "leading-message" && cairnSystemParts.length > 0) {
    const zone23Block = [
      "<cairn_session_context>",
      ...cairnSystemParts.map((p) => p.text),
      "</cairn_session_context>",
    ].join("\n\n");
    const first = projectedMessages[0];
    if (first !== undefined && first.role === "user") {
      projectedMessages = [
        {
          ...first,
          content: [
            { type: "text" as const, text: zone23Block },
            ...first.content,
          ],
        } as unknown as SessionRequestMessage,
        ...projectedMessages.slice(1),
      ];
    } else {
      projectedMessages = [
        {
          role: "user" as const,
          content: [{ type: "text" as const, text: zone23Block }],
        } as unknown as SessionRequestMessage,
        ...projectedMessages,
      ];
    }
  } else {
    // Mid-turn model-invoked cairn_close_task leaves [A_call(cairn_close_task), T_result]
    // as the start of Zone 4 (possibly preceded by OpenCode system control markers).
    // Ensure Anthropic/OpenAI never receive an assistant-first conversational array.
    const firstNonControlIdx = projectedMessages.findIndex(
      (m) => !isOpenCodeControlMarker(m),
    );
    if (
      firstNonControlIdx >= 0 &&
      projectedMessages[firstNonControlIdx]?.role === "assistant"
    ) {
      projectedMessages = [
        ...projectedMessages.slice(0, firstNonControlIdx),
        {
          role: "user" as const,
          content: [
            {
              type: "text" as const,
              text: "[Task boundary — previous task archived to Zone 3]",
            },
          ],
        } as unknown as SessionRequestMessage,
        ...projectedMessages.slice(firstNonControlIdx),
      ];
    }
  }

  const envelope = buildZone4Envelope(
    projection,
    session.state,
    advisories,
    suppressedRestoreIds,
  );
  if (envelope !== null) {
    const lastIdx = projectedMessages.length - 1;
    const lastProjected = lastIdx >= 0 ? projectedMessages[lastIdx] : undefined;
    if (lastProjected !== undefined && lastProjected.role === "user") {
      // Merge into trailing user message's content parts to avoid consecutive `user` messages.
      projectedMessages = [
        ...projectedMessages.slice(0, lastIdx),
        {
          ...lastProjected,
          content: [
            { type: "text" as const, text: envelope },
            ...lastProjected.content,
          ],
        } as unknown as SessionRequestMessage,
      ];
    } else {
      projectedMessages = [
        ...projectedMessages,
        {
          role: "user" as const,
          content: [{ type: "text" as const, text: envelope }],
        } as unknown as SessionRequestMessage,
      ];
    }
  }

  event.messages = projectedMessages;

  // OpenCode manages provider-specific cache affinity natively via SessionAffinity;
  // only set promptCacheKey if explicitly enabled on OpenAI models (Anthropic rejects unknown keys).
  if (
    options.setCacheAffinity === true &&
    event.model.providerID === "openai" &&
    event.options.promptCacheKey === undefined
  ) {
    event.options.promptCacheKey = `cairn:${event.sessionID}`;
  }

  return {
    cursor: buildUpdatedCursor(),
    prunedMessageCount,
    maskedToolCount: maskedResult.maskedCount,
    prefixFingerprint: projection?.prefixFingerprint ?? null,
    applied: true,
  };
}

/**
 * Projects a parent session's Zones 2–3 read-only into a child subagent's context
 * without creating or mutating any cairn state for the child session.
 */
export function projectInheritedParentContext(params: {
  readonly parentSnapshot: SessionSnapshot;
  readonly parentSessionId: string;
  readonly event: SessionContext;
  readonly visibleMessages: readonly SessionRequestMessage[];
  readonly options: CairnPluginOptions;
}): boolean {
  const { parentSnapshot, parentSessionId, event, visibleMessages, options } =
    params;
  const parts = renderCairnSystemPartsFromSnapshot(parentSnapshot, {
    includeInPlacePins: true,
    inheritedFromSessionId: parentSessionId,
  });
  if (parts.length === 0) {
    event.messages = visibleMessages.slice();
    return false;
  }

  const baseSystem = event.system.filter(
    (part) => part.metadata?.[CAIRN_SYSTEM_METADATA_KEY] === undefined,
  );
  const placement = resolveZone23Placement(
    event.model.providerID,
    options.zone23Placement,
  );

  if (placement === "system") {
    event.system = [...baseSystem, ...parts];
    event.messages = visibleMessages.slice();
    return true;
  }

  event.system = baseSystem;
  const zone23Block = [
    "<cairn_session_context>",
    ...parts.map((p) => p.text),
    "</cairn_session_context>",
  ].join("\n\n");
  const first = visibleMessages[0];
  if (first !== undefined && first.role === "user") {
    event.messages = [
      {
        ...first,
        content: [
          { type: "text" as const, text: zone23Block },
          ...first.content,
        ],
      } as unknown as SessionRequestMessage,
      ...visibleMessages.slice(1),
    ];
  } else {
    event.messages = [
      {
        role: "user" as const,
        content: [{ type: "text" as const, text: zone23Block }],
      } as unknown as SessionRequestMessage,
      ...visibleMessages,
    ];
  }
  return true;
}
