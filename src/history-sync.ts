import type { SessionRequestMessage } from "@opencode/plugin/promise/session";
import {
  type AtomicTurnGroup,
  type CanonicalSessionState,
  type ContextSession,
  type ReconcileCandidate,
  type ReconcileRecordedTurn,
  type ReconcileResult,
  type RequestProjection,
  reconcileRecordedTurns,
  type TaskId,
  type TextBlock,
  type TurnId,
  turnGroupsEquivalent,
} from "@sayedhfatimi/cairn/core";
import { parseCloseFinalTurnSeq, parseOpenCodeTurnId } from "./ids.js";
import {
  convertOpenCodeMessagesToCandidates,
  type OpenCodeTurnCandidate,
  recordConvertedTurns,
  snapToAtomicBoundary,
  toRecordedOpenCodeTurns,
} from "./opencode-messages.js";
import type { OpenCodeSessionCursor } from "./types.js";

// Host-history sync: every path that records OpenCode messages as turns (the context hook,
// the close sync, the pre-compaction sync) reconciles the visible list against the turns
// already recorded in the current era, by content and in order, and records only what
// follows the last matched turn. The log is the truth; the cursor's counts are hints.
// See the dev-vault decision `projects/cairn/decisions/plugin-history-sync.md`.

/**
 * A recorded, non-withdrawn turn of the current era (turn sequence above the cursor's
 * `turnSeqFloor`), in recording order. `msgIndex` is the host index parsed from its id;
 * absent on a close-final turn (`oc-t<seq>-close-final`, the trailing reply a human close
 * fetched from the host), which has no index.
 */
export interface EraTurn {
  readonly turnId: TurnId;
  readonly taskId: TaskId;
  readonly turnSeq: number;
  readonly turnGroup: AtomicTurnGroup;
  readonly msgIndex?: number;
}

/** The current era's recorded turns (see `EraTurn`); unparseable ids are left out. */
export function collectEraTurns(
  state: CanonicalSessionState,
  turnSeqFloor: number,
): EraTurn[] {
  const era: EraTurn[] = [];
  for (const [turnId, recorded] of state.turns) {
    if (recorded.withdrawn === true) continue;
    const parsed = parseOpenCodeTurnId(String(turnId));
    if (parsed !== null) {
      if (parsed.turnSeq > turnSeqFloor) {
        era.push({
          turnId,
          taskId: recorded.taskId,
          turnSeq: parsed.turnSeq,
          turnGroup: recorded.turnGroup,
          msgIndex: parsed.msgIndex,
        });
      }
      continue;
    }
    const closeFinalSeq = parseCloseFinalTurnSeq(String(turnId));
    if (closeFinalSeq !== null && closeFinalSeq > turnSeqFloor) {
      era.push({
        turnId,
        taskId: recorded.taskId,
        turnSeq: closeFinalSeq,
        turnGroup: recorded.turnGroup,
      });
    }
  }
  return era;
}

function joinedText(blocks: readonly TextBlock[]): TextBlock[] {
  return blocks.length > 1
    ? [{ kind: "text", text: blocks.map((b) => b.text).join("\n") }]
    : [...blocks];
}

/**
 * `group` in the shape both of the plugin's converters agree on, for comparison only:
 * text blocks joined into one (a close-final turn and a stored transcript hold a reply's
 * text parts as one block, the hook converter one block per part) and tool uses without
 * `providerMetadata` (absent from the stored transcript).
 */
function comparisonShape(group: AtomicTurnGroup): AtomicTurnGroup {
  if (group.kind !== "tool_exchange") {
    return { ...group, content: joinedText(group.content) };
  }
  const { assistantPreamble, toolUses, ...rest } = group;
  return {
    ...rest,
    ...(assistantPreamble !== undefined
      ? { assistantPreamble: joinedText(assistantPreamble) }
      : {}),
    toolUses: toolUses.map(({ providerMetadata: _meta, ...use }) => use),
  };
}

/** Comparison shapes of recorded turn groups (immutable), cached per object. */
const recordedShapes = new WeakMap<AtomicTurnGroup, AtomicTurnGroup>();

function recordedShape(group: AtomicTurnGroup): AtomicTurnGroup {
  let shape = recordedShapes.get(group);
  if (shape === undefined) {
    shape = comparisonShape(group);
    recordedShapes.set(group, shape);
  }
  return shape;
}

/** True when a recorded turn and a candidate carry the same content (comparison shapes). */
export function sameContent(
  recorded: AtomicTurnGroup,
  candidate: AtomicTurnGroup,
): boolean {
  return turnGroupsEquivalent(
    recordedShape(recorded),
    comparisonShape(candidate),
  );
}

