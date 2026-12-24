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

/** A v0.10 (and earlier) stream: every event in one value at `cairn:stream:<sid>`. */
interface LegacyEventStream {
  readonly schemaVersion: number;
  readonly sessionId: string;
  readonly events: CanonicalEvent[];
}

/**
 * The stream head at `cairn:stream:<sid>` (layout 2). It is the commit point: an event is
 * in the log iff its seq is at most `lastSeq`. It has no `events` field, so releases up to
 * 0.10.0 reject it as corrupt and fail open instead of reading a partial log.
 */
interface StoredStreamHead {
  readonly schemaVersion: number;
  readonly sessionId: string;
  readonly streamLayout: typeof STREAM_LAYOUT;
  readonly lastSeq: number;
  readonly segmentCount: number;
}

/** One capped segment at `cairn:stream-seg:<sid>:<n>`: events in seq order. */
interface StoredStreamSegment {
  readonly schemaVersion: number;
  readonly sessionId: string;
  readonly events: CanonicalEvent[];
}

/** Layout version of the head, separate from the event schema (`CAIRN_SCHEMA_VERSION`). */
const STREAM_LAYOUT = 2;

/** A segment that holds this many events, or this many UTF-8 JSON bytes, is full. */
const SEGMENT_MAX_EVENTS = 64;
const SEGMENT_MAX_BYTES = 128 * 1024;

const STREAM_KEY_PREFIX = "cairn:stream:";
/**
 * Segment keys: `<n>` is all digits after the last `:`, so the key stays unambiguous even
 * though a SessionId may contain `:` (and never equals another session's stream key).
 */
const SEGMENT_KEY_PREFIX = "cairn:stream-seg:";
const SNAPSHOT_KEY_PREFIX = "cairn:snapshot:";
const CURSOR_KEY_PREFIX = "cairn:cursor:";

/** A non-null object with an `events` array: a legacy single-value stream. */
function isLegacyEventStream(value: unknown): value is LegacyEventStream {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as { readonly events?: unknown }).events)
  );
}

/** A layout-2 head whose counters are usable (schema checked separately). */
function isStreamHead(value: unknown): value is StoredStreamHead {
  if (typeof value !== "object" || value === null || "events" in value) {
    return false;
  }
  const head = value as Partial<StoredStreamHead>;
  return (
    head.streamLayout === STREAM_LAYOUT &&
    isNonNegativeInt(head.lastSeq) &&
    isNonNegativeInt(head.segmentCount)
  );
}

/** UTF-8 byte length of a value's JSON text (OpenCode stores values as JSON text). */
function jsonByteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

/**
 * `events` packed into segments in order, by the rule appends use: an event starts a new
 * segment when the current one already holds `SEGMENT_MAX_EVENTS` events, or when adding
 * it would take the segment's JSON (`emptySegmentBytes` for the wrapper, plus each event
 * and its comma) past `SEGMENT_MAX_BYTES`. An event over the cap gets a segment to itself.
 */
function packSegments(
  events: readonly CanonicalEvent[],
  emptySegmentBytes: number,
): CanonicalEvent[][] {
  const segments: CanonicalEvent[][] = [];
  let current: CanonicalEvent[] = [];
  let bytes = emptySegmentBytes;
  for (const event of events) {
    const size = jsonByteLength(event);
    if (
      current.length > 0 &&
      (current.length >= SEGMENT_MAX_EVENTS ||
        bytes + 1 + size > SEGMENT_MAX_BYTES)
    ) {
      segments.push(current);
      current = [];
      bytes = emptySegmentBytes;
    }
    bytes += (current.length > 0 ? 1 : 0) + size;
    current.push(event);
  }
  if (current.length > 0) {
    segments.push(current);
  }
  return segments;
}

export class OpenCodeStorageSessionStore implements SessionStore {
  private readonly storage: StorageLike;
  private readonly writeLocks = new KeyedMutex();

  constructor(storage: StorageLike) {
    this.storage = storage;
  }

  private streamKey(sessionId: SessionId): string {
    return `${STREAM_KEY_PREFIX}${sessionId}`;
  }

  private segmentKey(sessionId: SessionId, index: number): string {
    return `${SEGMENT_KEY_PREFIX}${sessionId}:${index}`;
  }

  private snapshotKey(sessionId: SessionId): string {
    return `${SNAPSHOT_KEY_PREFIX}${sessionId}`;
  }

  /** Cursors are keyed by the raw OpenCode sessionID (not the sanitised cairn SessionId). */
  private cursorKey(sessionID: string): string {
    return `${CURSOR_KEY_PREFIX}${sessionID}`;
  }

