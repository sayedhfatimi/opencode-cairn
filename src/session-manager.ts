import type { SessionRequestMessage } from "@opencode/plugin/promise/session";
import {
  type ArchiveRef,
  asSessionId,
  asTurnId,
  type BudgetConfig,
  type Clock,
  ContextSession,
  type ControllerMode,
  DEFAULT_BUDGET_CONFIG,
  defaultClock,
  type EpistemicAuthority,
  parseArchiveRef,
  type RequestProjection,
  type ResolvedArchiveContent,
  type RestoreOptions,
  resolveZone4NudgeThreshold,
  type SessionId,
  type SessionSnapshot,
  type SummarizationPort,
} from "@sayedhfatimi/cairn/core";
import {
  convertOpenCodeMessagesToTurns,
  isOpenCodeBackgroundResultMessage,
  snapToAtomicBoundary,
} from "./projector.js";
import { OpenCodeProviderAdapter } from "./provider-bridge.js";
import type { OpenCodeStorageSessionStore } from "./storage-store.js";
import {
  type CairnPluginOptions,
  INITIAL_CURSOR,
  type OpenCodeSessionCursor,
} from "./types.js";

/**
 * Sanitizes host-supplied IDs so they never contain `/` (reserved by cairn's ArchiveRef URI grammar).
 */
export function sanitizeCairnIdSegment(raw: string, fallback = "id"): string {
  const cleaned = raw.trim().replaceAll("/", "_");
  return cleaned.length > 0 ? cleaned : fallback;
}

export function toCairnSessionId(sessionID: string): SessionId {
  return asSessionId(sanitizeCairnIdSegment(sessionID, "opencode-session"));
}

export type TrailingAssistantFetcher = (
  sessionID: string,
) => Promise<string | null>;

export type ParentSessionResolver = (
  sessionID: string,
) => Promise<string | null>;

const MAX_ANCESTOR_DEPTH = 8;

export interface SessionManagerOptions {
  readonly store: OpenCodeStorageSessionStore;
  readonly summarizer: SummarizationPort;
  readonly pluginOptions: CairnPluginOptions;
  readonly clock?: Clock;
  /** Optional host callback returning the latest trailing assistant reply text (e.g. via ctx.session.context). */
  readonly fetchTrailingAssistantText?: TrailingAssistantFetcher;
  /** Optional host callback returning the parent sessionID for a child subagent session (via ctx.session.get). */
  readonly resolveParentSessionId?: ParentSessionResolver;
  /** Maximum cached live ContextSession handles retained in memory (default 64). */
  readonly maxCachedSessions?: number;
}

const INTEGER_BUDGET_KEYS = new Set<keyof BudgetConfig>([
  "maskRecencyTurns",
  "compactionKeepRecentTurns",
]);

const ALLOWED_BUDGET_KEYS: readonly (keyof BudgetConfig)[] = [
  ...(Object.keys(DEFAULT_BUDGET_CONFIG) as (keyof BudgetConfig)[]),
  "zone4NudgeThreshold",
];

function sanitizeBudgetPatch(
  raw: Partial<BudgetConfig> | undefined,
): Partial<BudgetConfig> {
  if (raw === undefined || raw === null || typeof raw !== "object") {
    return {};
  }
  const clean: Record<string, number> = {};
  for (const key of ALLOWED_BUDGET_KEYS) {
    const val = raw[key];
    if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
      continue;
    }
    if (INTEGER_BUDGET_KEYS.has(key) && !Number.isInteger(val)) {
      continue;
    }
    clean[key] = val;
  }
  return clean as Partial<BudgetConfig>;
}

export class CairnSessionManager {
  private readonly store: OpenCodeStorageSessionStore;
  private readonly summarizer: SummarizationPort;
  private readonly pluginOptions: CairnPluginOptions;
  private readonly clock: Clock;
  private readonly fetchTrailingAssistantText:
    | TrailingAssistantFetcher
    | undefined;
  private readonly resolveParentSessionId: ParentSessionResolver | undefined;
  private readonly maxCachedSessions: number;
  private readonly sessions = new Map<
    string,
    ContextSession<RequestProjection>
  >();
  private readonly observedMessages = new Map<
    string,
    readonly SessionRequestMessage[]
  >();
  private readonly parentIdCache = new Map<string, string | null>();
  private readonly sessionLocks = new Map<string, Promise<void>>();

