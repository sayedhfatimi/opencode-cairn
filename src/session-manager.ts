import type { SessionRequestMessage } from "@opencode/plugin/promise/session";
import {
  type ArchiveRef,
  type BudgetConfig,
  type Clock,
  ContextSession,
  type ControllerMode,
  compactedTurnIds,
  DEFAULT_BUDGET_CONFIG,
  defaultClock,
  type EpistemicAuthority,
  KeyedMutex,
  makeArchiveRef,
  parseArchiveRef,
  type RequestProjection,
  type ResolvedArchiveContent,
  type RestoreOptions,
  reconcileRecordedTurns,
  type SessionInspection,
  type StubId,
  type SummarizationPort,
  sanitizeBudgetPatch,
  type TaskCloseOutcome,
  type TaskId,
  type TurnId,
  turnGroupsEquivalent,
} from "@sayedhfatimi/cairn/core";
import { isModelAuthored } from "./authority.js";
import {
  DEFAULT_APPROVAL_MODE,
  DEFAULT_COLD_CACHE_MODE,
  DEFAULT_CONTROLLER_MODE,
  DEFAULT_MAX_CACHED_SESSIONS,
  isValidContextWindow,
  parsePluginOptions,
  resolveDefaultCacheTTLMs,
  resolveDefaultContextWindow,
} from "./config.js";
import {
  activeTaskStartInView,
  collectEraTurns,
  findRecordedTurn,
  HISTORY_COMPARISON,
  skipClosedReply,
  syncHostHistory,
} from "./history-sync.js";
import { formatCloseFinalTurnId, toCairnSessionId } from "./ids.js";
import {
  convertOpenCodeMessagesToCandidates,
  isOpenCodeBackgroundResultMessage,
  recordConvertedTurns,
  snapToAtomicBoundary,
  toRecordedOpenCodeTurns,
  withoutCairnControlMessages,
} from "./opencode-messages.js";
import { OpenCodeProviderAdapter } from "./provider-bridge.js";
import { RUN_OPENED_TASK_REFUSAL, RunTracker } from "./run-state.js";
import type { OpenCodeStorageSessionStore } from "./storage-store.js";
import {
  type CairnPluginOptions,
  DEFAULT_OPENCODE_CURSOR,
  type InheritedParentContext,
  OPENCODE_CONVERTER_VERSION,
  type OpenCodeSessionCursor,
  withConverterVersion,
  withoutNudgeAnchor,
} from "./types.js";
import { hasZone23Content } from "./zone-render.js";

export type TrailingAssistantFetcher = (
  sessionID: string,
) => Promise<string | null>;

export type ParentSessionResolver = (
  sessionID: string,
) => Promise<string | null>;

/** The session's stored transcript as request-shaped messages, or null when unavailable. */
export type HostTranscriptFetcher = (
  sessionID: string,
) => Promise<readonly SessionRequestMessage[] | null>;

/** Resolves a cairn model id (`<providerID>/<id>`) to its catalog context window, or null. */
export type ModelContextWindowResolver = (
  modelId: string,
) => Promise<number | null>;

const MAX_ANCESTOR_DEPTH = 8;

/** Provider model id for a session opened by a command or tool that names no model. */
const DEFAULT_PROVIDER_MODEL_ID = "opencode/default";

/** The resolved-parent cache holds this many entries per cached session. */
const PARENT_ID_CACHE_SIZE_FACTOR = 4;

/** Model ids whose catalog context window is kept in memory. */
const CONTEXT_WINDOW_CACHE_SIZE = 256;

/** A model the catalog did not list is looked up again after this long. */
const CONTEXT_WINDOW_MISS_RETRY_MS = 60_000;

/** Drops the least recently inserted entry once `map` holds `maxSize` entries. */
function evictOldestWhenFull<K, V>(map: Map<K, V>, maxSize: number): void {
  if (map.size >= maxSize) {
    const oldest = map.keys().next();
    if (!oldest.done) {
      map.delete(oldest.value);
    }
  }
}

/** Sets `key` as the most recent entry of a bounded LRU map, evicting the oldest when full. */
function setBoundedLru<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxSize: number,
): void {
  if (map.has(key)) {
    map.delete(key);
  } else {
    evictOldestWhenFull(map, maxSize);
  }
  map.set(key, value);
}

export interface SessionManagerOptions {
  readonly store: OpenCodeStorageSessionStore;
  readonly summarizer: SummarizationPort;
  readonly pluginOptions: CairnPluginOptions;
  readonly clock?: Clock;
  /** Optional host callback returning the latest trailing assistant reply text (e.g. via ctx.session.context). */
  readonly fetchTrailingAssistantText?: TrailingAssistantFetcher;
  /** Optional host callback returning the parent sessionID for a child subagent session (via ctx.session.get). */
  readonly resolveParentSessionId?: ParentSessionResolver;
  /**
   * Optional host callback returning a model's context window from OpenCode's model catalog
   * (`limit.input`, else `limit.context`); without one, or when it returns null or throws, the window is
   * `defaultContextWindow`.
   */
  readonly resolveModelContextWindow?: ModelContextWindowResolver;
  /**
   * Optional host callback returning the session's whole stored transcript (via
   * ctx.session.context), used by a human close when this process observed nothing yet.
   */
  readonly fetchHostTranscript?: HostTranscriptFetcher;
  /** Maximum cached live ContextSession handles retained in memory (default 64). */
  readonly maxCachedSessions?: number;
}

