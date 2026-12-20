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
  type RequestProjection,
  type SessionSnapshot,
  type TextBlock,
  type ToolResultBlock,
  type ToolUseBlock,
} from "@sayedhfatimi/cairn/core";
import { sanitizeCairnIdSegment } from "./session-manager.js";
import type { CairnPluginOptions, OpenCodeSessionCursor } from "./types.js";

export type SystemPart = SessionContext["system"][number];

export const CAIRN_SYSTEM_METADATA_KEY = "cairnZone";
export const CAIRN_CONTROL_METADATA_KEY = "cairnControl";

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
            `- [${pin.pinId}] (${pin.kind}, ${pin.epistemicStatus}) ${pin.content}`,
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
            `- [${stub.outcome}] ${stub.summaryLine} (ref: ${stub.archiveRefs.join(", ")})`,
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
  options?: { readonly includeInPlacePins?: boolean },
): SystemPart[] {
  const parts: SystemPart[] = [];

  if (snapshot.livingPlan !== null) {
    parts.push({
      type: "text",
      text: [
        `## Living Plan (rev ${snapshot.livingPlan.revision})`,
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
          `- [${pin.pinId}] (${pin.kind}, ${pin.epistemicStatus}) ${pin.content}`,
      ),
    );
  }
  if (options?.includeInPlacePins === true && snapshot.inPlacePins.length > 0) {
    sections.push(
      "### Active Mid-Task Pins (In-Place Authoritative Decisions)",
      ...snapshot.inPlacePins.map(
        (pin) =>
          `- [${pin.pinId}] (${pin.kind}, ${pin.epistemicStatus}) ${pin.content}`,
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
          `- [${stub.outcome}] ${stub.summaryLine} (ref: ${stub.archiveRefs.join(", ")})`,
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

  return parts;
}

/** Collects all active Stage-1 mask placeholders for the current task directly from state. */
function collectActiveTaskMaskMap(
  state: CanonicalSessionState,
): Map<string, string> {
  const map = new Map<string, string>();
  if (state.activeTaskId === null) return map;
  for (const batch of state.maskBatches) {
    if (batch.taskId !== state.activeTaskId) continue;
    for (const target of batch.targets) {
      map.set(target.toolCallId, target.placeholder);
    }
  }
  return map;
}

/**
 * Builds an optional Zone 4 context envelope for mid-task in-place Pins, restored archive
 * spans, provisional proposals, and non-blocking advisories without mutating Zones 1–3.
 */
function buildZone4Envelope(
  projection: RequestProjection | null,
  state: CanonicalSessionState,
  advisories: readonly string[],
  suppressedRestoreRefs: ReadonlySet<string>,
): string | null {
  const lines: string[] = [];
  const emittedRestoreRefs = new Set<string>();

  if (projection !== null) {
    for (const entry of projection.zone4WorkingMaterial) {
      if (entry.kind === "in_place_pin") {
        lines.push(
          `[ACTIVE PIN (in-place, ${entry.pinId}, ${entry.pinKind})]: ${entry.content}`,
        );
      } else if (entry.kind === "restored_span") {
        if (
          suppressedRestoreRefs.has(entry.archiveRef) ||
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
        lines.push(
          `[ACTIVE PIN (in-place, ${pin.pinId}, ${pin.kind})]: ${pin.content}`,
        );
      }
    }
    for (let i = state.restoredSpans.length - 1; i >= 0; i -= 1) {
      const span = state.restoredSpans[i];
      if (
        span !== undefined &&
        span.taskId === state.activeTaskId &&
        !suppressedRestoreRefs.has(span.archiveRef) &&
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

/**
 * Applies cairn's Stage-1 masked tool outputs onto OpenCode's outbound message array
 * in place, preserving tool-call / tool-result IDs and OpenCode's ToolResultValue schema.
 */
function applyMaskedToolOutputs(
  messages: readonly SessionRequestMessage[],
  maskedByCallId: ReadonlyMap<string, string>,
): SessionRequestMessage[] {
  if (maskedByCallId.size === 0) {
    return messages.slice();
  }

  return messages.map((msg) => {
    if (msg.role !== "tool") return msg;
    let changed = false;
    const nextContent = msg.content.map((part) => {
      if (part.type !== "tool-result") return part;
      const sanitizedId = sanitizeCairnIdSegment(part.id, "tool");
      const placeholder =
        maskedByCallId.get(sanitizedId) ?? maskedByCallId.get(part.id);
      if (placeholder === undefined) return part;
      changed = true;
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

function isRestoreToolName(name: string): boolean {
  return (
    name === "cairn_restore" ||
    name.endsWith("_cairn_restore") ||
    name.endsWith(".cairn_restore")
  );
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

  const modelId = `${event.model.providerID}/${event.model.id}`;
  const updatedCursor: OpenCodeSessionCursor = {
    activeTaskStartIndex,
    syncedMessageCount,
    lastObservedMessageCount: visibleMessages.length,
    nextTurnSeq,
    pendingBoundaryAdvance: false,
    acknowledgeNextColdCache: false,
    lastModelId: modelId,
  };

  const baseSystem = event.system.filter(
    (part) => part.metadata?.[CAIRN_SYSTEM_METADATA_KEY] === undefined,
  );

  const header: HarnessHeader = {
    systemPrompt:
      baseSystem.map((p) => p.text).join("\n\n") || "OpenCode coding assistant",
  };

  const autoMask = options.autoMask ?? true;
  const activeFeatures = hasAnyCairnFeatures(session, params.cursor);

  if (!activeFeatures && !autoMask) {
    event.messages = visibleMessages;
    return {
      cursor: updatedCursor,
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
    const masked = await session.compactWorkingMaterial({
      runStage1: true,
      runStage2: false,
    });
    if (masked.stage1MaskedCount > 0) {
      prepared = await session.prepareRequest(header, pendingInput, {
        autoCompact: false,
        acknowledgeColdCache: params.cursor.acknowledgeNextColdCache === true,
      });
    }
  }

  if (!activeFeatures && session.state.maskBatches.length === 0) {
    event.messages = visibleMessages;
    return {
      cursor: updatedCursor,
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
  // authoritative Zones 2–3 from the outbound request.
  const cairnSystemParts =
    projection !== null
      ? renderCairnSystemParts(projection)
      : renderCairnSystemPartsFromSnapshot(session.inspect());

  if (placement === "system" && cairnSystemParts.length > 0) {
    event.system = [...baseSystem, ...cairnSystemParts];
  } else {
    event.system = baseSystem;
  }

  activeTaskStartIndex = snapToAtomicBoundary(
    visibleMessages,
    activeTaskStartIndex,
  );
  const prunedMessageCount = activeTaskStartIndex;
  const slicedMessages = visibleMessages.slice(activeTaskStartIndex);

  // Collect Stage-1 masks (falling back to session.state.maskBatches when prepareRequest blocked)
  const maskedMap =
    projection !== null
      ? (() => {
          const m = new Map<string, string>();
          for (const entry of projection.zone4WorkingMaterial) {
            if (
              entry.kind === "turn_group" &&
              entry.maskedToolOutputs !== undefined
            ) {
              for (const mask of entry.maskedToolOutputs) {
                m.set(mask.toolCallId, mask.placeholder);
              }
            }
          }
          return m;
        })()
      : collectActiveTaskMaskMap(session.state);

  // Track cairn_restore tool-results that were intentionally Stage-1 masked so masking a huge
  // restored archive doesn't immediately re-inject it into `<cairn_working_context>` unless a
  // newer SpanRestored event exists after the mask batch.
  const latestMaskSeqByRef = new Map<string, number>();
  const activeTaskId = session.state.activeTaskId;
  for (const msg of slicedMessages) {
    if (msg.role !== "tool") continue;
    for (const part of msg.content) {
      if (
        part.type !== "tool-result" ||
        !isRestoreToolName(part.name) ||
        isErrorToolResult(part.result) ||
        isRunningToolPart(part)
      ) {
        continue;
      }
      const sanitizedId = sanitizeCairnIdSegment(part.id, "tool");
      if (!maskedMap.has(sanitizedId) && !maskedMap.has(part.id)) continue;
      const rawText = serializeToolResultValue(part.result);
      const match = rawText.match(/^Restored (cairn:\/\/[^\s]+)/);
      if (match?.[1] && activeTaskId !== null) {
        const ref = match[1];
        for (const batch of session.state.maskBatches) {
          if (batch.taskId !== activeTaskId) continue;
          if (
            batch.targets.some(
              (t) => t.toolCallId === sanitizedId || t.toolCallId === part.id,
            )
          ) {
            latestMaskSeqByRef.set(
              ref,
              Math.max(latestMaskSeqByRef.get(ref) ?? 0, batch.createdSeq),
            );
          }
        }
      }
    }
  }

  let projectedMessages = applyMaskedToolOutputs(slicedMessages, maskedMap);

  // Detect archiveRefs already returned verbatim by an unmasked cairn_restore tool-result
  // (or intentionally masked without a newer manual restore) so we never duplicate large
  // archives into `<cairn_working_context>`.
  const suppressedRestoreRefs = new Set<string>();
  for (const msg of projectedMessages) {
    if (msg.role !== "tool") continue;
    for (const part of msg.content) {
      if (
        part.type !== "tool-result" ||
        !isRestoreToolName(part.name) ||
        isErrorToolResult(part.result) ||
        isRunningToolPart(part)
      ) {
        continue;
      }
      const text = serializeToolResultValue(part.result);
      const match = text.match(/^Restored (cairn:\/\/[^\s]+)/);
      if (match?.[1]) {
        suppressedRestoreRefs.add(match[1]);
      }
    }
  }
  for (const [ref, maskSeq] of latestMaskSeqByRef) {
    const hasNewerRestore =
      activeTaskId !== null &&
      session.state.restoredSpans.some(
        (s) =>
          s.taskId === activeTaskId &&
          s.archiveRef === ref &&
          s.createdSeq > maskSeq,
      );
    if (!hasNewerRestore) {
      suppressedRestoreRefs.add(ref);
    }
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
  }

  const envelope = buildZone4Envelope(
    projection,
    session.state,
    advisories,
    suppressedRestoreRefs,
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
    cursor: { ...updatedCursor, activeTaskStartIndex },
    prunedMessageCount,
    maskedToolCount: maskedMap.size,
    prefixFingerprint: projection?.prefixFingerprint ?? null,
    applied: true,
  };
}