  constructor(options: SessionManagerOptions) {
    this.store = options.store;
    this.summarizer = options.summarizer;
    this.pluginOptions = options.pluginOptions;
    this.clock = options.clock ?? defaultClock;
    this.fetchTrailingAssistantText = options.fetchTrailingAssistantText;
    this.resolveParentSessionId = options.resolveParentSessionId;
    this.maxCachedSessions = options.maxCachedSessions ?? 64;
  }

  /**
   * Serializes all operations for a given OpenCode sessionID to prevent concurrent
   * tool calls, hooks, commands, and resets from racing on sequence numbers.
   */
  async runExclusive<T>(sessionID: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionLocks.get(sessionID) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = prev.then(
      () => gate,
      () => gate,
    );
    this.sessionLocks.set(sessionID, next);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release?.();
      if (this.sessionLocks.get(sessionID) === next) {
        this.sessionLocks.delete(sessionID);
      }
    }
  }

  private cacheSession(
    sessionID: string,
    session: ContextSession<RequestProjection>,
  ): void {
    if (this.sessions.has(sessionID)) {
      this.sessions.delete(sessionID);
    } else if (this.sessions.size >= this.maxCachedSessions) {
      const oldest = this.sessions.keys().next().value;
      if (oldest !== undefined) {
        this.sessions.delete(oldest);
      }
    }
    this.sessions.set(sessionID, session);
  }

  private buildProvider(modelId: string): OpenCodeProviderAdapter {
    const defaultWindow =
      typeof this.pluginOptions.defaultContextWindow === "number" &&
      Number.isFinite(this.pluginOptions.defaultContextWindow) &&
      this.pluginOptions.defaultContextWindow > 0
        ? this.pluginOptions.defaultContextWindow
        : 200_000;
    const defaultTTL =
      typeof this.pluginOptions.defaultCacheTTLMs === "number" &&
      Number.isFinite(this.pluginOptions.defaultCacheTTLMs) &&
      this.pluginOptions.defaultCacheTTLMs >= 0
        ? this.pluginOptions.defaultCacheTTLMs
        : 5 * 60 * 1_000;
    return new OpenCodeProviderAdapter({
      modelId,
      maxContextWindow: defaultWindow,
      cacheTTLMs: defaultTTL,
    });
  }

  private buildBudget(): BudgetConfig {
    return {
      ...DEFAULT_BUDGET_CONFIG,
      ...sanitizeBudgetPatch(this.pluginOptions.budget),
    };
  }

  /** Returns the effective default BudgetConfig without opening or mutating storage. */
  getEffectiveBudget(): BudgetConfig {
    return this.buildBudget();
  }

  async hasActiveState(sessionID: string): Promise<boolean> {
    if (this.sessions.has(sessionID)) {
      return true;
    }
    return this.store.exists(toCairnSessionId(sessionID));
  }

  /**
   * Returns the effective controllerMode for a session without opening or mutating
   * storage on idle sessions.
   */
  async getEffectiveControllerMode(sessionID: string): Promise<ControllerMode> {
    if (!(await this.hasActiveState(sessionID))) {
      return this.pluginOptions.controllerMode ?? "autonomous";
    }
    const session = await this.getOrOpenUnlocked(sessionID);
    return session.state.controllerMode;
  }

  /**
   * Records the latest non-control OpenCode messages observed by the `context` hook in memory
   * (bounded LRU, zero storage writes) so a first-action autonomous `cairn_close_task` can
   * archive all prior turns losslessly and preserve atomic tool-call boundaries.
   */
  recordObservedMessages(
    sessionID: string,
    messages: readonly SessionRequestMessage[],
  ): void {
    if (this.observedMessages.has(sessionID)) {
      this.observedMessages.delete(sessionID);
    } else if (this.observedMessages.size >= this.maxCachedSessions) {
      const oldest = this.observedMessages.keys().next().value;
      if (oldest !== undefined) {
        this.observedMessages.delete(oldest);
      }
    }
    this.observedMessages.set(sessionID, messages.slice());
  }

  private async lookupParentSessionId(
    sessionID: string,
  ): Promise<string | null> {
    if (this.resolveParentSessionId === undefined) {
      return null;
    }
    if (this.parentIdCache.has(sessionID)) {
      return this.parentIdCache.get(sessionID) ?? null;
    }
    let parentId: string | null;
    try {
      const resolved = await this.resolveParentSessionId(sessionID);
      parentId =
        typeof resolved === "string" &&
        resolved.trim().length > 0 &&
        resolved !== sessionID
          ? resolved
          : null;
    } catch {
      // Do not cache transient resolver failures so inheritance recovers on subsequent calls.
      return null;
    }
    if (this.parentIdCache.size >= this.maxCachedSessions * 4) {
      const oldest = this.parentIdCache.keys().next().value;
      if (oldest !== undefined) {
        this.parentIdCache.delete(oldest);
      }
    }
    this.parentIdCache.set(sessionID, parentId);
    return parentId;
  }

  private async listAncestorSessionIds(sessionID: string): Promise<string[]> {
    if (
      this.pluginOptions.inheritParentContext === "off" ||
      this.resolveParentSessionId === undefined
    ) {
      return [];
    }
    const ancestors: string[] = [];
    const visited = new Set<string>([sessionID]);
    let current = sessionID;
    for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
      const parentId = await this.lookupParentSessionId(current);
      if (parentId === null || visited.has(parentId)) {
        break;
      }
      visited.add(parentId);
      ancestors.push(parentId);
      current = parentId;
    }
    return ancestors;
  }

  /**
   * Returns the nearest active ancestor session's read-only snapshot when parent
   * inheritance is enabled (default `"readonly"`), or null when no active ancestor exists.
   */
  async getInheritedParentSnapshot(sessionID: string): Promise<{
    readonly parentSessionId: string;
    readonly snapshot: SessionSnapshot;
  } | null> {
    const ancestors = await this.listAncestorSessionIds(sessionID);
    for (const ancestorId of ancestors) {
      if (!(await this.hasActiveState(ancestorId))) {
        continue;
      }
      const parentSnapshot = await this.runExclusive(ancestorId, async () => {
        if (!(await this.hasActiveState(ancestorId))) {
          return null;
        }
        const parentSession = await this.getOrOpenUnlocked(ancestorId);
        return parentSession.inspect();
      });
      if (
        parentSnapshot !== null &&
        (parentSnapshot.livingPlan !== null ||
          parentSnapshot.consolidatedPins.length > 0 ||
          parentSnapshot.inPlacePins.length > 0 ||
          parentSnapshot.activeLessons.length > 0 ||
          parentSnapshot.activeStubs.length > 0)
      ) {
        return { parentSessionId: ancestorId, snapshot: parentSnapshot };
      }
    }
    return null;
  }

  /**
   * Pure read-only archive lookup supporting both the session's own ArchiveRefs and
   * (when `inheritParentContext !== "off"`) read-only lookups against ancestor ArchiveRefs.
   * Acquires at most one session lock at a time to prevent AB-BA deadlocks on cyclic metadata.
   */
  async readArchiveWithInheritance(
    sessionID: string,
    ref: ArchiveRef,
    options?: RestoreOptions,
  ): Promise<ResolvedArchiveContent> {
    const parsed = parseArchiveRef(ref);
    const ownCairnId = toCairnSessionId(sessionID);
    if (parsed.sessionId === ownCairnId) {
      return this.runExclusive(sessionID, async () => {
        if (!(await this.hasActiveState(sessionID))) {
          throw new Error(
            "No active cairn session archive exists for this session.",
          );
        }
        const session = await this.getOrOpenUnlocked(sessionID);
        return session.readArchive(ref, options);
      });
    }

    if (this.pluginOptions.inheritParentContext !== "off") {
      const ancestors = await this.listAncestorSessionIds(sessionID);
      for (const ancestorId of ancestors) {
        if (toCairnSessionId(ancestorId) !== parsed.sessionId) {
          continue;
        }
        return this.runExclusive(ancestorId, async () => {
          if (!(await this.hasActiveState(ancestorId))) {
            throw new Error(
              `Parent session "${ancestorId}" has no active cairn archive.`,
            );
          }
          const parentSession = await this.getOrOpenUnlocked(ancestorId);
          return parentSession.readArchive(ref, options);
        });
      }
    }

    throw new Error(
      `ArchiveRef "${ref}" does not belong to session "${ownCairnId}" or any active ancestor session.`,
    );
  }

  private async getOrOpenUnlocked(
    sessionID: string,
    modelId?: string,
  ): Promise<ContextSession<RequestProjection>> {
    const resolvedModel = modelId ?? "opencode/default";
    const cached = this.sessions.get(sessionID);
    if (cached !== undefined) {
      if (modelId !== undefined && cached.state.lastModelId !== modelId) {
        const switched = cached.switchProvider(this.buildProvider(modelId));
        this.cacheSession(sessionID, switched);
        return switched;
      }
      this.cacheSession(sessionID, cached);
      return cached;
    }

    const cairnId = toCairnSessionId(sessionID);
    const provider = this.buildProvider(resolvedModel);
    const exists = await this.store.exists(cairnId);
    const session = exists
      ? await ContextSession.resume({
          sessionId: cairnId,
          store: this.store,
          provider,
          summarizer: this.summarizer,
          clock: this.clock,
          snapshotIntervalEvents: 25,
        })
      : await ContextSession.open({
          sessionId: cairnId,
          store: this.store,
          provider,
          summarizer: this.summarizer,
          clock: this.clock,
          budget: this.buildBudget(),
          approvalMode: this.pluginOptions.approvalMode ?? "strict",
          controllerMode: this.pluginOptions.controllerMode ?? "autonomous",
          coldCacheMode: this.pluginOptions.coldCacheMode ?? "advisory",
          snapshotIntervalEvents: 25,
        });

    this.cacheSession(sessionID, session);
    return session;
  }

  async getOrOpen(
    sessionID: string,
    modelId?: string,
  ): Promise<ContextSession<RequestProjection>> {
    return this.getOrOpenUnlocked(sessionID, modelId);
  }

  async loadCursor(sessionID: string): Promise<OpenCodeSessionCursor> {
    return this.store.loadCursor(sessionID);
  }

  async saveCursor(
    sessionID: string,
    cursor: OpenCodeSessionCursor,
  ): Promise<void> {
    await this.store.saveCursor(sessionID, cursor);
  }

  async closeAndAdvanceTask(
    sessionID: string,
    params: {
      readonly outcome: "completed" | "abandoned";
      readonly stubLine: string;
      readonly actor?: EpistemicAuthority;
    },
  ): Promise<{
    readonly stubId: string;
    readonly archiveRef: string;
    readonly promotedCount: number;
    readonly pendingProposalCount: number;
    readonly nextTaskId: string;
    readonly prunedMessageCount: number;
  }> {
    const session = await this.getOrOpenUnlocked(sessionID);
    const cursor = await this.loadCursor(sessionID);
    let nextTurnSeq = Math.max(
      cursor.nextTurnSeq ?? 0,
      session.state.turns.size,
    );
    let syncedMessageCount = cursor.syncedMessageCount;

    const observed = this.observedMessages.get(sessionID);
    const isAutonomous = params.actor === "model_autonomous";

    // For model-invoked mid-turn close, `observed` contains every message sent to the
    // model right before it emitted `A_call(cairn_close_task)`. Sync any unsynced prior
    // turns into the closing task, while preserving a fresh trailing user prompt if the
    // model called `cairn_close_task` as its first action on a new user task turn.
    let preserveTrailingUser = false;
    let syncEndIndex = observed?.length ?? 0;
    if (observed !== undefined && observed.length > 0) {
      const safePrevStart = snapToAtomicBoundary(
        observed,
        Math.min(cursor.activeTaskStartIndex, observed.length),
      );
      const lastObserved = observed[observed.length - 1];
      preserveTrailingUser =
        isAutonomous &&
        observed.length - 1 > safePrevStart &&
        lastObserved !== undefined &&
        lastObserved.role === "user" &&
        !isOpenCodeBackgroundResultMessage(lastObserved);
      syncEndIndex = preserveTrailingUser
        ? observed.length - 1
        : observed.length;
      const syncSlice =
        syncEndIndex < observed.length
          ? observed.slice(0, syncEndIndex)
          : observed;
      const startFrom = Math.min(syncedMessageCount, syncSlice.length);
      if (syncSlice.length > startFrom) {
        const converted = convertOpenCodeMessagesToTurns(
          syncSlice,
          startFrom,
          this.clock.now(),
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
      }
    }

    // For human `/cairn close`, also sync any trailing final assistant reply that arrived
    // after the last `context` hook so the closed task archive is truly lossless.
    if (!isAutonomous && this.fetchTrailingAssistantText !== undefined) {
      try {
        const activeTaskId = session.state.activeTaskId;
        const activeTask =
          activeTaskId !== null
            ? session.state.tasks.get(activeTaskId)
            : undefined;
        // Skip when the active task has no recorded turns yet so closing an empty task
        // never copies the previous closed task's final assistant reply into it.
        if (activeTask !== undefined && activeTask.turnIds.length > 0) {
          const trailingText = await this.fetchTrailingAssistantText(sessionID);
          if (trailingText !== null && trailingText.trim().length > 0) {
            const lastTurnId =
              activeTask.turnIds[activeTask.turnIds.length - 1];
            const lastRecorded =
              lastTurnId !== undefined
                ? session.state.turns.get(lastTurnId)
                : undefined;
            const lastRecordedText =
              lastRecorded?.turnGroup.kind === "assistant_turn"
                ? lastRecorded.turnGroup.content.map((b) => b.text).join("\n")
                : lastRecorded?.turnGroup.kind === "tool_exchange" &&
                    lastRecorded.turnGroup.assistantPreamble !== undefined
                  ? lastRecorded.turnGroup.assistantPreamble
                      .map((b) => b.text)
                      .join("\n")
                  : null;

            if (lastRecordedText !== trailingText) {
              nextTurnSeq += 1;
              await session.recordResponse({
                kind: "assistant_turn",
                turnId: asTurnId(`oc-t${nextTurnSeq}-close-final`),
                content: [{ kind: "text", text: trailingText }],
                timestamp: this.clock.now(),
              });
            }
          }
        }
      } catch {
        // Best-effort trailing sync; never block task closing on host API failure.
      }
    }

    const closed = await session.closeTask({
      outcome: params.outcome,
      stubLine: params.stubLine,
      ...(params.actor !== undefined ? { actor: params.actor } : {}),
    });
    const stub = session.state.stubs.get(closed.stubId);
    const nextTaskId = await session.startTask(
      `Task ${session.state.stubs.size + 1}`,
    );

    const knownCount = Math.max(
      observed?.length ?? 0,
      cursor.lastObservedMessageCount,
    );
    const nextStart = isAutonomous
      ? observed !== undefined && observed.length > 0
        ? snapToAtomicBoundary(observed, syncEndIndex)
        : knownCount
      : knownCount;

    const {
      nudgedTaskId: _nt,
      nudgedMsgIndex: _ni,
      nudgedMessage: _nm,
      ...cursorBase
    } = cursor;
    await this.saveCursor(sessionID, {
      ...cursorBase,
      nextTurnSeq,
      activeTaskStartIndex: nextStart,
      syncedMessageCount: isAutonomous
        ? Math.min(syncedMessageCount, nextStart)
        : syncedMessageCount,
      lastObservedMessageCount: knownCount,
      pendingBoundaryAdvance: !isAutonomous,
    });
    return {
      stubId: closed.stubId,
      archiveRef:
        stub?.archiveRefs[0] ?? `cairn://${toCairnSessionId(sessionID)}`,
      promotedCount: closed.promotedPinIds.length,
      pendingProposalCount: closed.pendingProposals.length,
      nextTaskId,
      prunedMessageCount: nextStart,
    };
  }

  async acknowledgeNextColdCache(sessionID: string): Promise<void> {
    const cursor = await this.loadCursor(sessionID);
    await this.saveCursor(sessionID, {
      ...cursor,
      acknowledgeNextColdCache: true,
    });
  }

  async resetSession(sessionID: string): Promise<void> {
    this.sessions.delete(sessionID);
    this.observedMessages.delete(sessionID);
    await this.store.clearSession(toCairnSessionId(sessionID), sessionID);
  }

  async resetCursorAfterCompaction(sessionID: string): Promise<void> {
    const cursor = await this.loadCursor(sessionID);
    const session = this.sessions.get(sessionID);
    const turnSeqFloor = Math.max(
      cursor.nextTurnSeq ?? 0,
      session?.state.turns.size ?? 0,
    );
    const {
      nudgedTaskId: _nt,
      nudgedMsgIndex: _ni,
      nudgedMessage: _nm,
      ...cursorBase
    } = cursor;
    await this.saveCursor(sessionID, {
      ...cursorBase,
      activeTaskStartIndex: 0,
      syncedMessageCount: 0,
      lastObservedMessageCount: 0,
      nextTurnSeq: turnSeqFloor,
      turnSeqFloor,
      pendingBoundaryAdvance: false,
    });
  }

  async inspect(sessionID: string): Promise<{
    readonly snapshot: SessionSnapshot | null;
    readonly cursor: OpenCodeSessionCursor;
  }> {
    if (!(await this.hasActiveState(sessionID))) {
      return { snapshot: null, cursor: { ...INITIAL_CURSOR } };
    }
    const session = await this.getOrOpenUnlocked(sessionID);
    const cursor = await this.loadCursor(sessionID);
    return { snapshot: session.inspect(), cursor };
  }

  async inspectWithInheritance(sessionID: string): Promise<{
    readonly snapshot: SessionSnapshot | null;
    readonly cursor: OpenCodeSessionCursor;
    readonly inheritedFrom: string | null;
    readonly parentSnapshot: SessionSnapshot | null;
  }> {
    // Acquire own lock and ancestor lock sequentially (never nested) to prevent AB-BA deadlocks.
    const own = await this.runExclusive(sessionID, () =>
      this.inspect(sessionID),
    );
    const inherited = await this.getInheritedParentSnapshot(sessionID);
    return {
      snapshot: own.snapshot,
      cursor: own.cursor,
      inheritedFrom: inherited?.parentSessionId ?? null,
      parentSnapshot: inherited?.snapshot ?? null,
    };
  }

  getDefaultCacheTTLMs(): number {
    return typeof this.pluginOptions.defaultCacheTTLMs === "number" &&
      Number.isFinite(this.pluginOptions.defaultCacheTTLMs) &&
      this.pluginOptions.defaultCacheTTLMs >= 0
      ? this.pluginOptions.defaultCacheTTLMs
      : 5 * 60 * 1_000;
  }

  dispose(): void {
    this.sessions.clear();
    this.observedMessages.clear();
    this.parentIdCache.clear();
  }
}

