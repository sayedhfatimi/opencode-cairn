import {
  asSessionId,
  type BudgetConfig,
  type Clock,
  ContextSession,
  DEFAULT_BUDGET_CONFIG,
  defaultClock,
  type RequestProjection,
  type SessionSnapshot,
  type SummarizationPort,
} from "@sayedhfatimi/cairn/core";
import { OpenCodeProviderAdapter } from "./provider-bridge.js";
import type { OpenCodeStorageSessionStore } from "./storage-store.js";
import type { CairnPluginOptions, OpenCodeSessionCursor } from "./types.js";

export interface SessionManagerOptions {
  readonly store: OpenCodeStorageSessionStore;
  readonly summarizer: SummarizationPort;
  readonly pluginOptions: CairnPluginOptions;
  readonly clock?: Clock;
}

export class CairnSessionManager {
  private readonly store: OpenCodeStorageSessionStore;
  private readonly summarizer: SummarizationPort;
  private readonly pluginOptions: CairnPluginOptions;
  private readonly clock: Clock;
  private readonly sessions = new Map<
    string,
    ContextSession<RequestProjection>
  >();

  constructor(options: SessionManagerOptions) {
    this.store = options.store;
    this.summarizer = options.summarizer;
    this.pluginOptions = options.pluginOptions;
    this.clock = options.clock ?? defaultClock;
  }

  private buildProvider(modelId: string): OpenCodeProviderAdapter {
    return new OpenCodeProviderAdapter({
      modelId,
      maxContextWindow: this.pluginOptions.defaultContextWindow ?? 200_000,
      cacheTTLMs: this.pluginOptions.defaultCacheTTLMs ?? 5 * 60 * 1_000,
    });
  }

  private buildBudget(): BudgetConfig {
    return {
      ...DEFAULT_BUDGET_CONFIG,
      ...this.pluginOptions.budget,
    };
  }

  async getOrOpen(
    sessionID: string,
    modelId?: string,
  ): Promise<ContextSession<RequestProjection>> {
    const resolvedModel = modelId ?? "opencode/default";
    const cached = this.sessions.get(sessionID);
    if (cached !== undefined) {
      if (modelId !== undefined && cached.state.lastModelId !== modelId) {
        const switched = cached.switchProvider(this.buildProvider(modelId));
        this.sessions.set(sessionID, switched);
        return switched;
      }
      return cached;
    }

    const cairnId = asSessionId(sessionID);
    const provider = this.buildProvider(resolvedModel);
    const exists = await this.store.exists(cairnId);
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
          approvalMode: this.pluginOptions.approvalMode ?? "strict",
          coldCacheMode: this.pluginOptions.coldCacheMode ?? "advisory",
        });

    this.sessions.set(sessionID, session);
    return session;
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
    readonly nextTaskId: string;
  }> {
    const session = await this.getOrOpen(sessionID);
    const cursor = await this.loadCursor(sessionID);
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
      activeTaskStartIndex: cursor.lastObservedMessageCount,
      pendingBoundaryAdvance: true,
    });
    return {
      stubId: closed.stubId,
      archiveRef: stub?.archiveRefs[0] ?? `cairn://${sessionID}`,
      promotedCount: closed.promotedPinIds.length,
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
    await this.store.clearSession(asSessionId(sessionID));
  }

  async inspect(sessionID: string): Promise<{
    readonly snapshot: SessionSnapshot;
    readonly cursor: OpenCodeSessionCursor;
  }> {
    const session = await this.getOrOpen(sessionID);
    const cursor = await this.loadCursor(sessionID);
    return { snapshot: session.inspect(), cursor };
  }
}

export function formatInspection(
  snapshot: SessionSnapshot,
  cursor: OpenCodeSessionCursor,
): string {
  const lines: string[] = [
    `cairn session: ${snapshot.sessionId ?? "unopened"} (events=${snapshot.eventCount}, mode=${snapshot.approvalMode}, coldCache=${snapshot.coldCacheMode})`,
    `Active task: ${snapshot.activeTask?.taskId ?? "none"} (${snapshot.activeTask?.turnIds.length ?? 0} archived turns, Zone 4 pruned prefix=${cursor.activeTaskStartIndex} OpenCode msgs)`,
    `Living Plan: ${snapshot.livingPlan ? `rev ${snapshot.livingPlan.revision} — ${snapshot.livingPlan.content.slice(0, 100)}` : "(none)"}`,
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
