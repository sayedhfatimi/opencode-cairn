import {
  asSessionId,
  asTurnId,
  type BudgetConfig,
  type Clock,
  ContextSession,
  DEFAULT_BUDGET_CONFIG,
  defaultClock,
  type RequestProjection,
  type SessionId,
  type SessionSnapshot,
  type SummarizationPort,
} from "@sayedhfatimi/cairn/core";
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

export interface SessionManagerOptions {
  readonly store: OpenCodeStorageSessionStore;
  readonly summarizer: SummarizationPort;
  readonly pluginOptions: CairnPluginOptions;
  readonly clock?: Clock;
  /** Optional host callback returning the latest trailing assistant reply text (e.g. via ctx.session.context). */
  readonly fetchTrailingAssistantText?: TrailingAssistantFetcher;
  /** Maximum cached live ContextSession handles retained in memory (default 64). */
  readonly maxCachedSessions?: number;
}

const INTEGER_BUDGET_KEYS = new Set<keyof BudgetConfig>([
  "maskRecencyTurns",
  "compactionKeepRecentTurns",
]);

function sanitizeBudgetPatch(
  raw: Partial<BudgetConfig> | undefined,
): Partial<BudgetConfig> {
  if (raw === undefined || raw === null || typeof raw !== "object") {
    return {};
  }
  const clean: Record<string, number> = {};
  for (const key of Object.keys(
    DEFAULT_BUDGET_CONFIG,
  ) as (keyof BudgetConfig)[]) {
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
  private readonly maxCachedSessions: number;
  private readonly sessions = new Map<
    string,
    ContextSession<RequestProjection>
  >();
  private readonly sessionLocks = new Map<string, Promise<void>>();

  constructor(options: SessionManagerOptions) {
    this.store = options.store;
    this.summarizer = options.summarizer;
    this.pluginOptions = options.pluginOptions;
    this.clock = options.clock ?? defaultClock;
    this.fetchTrailingAssistantText = options.fetchTrailingAssistantText;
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

  async hasActiveState(sessionID: string): Promise<boolean> {
    if (this.sessions.has(sessionID)) {
      return true;
    }
    return this.store.exists(toCairnSessionId(sessionID));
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
    },
  ): Promise<{
    readonly stubId: string;
    readonly archiveRef: string;
    readonly promotedCount: number;
    readonly pendingProposalCount: number;
    readonly nextTaskId: string;
  }> {
    const session = await this.getOrOpenUnlocked(sessionID);
    const cursor = await this.loadCursor(sessionID);
    let nextTurnSeq = Math.max(
      cursor.nextTurnSeq ?? 0,
      session.state.turns.size,
    );

    // Sync any trailing final assistant reply that arrived after the last `context` hook
    // so the closed task archive is truly lossless on `cairn_restore`.
    if (this.fetchTrailingAssistantText !== undefined) {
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
    });
    const stub = session.state.stubs.get(closed.stubId);
    const nextTaskId = await session.startTask(
      `Task ${session.state.stubs.size + 1}`,
    );
    await this.saveCursor(sessionID, {
      ...cursor,
      nextTurnSeq,
      activeTaskStartIndex: cursor.lastObservedMessageCount,
      pendingBoundaryAdvance: true,
    });
    return {
      stubId: closed.stubId,
      archiveRef:
        stub?.archiveRefs[0] ?? `cairn://${toCairnSessionId(sessionID)}`,
      promotedCount: closed.promotedPinIds.length,
      pendingProposalCount: closed.pendingProposals.length,
      nextTaskId,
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
    await this.store.clearSession(toCairnSessionId(sessionID), sessionID);
  }

  async resetCursorAfterCompaction(sessionID: string): Promise<void> {
    const cursor = await this.loadCursor(sessionID);
    await this.saveCursor(sessionID, {
      ...cursor,
      activeTaskStartIndex: 0,
      syncedMessageCount: 0,
      lastObservedMessageCount: 0,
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

  getDefaultCacheTTLMs(): number {
    return typeof this.pluginOptions.defaultCacheTTLMs === "number" &&
      Number.isFinite(this.pluginOptions.defaultCacheTTLMs) &&
      this.pluginOptions.defaultCacheTTLMs >= 0
      ? this.pluginOptions.defaultCacheTTLMs
      : 5 * 60 * 1_000;
  }

  dispose(): void {
    this.sessions.clear();
  }
}

export interface FormatInspectionOptions {
  readonly nowMs?: number;
  readonly cacheTTLMs?: number;
}

export function formatInspection(
  snapshot: SessionSnapshot | null,
  cursor: OpenCodeSessionCursor,
  opts?: FormatInspectionOptions,
): string {
  if (snapshot === null) {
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

  const lines: string[] = [
    `cairn session: ${snapshot.sessionId ?? "unopened"} (events=${snapshot.eventCount}, mode=${snapshot.approvalMode}, coldCache=${snapshot.coldCacheMode})`,
    `Active task: ${snapshot.activeTask?.taskId ?? "none"} (${snapshot.activeTask?.turnIds.length ?? 0} archived turns, Zone 4 pruned prefix=${cursor.activeTaskStartIndex} OpenCode msgs)`,
    `Window & Cache: ~${snapshot.activeTaskEstimatedTokens} working tok (compaction threshold ${snapshot.budget.compactionThreshold}) | ${cacheStatus}`,
    `Living Plan: ${planPreview}`,
    `Pins: ${snapshot.consolidatedPins.length} consolidated (Zone 3), ${snapshot.inPlacePins.length} in-place (Zone 4)`,
    `Lessons: ${snapshot.activeLessons.length} | Task Stubs: ${snapshot.activeStubs.length} | Pending Proposals: ${snapshot.pendingProposals.length}`,
    `Mask Batches: ${snapshot.maskBatchCount} | Compactions: ${snapshot.compactionCount} | Restored Spans: ${snapshot.restoredSpanCount}`,
    `Prefix FP: ${snapshot.lastPrefixFingerprint ? snapshot.lastPrefixFingerprint.slice(0, 12) : "(none)"} | Model: ${snapshot.lastModelId ?? cursor.lastModelId ?? "unknown"}`,
  ];

  if (snapshot.consolidatedPins.length > 0) {
    lines.push("Consolidated Pins (Zone 3):");
    for (const p of snapshot.consolidatedPins) {
      lines.push(`  - ${p.pinId}: ${p.content}`);
    }
  }
  if (snapshot.inPlacePins.length > 0) {
    lines.push(
      "In-Place Mid-Task Pins (Zone 4 — promotes to Zone 3 on /cairn close):",
    );
    for (const p of snapshot.inPlacePins) {
      lines.push(`  - ${p.pinId}: ${p.content}`);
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
      lines.push(
        `  - [${stub.outcome}] ${stub.summaryLine} (${stub.archiveRefs.join(", ")})`,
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

  return lines.join("\n");
}