/** `reconcileRecordedTurns` of `turns` against the candidates from position `from`. */
export function reconcileFrom(
  turns: readonly EraTurn[],
  candidates: readonly OpenCodeTurnCandidate[],
  from: number,
): ReconcileResult {
  const recorded: ReconcileRecordedTurn[] = turns.map((turn) => ({
    turnId: turn.turnId,
    turnGroup: recordedShape(turn.turnGroup),
    ...(turn.msgIndex !== undefined ? { msgIndex: turn.msgIndex } : {}),
  }));
  const compared: ReconcileCandidate[] = candidates
    .slice(from)
    .map((candidate) => ({
      turnGroup: comparisonShape(candidate.turnGroup),
      msgIndex: candidate.msgIndex,
    }));
  return reconcileRecordedTurns(recorded, compared);
}

/** Position of the first candidate starting at or after message `msgIndex`. */
export function positionAt(
  candidates: readonly OpenCodeTurnCandidate[],
  msgIndex: number,
): number {
  const pos = candidates.findIndex((c) => c.msgIndex >= msgIndex);
  return pos === -1 ? candidates.length : pos;
}

/** Message index just after the candidates before position `pos` (0 when none). */
function spanEndBefore(
  candidates: readonly OpenCodeTurnCandidate[],
  pos: number,
): number {
  return pos > 0 ? (candidates[pos - 1]?.spanEnd ?? 0) : 0;
}

/**
 * After a closed task that ends with a close-final turn (a reply the hook never saw,
 * fetched by a human close), its reply's messages follow it in the list unrecorded: the
 * next task starts at the next user message (the pending boundary advance), so the
 * non-user candidates from `pos` belong to the closed task.
 */
export function skipClosedReply(
  candidates: readonly OpenCodeTurnCandidate[],
  pos: number,
): number {
  let next = pos;
  while (
    next < candidates.length &&
    candidates[next]?.turnGroup.kind !== "user_turn"
  ) {
    next += 1;
  }
  return next;
}

/**
 * Where the task opened by a human close starts in `visible`: the first user message at
 * or after `lastObservedMessageCount`, or, when nothing was observed (or none is there),
 * the last user message; snapped to an atomic boundary. Null when `visible` has no user
 * message.
 */
export function pendingAdvanceTarget(
  visible: readonly SessionRequestMessage[],
  cursor: OpenCodeSessionCursor,
): number | null {
  if (cursor.lastObservedMessageCount > 0) {
    const searchFrom = Math.min(
      cursor.lastObservedMessageCount,
      visible.length,
    );
    for (let idx = searchFrom; idx < visible.length; idx += 1) {
      if (visible[idx]?.role === "user") {
        return snapToAtomicBoundary(visible, idx);
      }
    }
  }
  for (let idx = visible.length - 1; idx >= 0; idx -= 1) {
    if (visible[idx]?.role === "user") {
      return snapToAtomicBoundary(visible, idx);
    }
  }
  return null;
}

/**
 * The active task's start from the cursor: its stored boundary, or with a pending boundary
 * advance its target (with no user message in view: the stored boundary for `"keep"`, the
 * end of the list for `"end"`), snapped to an atomic boundary.
 */
function cursorBoundary(
  visible: readonly SessionRequestMessage[],
  cursor: OpenCodeSessionCursor,
  advanceFallback: "keep" | "end",
): number {
  let index = Math.min(cursor.activeTaskStartIndex, visible.length);
  if (cursor.pendingBoundaryAdvance === true) {
    const target = pendingAdvanceTarget(visible, cursor);
    if (target !== null) {
      index = target;
    } else if (advanceFallback === "end") {
      index = visible.length;
    }
  }
  return snapToAtomicBoundary(visible, index);
}

/**
 * Between two recorded tasks, the list may hold messages no task recorded: a reply that
 * arrived after the last hook before a human close (whose next task starts at the next
 * user message). Skips the non-user candidates from `pos` up to the next task's first
 * recorded turn.
 */
function skipToNextTask(
  candidates: readonly OpenCodeTurnCandidate[],
  pos: number,
  first: EraTurn | undefined,
): number {
  if (first === undefined) {
    return pos;
  }
  let next = pos;
  for (;;) {
    const candidate = candidates[next];
    if (
      candidate === undefined ||
      candidate.turnGroup.kind === "user_turn" ||
      sameContent(first.turnGroup, candidate.turnGroup)
    ) {
      return next;
    }
    next += 1;
  }
}

