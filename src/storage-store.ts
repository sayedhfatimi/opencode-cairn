import {
  CAIRN_SCHEMA_VERSION,
  type CanonicalEvent,
  ConcurrencyConflictError,
  type SessionId,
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

  private cursorKey(sessionId: string): string {
    return `${CURSOR_KEY_PREFIX}${sessionId}`;
  }

  private async enqueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.queues.set(
      key,
      prev.then(() => gate),
    );
    await prev;
    try {
      return await fn();
    } finally {
      release?.();
      if (this.queues.get(key) === gate) {
        this.queues.delete(key);
      }
    }
  }

  async exists(sessionId: SessionId): Promise<boolean> {
    const raw = await this.storage.get(this.streamKey(sessionId));
    return raw !== undefined && raw !== null;
  }

  async loadEvents(sessionId: SessionId): Promise<readonly CanonicalEvent[]> {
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
    return stream.events.slice();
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
    return {
      activeTaskStartIndex:
        typeof record.activeTaskStartIndex === "number" &&
        record.activeTaskStartIndex >= 0
          ? record.activeTaskStartIndex
          : 0,
      syncedMessageCount:
        typeof record.syncedMessageCount === "number" &&
        record.syncedMessageCount >= 0
          ? record.syncedMessageCount
          : 0,
      lastObservedMessageCount:
        typeof record.lastObservedMessageCount === "number" &&
        record.lastObservedMessageCount >= 0
          ? record.lastObservedMessageCount
          : 0,
      ...(record.pendingBoundaryAdvance === true
        ? { pendingBoundaryAdvance: true }
        : {}),
      ...(record.acknowledgeNextColdCache === true
        ? { acknowledgeNextColdCache: true }
        : {}),
      ...(typeof record.lastModelId === "string"
        ? { lastModelId: record.lastModelId }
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

  async clearSession(sessionId: SessionId): Promise<void> {
    await this.storage.remove(this.streamKey(sessionId));
    await this.storage.remove(this.cursorKey(sessionId));
  }
}