/** A session's inspection (null while cairn is inactive) and its stored cursor. */
export interface OpenCodeInspection {
  readonly snapshot: SessionInspection | null;
  readonly cursor: OpenCodeSessionCursor;
}

/** An inspection plus the nearest active ancestor's, when one is inherited. */
export interface InheritedSessionInspection extends OpenCodeInspection {
  readonly inheritedFrom: string | null;
  readonly parentSnapshot: SessionInspection | null;
}

export interface CloseAndAdvanceTaskParams {
  readonly outcome: TaskCloseOutcome;
  readonly stubLine: string;
  /** `"model_autonomous"` for the controller tools; omitted for human `/cairn` closes. */
  readonly actor?: EpistemicAuthority;
}

export interface CloseAndAdvanceTaskResult {
  readonly stubId: StubId;
  /**
   * The closed stub's first ArchiveRef; when the stub is missing from state, the ref core
   * writes for the closed task (`cairn://<session>/<closedTaskId>`).
   */
  readonly archiveRef: ArchiveRef;
  readonly promotedCount: number;
  readonly pendingProposalCount: number;
  readonly nextTaskId: TaskId;
  /** OpenCode messages pruned from Zone 4 (the new `activeTaskStartIndex`). */
  readonly prunedMessageCount: number;
}

/** Text of a recorded assistant turn or a tool exchange's preamble, else null. */
function assistantTextOf(
  session: ContextSession<RequestProjection>,
  turnId: TurnId | undefined,
): string | null {
  const recorded =
    turnId !== undefined ? session.state.turns.get(turnId) : undefined;
  if (recorded?.turnGroup.kind === "assistant_turn") {
    return recorded.turnGroup.content.map((b) => b.text).join("\n");
  }
  if (
    recorded?.turnGroup.kind === "tool_exchange" &&
    recorded.turnGroup.assistantPreamble !== undefined
  ) {
    return recorded.turnGroup.assistantPreamble.map((b) => b.text).join("\n");
  }
  return null;
}

/**
 * Turns the host transcript holds beyond what the newest closed task already archived
 * (an unobserved close after an OpenCode restart may fetch a transcript an earlier such
 * close archived; the "already archived" marker is in memory only): the transcript's
 * candidates are reconciled by content against that task's turns, located by their first
 * turn (its index is a hint). With no closed task, or none found, the whole transcript.
 */