interface ClosedSegment {
  readonly turns: readonly EraTurn[];
  readonly endsWithCloseFinal: boolean;
}

/**
 * Closed tasks' era turns grouped by task in recording order. Closed turns at or after the
 * active task's first recorded turn are left out: a revert across a close moved the task
 * boundary back before them, and the closed task keeps them only in its archive.
 */
function closedSegments(
  era: readonly EraTurn[],
  activeTaskId: TaskId | null,
  activeFirstMsgIndex: number | undefined,
): ClosedSegment[] {
  const byTask = new Map<TaskId, EraTurn[]>();
  for (const turn of era) {
    if (turn.taskId === activeTaskId) continue;
    let list = byTask.get(turn.taskId);
    if (list === undefined) {
      list = [];
      byTask.set(turn.taskId, list);
    }
    list.push(turn);
  }
  const segments: ClosedSegment[] = [];
  for (const turns of byTask.values()) {
    const superseded =
      activeFirstMsgIndex !== undefined &&
      turns.some(
        (t) => t.msgIndex !== undefined && t.msgIndex >= activeFirstMsgIndex,
      );
    const kept = turns.filter(
      (t) =>
        t.msgIndex !== undefined &&
        (activeFirstMsgIndex === undefined || t.msgIndex < activeFirstMsgIndex),
    );
    if (kept.length === 0) continue;
    const last = turns[turns.length - 1];
    const endsWithCloseFinal =
      !superseded && last !== undefined && last.msgIndex === undefined;
    segments.push({
      // The close-final turn is compared opportunistically (no index).
      turns: endsWithCloseFinal && last !== undefined ? [...kept, last] : kept,
      endsWithCloseFinal,
    });
  }
  return segments;
}

/**
 * The newest closed task's end in the list, located by its last indexed turn's message
 * index (a hint) and checked by content: the end of that turn's span, past an unrecorded
 * reply after a close-final turn. 0 with no closed task in the era; null when the hint
 * does not hold (the list changed: the caller compares the whole era instead).
 */
function closedEndByHint(
  segments: readonly ClosedSegment[],
  candidates: readonly OpenCodeTurnCandidate[],
): number | null {
  const newest = segments[segments.length - 1];
  if (newest === undefined) {
    return 0;
  }
  const indexed = newest.turns.filter((t) => t.msgIndex !== undefined);
  const last = indexed[indexed.length - 1];
  if (last === undefined) {
    return 0;
  }
  const pos = candidates.findIndex((c) => c.msgIndex === last.msgIndex);
  const candidate = pos === -1 ? undefined : candidates[pos];
  if (
    candidate === undefined ||
    !sameContent(last.turnGroup, candidate.turnGroup)
  ) {
    return null;
  }
  const end = newest.endsWithCloseFinal
    ? skipClosedReply(candidates, pos + 1)
    : pos + 1;
  return spanEndBefore(candidates, end);
}

export interface SyncHostHistoryParams {
  readonly session: ContextSession<RequestProjection>;
  /** OpenCode's visible (non-control) messages. */
  readonly visible: readonly SessionRequestMessage[];
  readonly cursor: OpenCodeSessionCursor;
  /** Timestamp of the first turn recorded (later ones +1 each). */
  readonly nowMs: number;
  /** Whether this sync resolves `cursor.compactionPending` (the context hook does). */
  readonly resolveCompaction: boolean;
  /** Pending boundary advance with no user message in view (see `cursorBoundary`). */
  readonly advanceFallback: "keep" | "end";
  /** The running converter's version (`OPENCODE_CONVERTER_VERSION`). */
  readonly converterVersion: number | undefined;
}

export interface SyncHostHistoryResult {
  /** Where the active task starts in the visible list (snapped). */
  readonly activeTaskStartIndex: number;
  /** Where conversion stopped: the end, or a trailing tool call still in flight (a hint). */
  readonly syncedMessageCount: number;
  readonly nextTurnSeq: number;
  readonly turnSeqFloor: number;
  /** A new era began (OpenCode compacted, or the list diverged at its start). */
  readonly eraChanged: boolean;
  /** Message index where a revert diverged from the recorded turns, else null. */
  readonly revertedAt: number | null;
  /** Turns recorded by this sync. */
  readonly recordedCount: number;
}