  private corrupt(sessionId: SessionId, detail: string): Error {
    return new Error(
      `Corrupt cairn event stream in OpenCode storage for session "${sessionId}" (${detail}).`,
    );
  }

  /** One `get`, never a write: any stored head or legacy stream counts. */
  async exists(sessionId: SessionId): Promise<boolean> {
    const raw = await this.storage.get(this.streamKey(sessionId));
    return raw !== undefined && raw !== null;
  }

  async loadEvents(
    sessionId: SessionId,
    options?: LoadEventsOptions,
  ): Promise<readonly CanonicalEvent[]> {
    return this.writeLocks.run(this.streamKey(sessionId), async () => {
      const head = await this.readHeadUnlocked(sessionId);
      if (head === null) {
        return [];
      }
      const events = await this.readEventsUnlocked(sessionId, head);
      const afterSeq = options?.afterSeq;
      return afterSeq !== undefined
        ? events.filter((e) => e.seq > afterSeq)
        : events;
    });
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

  /**
   * Writes the batch to the tail segment (or a new one when the tail is full), then the
   * head. Reads only the head and the tail, so each append writes a bounded amount.
   */
  async appendEvents(
    sessionId: SessionId,
    expectedSeq: number,
    events: readonly CanonicalEvent[],
  ): Promise<void> {
    await this.writeLocks.run(this.streamKey(sessionId), async () => {
      const head = await this.readHeadUnlocked(sessionId);
      const lastSeq = head?.lastSeq ?? 0;
      const segmentCount = head?.segmentCount ?? 0;
      let tail: CanonicalEvent[] = [];
      let tailHadOrphans = false;
      if (segmentCount > 0) {
        const stored = await this.readSegmentUnlocked(
          sessionId,
          segmentCount - 1,
        );
        // Events past `lastSeq` were written by an append that crashed before its head.
        tail = stored.filter((e) => e.seq <= lastSeq);
        tailHadOrphans = tail.length !== stored.length;
        if (tail[tail.length - 1]?.seq !== lastSeq) {
          throw this.corrupt(
            sessionId,
            `head lastSeq=${lastSeq} is not the tail segment's last event`,
          );
        }
      }
      if (lastSeq !== expectedSeq) {
        throw new ConcurrencyConflictError(sessionId, expectedSeq, lastSeq);
      }
      if (events.length === 0) {
        return;
      }
      const startsNewSegment =
        segmentCount === 0 ||
        tail.length >= SEGMENT_MAX_EVENTS ||
        jsonByteLength(this.segmentValue(sessionId, [...tail, ...events])) >
          SEGMENT_MAX_BYTES;
      let nextCount = segmentCount;
      if (startsNewSegment) {
        if (tailHadOrphans) {
          await this.writeSegmentUnlocked(sessionId, segmentCount - 1, tail);
        }
        await this.writeSegmentUnlocked(sessionId, segmentCount, [...events]);
        nextCount = segmentCount + 1;
      } else {
        await this.writeSegmentUnlocked(sessionId, segmentCount - 1, [
          ...tail,
          ...events,
        ]);
      }
      await this.writeHeadUnlocked(
        sessionId,
        events[events.length - 1]?.seq ?? lastSeq,
        nextCount,
      );
    });
  }

  /**
   * The session's head, migrating a legacy single-value stream first; `null` when the
   * session has no stream. Caller holds the stream lock.
   */
  private async readHeadUnlocked(
    sessionId: SessionId,
  ): Promise<StoredStreamHead | null> {
    const raw = await this.storage.get(this.streamKey(sessionId));
    if (raw === undefined || raw === null) {
      return null;
    }
    if (isLegacyEventStream(raw)) {
      return this.migrateUnlocked(sessionId, raw);
    }
    const schemaVersion = (raw as { readonly schemaVersion?: unknown })
      .schemaVersion;
    if (schemaVersion !== CAIRN_SCHEMA_VERSION || !isStreamHead(raw)) {
      throw this.corrupt(sessionId, `schemaVersion=${String(schemaVersion)}`);
    }
    return raw;
  }

  /**
   * Splits a legacy stream into segments, then overwrites the stream key with the head.
   * That one `set` is the commit: a crash before it leaves the legacy value in charge, and
   * the orphan segments are overwritten when the migration is redone.
   */
  private async migrateUnlocked(
    sessionId: SessionId,
    legacy: LegacyEventStream,
  ): Promise<StoredStreamHead> {
    if (legacy.schemaVersion !== CAIRN_SCHEMA_VERSION) {
      throw this.corrupt(
        sessionId,
        `schemaVersion=${String(legacy.schemaVersion)}`,
      );
    }
    const segments = packSegments(
      legacy.events,
      jsonByteLength(this.segmentValue(sessionId, [])),
    );
    for (const [index, events] of segments.entries()) {
      await this.writeSegmentUnlocked(sessionId, index, events);
    }
    return this.writeHeadUnlocked(
      sessionId,
      legacy.events[legacy.events.length - 1]?.seq ?? 0,
      segments.length,
    );
  }

  /** Every committed event (seq at most `head.lastSeq`), checked contiguous from 1. */
  private async readEventsUnlocked(
    sessionId: SessionId,
    head: StoredStreamHead,
  ): Promise<CanonicalEvent[]> {
    const events: CanonicalEvent[] = [];
    for (let index = 0; index < head.segmentCount; index += 1) {
      for (const event of await this.readSegmentUnlocked(sessionId, index)) {
        if (event.seq <= head.lastSeq) {
          events.push(event);
        }
      }
    }
    for (const [index, event] of events.entries()) {
      if (event.seq !== index + 1) {
        throw this.corrupt(
          sessionId,
          `seq ${String(event.seq)} where ${index + 1} was expected`,
        );
      }
    }
    if (events.length !== head.lastSeq) {
      throw this.corrupt(
        sessionId,
        `head lastSeq=${head.lastSeq} but the segments end at seq ${events.length}`,
      );
    }
    return events;
  }

  private async readSegmentUnlocked(
    sessionId: SessionId,
    index: number,
  ): Promise<CanonicalEvent[]> {
    const raw = await this.storage.get(this.segmentKey(sessionId, index));
    if (raw === undefined || raw === null) {
      throw this.corrupt(sessionId, `segment ${index} is missing`);
    }
    const segment = raw as Partial<StoredStreamSegment>;
    if (
      segment.schemaVersion !== CAIRN_SCHEMA_VERSION ||
      !Array.isArray(segment.events)
    ) {
      throw this.corrupt(
        sessionId,
        `segment ${index} schemaVersion=${String(segment.schemaVersion)}`,
      );
    }
    return segment.events;
  }

  private segmentValue(
    sessionId: SessionId,
    events: CanonicalEvent[],
  ): StoredStreamSegment {
    return { schemaVersion: CAIRN_SCHEMA_VERSION, sessionId, events };
  }

  private async writeSegmentUnlocked(
    sessionId: SessionId,
    index: number,
    events: CanonicalEvent[],
  ): Promise<void> {
    await this.storage.set(
      this.segmentKey(sessionId, index),
      this.segmentValue(sessionId, events),
    );
  }

  private async writeHeadUnlocked(
    sessionId: SessionId,
    lastSeq: number,
    segmentCount: number,
  ): Promise<StoredStreamHead> {
    const head: StoredStreamHead = {
      schemaVersion: CAIRN_SCHEMA_VERSION,
      sessionId,
      streamLayout: STREAM_LAYOUT,
      lastSeq,
      segmentCount,
    };
    await this.storage.set(this.streamKey(sessionId), head);
    return head;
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

  /** Removes the stored cursor of `sessionID` (a no-op when there is none). */
  async removeCursor(sessionID: string): Promise<void> {
    const key = this.cursorKey(sessionID);
    await this.writeLocks.run(key, async () => {
      await this.storage.remove(key);
    });
  }

  /**
   * Removes the session's cursor, snapshot and stream, in that order (R6-01): a reset
   * interrupted part way never leaves a cursor without its stream, whose stale boundary
   * would prune closed tasks with no stub or archive behind them.
   */
  async clearSession(
    sessionId: SessionId,
    rawSessionID?: string,
  ): Promise<void> {
    const cursorSessionID = rawSessionID ?? String(sessionId);
    // Under the stream's lock, so a load or append queued after the clear sees it done.
    // (Only here is another key's lock taken inside the stream's: no lock-order cycle.)
    await this.writeLocks.run(this.streamKey(sessionId), async () => {
      await this.removeCursor(cursorSessionID);
      await this.writeLocks.run(this.snapshotKey(sessionId), async () => {
        await this.storage.remove(this.snapshotKey(sessionId));
      });
      const raw = await this.storage.get(this.streamKey(sessionId));
      // Of the stream, the head goes first: it is the commit point, so a crash after it leaves only
      // orphan segments, which are never read and are overwritten from 0 on reuse.
      await this.storage.remove(this.streamKey(sessionId));
      if (isStreamHead(raw)) {
        // One past the end too: a crashed append can leave a segment there.
        for (let index = 0; index <= raw.segmentCount; index += 1) {
          await this.storage.remove(this.segmentKey(sessionId, index));
        }
      }
    });
  }
}