function transcriptCandidatesToArchive(
  session: ContextSession<RequestProjection>,
  candidates: ReturnType<
    typeof convertOpenCodeMessagesToCandidates
  >["candidates"],
): ReturnType<typeof convertOpenCodeMessagesToCandidates>["candidates"] {
  const state = session.state;
  let newest: TaskId | null = null;
  for (const task of state.tasks.values()) {
    if (task.taskId !== state.activeTaskId && task.turnIds.length > 0) {
      newest = task.taskId;
    }
  }
  if (newest === null) {
    return candidates;
  }
  const turns = collectEraTurns(state, -1).filter((t) => t.taskId === newest);
  const first = turns.find((t) => t.msgIndex !== undefined);
  if (first === undefined) {
    return candidates;
  }
  const start = findRecordedTurn(first, candidates);
  if (start === -1) {
    return candidates;
  }
  const r = reconcileRecordedTurns(turns, candidates.slice(start), {
    ...HISTORY_COMPARISON,
    compacted: compactedTurnIds(state),
  });
  if (r.outcome === "diverged") {
    return candidates.slice(start + r.matched);
  }
  if (r.outcome === "shorter") {
    return [];
  }
  const last = turns[turns.length - 1];
  const end =
    last !== undefined && last.msgIndex === undefined
      ? skipClosedReply(candidates, start + r.matched)
      : start + r.matched;
  return candidates.slice(end);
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
  private readonly resolveModelContextWindow:
    | ModelContextWindowResolver
    | undefined;
  private readonly fetchHostTranscript: HostTranscriptFetcher | undefined;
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
  /** Sessions whose host transcript a close in this process archived (until a hook observes them). */
  private readonly hostArchivedSessions = new Map<string, true>();
  /**
   * The observed transcript (by reference) each session's last model close ran against. A
   * context hook replaces the observed list, so the same reference means the same in-flight
   * assistant message: the one whose close opened the active task.
   */
  private readonly modelCloseObserved = new Map<
    string,
    readonly SessionRequestMessage[]
  >();
  /**
   * Catalog context window per model id: a hit is kept; a miss (null: not in the catalog)
   * only until CONTEXT_WINDOW_MISS_RETRY_MS has passed; failures are not kept.
   */
  private readonly contextWindowCache = new Map<
    string,
    { readonly window: number | null; readonly checkedAt: number }
  >();
  /**
   * Each child's inherited parent snapshot and the child task it was taken for (null: taken
   * before the child had a cached task), kept in memory only.
   */
  private readonly childInheritance = new Map<
    string,
    { readonly taskId: TaskId | null; readonly context: InheritedParentContext }
  >();
  /** The model id each live session's provider was built for, and whether its window came from the catalog. */
  private readonly providerBuilds = new WeakMap<
    ContextSession<RequestProjection>,
    { readonly modelId: string; readonly fromCatalog: boolean }
  >();
  private readonly sessionLocks = new KeyedMutex();
  /** Which sessions have a run in flight (R4-01), from the host's hooks and events. */
  readonly runs: RunTracker;

  constructor(options: SessionManagerOptions) {
    this.store = options.store;
    this.summarizer = options.summarizer;
    // Same per-key rules as config: an invalid value is dropped so its default applies.
    this.pluginOptions = parsePluginOptions(options.pluginOptions);
    this.clock = options.clock ?? defaultClock;
    this.fetchTrailingAssistantText = options.fetchTrailingAssistantText;
    this.resolveParentSessionId = options.resolveParentSessionId;
    this.resolveModelContextWindow = options.resolveModelContextWindow;
    this.fetchHostTranscript = options.fetchHostTranscript;
    this.maxCachedSessions =
      options.maxCachedSessions ?? DEFAULT_MAX_CACHED_SESSIONS;
    this.runs = new RunTracker(this.maxCachedSessions, () => this.clock.now());
  }

  /**
   * Serializes all operations for a given OpenCode sessionID to prevent concurrent
   * tool calls, hooks, commands, and resets from racing on sequence numbers.
   */
  runExclusive<T>(sessionID: string, fn: () => Promise<T>): Promise<T> {
    return this.sessionLocks.run(sessionID, fn);
  }

  private cacheSession(
    sessionID: string,
    session: ContextSession<RequestProjection>,
  ): void {
    setBoundedLru(this.sessions, sessionID, session, this.maxCachedSessions);
  }

  /**
   * The model's context window from the host's model catalog, else `defaultContextWindow`.
   * `modelId` undefined (a command or tool that names no model) skips the lookup.
   */
  private async resolveContextWindow(
    modelId: string | undefined,
  ): Promise<{ readonly window: number; readonly fromCatalog: boolean }> {
    const fallback = {
      window: resolveDefaultContextWindow(this.pluginOptions),
      fromCatalog: false,
    };
    if (modelId === undefined || this.resolveModelContextWindow === undefined) {
      return fallback;
    }
    let entry = this.contextWindowCache.get(modelId);
    if (
      entry === undefined ||
      (entry.window === null &&
        this.clock.now() - entry.checkedAt >= CONTEXT_WINDOW_MISS_RETRY_MS)
    ) {
      let resolved: number | null;
      try {
        const window = await this.resolveModelContextWindow(modelId);
        resolved = isValidContextWindow(window) ? window : null;
      } catch {
        // Not cached: a transient catalog failure is retried on the next request.
        return fallback;
      }
      entry = { window: resolved, checkedAt: this.clock.now() };
      setBoundedLru(
        this.contextWindowCache,
        modelId,
        entry,
        CONTEXT_WINDOW_CACHE_SIZE,
      );
    }
    return entry.window !== null
      ? { window: entry.window, fromCatalog: true }
      : fallback;
  }

  private async buildProvider(modelId: string | undefined): Promise<{
    readonly provider: OpenCodeProviderAdapter;
    readonly fromCatalog: boolean;
  }> {
    const { window, fromCatalog } = await this.resolveContextWindow(modelId);
    return {
      provider: new OpenCodeProviderAdapter({
        modelId: modelId ?? DEFAULT_PROVIDER_MODEL_ID,
        maxContextWindow: window,
        cacheTTLMs: resolveDefaultCacheTTLMs(this.pluginOptions),
      }),
      fromCatalog,
    };
  }

  /**
   * Whether a cached session must switch provider for `modelId`: another model, or a
   * provider built on a catalog miss whose model the catalog now lists.
   */
  private async needsProviderSwitch(
    session: ContextSession<RequestProjection>,
    modelId: string,
  ): Promise<boolean> {
    const built = this.providerBuilds.get(session);
    if (built?.modelId !== modelId) {
      return true;
    }
    return (
      !built.fromCatalog &&
      this.resolveModelContextWindow !== undefined &&
      (await this.resolveContextWindow(modelId)).fromCatalog
    );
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
      return this.pluginOptions.controllerMode ?? DEFAULT_CONTROLLER_MODE;
    }
    const session = await this.getCachedOrOpen(sessionID);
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
    setBoundedLru(
      this.observedMessages,
      sessionID,
      messages.slice(),
      this.maxCachedSessions,
    );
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
    // Not a touch: a concurrent lookup may have cached this id meanwhile.
    evictOldestWhenFull(
      this.parentIdCache,
      this.maxCachedSessions * PARENT_ID_CACHE_SIZE_FACTOR,
    );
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
  async getInheritedParentSnapshot(
    sessionID: string,
  ): Promise<InheritedParentContext | null> {
    const ancestors = await this.listAncestorSessionIds(sessionID);
    for (const ancestorId of ancestors) {
      if (!(await this.hasActiveState(ancestorId))) {
        continue;
      }
      const parentSnapshot = await this.runExclusive(ancestorId, async () => {
        if (!(await this.hasActiveState(ancestorId))) {
          return null;
        }
        const parentSession = await this.getCachedOrOpen(ancestorId);
        return parentSession.inspect();
      });
      if (parentSnapshot !== null && hasZone23Content(parentSnapshot)) {
        return { parentSessionId: ancestorId, snapshot: parentSnapshot };
      }
    }
    return null;
  }

  /**
   * The parent Zones 2–3 a child request carries: a snapshot of the nearest active
   * ancestor's, taken when the child's task starts and kept until the child's active task
   * changes, so parent pins, closes and approvals never rewrite the child's cached prompt
   * mid-task. An inactive child keeps the snapshot from its first hook (its first task
   * inherits it on activation); after a restart it is taken again. Only a snapshot with
   * parent Zones 2–3 is kept, so a missing or failed lookup is retried on the next hook.
   * Reads the child's cached state without its lock (callers take no lock first).
   */
  async getChildInheritedContext(
    sessionID: string,
  ): Promise<InheritedParentContext | null> {
    const childTaskId =
      this.sessions.get(sessionID)?.state.activeTaskId ?? null;
    const kept = this.childInheritance.get(sessionID);
    if (
      kept !== undefined &&
      (childTaskId === null ||
        kept.taskId === null ||
        kept.taskId === childTaskId)
    ) {
      setBoundedLru(
        this.childInheritance,
        sessionID,
        { taskId: childTaskId ?? kept.taskId, context: kept.context },
        this.maxCachedSessions,
      );
      return kept.context;
    }
    const fresh = await this.getInheritedParentSnapshot(sessionID);
    if (fresh === null) {
      this.childInheritance.delete(sessionID);
      return null;
    }
    setBoundedLru(
      this.childInheritance,
      sessionID,
      { taskId: childTaskId, context: fresh },
      this.maxCachedSessions,
    );
    return fresh;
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
        const session = await this.getCachedOrOpen(sessionID);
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
          const parentSession = await this.getCachedOrOpen(ancestorId);
          return parentSession.readArchive(ref, options);
        });
      }
    }

    throw new Error(
      `ArchiveRef "${ref}" does not belong to session "${ownCairnId}" or any active ancestor session.`,
    );
  }

  /**
   * Returns the cached live session (switching its provider when `modelId` changed), or
   * resumes it from storage, or opens a new one. Takes no lock: callers that mutate the
   * session hold it via runExclusive.
   */
  private async getCachedOrOpen(
    sessionID: string,
    modelId?: string,
  ): Promise<ContextSession<RequestProjection>> {
    const cached = this.sessions.get(sessionID);
    if (cached !== undefined) {
      // Compared with the provider's own model, not the state's last telemetry model: a
      // session a command opened (or resumed) without a model must still switch to it.
      if (
        modelId !== undefined &&
        (await this.needsProviderSwitch(cached, modelId))
      ) {
        const built = await this.buildProvider(modelId);
        const switched = cached.switchProvider(built.provider);
        this.providerBuilds.set(switched, {
          modelId,
          fromCatalog: built.fromCatalog,
        });
        this.cacheSession(sessionID, switched);
        return switched;
      }
      this.cacheSession(sessionID, cached);
      return cached;
    }

    const cairnId = toCairnSessionId(sessionID);
    const { provider, fromCatalog } = await this.buildProvider(modelId);
    const exists = await this.store.exists(cairnId);
    if (!exists) {
      // A cursor without its stream (an interrupted reset, R6-01) describes a session
      // that no longer exists: the new one starts from the default cursor.
      await this.store.removeCursor(sessionID);
    }
    // No `snapshotIntervalEvents`: automatic snapshots are off (R4-07). A full-state
    // snapshot is about as large as the stream, so writing one every N events made storage
    // quadratic; resume replays the segmented log, and an existing snapshot is still used.
    const session = exists
      ? await ContextSession.resume({
          sessionId: cairnId,
          store: this.store,
          provider,
          summarizer: this.summarizer,
          clock: this.clock,
        })
      : await ContextSession.open({
          sessionId: cairnId,
          store: this.store,
          provider,
          summarizer: this.summarizer,
          clock: this.clock,
          budget: this.buildBudget(),
          approvalMode:
            this.pluginOptions.approvalMode ?? DEFAULT_APPROVAL_MODE,
          controllerMode:
            this.pluginOptions.controllerMode ?? DEFAULT_CONTROLLER_MODE,
          coldCacheMode:
            this.pluginOptions.coldCacheMode ?? DEFAULT_COLD_CACHE_MODE,
        });

    this.providerBuilds.set(session, {
      modelId: provider.modelId,
      fromCatalog,
    });
    this.cacheSession(sessionID, session);
    return session;
  }

  async getOrOpen(
    sessionID: string,
    modelId?: string,
  ): Promise<ContextSession<RequestProjection>> {
    return this.getCachedOrOpen(sessionID, modelId);
  }

  /** The stored cursor; the default one while the session has no stream (R6-01). */
  async loadCursor(sessionID: string): Promise<OpenCodeSessionCursor> {
    if (
      !this.sessions.has(sessionID) &&
      !(await this.store.exists(toCairnSessionId(sessionID)))
    ) {
      return { ...DEFAULT_OPENCODE_CURSOR };
    }
    return this.store.loadCursor(sessionID);
  }

  async saveCursor(
    sessionID: string,
    cursor: OpenCodeSessionCursor,
  ): Promise<void> {
    await this.store.saveCursor(sessionID, cursor);
  }

  /**
   * Syncs the turns OpenCode showed the model before a close (from the last `context`
   * hook) into the closing task, reconciled with the recorded turns like a hook. A
   * model-invoked close keeps a fresh trailing user prompt out of it (`syncEndIndex`
   * excludes it) when the model closed as its first action. A human close during a run
   * syncs only what precedes the run's prompt (`runPromptIndex`): the run starts the next
   * task.
   */
  private async syncObservedTurnsBeforeClose(
    session: ContextSession<RequestProjection>,
    observed: readonly SessionRequestMessage[] | undefined,
    cursor: OpenCodeSessionCursor,
    isAutonomous: boolean,
    position: {
      readonly syncedMessageCount: number;
      readonly nextTurnSeq: number;
    },
    runPromptIndex: number | null,
  ): Promise<{
    readonly syncEndIndex: number;
    readonly syncedMessageCount: number;
    readonly nextTurnSeq: number;
    readonly turnSeqFloor?: number;
  }> {
    const { syncedMessageCount, nextTurnSeq } = position;
    if (observed === undefined || observed.length === 0) {
      return { syncEndIndex: 0, syncedMessageCount, nextTurnSeq };
    }
    const safePrevStart = snapToAtomicBoundary(
      observed,
      Math.min(cursor.activeTaskStartIndex, observed.length),
    );
    const lastObserved = observed[observed.length - 1];
    const preserveTrailingUser =
      isAutonomous &&
      observed.length - 1 > safePrevStart &&
      lastObserved !== undefined &&
      lastObserved.role === "user" &&
      !isOpenCodeBackgroundResultMessage(lastObserved);
    const syncEndIndex =
      runPromptIndex !== null
        ? runPromptIndex
        : preserveTrailingUser
          ? observed.length - 1
          : observed.length;
    const syncSlice =
      syncEndIndex < observed.length
        ? observed.slice(0, syncEndIndex)
        : observed;
    const synced = await syncHostHistory({
      session,
      visible: syncSlice,
      cursor: { ...cursor, syncedMessageCount, nextTurnSeq },
      nowMs: this.clock.now(),
      resolveCompaction: false,
      advanceFallback: "keep",
      converterVersion: OPENCODE_CONVERTER_VERSION,
      // The close goes ahead (as Pi's does, RX-01); its archive keeps the turns as first
      // recorded.
      onWithdrawError: (err, turnIds) => {
        console.warn(
          `[opencode-cairn] close sync could not withdraw ${turnIds.length} turn(s) whose messages changed; the closed task's archive keeps them as first recorded: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      },
    });
    return {
      syncEndIndex,
      syncedMessageCount: synced.syncedMessageCount,
      nextTurnSeq: synced.nextTurnSeq,
      // A new era, or another converter's log adopted behind an era cut.
      ...(synced.turnSeqFloor !== (cursor.turnSeqFloor ?? 0)
        ? { turnSeqFloor: synced.turnSeqFloor }
        : {}),
    };
  }

  /**
   * A model close keeps the prompt that led to it (the observed messages from `nextStart`)
   * for the next task, and a human close during a run keeps the run: withdraws the closing
   * task's last recorded turns that hold them (by content, in order), so the next hook
   * records them once, in the next task. A human close between runs keeps nothing and
   * withdraws nothing. Best effort: a failure is logged and the close goes ahead (the kept
   * messages are then archived twice).
   */
  private async withdrawTurnsKeptForNextTask(
    session: ContextSession<RequestProjection>,
    turnSeqFloor: number,
    observed: readonly SessionRequestMessage[],
    nextStart: number,
  ): Promise<void> {
    const keptCandidates = convertOpenCodeMessagesToCandidates(
      observed,
      0,
    ).candidates.filter((c) => c.msgIndex >= nextStart);
    if (keptCandidates.length === 0) {
      return;
    }
    const activeTaskId = session.state.activeTaskId;
    const activeTurns = collectEraTurns(session.state, turnSeqFloor).filter(
      (t) => t.taskId === activeTaskId && t.msgIndex !== undefined,
    );
    // The kept messages are the last observed ones, recorded last.
    const offset = activeTurns.length - keptCandidates.length;
    const kept =
      offset >= 0 &&
      keptCandidates.every((c, i) => {
        const turn = activeTurns[offset + i];
        return (
          turn !== undefined &&
          turnGroupsEquivalent(turn.turnGroup, c.turnGroup, HISTORY_COMPARISON)
        );
      })
        ? activeTurns.slice(offset).map((t) => t.turnId)
        : [];
    // Core refuses turns a compaction replaced (RX-01): those stay in the closed task.
    const compacted = compactedTurnIds(session.state);
    const withdrawable = kept.filter((id) => !compacted.has(id));
    if (withdrawable.length === 0) {
      return;
    }
    try {
      await session.withdrawTurns(withdrawable);
    } catch (err) {
      console.warn(
        `[opencode-cairn] close could not withdraw ${withdrawable.length} turn(s) kept for the next task; they stay in the closed task's archive too: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * The host's stored transcript for a close that observed nothing (empty for a session with
   * no messages yet), or null when the host cannot provide it or the fetch fails.
   */
  private async fetchTranscriptForClose(
    sessionID: string,
  ): Promise<readonly SessionRequestMessage[] | null> {
    if (this.fetchHostTranscript === undefined) {
      return null;
    }
    try {
      return await this.fetchHostTranscript(sessionID);
    } catch {
      return null;
    }
  }

  /**
   * True for a human close that has nothing to archive from this process: no transcript
   * observed by a `context` hook, nothing synced, no host transcript archived by an earlier
   * close here, and no turns recorded in the active task (e.g. after an OpenCode restart,
   * before any hook). Opens no session for one that has no stored state.
   */
  private async isUnobservedClose(
    sessionID: string,
    cursor: OpenCodeSessionCursor,
    isAutonomous: boolean,
  ): Promise<boolean> {
    if (
      isAutonomous ||
      this.observedMessages.has(sessionID) ||
      this.hostArchivedSessions.has(sessionID) ||
      cursor.syncedMessageCount > 0
    ) {
      return false;
    }
    if (!(await this.hasActiveState(sessionID))) {
      return true;
    }
    const session = await this.getCachedOrOpen(sessionID);
    const activeTaskId = session.state.activeTaskId;
    return (
      activeTaskId === null ||
      (session.state.tasks.get(activeTaskId)?.turnIds.length ?? 0) === 0
    );
  }

  /**
   * For a human `/cairn close`, records the final assistant reply that arrived after the
   * last `context` hook (fetched from the host) so the closed task's archive is lossless.
   * Best effort: host failures are ignored. Returns the next turn sequence.
   */
  private async syncTrailingAssistantReply(
    sessionID: string,
    session: ContextSession<RequestProjection>,
    nextTurnSeq: number,
  ): Promise<number> {
    if (this.fetchTrailingAssistantText === undefined) {
      return nextTurnSeq;
    }
    let turnSeq = nextTurnSeq;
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
          const lastTurnId = activeTask.turnIds[activeTask.turnIds.length - 1];
          if (assistantTextOf(session, lastTurnId) !== trailingText) {
            turnSeq += 1;
            await session.recordResponse({
              kind: "assistant_turn",
              turnId: formatCloseFinalTurnId(turnSeq),
              content: [{ kind: "text", text: trailingText }],
              timestamp: this.clock.now(),
            });
          }
        }
      }
    } catch {
      // Best-effort trailing sync; never block task closing on host API failure.
    }
    return turnSeq;
  }

  async closeAndAdvanceTask(
    sessionID: string,
    params: CloseAndAdvanceTaskParams,
  ): Promise<CloseAndAdvanceTaskResult> {
    const cursor = await this.loadCursor(sessionID);
    const observed = this.observedMessages.get(sessionID);
    const isAutonomous = isModelAuthored(params.actor);
    // With nothing observed, the host transcript is the only record of what the close would
    // prune: archive it, or refuse before anything is written.
    const hostTranscript = (await this.isUnobservedClose(
      sessionID,
      cursor,
      isAutonomous,
    ))
      ? await this.fetchTranscriptForClose(sessionID)
      : undefined;
    if (hostTranscript === null) {
      throw new Error(
        "nothing observed yet: cairn has not seen this session's messages since OpenCode started and could not read its stored transcript, so this close would archive nothing. Send a message first, then close.",
      );
    }
    // A human close while a run is in flight (R4-01, Pi's decision K): the run's prompt and
    // everything after it start the next task; when that prompt opened the active task
    // (or is read as doing so) the close is refused before anything is written.
    let runPromptIndex: number | null = null;
    if (
      !isAutonomous &&
      this.runs.inFlight(sessionID) &&
      observed !== undefined &&
      observed.length > 0
    ) {
      const state = (await this.hasActiveState(sessionID))
        ? (await this.getCachedOrOpen(sessionID)).state
        : null;
      const taskStart = activeTaskStartInView(state, observed, cursor);
      runPromptIndex = this.runs.promptIndex(
        sessionID,
        observed,
        taskStart,
        cursor.turnSeqFloor ?? 0,
      );
      if (runPromptIndex <= taskStart) {
        throw new Error(RUN_OPENED_TASK_REFUSAL);
      }
    }
    const session = await this.getCachedOrOpen(sessionID);
    if (
      isAutonomous &&
      observed !== undefined &&
      this.modelCloseObserved.get(sessionID) === observed
    ) {
      throw new Error(
        "this assistant message already closed a task, so the active task started with it; only one cairn_close_task or cairn_abandon_task per message. Close the active task in a later message once its work is done.",
      );
    }

    // For model-invoked mid-turn close, `observed` contains every message sent to the
    // model right before it emitted `A_call(cairn_close_task)`.
    const synced = await this.syncObservedTurnsBeforeClose(
      session,
      observed,
      cursor,
      isAutonomous,
      {
        syncedMessageCount: cursor.syncedMessageCount,
        nextTurnSeq: Math.max(
          cursor.nextTurnSeq ?? 0,
          session.state.turns.size,
        ),
      },
      runPromptIndex,
    );
    let nextTurnSeq = synced.nextTurnSeq;
    if (hostTranscript !== undefined) {
      const { candidates } = convertOpenCodeMessagesToCandidates(
        hostTranscript,
        0,
      );
      const converted = toRecordedOpenCodeTurns(
        transcriptCandidatesToArchive(session, candidates),
        this.clock.now(),
        nextTurnSeq,
      );
      await recordConvertedTurns(session, converted.turns);
      nextTurnSeq = converted.nextTurnSeq;
      // A further close before any hook must not archive the same transcript again.
      setBoundedLru(
        this.hostArchivedSessions,
        sessionID,
        true,
        this.maxCachedSessions,
      );
    } else if (!isAutonomous && runPromptIndex === null) {
      // (During a run, the latest reply belongs to the run, so to the next task.)
      nextTurnSeq = await this.syncTrailingAssistantReply(
        sessionID,
        session,
        nextTurnSeq,
      );
    }

    // The stored transcript does not line up with the hook's list: its length is what this
    // close observed, so the next task starts at the first user message after it.
    const knownCount = Math.max(
      observed?.length ?? 0,
      cursor.lastObservedMessageCount,
      hostTranscript?.length ?? 0,
    );
    // A model close, or a human close during a run, keeps part of the observed list for
    // the next task.
    const keepsForNextTask =
      (isAutonomous || runPromptIndex !== null) &&
      observed !== undefined &&
      observed.length > 0;
    const nextStart =
      keepsForNextTask && observed !== undefined
        ? snapToAtomicBoundary(observed, synced.syncEndIndex)
        : knownCount;
    if (keepsForNextTask && observed !== undefined) {
      await this.withdrawTurnsKeptForNextTask(
        session,
        synced.turnSeqFloor ?? cursor.turnSeqFloor ?? 0,
        observed,
        nextStart,
      );
    }

    // Captured before closing: core's own ArchiveRef names the task active at close.
    const closedTaskId = session.state.activeTaskId;
    const closed = await session.closeTask({
      outcome: params.outcome,
      stubLine: params.stubLine,
      ...(params.actor !== undefined ? { actor: params.actor } : {}),
    });
    if (closedTaskId === null) {
      // Unreachable: closeTask throws when no task is active.
      throw new Error("closeAndAdvanceTask: no task was active at close.");
    }
    const stub = session.state.stubs.get(closed.stubId);
    const nextTaskId = await session.startTask(
      `Task ${session.state.stubs.size + 1}`,
    );

    if (isAutonomous && observed !== undefined) {
      setBoundedLru(
        this.modelCloseObserved,
        sessionID,
        observed,
        this.maxCachedSessions,
      );
    }
    await this.saveCursor(sessionID, {
      ...withConverterVersion(
        withoutNudgeAnchor(cursor),
        OPENCODE_CONVERTER_VERSION,
      ),
      nextTurnSeq,
      activeTaskStartIndex: nextStart,
      syncedMessageCount:
        isAutonomous || runPromptIndex !== null
          ? Math.min(synced.syncedMessageCount, nextStart)
          : synced.syncedMessageCount,
      lastObservedMessageCount: knownCount,
      // A human close between runs starts the next task at the next user message.
      pendingBoundaryAdvance: !isAutonomous && runPromptIndex === null,
      ...(synced.turnSeqFloor !== undefined
        ? { turnSeqFloor: synced.turnSeqFloor }
        : {}),
    });
    return {
      stubId: closed.stubId,
      archiveRef:
        stub?.archiveRefs[0] ??
        makeArchiveRef(toCairnSessionId(sessionID), closedTaskId),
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
    this.modelCloseObserved.delete(sessionID);
    this.hostArchivedSessions.delete(sessionID);
    this.childInheritance.delete(sessionID);
    // Children keep a snapshot of this session's Zones 2–3 (R6-03): drop those taken from
    // it, so they take a fresh one (or none) on their next hook.
    for (const [childID, kept] of [...this.childInheritance]) {
      if (kept.context.parentSessionId === sessionID) {
        this.childInheritance.delete(childID);
      }
    }
    await this.store.clearSession(toCairnSessionId(sessionID), sessionID);
  }

  /**
   * The `compaction` hook's cursor work: records the visible messages OpenCode is about to
   * compact that no `context` hook recorded yet (e.g. the final assistant reply), reconciled
   * with the recorded turns like a hook, so they reach the archive before the transcript is
   * replaced by a summary; then marks the compaction pending. The next `context` hook
   * resolves it (a compacted list starts a new era there). Keeps the task boundary, the
   * pending boundary advance, the nudge anchor and `syncedMessageCount` (the last hook's),
   * and moves `nextTurnSeq` past the turns recorded here.
   */
  async prepareCompaction(
    sessionID: string,
    messages: readonly SessionRequestMessage[] | undefined,
  ): Promise<void> {
    const cursor = await this.loadCursor(sessionID);
    let next: OpenCodeSessionCursor = cursor;
    // Hosts (or tests) that send no message list have nothing to sync.
    if (Array.isArray(messages)) {
      const session = await this.getCachedOrOpen(sessionID);
      const visible = withoutCairnControlMessages(messages);
      const synced = await syncHostHistory({
        session,
        visible,
        cursor,
        nowMs: this.clock.now(),
        resolveCompaction: false,
        // After a human close, what precedes the next task's first user message belongs
        // to the closed task (already archived); none in view yet: nothing to record.
        advanceFallback: "end",
        converterVersion: OPENCODE_CONVERTER_VERSION,
      });
      next = synced.eraChanged
        ? {
            ...withoutNudgeAnchor(cursor),
            activeTaskStartIndex: synced.activeTaskStartIndex,
            syncedMessageCount: synced.syncedMessageCount,
            lastObservedMessageCount: visible.length,
            nextTurnSeq: synced.nextTurnSeq,
            turnSeqFloor: synced.turnSeqFloor,
            pendingBoundaryAdvance: false,
          }
        : synced.revertedAt !== null
          ? {
              // A revert: the boundary may have moved, and an anchor at or after it goes.
              ...(cursor.nudgedMsgIndex !== undefined &&
              cursor.nudgedMsgIndex >= synced.revertedAt
                ? withoutNudgeAnchor(cursor)
                : cursor),
              activeTaskStartIndex: synced.activeTaskStartIndex,
              nextTurnSeq: synced.nextTurnSeq,
            }
          : {
              ...cursor,
              nextTurnSeq: synced.nextTurnSeq,
              // Another converter's log adopted behind an era cut.
              ...(synced.turnSeqFloor !== (cursor.turnSeqFloor ?? 0)
                ? { turnSeqFloor: synced.turnSeqFloor }
                : {}),
            };
      next = withConverterVersion(next, OPENCODE_CONVERTER_VERSION);
    }
    await this.saveCursor(sessionID, { ...next, compactionPending: true });
  }

  async inspect(sessionID: string): Promise<OpenCodeInspection> {
    if (!(await this.hasActiveState(sessionID))) {
      return { snapshot: null, cursor: { ...DEFAULT_OPENCODE_CURSOR } };
    }
    const session = await this.getCachedOrOpen(sessionID);
    const cursor = await this.loadCursor(sessionID);
    return { snapshot: session.inspect(), cursor };
  }

  async inspectWithInheritance(
    sessionID: string,
  ): Promise<InheritedSessionInspection> {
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
    return resolveDefaultCacheTTLMs(this.pluginOptions);
  }

  dispose(): void {
    this.sessions.clear();
    this.observedMessages.clear();
    this.parentIdCache.clear();
    this.contextWindowCache.clear();
    this.childInheritance.clear();
    this.modelCloseObserved.clear();
    this.hostArchivedSessions.clear();
    this.runs.clear();
  }
}