/**
 * Reconciles OpenCode's visible list with the current era's recorded turns and records
 * what is new (see the module comment). Rules:
 * - every turn matches: record the candidates after the last matched one;
 * - the list is a prefix of the recorded turns: record nothing (a cleared revert matches
 *   again later);
 * - a divergence at d ≥ 1: a revert. The active task's turns from d are withdrawn and the
 *   list is recorded from d; a divergence before the active task's start (a revert across
 *   a close) moves its start back to d, and the closed task keeps its stub and archive;
 * - a divergence at 0, or any divergence while a compaction is pending: a new era. The
 *   turn floor is raised, indices restart and the whole list is recorded into the active
 *   task, withdrawing nothing (leading messages equal to the old era's last turns, which
 *   the pre-compaction sync recorded, are adopted instead of recorded again);
 * - a stored converter version that differs from the running one: the log is adopted as
 *   it is, and recording resumes at the cursor's count.
 */
export async function syncHostHistory(
  params: SyncHostHistoryParams,
): Promise<SyncHostHistoryResult> {
  const { session, visible, cursor } = params;
  const state = session.state;
  const { candidates, stopIndex } = convertOpenCodeMessagesToCandidates(
    visible,
    0,
  );
  let nextTurnSeq = Math.max(cursor.nextTurnSeq ?? 0, state.turns.size);
  const turnSeqFloor = cursor.turnSeqFloor ?? 0;
  const fromCursor = cursorBoundary(visible, cursor, params.advanceFallback);
  let recordedCount = 0;

  const recordFrom = async (pos: number, end = candidates.length) => {
    const { turns, nextTurnSeq: seq } = toRecordedOpenCodeTurns(
      candidates.slice(pos, end),
      params.nowMs,
      nextTurnSeq,
    );
    await recordConvertedTurns(session, turns);
    nextTurnSeq = seq;
    recordedCount += turns.length;
  };
  const result = (
    activeTaskStartIndex: number,
    extra?: Partial<
      Pick<SyncHostHistoryResult, "eraChanged" | "revertedAt" | "turnSeqFloor">
    >,
  ): SyncHostHistoryResult => ({
    activeTaskStartIndex: snapToAtomicBoundary(visible, activeTaskStartIndex),
    syncedMessageCount: stopIndex,
    nextTurnSeq,
    turnSeqFloor: extra?.turnSeqFloor ?? turnSeqFloor,
    eraChanged: extra?.eraChanged ?? false,
    revertedAt: extra?.revertedAt ?? null,
    recordedCount,
  });

  if (cursor.converterVersion !== params.converterVersion) {
    // Another converter recorded the log: adopt it as it is.
    const resume = Math.max(
      Math.min(cursor.syncedMessageCount, visible.length),
      fromCursor,
    );
    await recordFrom(positionAt(candidates, resume));
    return result(fromCursor);
  }

  const era = collectEraTurns(state, turnSeqFloor);
  const activeTaskId = state.activeTaskId;
  const active = era.filter(
    (t) => t.taskId === activeTaskId && t.msgIndex !== undefined,
  );
  const closed = closedSegments(era, activeTaskId, active[0]?.msgIndex);
  const compactionPending =
    params.resolveCompaction && cursor.compactionPending === true;
  // The cursor's boundary is stale (a lost close-cursor write) only when it still points
  // at or before the newest closed task's start. Past it, a model close (keeping its
  // prompt for the next task) or a revert across a close set it on purpose. A pending
  // advance (a human close keeps nothing) is never trusted past what the closed task
  // recorded: its target is a guess where the stored transcript does not line up.
  const newestClosedStart = closed[closed.length - 1]?.turns[0]?.msgIndex;
  const trustCursor =
    cursor.pendingBoundaryAdvance !== true &&
    newestClosedStart !== undefined &&
    fromCursor > newestClosedStart;

  const withdrawActiveFrom = async (local: number) => {
    const ids = active.slice(local).map((t) => t.turnId);
    if (ids.length > 0) {
      await session.withdrawTurns(ids);
    }
  };
  const revert = async (
    pos: number,
    activeLocal: number,
    boundary: number,
  ): Promise<SyncHostHistoryResult> => {
    await withdrawActiveFrom(activeLocal);
    await recordFrom(pos);
    return result(boundary, {
      revertedAt: candidates[pos]?.msgIndex ?? visible.length,
    });
  };

  // Fast path: the active task first, from its start (the cursor's, or past the newest
  // closed task when the cursor's is stale).
  if (!compactionPending && cursor.pendingBoundaryAdvance !== true) {
    const closedEnd = closedEndByHint(closed, candidates);
    if (closedEnd !== null) {
      const boundary = snapToAtomicBoundary(
        visible,
        trustCursor ? fromCursor : Math.max(fromCursor, closedEnd),
      );
      const start = positionAt(candidates, boundary);
      const r = reconcileFrom(active, candidates, start);
      if (r.outcome === "matched") {
        // A trailing tool call without its result is not recorded yet.
        await recordFrom(
          start + r.matched,
          r.pendingTail ? candidates.length - 1 : candidates.length,
        );
        return result(boundary);
      }
      if (r.outcome === "shorter") {
        return result(boundary);
      }
      if ((r.divergedAt ?? 0) >= 1) {
        const local = r.divergedAt ?? 0;
        return revert(start + local, local, boundary);
      }
    }
  }

  // The whole era: closed tasks in order, then the active task.
  let pos = 0;
  let divergedAt: number | null = null;
  let shorter = false;
  for (const segment of closed) {
    pos = skipToNextTask(candidates, pos, segment.turns[0]);
    const r = reconcileFrom(segment.turns, candidates, pos);
    if (r.outcome === "diverged") {
      divergedAt = pos + (r.divergedAt ?? 0);
      break;
    }
    pos += r.matched;
    if (r.outcome === "shorter") {
      shorter = true;
      break;
    }
    if (segment.endsWithCloseFinal) {
      pos = skipClosedReply(candidates, pos);
    }
  }
  if (!shorter && divergedAt === null) {
    pos = skipToNextTask(candidates, pos, active[0]);
  }
  const boundary = trustCursor
    ? fromCursor
    : Math.max(fromCursor, spanEndBefore(candidates, pos));
  // With a compaction pending the active task is compared right after the closed ones
  // (its stored start may lie past a compacted list's end).
  const activeStart = compactionPending
    ? pos
    : trustCursor
      ? positionAt(candidates, boundary)
      : Math.max(pos, positionAt(candidates, boundary));
  let activeLocal = 0;
  let newFrom = candidates.length;
  let pendingTail = false;
  if (divergedAt === null && !shorter) {
    const r = reconcileFrom(active, candidates, activeStart);
    if (r.outcome === "diverged") {
      activeLocal = r.divergedAt ?? 0;
      divergedAt = activeStart + activeLocal;
    } else if (r.outcome === "shorter") {
      shorter = true;
    } else {
      // Nothing before the active task's start is recorded into it.
      newFrom = Math.max(
        activeStart + r.matched,
        positionAt(candidates, boundary),
      );
      pendingTail = r.pendingTail;
    }
  }

  if (divergedAt !== null && (compactionPending || divergedAt === 0)) {
    // A new era: OpenCode compacted (or the list diverged at its start).
    let floor = nextTurnSeq;
    let adopted = 0;
    if (compactionPending) {
      adopted = adoptedLeadingCount(era, candidates, cursor);
      const first = era[era.length - adopted];
      if (adopted > 0 && first !== undefined) {
        floor = first.turnSeq - 1;
      }
    }
    await recordFrom(adopted);
    return result(0, { eraChanged: true, turnSeqFloor: floor });
  }
  if (divergedAt !== null) {
    return divergedAt < activeStart
      ? // A revert across a close: the active task restarts at the divergence.
        revert(divergedAt, 0, candidates[divergedAt]?.msgIndex ?? boundary)
      : revert(divergedAt, activeLocal, boundary);
  }
  if (!shorter) {
    await recordFrom(
      newFrom,
      pendingTail ? candidates.length - 1 : candidates.length,
    );
  }
  return result(boundary);
}

/**
 * How many leading candidates of a compacted list equal the old era's last turns that the
 * pre-compaction sync recorded (indices at or after the cursor's `syncedMessageCount`, which
 * the compaction hook leaves as the last context hook wrote it), in order: those messages
 * survived the compaction and are adopted into the new era instead of recorded again.
 */
function adoptedLeadingCount(
  era: readonly EraTurn[],
  candidates: readonly OpenCodeTurnCandidate[],
  cursor: OpenCodeSessionCursor,
): number {
  let tail = 0;
  for (let i = era.length - 1; i >= 0; i -= 1) {
    const turn = era[i];
    if (turn?.msgIndex === undefined) break;
    if (turn.msgIndex < cursor.syncedMessageCount) break;
    tail += 1;
  }
  for (let k = Math.min(tail, candidates.length); k > 0; k -= 1) {
    let same = true;
    for (let i = 0; i < k; i += 1) {
      const turn = era[era.length - k + i];
      const candidate = candidates[i];
      if (
        turn === undefined ||
        candidate === undefined ||
        !sameContent(turn.turnGroup, candidate.turnGroup)
      ) {
        same = false;
        break;
      }
    }
    if (same) return k;
  }
  return 0;
}
