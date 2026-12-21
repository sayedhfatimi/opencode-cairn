import type {
  SessionContext,
  SessionRequestMessage,
} from "@opencode/plugin/promise/session";
import {
  type ContextSession,
  extractLegacyRestoreIds,
  type HarnessHeader,
  inferCacheWriteToReadRatio,
  isCairnRestoreToolName,
  type RequestProjection,
  resolveZone4NudgeThreshold,
  type SessionSnapshot,
  type TextBlock,
} from "@sayedhfatimi/cairn/core";
import {
  classifyOpenCodeSyntheticTurn,
  convertOpenCodeMessagesToTurns,
  estimateOpenCodeMessagesTokens,
  extractTextBlocks,
  isCairnControlMessage,
  isErrorToolResult,
  isOpenCodeBackgroundResultMessage,
  isOpenCodeControlMarker,
  isRunningToolPart,
  serializeToolResultValue,
  snapToAtomicBoundary,
} from "./opencode-messages.js";
import {
  attachAnchoredNudgeToOpenCodeMessage,
  isNudgeableOpenCodeTail,
  SINGLE_TURN_SUBPHASE_HINT,
} from "./pressure-nudge.js";
import {
  type ActiveTaskMasks,
  applyStage1Masks,
  collectActiveTaskMasks,
  type MaskedUserTurnEntry,
  pushUserTurnMask,
} from "./stage1-masks.js";
import {
  CAIRN_SYSTEM_METADATA_KEY,
  type CairnPluginOptions,
  type OpenCodeSessionCursor,
} from "./types.js";
import {
  buildZone4Envelope,
  renderCairnSystemParts,
  renderCairnSystemPartsFromSnapshot,
  resolveZone23Placement,
} from "./zone-render.js";

/** Turns Stage-1 masking assumes are left in the task when weighing cache-write cost. */
const STAGE1_EXPECTED_REMAINING_TURNS = 4;

/**
 * Minimum share of the nudge threshold the live (OpenCode) active slice must reach before
 * a pressure nudge is anchored, so a nudge is not anchored right after OpenCode compacted.
 */
const NUDGE_LIVE_SLICE_MIN_RATIO = 0.85;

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
        expectedRemainingTurns: STAGE1_EXPECTED_REMAINING_TURNS,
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
    ) >=
      Math.floor(pressureAdvisory.nudgeThreshold * NUDGE_LIVE_SLICE_MIN_RATIO)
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
    name === "execute" || isCairnRestoreToolName(name);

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
