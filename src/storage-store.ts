import {
  CAIRN_SCHEMA_VERSION,
  type CanonicalEvent,
  ConcurrencyConflictError,
  isValidStateSnapshot,
  type LoadEventsOptions,
  type SessionId,
  type SessionStateSnapshot,
  type SessionStore,
} from "@sayedhfatimi/cairn/core";
import {
  INITIAL_CURSOR,
  type OpenCodeSessionCursor,
  type StorageLike,
} from "./types.js";

interface StoredEventStream {
  readonly schemaVersion: number;
  readonly sessionId: string;
  readonly events: CanonicalEvent[];
}

const STREAM_KEY_PREFIX = "cairn:stream:";
const SNAPSHOT_KEY_PREFIX = "cairn:snapshot:";
const CURSOR_KEY_PREFIX = "cairn:cursor:";

export class OpenCodeStorageSessionStore implements SessionStore {
  private readonly storage: StorageLike;
  private readonly queues = new Map<string, Promise<void>>();

  constructor(storage: StorageLike) {
    this.storage = storage;
  }

  private streamKey(sessionId: SessionId): string {
    return `${STREAM_KEY_PREFIX}${sessionId}`;
  }

  private snapshotKey(sessionId: SessionId): string {
    return `${SNAPSHOT_KEY_PREFIX}${sessionId}`;
  }

  private cursorKey(sessionId: string): string {
    return `${CURSOR_KEY_PREFIX}${sessionId}`;
  }

  private async enqueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = prev.then(
      () => gate,
      () => gate,
    );
    this.queues.set(key, next);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release?.();
      if (this.queues.get(key) === next) {
        this.queues.delete(key);
      }
    }
  }

  async exists(sessionId: SessionId): Promise<boolean> {
    const raw = await this.storage.get(this.streamKey(sessionId));
    return raw !== undefined && raw !== null;
  }

  async loadEvents(
    sessionId: SessionId,
    options?: LoadEventsOptions,
  ): Promise<readonly CanonicalEvent[]> {
    const raw = await this.storage.get(this.streamKey(sessionId));
    if (raw === undefined || raw === null) {
      return [];
    }
    const stream = raw as Partial<StoredEventStream>;
    if (
      stream.schemaVersion !== CAIRN_SCHEMA_VERSION ||
      !Array.isArray(stream.events)
    ) {
      throw new Error(
        `Corrupt cairn event stream in OpenCode storage for session "${sessionId}" (schemaVersion=${String(stream.schemaVersion)}).`,
      );
    }
    const afterSeq = options?.afterSeq;
    if (afterSeq !== undefined) {
      return stream.events.filter((e) => e.seq > afterSeq);
    }
    return stream.events.slice();
  }

  async loadSnapshot(
    sessionId: SessionId,
  ): Promise<SessionStateSnapshot | null> {
    const raw = await this.storage.get(this.snapshotKey(sessionId));
    if (raw === undefined || raw === null) {
      return null;
    }
    return isValidStateSnapshot(raw, sessionId) ? raw : null;
  }

  async saveSnapshot(snapshot: SessionStateSnapshot): Promise<void> {
    const key = this.snapshotKey(snapshot.sessionId);
    await this.enqueue(key, async () => {
      const existing = await this.loadSnapshot(snapshot.sessionId);
      if (existing !== null && existing.seq > snapshot.seq) {
        return;
      }
      await this.storage.set(key, snapshot);
    });
  }

  async appendEvents(
    sessionId: SessionId,
    expectedSeq: number,
    events: readonly CanonicalEvent[],
  ): Promise<void> {
    const key = this.streamKey(sessionId);
    await this.enqueue(key, async () => {
      const existing = await this.loadEvents(sessionId);
      const actualSeq =
        existing.length === 0 ? 0 : (existing[existing.length - 1]?.seq ?? 0);
      if (actualSeq !== expectedSeq) {
        throw new ConcurrencyConflictError(sessionId, expectedSeq, actualSeq);
      }
      if (events.length === 0) {
        return;
      }
      const next: StoredEventStream = {
        schemaVersion: CAIRN_SCHEMA_VERSION,
        sessionId,
        events: [...existing, ...events],
      };
      await this.storage.set(key, next);
    });
  }

  async loadCursor(sessionId: string): Promise<OpenCodeSessionCursor> {
    const raw = await this.storage.get(this.cursorKey(sessionId));
    if (raw === undefined || raw === null || typeof raw !== "object") {
      return { ...INITIAL_CURSOR };
    }
    const record = raw as Partial<OpenCodeSessionCursor>;
    const hasValidNudgeAnchor =
      typeof record.nudgedTaskId === "string" &&
      record.nudgedTaskId.trim().length > 0 &&
      typeof record.nudgedMsgIndex === "number" &&
      Number.isInteger(record.nudgedMsgIndex) &&
      record.nudgedMsgIndex >= 0 &&
      typeof record.nudgedMessage === "string" &&
      record.nudgedMessage.trim().length > 0;
    return {
      activeTaskStartIndex:
        typeof record.activeTaskStartIndex === "number" &&
        Number.isInteger(record.activeTaskStartIndex) &&
        record.activeTaskStartIndex >= 0
          ? record.activeTaskStartIndex
          : 0,
      syncedMessageCount:
        typeof record.syncedMessageCount === "number" &&
        Number.isInteger(record.syncedMessageCount) &&
        record.syncedMessageCount >= 0
          ? record.syncedMessageCount
          : 0,
      lastObservedMessageCount:
        typeof record.lastObservedMessageCount === "number" &&
        Number.isInteger(record.lastObservedMessageCount) &&
        record.lastObservedMessageCount >= 0
          ? record.lastObservedMessageCount
          : 0,
      nextTurnSeq:
        typeof record.nextTurnSeq === "number" &&
        Number.isInteger(record.nextTurnSeq) &&
        record.nextTurnSeq >= 0
          ? record.nextTurnSeq
          : 0,
      ...(typeof record.turnSeqFloor === "number" &&
      Number.isInteger(record.turnSeqFloor) &&
      record.turnSeqFloor >= 0
        ? { turnSeqFloor: record.turnSeqFloor }
        : {}),
      ...(record.pendingBoundaryAdvance === true
        ? { pendingBoundaryAdvance: true }
        : {}),
      ...(record.acknowledgeNextColdCache === true
        ? { acknowledgeNextColdCache: true }
        : {}),
      ...(typeof record.lastModelId === "string"
        ? { lastModelId: record.lastModelId }
        : {}),
      ...(hasValidNudgeAnchor
        ? {
            nudgedTaskId: record.nudgedTaskId as string,
            nudgedMsgIndex: record.nudgedMsgIndex as number,
            nudgedMessage: record.nudgedMessage as string,
          }
        : {}),
    };
  }

  async saveCursor(
    sessionId: string,
    cursor: OpenCodeSessionCursor,
  ): Promise<void> {
    const key = this.cursorKey(sessionId);
    await this.enqueue(key, async () => {
      await this.storage.set(key, cursor);
    });
  }

  async clearSession(
    sessionId: SessionId,
    rawSessionID?: string,
  ): Promise<void> {
    const cursorId = rawSessionID ?? String(sessionId);
    await this.enqueue(this.streamKey(sessionId), async () => {
      await this.storage.remove(this.streamKey(sessionId));
    });
    await this.enqueue(this.snapshotKey(sessionId), async () => {
      await this.storage.remove(this.snapshotKey(sessionId));
    });
    await this.enqueue(this.cursorKey(cursorId), async () => {
      await this.storage.remove(this.cursorKey(cursorId));
    });
  }
}
