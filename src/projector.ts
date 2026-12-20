import type { SystemPart } from "@opencode/ai/effect";
import type {
  SessionContext,
  SessionRequestMessage,
} from "@opencode/plugin/promise/session";
import {
  type AtomicTurnGroup,
  asToolCallId,
  asTurnId,
  type ContextSession,
  type HarnessHeader,
  type RequestProjection,
  type TextBlock,
  type ToolResultBlock,
  type ToolUseBlock,
} from "@sayedhfatimi/cairn/core";
import type { CairnPluginOptions, OpenCodeSessionCursor } from "./types.js";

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
    try {
      return JSON.stringify(typed.value);
    } catch {
      return String(typed.value);
    }
  }
  try {
    return JSON.stringify(result);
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

/**
 * Given a slice start index in OpenCode's non-control messages array, snaps forward
 * so we NEVER slice inside an assistant(tool-call) + tool(tool-result) exchange.
 */
export function snapToAtomicBoundary(
  messages: readonly SessionRequestMessage[],
  rawStartIndex: number,
): number {
  let start = Math.max(0, Math.min(rawStartIndex, messages.length));
  while (start < messages.length && messages[start]?.role === "tool") {
    start += 1;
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
): {
  readonly turns: readonly AtomicTurnGroup[];
  readonly nextSyncedCount: number;
} {
  const turns: AtomicTurnGroup[] = [];
  let i = startOffset;
  let ts = nowMs;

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
          turnId: asTurnId(`oc-msg-${i}`),
          content,
          timestamp: ts,
        });
        ts += 1;
      }
      i += 1;
      continue;
    }

    if (msg.role === "assistant") {
      const toolCalls = msg.content.filter((part) => part.type === "tool-call");
      if (toolCalls.length === 0) {
        const content = extractTextBlocks(msg);
        if (content.length > 0) {
          turns.push({
            kind: "assistant_turn",
            turnId: asTurnId(`oc-msg-${i}`),
            content,
            timestamp: ts,
          });
          ts += 1;
        }
        i += 1;
        continue;
      }

      const toolResultsById = new Map<string, ToolResultBlock>();
      let j = i + 1;
      while (j < messages.length && messages[j]?.role === "tool") {
        const toolMsg = messages[j];
        if (toolMsg !== undefined) {
          for (const part of toolMsg.content) {
            if (part.type === "tool-result") {
              toolResultsById.set(part.id, {
                kind: "tool_result",
                toolCallId: asToolCallId(part.id),
                content: serializeToolResultValue(part.result),
                isError: isErrorToolResult(part.result) ? true : undefined,
              });
            }
          }
        }
        j += 1;
      }

      const allPaired = toolCalls.every(
        (tc) => tc.type === "tool-call" && toolResultsById.has(tc.id),
      );
      if (!allPaired) {
        break;
      }

      const preamble = extractTextBlocks(msg);
      const toolUses: ToolUseBlock[] = [];
      const toolResults: ToolResultBlock[] = [];
      for (const tc of toolCalls) {
        if (tc.type !== "tool-call") continue;
        const resultBlock = toolResultsById.get(tc.id);
        if (resultBlock === undefined) continue;
        const meta =
          (
            tc as {
              readonly providerMetadata?: unknown;
              readonly native?: unknown;
            }
          ).providerMetadata ?? (tc as { readonly native?: unknown }).native;
        toolUses.push({
          kind: "tool_use",
          toolCallId: asToolCallId(tc.id),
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
          turnId: asTurnId(`oc-msg-${i}`),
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

  return { turns, nextSyncedCount: i };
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
 * Builds an optional Zone 4 context envelope for mid-task in-place Pins, restored archive
 * spans, provisional proposals, and non-blocking advisories without mutating Zones 1–3.
 */
function buildZone4Envelope(
  projection: RequestProjection,
  advisories: readonly string[],
  restoredRefsInToolResults: ReadonlySet<string>,
): string | null {
  const lines: string[] = [];

  for (const entry of projection.zone4WorkingMaterial) {
    if (entry.kind === "in_place_pin") {
      lines.push(
        `[ACTIVE PIN (in-place, ${entry.pinId}, ${entry.pinKind})]: ${entry.content}`,
      );
    } else if (entry.kind === "restored_span") {
      // When restored via the cairn_restore tool, the verbatim content is already present
      // at its immutable turn position inside the tool-result; skip duplicating it at the tail.
      if (restoredRefsInToolResults.has(entry.archiveRef)) {
        continue;
      }
      lines.push(`[RESTORED ARCHIVE ${entry.archiveRef}]:`, entry.content);
    } else if (entry.kind === "provisional_proposal") {
      lines.push(
        `${entry.marker} (${entry.proposalId}, ${entry.proposalKind}): ${entry.content}`,
      );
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
      const placeholder = maskedByCallId.get(part.id);
      if (placeholder === undefined) return part;
      changed = true;
      return {
        ...part,
        result: {
          type: "text" as const,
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
    snap.livingPlan !== null ||
    snap.consolidatedPins.length > 0 ||
    snap.inPlacePins.length > 0 ||
    snap.activeLessons.length > 0 ||
    snap.activeStubs.length > 0 ||
    snap.pendingProposals.length > 0 ||
    snap.restoredSpanCount > 0 ||
    snap.maskBatchCount > 0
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
  readonly nowMs?: number;
}): Promise<ProjectContextResult> {
  const { session, event, options } = params;
  const nowMs = params.nowMs ?? Date.now();

  const visibleMessages = event.messages.filter(
    (m) => !isCairnControlMessage(m),
  );

  let activeTaskStartIndex = Math.min(
    params.cursor.activeTaskStartIndex,
    visibleMessages.length,
  );
  let syncedMessageCount = Math.min(
    params.cursor.syncedMessageCount,
    visibleMessages.length,
  );

  if (params.cursor.pendingBoundaryAdvance === true) {
    const trailingIsUser =
      visibleMessages.length > 0 &&
      visibleMessages[visibleMessages.length - 1]?.role === "user";
    const boundary = trailingIsUser
      ? visibleMessages.length - 1
      : visibleMessages.length;
    activeTaskStartIndex = snapToAtomicBoundary(visibleMessages, boundary);
    syncedMessageCount = Math.max(syncedMessageCount, activeTaskStartIndex);
  }

  const { turns, nextSyncedCount } = convertOpenCodeMessagesToTurns(
    visibleMessages,
    syncedMessageCount,
    nowMs,
  );
  for (const turn of turns) {
    if (turn.kind === "assistant_turn") {
      await session.recordResponse(turn);
    } else {
      await session.recordTurn(turn);
    }
  }
  syncedMessageCount = nextSyncedCount;

  const modelId = `${event.model.providerID}/${event.model.id}`;
  const updatedCursor: OpenCodeSessionCursor = {
    activeTaskStartIndex,
    syncedMessageCount,
    lastObservedMessageCount: visibleMessages.length,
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

  const lastMsg = visibleMessages[visibleMessages.length - 1];
  const pendingInput: TextBlock[] =
    lastMsg !== undefined && lastMsg.role === "user"
      ? extractTextBlocks(lastMsg)
      : [];

  const prepared = await session.prepareRequest(header, pendingInput, {
    autoCompact: autoMask,
    acknowledgeColdCache: params.cursor.acknowledgeNextColdCache === true,
  });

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
  for (const adv of prepared.advisories) {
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
  const cairnSystemParts =
    projection !== null ? renderCairnSystemParts(projection) : [];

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
  let projectedMessages = visibleMessages.slice(activeTaskStartIndex);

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

  const maskedMap = new Map<string, string>();
  if (projection !== null) {
    for (const entry of projection.zone4WorkingMaterial) {
      if (
        entry.kind === "turn_group" &&
        entry.maskedToolOutputs !== undefined
      ) {
        for (const mask of entry.maskedToolOutputs) {
          maskedMap.set(mask.toolCallId, mask.placeholder);
        }
      }
    }
  }
  projectedMessages = applyMaskedToolOutputs(projectedMessages, maskedMap);

  // Detect archiveRefs already returned verbatim by an unmasked cairn_restore tool-result
  // in the active task so we never duplicate large archives into the moving Zone 4 tail.
  const restoredRefsInToolResults = new Set<string>();
  for (const msg of projectedMessages) {
    if (msg.role !== "tool") continue;
    for (const part of msg.content) {
      if (part.type !== "tool-result") continue;
      if (
        part.name !== "cairn_restore" &&
        !part.name.endsWith("_cairn_restore") &&
        !part.name.endsWith(".cairn_restore")
      ) {
        continue;
      }
      const text = serializeToolResultValue(part.result);
      const match = text.match(/^Restored (cairn:\/\/[^\s]+)/);
      if (match?.[1]) {
        restoredRefsInToolResults.add(match[1]);
      }
    }
  }

  const envelope =
    projection !== null
      ? buildZone4Envelope(projection, advisories, restoredRefsInToolResults)
      : advisories.length > 0
        ? advisories.join("\n")
        : null;
  if (envelope !== null) {
    const envelopeMessage = {
      role: "user" as const,
      content: [{ type: "text" as const, text: envelope }],
    } as unknown as SessionRequestMessage;

    const lastIdx = projectedMessages.length - 1;
    if (lastIdx >= 0 && projectedMessages[lastIdx]?.role === "user") {
      projectedMessages = [
        ...projectedMessages.slice(0, lastIdx),
        envelopeMessage,
        projectedMessages[lastIdx] as SessionRequestMessage,
      ];
    } else {
      projectedMessages = [...projectedMessages, envelopeMessage];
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