export interface FormatInspectionOptions {
  readonly nowMs?: number;
  readonly cacheTTLMs?: number;
  readonly inheritedFrom?: string | null;
  readonly parentSnapshot?: SessionSnapshot | null;
}

export function formatInspection(
  snapshot: SessionSnapshot | null,
  cursor: OpenCodeSessionCursor,
  opts?: FormatInspectionOptions,
): string {
  if (snapshot === null) {
    if (
      opts?.parentSnapshot !== undefined &&
      opts.parentSnapshot !== null &&
      opts.inheritedFrom !== undefined &&
      opts.inheritedFrom !== null
    ) {
      const parentSummary = formatInspection(
        opts.parentSnapshot,
        INITIAL_CURSOR,
        { nowMs: opts.nowMs, cacheTTLMs: opts.cacheTTLMs },
      );
      return [
        `cairn session: inactive (inheriting read-only Zones 2–3 from parent session "${opts.inheritedFrom}"; parent ArchiveRefs are restorable via cairn_restore).`,
        "",
        "--- Inherited Parent Context (read-only) ---",
        parentSummary,
      ].join("\n");
    }
    return "cairn session: inactive (no Living Plan, Pins, Lessons, or Tasks recorded yet; run /cairn plan <text> or /cairn pin <text> to start).";
  }

  const nowMs = opts?.nowMs ?? Date.now();
  const cacheTTLMs = opts?.cacheTTLMs ?? 5 * 60 * 1_000;
  let cacheStatus = "idle n/a (no requests sent yet)";
  if (snapshot.lastRequestAt !== null) {
    const idleSec = Math.max(
      0,
      Math.round((nowMs - snapshot.lastRequestAt) / 1_000),
    );
    const ttlSec = Math.round(cacheTTLMs / 1_000);
    const stateLabel =
      nowMs - snapshot.lastRequestAt > cacheTTLMs
        ? "COLD (closing/pruning is cache-free now)"
        : "WARM";
    cacheStatus = `idle ${idleSec}s / ${ttlSec}s TTL (${stateLabel})`;
  }

  const planPreview =
    snapshot.livingPlan === null
      ? "(none)"
      : `rev ${snapshot.livingPlan.revision} — ${
          snapshot.livingPlan.content.length > 100
            ? `${snapshot.livingPlan.content.slice(0, 100).replace(/\s+/g, " ")}...`
            : snapshot.livingPlan.content.replace(/\s+/g, " ")
        }`;

  const nudgeThreshold = resolveZone4NudgeThreshold(snapshot.budget);
  const nudgeSummary =
    snapshot.controllerMode !== "human"
      ? `, nudge ${nudgeThreshold > 0 ? nudgeThreshold : "off"}`
      : "";
  const lines: string[] = [
    `cairn session: ${snapshot.sessionId ?? "unopened"} (events=${snapshot.eventCount}, mode=${snapshot.approvalMode}, controller=${snapshot.controllerMode}, coldCache=${snapshot.coldCacheMode})`,
    `Active task: ${snapshot.activeTask?.taskId ?? "none"} (${snapshot.activeTask?.turnIds.length ?? 0} archived turns, Zone 4 pruned prefix=${cursor.activeTaskStartIndex} OpenCode msgs)`,
    `Window & Cache: ~${snapshot.activeTaskEstimatedTokens} working tok (compaction threshold ${snapshot.budget.compactionThreshold}${nudgeSummary}) | ${cacheStatus}`,
    `Living Plan: ${planPreview}`,
    `Pins: ${snapshot.consolidatedPins.length} consolidated (Zone 3), ${snapshot.inPlacePins.length} in-place (Zone 4)`,
    `Lessons: ${snapshot.activeLessons.length} | Task Stubs: ${snapshot.activeStubs.length} | Pending Proposals: ${snapshot.pendingProposals.length}`,
    `Mask Batches: ${snapshot.maskBatchCount} | Compactions: ${snapshot.compactionCount} | Restored Spans: ${snapshot.restoredSpanCount}`,
    `Prefix FP: ${snapshot.lastPrefixFingerprint ? snapshot.lastPrefixFingerprint.slice(0, 12) : "(none)"} | Model: ${snapshot.lastModelId ?? cursor.lastModelId ?? "unknown"}`,
  ];

  if (snapshot.consolidatedPins.length > 0) {
    lines.push("Consolidated Pins (Zone 3):");
    for (const p of snapshot.consolidatedPins) {
      const tag = p.authority === "model_autonomous" ? " [MODEL]" : "";
      lines.push(`  - ${p.pinId}${tag}: ${p.content}`);
    }
  }
  if (snapshot.inPlacePins.length > 0) {
    lines.push(
      "In-Place Mid-Task Pins (Zone 4 — promotes to Zone 3 on /cairn close):",
    );
    for (const p of snapshot.inPlacePins) {
      const tag = p.authority === "model_autonomous" ? " [MODEL]" : "";
      lines.push(`  - ${p.pinId}${tag}: ${p.content}`);
    }
  }
  if (snapshot.activeLessons.length > 0) {
    lines.push("Active Lessons (Zone 3):");
    for (const l of snapshot.activeLessons) {
      lines.push(`  - ${l.lessonId}: ${l.content}`);
    }
  }
  if (snapshot.activeStubs.length > 0) {
    lines.push("Archived Task Stubs:");
    for (const stub of snapshot.activeStubs) {
      const tag = stub.authority === "model_autonomous" ? ", MODEL" : "";
      lines.push(
        `  - [${stub.outcome}${tag}] ${stub.summaryLine} (${stub.archiveRefs.join(", ")})`,
      );
    }
  }
  if (snapshot.pendingProposals.length > 0) {
    lines.push(
      "Pending Proposals (use /cairn approve <id> or /cairn reject <id>):",
    );
    for (const prop of snapshot.pendingProposals) {
      lines.push(
        `  - ${prop.proposalId} (${prop.kind}): ${prop.payload.content}`,
      );
    }
  }

  if (
    opts?.parentSnapshot !== undefined &&
    opts.parentSnapshot !== null &&
    opts.inheritedFrom !== undefined &&
    opts.inheritedFrom !== null
  ) {
    const parentSummary = formatInspection(
      opts.parentSnapshot,
      INITIAL_CURSOR,
      { nowMs: opts.nowMs, cacheTTLMs: opts.cacheTTLMs },
    );
    lines.push(
      "",
      `--- Inherited Parent Context (read-only from "${opts.inheritedFrom}") ---`,
      parentSummary,
    );
  }

  return lines.join("\n");
}
