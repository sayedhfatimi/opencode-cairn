import {
  CAIRN_SCHEMA_VERSION,
  type CanonicalEvent,
  ConcurrencyConflictError,
  hasValidNudgeAnchor,
  isNonNegativeInt,
  isValidStateSnapshot,
  KeyedMutex,
  type LoadEventsOptions,
  readNonNegativeInt,
  type SessionId,
  type SessionStateSnapshot,
  type SessionStore,
} from "@sayedhfatimi/cairn/core";
import {
  DEFAULT_OPENCODE_CURSOR,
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
  private readonly writeLocks = new KeyedMutex();

  constructor(storage: StorageLike) {
    this.storage = storage;
  }

  private streamKey(sessionId: SessionId): string {
    return `${STREAM_KEY_PREFIX}${sessionId}`;
  }

  private snapshotKey(sessionId: SessionId): string {
    return `${SNAPSHOT_KEY_PREFIX}${sessionId}`;
  }

  /** Cursors are keyed by the raw OpenCode sessionID (not the sanitised cairn SessionId). */
  private cursorKey(sessionID: string): string {
    return `${CURSOR_KEY_PREFIX}${sessionID}`;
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
    await this.writeLocks.run(key, async () => {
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
    await this.writeLocks.run(key, async () => {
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

  async loadCursor(sessionID: string): Promise<OpenCodeSessionCursor> {
    const raw = await this.storage.get(this.cursorKey(sessionID));
    if (raw === undefined || raw === null || typeof raw !== "object") {
      return { ...DEFAULT_OPENCODE_CURSOR };
    }
    const record = raw as Partial<OpenCodeSessionCursor>;
    return {
      activeTaskStartIndex: readNonNegativeInt(record.activeTaskStartIndex, 0),
      syncedMessageCount: readNonNegativeInt(record.syncedMessageCount, 0),
      lastObservedMessageCount: readNonNegativeInt(
        record.lastObservedMessageCount,
        0,
      ),
      nextTurnSeq: readNonNegativeInt(record.nextTurnSeq, 0),
      ...(isNonNegativeInt(record.turnSeqFloor)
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
      ...(hasValidNudgeAnchor(record)
        ? {
            nudgedTaskId: record.nudgedTaskId as string,
            nudgedMsgIndex: record.nudgedMsgIndex as number,
            nudgedMessage: record.nudgedMessage as string,
          }
        : {}),
      ...(isNonNegativeInt(record.converterVersion)
        ? { converterVersion: record.converterVersion }
        : {}),
      ...(record.compactionPending === true ? { compactionPending: true } : {}),
    };
  }

  async saveCursor(
    sessionID: string,
    cursor: OpenCodeSessionCursor,
  ): Promise<void> {
    const key = this.cursorKey(sessionID);
    await this.writeLocks.run(key, async () => {
      await this.storage.set(key, cursor);
    });
  }

  async clearSession(
    sessionId: SessionId,
    rawSessionID?: string,
  ): Promise<void> {
    const cursorSessionID = rawSessionID ?? String(sessionId);
    await this.writeLocks.run(this.streamKey(sessionId), async () => {
      await this.storage.remove(this.streamKey(sessionId));
    });
    await this.writeLocks.run(this.snapshotKey(sessionId), async () => {
      await this.storage.remove(this.snapshotKey(sessionId));
    });
    await this.writeLocks.run(this.cursorKey(cursorSessionID), async () => {
      await this.storage.remove(this.cursorKey(cursorSessionID));
    });
  }
}
