import type { SessionRequestMessage } from "@opencode/plugin/promise/session";
import {
  type AtomicTurnGroup,
  type CanonicalSessionState,
  type ContextSession,
  compactedTurnIds,
  type ReconcileOptions,
  type RequestProjection,
  reconcileRecordedTurns,
  type TaskId,
  type ToolResultBlock,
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

/**
 * How turns are compared on every sync path (core's `reconcileRecordedTurns` and
 * `turnGroupsEquivalent`): drift-tolerant (tool result content not compared, a prompt
 * rewritten in place folded when the next pair matches) and loose-shaped (text blocks
 * joined, `providerMetadata` ignored: a close-final turn and a stored transcript hold
 * replies in another shape).
 */
export const HISTORY_COMPARISON: ReconcileOptions = {
  drift: true,
  looseShape: true,
};

/**
 * The strict comparison, for telling whether a pending compaction was applied: no drift
 * (tool result content counts), loose shape as above.
 */
const STRICT_COMPARISON: ReconcileOptions = { looseShape: true };

/**
 * A recorded turn and a candidate are equivalent under `options`, the candidate taken in
 * its own form or, when the 0.8.3-0.11.0 converter recorded it differently, in that
 * converter's form (`OpenCodeTurnCandidate.legacy`).
 */
function equivalentAnyForm(
  turn: AtomicTurnGroup,
  candidate: OpenCodeTurnCandidate,
  options: ReconcileOptions,
): boolean {
  return (
    turnGroupsEquivalent(turn, candidate.turnGroup, options) ||
    (candidate.legacy !== undefined &&
      candidate.legacy !== null &&
      turnGroupsEquivalent(turn, candidate.legacy, options))
  );
}

/** `equivalentAnyForm` under `STRICT_COMPARISON`. */
function strictlyEquivalent(
  turn: AtomicTurnGroup,
  candidate: OpenCodeTurnCandidate,
): boolean {
  return equivalentAnyForm(turn, candidate, STRICT_COMPARISON);
}

/**
 * The candidates aligned with what is recorded: a `running` call whose final result now
 * comes from a later tool message takes its running result back when that is what its
 * recorded exchange holds (content and error flag), call by call, so every comparison sees
 * the exchange as recorded (decision D: a final result that arrives after the exchange
 * was recorded stays out of the archive, an error one included).
 */
export function alignToRecorded(
  candidates: readonly OpenCodeTurnCandidate[],
  state: CanonicalSessionState,
): readonly OpenCodeTurnCandidate[] {
  if (!candidates.some((c) => c.runningResults !== undefined)) {
    return candidates;
  }
  const recorded = new Map<string, ToolResultBlock>();
  for (const turn of state.turns.values()) {
    if (turn.withdrawn === true || turn.turnGroup.kind !== "tool_exchange") {
      continue;
    }
    for (const block of turn.turnGroup.toolResults) {
      recorded.set(String(block.toolCallId), block);
    }
  }
  return candidates.map((candidate) => {
    const running = candidate.runningResults;
    const group = candidate.turnGroup;
    if (running === undefined || group.kind !== "tool_exchange") {
      return candidate;
    }
    let changed = false;
    const toolResults = group.toolResults.map((block) => {
      const id = String(block.toolCallId);
      const whileRunning = running.get(id);
      const kept = recorded.get(id);
      if (
        whileRunning !== undefined &&
        kept !== undefined &&
        kept.content === whileRunning.content &&
        (kept.isError === true) === (whileRunning.isError === true)
      ) {
        changed = true;
        return whileRunning;
      }
      return block;
    });
    return changed
      ? { ...candidate, turnGroup: { ...group, toolResults } }
      : candidate;
  });
}

/** Position of the first candidate starting at or after message `msgIndex`. */
function positionAt(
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
function pendingAdvanceTarget(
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
  first: EraTurn,
): number {
  let next = pos;
  for (;;) {
    const candidate = candidates[next];
    if (
      candidate === undefined ||
      candidate.turnGroup.kind === "user_turn" ||
      // The next task's first turn may hold the 0.8.3-0.11.0 converter's form.
      equivalentAnyForm(first.turnGroup, candidate, HISTORY_COMPARISON)
    ) {
      return next;
    }
    next += 1;
  }
}

/**
 * Where a recorded turn sits in the list: at its index when a turn of the same kind is
 * there (its text may have been rewritten or retyped in place), else the first candidate
 * after message `afterMsgIndex` with the same content; -1 when it is not in view.
 */
export function findRecordedTurn(
  turn: EraTurn,
  candidates: readonly OpenCodeTurnCandidate[],
  afterMsgIndex = -1,
): number {
  const hint = candidates.findIndex((c) => c.msgIndex === turn.msgIndex);
  const atHint = candidates[hint];
  if (atHint !== undefined && atHint.turnGroup.kind === turn.turnGroup.kind) {
    return hint;
  }
  return candidates.findIndex(
    (c) =>
      c.msgIndex > afterMsgIndex &&
      turnGroupsEquivalent(turn.turnGroup, c.turnGroup, HISTORY_COMPARISON),
  );
}

interface ClosedSegment {
  readonly turns: readonly EraTurn[];
  readonly endsWithCloseFinal: boolean;
}

/**
 * Closed tasks' era turns grouped by task in recording order. Each closed task is cut at
 * the first recorded turn of any later task (the active one included): a revert across a
 * close moved the next task's start back before those turns, and the closed task keeps
 * them only in its archive.
 */
function closedSegments(
  era: readonly EraTurn[],
  activeTaskId: TaskId | null,
): ClosedSegment[] {
  const byTask = new Map<TaskId, EraTurn[]>();
  for (const turn of era) {
    let list = byTask.get(turn.taskId);
    if (list === undefined) {
      list = [];
      byTask.set(turn.taskId, list);
    }
    list.push(turn);
  }
  const groups = [...byTask.entries()];
  const firstIndexOf = (turns: readonly EraTurn[]): number | undefined =>
    turns.find((t) => t.msgIndex !== undefined)?.msgIndex;
  const segments: ClosedSegment[] = [];
  groups.forEach(([taskId, turns], i) => {
    if (taskId === activeTaskId) return;
    let cut: number | undefined;
    for (const [, later] of groups.slice(i + 1)) {
      const first = firstIndexOf(later);
      if (first !== undefined && (cut === undefined || first < cut)) {
        cut = first;
      }
    }
    const superseded =
      cut !== undefined &&
      turns.some((t) => t.msgIndex !== undefined && t.msgIndex >= cut);
    const kept = turns.filter(
      (t) =>
        t.msgIndex !== undefined && (cut === undefined || t.msgIndex < cut),
    );
    if (kept.length === 0) return;
    const last = turns[turns.length - 1];
    const endsWithCloseFinal =
      !superseded && last !== undefined && last.msgIndex === undefined;
    segments.push({
      // The close-final turn is compared opportunistically (no index).
      turns: endsWithCloseFinal && last !== undefined ? [...kept, last] : kept,
      endsWithCloseFinal,
    });
  });
  return segments;
}

/** The highest message index the closed tasks' segments recorded (-1 when none). */
function closedEndIndex(closed: readonly ClosedSegment[]): number {
  return Math.max(
    -1,
    ...closed.flatMap((segment) =>
      segment.turns.flatMap((t) =>
        t.msgIndex !== undefined ? [t.msgIndex] : [],
      ),
    ),
  );
}

/**
 * Where the active task starts in `visible`, read without recording anything: the
 * cursor's boundary, moved back to the active task's first recorded turn when that turn is
 * in view before it (the log wins, as in `syncHostHistory`); snapped to an atomic
 * boundary. `state` null: nothing recorded (the cursor's boundary).
 */
export function activeTaskStartInView(
  state: CanonicalSessionState | null,
  visible: readonly SessionRequestMessage[],
  cursor: OpenCodeSessionCursor,
): number {
  const fromCursor = cursorBoundary(visible, cursor, "keep");
  if (state === null) {
    return fromCursor;
  }
  const era = collectEraTurns(state, cursor.turnSeqFloor ?? 0);
  const first = era.find(
    (t) => t.taskId === state.activeTaskId && t.msgIndex !== undefined,
  );
  if (first === undefined) {
    return fromCursor;
  }
  const { candidates } = convertOpenCodeMessagesToCandidates(visible, 0);
  const anchor = findRecordedTurn(
    first,
    candidates,
    closedEndIndex(closedSegments(era, state.activeTaskId)),
  );
  const at = anchor >= 0 ? candidates[anchor]?.msgIndex : undefined;
  return at === undefined
    ? fromCursor
    : snapToAtomicBoundary(visible, Math.min(fromCursor, at));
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
  /**
   * Called instead of throwing when core refuses a withdrawal; the sync goes ahead and the
   * turns stay recorded as they were (the close sync passes one, as Pi's does). Without
   * it, a refusal throws.
   */
  readonly onWithdrawError?: (
    error: unknown,
    turnIds: readonly TurnId[],
  ) => void;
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
 * what is new (see the module comment). Turns are compared as `HISTORY_COMPARISON` says
 * (drift is not a divergence). The active task is found in the list by its first recorded
 * turn and compared from there; only when it is not in view are the closed tasks
 * compared. Rules:
 * - every turn matches: record the candidates after the last matched one;
 * - the list is a prefix of the recorded turns: record nothing (a cleared revert matches
 *   again later);
 * - a divergence at d ≥ 1: a revert. The active task's turns from d are withdrawn and the
 *   list is recorded from d; a divergence before the active task's start (a revert across
 *   a close) moves its start back to d, and the closed task keeps its stub and archive;
 * - an era a sync started but whose cursor write was lost (a compaction resolved, a first
 *   prompt edited) is recognised on every path by the turns it recorded after the era's
 *   last index reset, when the list starts with them: the era is cut before them;
 * - a pending compaction is resolved next, strictly (no drift): applied unless the list
 *   still starts with the era's earliest recorded turn and holds its latest one; applied
 *   means a new era (see `newEra`);
 * - a divergence at 0, or at the active task's first turn with nothing the era recorded
 *   before it (other than a lone first prompt retyped in place): a new era. The
 *   turn floor is raised, indices restart and the whole list is recorded into the active
 *   task;
 * - a stored converter version that differs from the running one changes nothing here:
 *   the log is reconciled as above (see the comment before the era-cut recovery).
 */
export async function syncHostHistory(
  params: SyncHostHistoryParams,
): Promise<SyncHostHistoryResult> {
  const { session, visible, cursor } = params;
  const state = session.state;
  const converted = convertOpenCodeMessagesToCandidates(visible, 0);
  const candidates = alignToRecorded(converted.candidates, state);
  const stopIndex = converted.stopIndex;
  let nextTurnSeq = Math.max(cursor.nextTurnSeq ?? 0, state.turns.size);
  const turnSeqFloor = cursor.turnSeqFloor ?? 0;
  const fromCursor = cursorBoundary(visible, cursor, params.advanceFallback);
  const compactionPending =
    params.resolveCompaction && cursor.compactionPending === true;
  let recordedCount = 0;
  // Turns a compaction replaced (a log from opencode-cairn 0.2.x): core never withdraws
  // them, and a reverted-out one is left out of the comparison (RX-01).
  const compacted = compactedTurnIds(state);
  const comparison: ReconcileOptions = { ...HISTORY_COMPARISON, compacted };
  /** Withdraws `ids` but the compacted ones; a refusal goes to `onWithdrawError`. */
  const withdraw = async (ids: readonly TurnId[]): Promise<void> => {
    const withdrawable = ids.filter((id) => !compacted.has(id));
    if (withdrawable.length === 0) return;
    if (params.onWithdrawError === undefined) {
      await session.withdrawTurns(withdrawable);
      return;
    }
    try {
      await session.withdrawTurns(withdrawable);
    } catch (err) {
      params.onWithdrawError(err, withdrawable);
    }
  };

  const recordFrom = async (pos: number) => {
    const { turns, nextTurnSeq: seq } = toRecordedOpenCodeTurns(
      candidates.slice(pos),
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

  /**
   * A new era: the floor is raised and the whole list recorded into the active task, so
   * each era has one index space. With a compaction pending, the old era's last turns that
   * the pre-compaction sync recorded and OpenCode kept (at the list's start or after a
   * leading checkpoint) have their old copies withdrawn, so each is archived once; old
   * copies a close already archived stay, and leading ones are not recorded again.
   */
  const newEra = async (
    oldEra: readonly EraTurn[],
  ): Promise<SyncHostHistoryResult> => {
    const floor = nextTurnSeq;
    let from = 0;
    if (compactionPending) {
      const tail = preCompactionTail(oldEra, cursor);
      const leading = survivingCount(tail, candidates, 0);
      const survived = leading || survivingCount(tail, candidates, 1);
      const old = tail.slice(tail.length - survived);
      const kept = old
        .filter((t) => t.taskId === state.activeTaskId)
        .map((t) => t.turnId);
      if (kept.length > 0) {
        await withdraw(kept);
      } else if (leading > 0) {
        // Old copies in a closed task stay its own: the new era starts after them.
        from = leading;
      }
    }
    await recordFrom(from);
    return result(0, { eraChanged: true, turnSeqFloor: floor });
  };

  // A log another converter recorded (a cursor whose `converterVersion` differs) is
  // reconciled like any other: no era cut, no resuming at the cursor's count (owner,
  // 2026-12-24, replacing phase-2 decision 5's adoption for OpenCode). An exchange that
  // converter wrote differently in the active task reads as a revert there and is
  // withdrawn and recorded again, once; closed tasks are never withdrawn. Callers stamp
  // the running version on the cursor they save.
  // An era cut is derived from the log on every path (R4-02): a sync that started a new
  // era (a compaction resolved, a first prompt edited) but lost its cursor write left the
  // floor behind it. Its turns are the ones recorded after the era's last index reset,
  // from the list's first message: the list starts with them, or (a close's slice that
  // leaves out a trailing prompt) is a prefix of them, compared strictly. The era is cut
  // just before them.
  let floor = turnSeqFloor;
  const indexedEra = collectEraTurns(state, floor).filter(
    (t) => t.msgIndex !== undefined,
  );
  const resolvedTail = recordedSinceIndexReset(indexedEra);
  const recoveredCut =
    resolvedTail.length > 0 &&
    resolvedTail.length < indexedEra.length &&
    candidates[0] !== undefined &&
    resolvedTail[0]?.msgIndex === candidates[0].msgIndex &&
    resolvedTail.every((turn, i) => {
      const candidate = candidates[i];
      return (
        candidate === undefined || strictlyEquivalent(turn.turnGroup, candidate)
      );
    });
  if (recoveredCut) {
    floor = (resolvedTail[0] as EraTurn).turnSeq - 1;
  }

  // A pending compaction is resolved next, strictly (no drift): OpenCode puts its
  // checkpoint first, so the list was not compacted only if it still starts with the
  // era's earliest recorded turn and holds its latest one. (A recovered cut means a hook
  // already resolved it.)
  if (compactionPending && !recoveredCut) {
    const pendingEra = collectEraTurns(state, floor);
    const indexed = pendingEra.filter((t) => t.msgIndex !== undefined);
    const earliest = indexed[0];
    const latest = indexed[indexed.length - 1];
    const notApplied =
      earliest !== undefined &&
      latest !== undefined &&
      candidates[0] !== undefined &&
      strictlyEquivalent(earliest.turnGroup, candidates[0]) &&
      candidates.some((c) => strictlyEquivalent(latest.turnGroup, c));
    if (earliest !== undefined && !notApplied) {
      return newEra(pendingEra);
    }
  }

  const era = collectEraTurns(state, floor);
  const activeTaskId = state.activeTaskId;
  const active = era.filter(
    (t) => t.taskId === activeTaskId && t.msgIndex !== undefined,
  );
  const closed = closedSegments(era, activeTaskId);
  const resultInEra = (
    activeTaskStartIndex: number,
    extra?: Pick<SyncHostHistoryResult, "revertedAt">,
  ): SyncHostHistoryResult =>
    result(activeTaskStartIndex, {
      ...extra,
      turnSeqFloor: floor,
      // The recovery cut started a new era too (the old era's nudge anchor goes).
      eraChanged: floor !== turnSeqFloor,
    });

  /** Withdraws the active task's turns `ids` and records from `pos`. */
  const revert = async (
    pos: number,
    ids: readonly TurnId[],
    boundary: number,
  ): Promise<SyncHostHistoryResult> => {
    await withdraw(ids);
    await recordFrom(pos);
    return resultInEra(boundary, {
      revertedAt: candidates[pos]?.msgIndex ?? visible.length,
    });
  };

  // The active task, found by its first recorded turn, never inside a closed task's
  // recorded span. Then closed tasks do not matter: a mismatch there is an artefact (a
  // transcript archived in the stored list's shape) and a revert lies inside the active
  // task.
  const first = active[0];
  const closedEnd = closedEndIndex(closed);
  const anchor =
    first === undefined ? -1 : findRecordedTurn(first, candidates, closedEnd);
  if (first !== undefined && anchor >= 0) {
    // The log wins over a cursor that points past the active task's first turn.
    const boundary = snapToAtomicBoundary(
      visible,
      Math.min(fromCursor, candidates[anchor]?.msgIndex ?? fromCursor),
    );
    const cmp = reconcileRecordedTurns(
      active,
      candidates.slice(anchor),
      comparison,
    );
    if (cmp.outcome === "matched") {
      await recordFrom(
        Math.max(anchor + cmp.matched, positionAt(candidates, boundary)),
      );
      return resultInEra(boundary);
    }
    if (cmp.outcome === "shorter") {
      return resultInEra(boundary);
    }
    const at = anchor + cmp.matched;
    // Nothing of the active task matched before the divergence.
    const local = cmp.matched;
    // Diverging at the active task's first turn with nothing the era recorded before it
    // (a list that starts afresh, e.g. a compaction whose flag was lost): unsure, so a new
    // era. At the very start, a retyped (or rewritten) lone prompt is still a revert. (If
    // the compaction hook failed before saving its flag, that lone pre-compaction prompt is
    // then withdrawn and the compacted list recorded: the archive keeps it once.)
    const lonePrompt =
      active.length === 1 && first.turnGroup.kind === "user_turn";
    // Turns of this era recorded before the active task's first one (behind an era cut,
    // e.g. one an older build made when it adopted another converter's log, there are
    // none: a retype there is still a revert).
    const recordedBefore = era.filter(
      (t) => t.msgIndex !== undefined && t.msgIndex < (first.msgIndex ?? 0),
    );
    const freshBefore =
      local === 0 &&
      (at === 0 || recordedBefore.length > 0) &&
      candidates
        .slice(0, at)
        .every(
          (c) =>
            !recordedBefore.some((t) =>
              turnGroupsEquivalent(
                t.turnGroup,
                c.turnGroup,
                HISTORY_COMPARISON,
              ),
            ),
        );
    if (freshBefore && !(at === 0 && lonePrompt)) {
      return newEra(era);
    }
    // The active task's turns from the divergence on (core leaves compacted ones out).
    return revert(at, cmp.withdrawable, boundary);
  }

  // No active turn in view: compare the closed tasks in order.
  const newestClosedStart = closed[closed.length - 1]?.turns[0]?.msgIndex;
  // Past the newest closed task's start, the cursor's boundary was set on purpose (a
  // model close keeps its prompt for the next task). A human close keeps nothing, so a
  // pending advance never moves the start before what the closed task recorded.
  const trustCursor =
    active.length === 0 &&
    cursor.pendingBoundaryAdvance !== true &&
    newestClosedStart !== undefined &&
    fromCursor > newestClosedStart;
  let pos = 0;
  let divergedAt: number | null = null;
  let shorter = false;
  closed.forEach((segment, i) => {
    const head = segment.turns[0];
    if (divergedAt !== null || shorter || head === undefined) return;
    pos = skipToNextTask(candidates, pos, head);
    const cmp = reconcileClosedSegment(
      segment.turns,
      candidates,
      pos,
      comparison,
    );
    if (cmp.outcome === "diverged") {
      divergedAt = pos + cmp.matched;
      return;
    }
    pos += cmp.matched;
    if (cmp.outcome === "shorter") {
      shorter = true;
      return;
    }
    // After a close-final turn, or a lost close-cursor write (the next task is empty and
    // the cursor still at the closed task), an unseen reply belongs to the closed task.
    if (
      segment.endsWithCloseFinal ||
      (!trustCursor && active.length === 0 && i === closed.length - 1)
    ) {
      pos = skipClosedReply(candidates, pos);
    }
  });

  if (active.length > 0) {
    // The active task's start is gone from the list: a revert before it, or a new era.
    if (shorter) {
      return resultInEra(fromCursor);
    }
    const at: number = divergedAt ?? pos;
    if (at === 0) {
      return newEra(era);
    }
    return revert(
      at,
      active.map((t) => t.turnId),
      candidates[at]?.msgIndex ?? fromCursor,
    );
  }

  // An empty active task (a new task or session).
  // With nothing recorded in the era (a new session, or an era cut an older build made
  // when it adopted another converter's log), the cursor's count says where recording
  // resumes.
  const resumeFloor =
    closed.length === 0
      ? positionAt(
          candidates,
          Math.min(cursor.syncedMessageCount, visible.length),
        )
      : 0;
  if (divergedAt !== null) {
    const at: number = divergedAt;
    if (at === 0) {
      return newEra(era);
    }
    // A revert's first hook shows only the new prompt after the divergence; more than
    // that is a closed task that no longer compares (an artefact): keep the cursor's start.
    if (candidates.slice(at).every((c) => c.turnGroup.kind === "user_turn")) {
      return revert(at, [], candidates[at]?.msgIndex ?? fromCursor);
    }
    await recordFrom(Math.max(positionAt(candidates, fromCursor), resumeFloor));
    return resultInEra(fromCursor);
  }
  const boundary = trustCursor
    ? fromCursor
    : Math.max(fromCursor, spanEndBefore(candidates, pos));
  if (!shorter) {
    await recordFrom(
      Math.max(
        trustCursor ? 0 : pos,
        positionAt(candidates, boundary),
        resumeFloor,
      ),
    );
  }
  return resultInEra(boundary);
}

/**
 * Reconciles a closed task's turns with the candidates from `pos`, tolerating turns the
 * 0.8.3-0.11.0 converter recorded (closed tasks are never withdrawn, so a converter
 * difference there must not read as a revert): when the candidates' own form diverges,
 * their legacy form is tried too (`OpenCodeTurnCandidate.legacy`), and whichever reaches
 * further wins. `matched` counts the candidates (own form) consumed.
 */
function reconcileClosedSegment(
  turns: readonly EraTurn[],
  candidates: readonly OpenCodeTurnCandidate[],
  pos: number,
  options: ReconcileOptions,
): {
  readonly outcome: "matched" | "shorter" | "diverged";
  readonly matched: number;
} {
  const own = reconcileRecordedTurns(turns, candidates.slice(pos), options);
  if (
    own.outcome !== "diverged" ||
    !candidates.slice(pos).some((c) => c.legacy !== undefined)
  ) {
    return own;
  }
  const legacy = candidates
    .slice(pos)
    .flatMap((c) =>
      c.legacy === undefined
        ? [c]
        : c.legacy === null
          ? []
          : [{ ...c, turnGroup: c.legacy }],
    );
  const old = reconcileRecordedTurns(turns, legacy, options);
  const resumeAt = legacy[old.matched]?.msgIndex;
  const matched =
    (resumeAt === undefined
      ? candidates.length
      : positionAt(candidates, resumeAt)) - pos;
  return old.outcome !== "diverged" || matched > own.matched
    ? { outcome: old.outcome, matched }
    : own;
}

/**
 * The old era's last turns that the pre-compaction sync recorded: indices at or after the
 * cursor's `syncedMessageCount`, which the compaction hook leaves as the last context hook
 * wrote it.
 */
function preCompactionTail(
  era: readonly EraTurn[],
  cursor: OpenCodeSessionCursor,
): EraTurn[] {
  let start = era.length;
  for (let i = era.length - 1; i >= 0; i -= 1) {
    const turn = era[i];
    if (turn?.msgIndex === undefined) break;
    if (turn.msgIndex < cursor.syncedMessageCount) break;
    start = i;
  }
  return era.slice(start);
}

/**
 * How many of `tail`'s last turns the candidates from `from` hold, in order (those
 * messages survived the compaction).
 */
function survivingCount(
  tail: readonly EraTurn[],
  candidates: readonly OpenCodeTurnCandidate[],
  from: number,
): number {
  for (let k = Math.min(tail.length, candidates.length - from); k > 0; k -= 1) {
    let same = true;
    for (let i = 0; i < k; i += 1) {
      const turn = tail[tail.length - k + i];
      const candidate = candidates[from + i];
      if (
        turn === undefined ||
        candidate === undefined ||
        // A tail recorded before an upgrade may hold the 0.8.3-0.11.0 converter's form.
        !equivalentAnyForm(turn.turnGroup, candidate, HISTORY_COMPARISON)
      ) {
        same = false;
        break;
      }
    }
    if (same) return k;
  }
  return 0;
}

/**
 * The recorded turns after the last reset of message indices (a turn whose index is not
 * above the one recorded before it): what a hook recorded from a compacted list.
 */
function recordedSinceIndexReset(indexed: readonly EraTurn[]): EraTurn[] {
  for (let i = indexed.length - 1; i > 0; i -= 1) {
    const turn = indexed[i] as EraTurn;
    const before = indexed[i - 1] as EraTurn;
    if ((turn.msgIndex ?? 0) <= (before.msgIndex ?? 0)) {
      return indexed.slice(i);
    }
  }
  return [];
}
