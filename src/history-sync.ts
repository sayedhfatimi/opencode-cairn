import type { SessionRequestMessage } from "@opencode/plugin/promise/session";
import {
  type AtomicTurnGroup,
  type CanonicalSessionState,
  type ContextSession,
  canonicalStringify,
  type RequestProjection,
  type TaskId,
  type TextBlock,
  type TurnId,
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
 * `group` as compared, without `turnId` and `timestamp`: text blocks joined into one (a
 * close-final turn and a stored transcript hold a reply's text parts as one block, the
 * hook converter one block per part); tool uses without `providerMetadata` (absent from
 * the stored transcript); tool results without their content, so OpenCode clearing old
 * tool outputs in place is drift, not a change (the tool calls and their ids still
 * count). Otherwise core's `turnGroupsEquivalent` normalisation: `isError: false` and an
 * empty preamble equal absent ones.
 */
function comparisonShape(group: AtomicTurnGroup, strict = false): unknown {
  if (group.kind !== "tool_exchange") {
    return { kind: group.kind, content: joinedText(group.content) };
  }
  const preamble =
    group.assistantPreamble !== undefined && group.assistantPreamble.length > 0
      ? { assistantPreamble: joinedText(group.assistantPreamble) }
      : {};
  return {
    kind: group.kind,
    ...preamble,
    toolUses: group.toolUses.map(({ providerMetadata: _meta, ...use }) => use),
    toolResults: group.toolResults.map((r) => ({
      toolCallId: r.toolCallId,
      ...(strict ? { content: r.content } : {}),
      ...(r.isError === true ? { isError: true } : {}),
    })),
  };
}

/** Comparable text of each turn group, cached per group object (recorded and candidate). */
const comparableTexts = new WeakMap<AtomicTurnGroup, string>();

function comparableText(group: AtomicTurnGroup): string {
  let text = comparableTexts.get(group);
  if (text === undefined) {
    text = canonicalStringify(comparisonShape(group));
    comparableTexts.set(group, text);
  }
  return text;
}

/** Strict comparable texts (tool result content included), cached per group object. */
const strictTexts = new WeakMap<AtomicTurnGroup, string>();

/**
 * True when two turn groups are equal with no drift allowed: tool result content counts
 * (text blocks are still joined and `providerMetadata` ignored). Used to tell whether a
 * pending compaction was applied.
 */
function strictlyEqual(a: AtomicTurnGroup, b: AtomicTurnGroup): boolean {
  const text = (group: AtomicTurnGroup): string => {
    let t = strictTexts.get(group);
    if (t === undefined) {
      t = canonicalStringify(comparisonShape(group, true));
      strictTexts.set(group, t);
    }
    return t;
  };
  return text(a) === text(b);
}

/** True when a recorded turn and a candidate carry the same content (as compared). */
export function sameContent(
  recorded: AtomicTurnGroup,
  candidate: AtomicTurnGroup,
): boolean {
  return comparableText(recorded) === comparableText(candidate);
}

/** How recorded turns compare with the candidates from a position (see `compareTurns`). */
export interface TurnComparison {
  readonly outcome: "matched" | "shorter" | "diverged";
  /**
   * Candidates consumed from the start position; on a divergence, the offset of the first
   * candidate that is not equivalent.
   */
  readonly matched: number;
  /** On a divergence, the position in `turns` of the recorded turn it is paired with. */
  readonly recordedAt: number | null;
}

/**
 * Compares `turns` with the candidates from `from`, in order, like core's
 * `reconcileRecordedTurns` (a turn without an index is matched opportunistically and
 * otherwise skipped; indices are never compared), with drift folded in: a pair is
 * equivalent when its content compares equal (tool result content aside, see
 * `comparisonShape`) or when both are user messages whose text differs and the next pair
 * compares equal (another plugin rewriting a prompt per request). The first pair that is
 * not equivalent is the divergence: a revert or a new era applies there, never before.
 * A same-length revert-and-retype changes the prompt and what follows it, and a
 * compaction changes everything, so neither is drift. (The plugin's converter never
 * emits an unanswered trailing tool call, so core's pending-tail rule has nothing to do
 * here.) Comparable texts are cached per turn group, so each candidate is serialised
 * once per hook however many comparisons run.
 */
export function compareTurns(
  turns: readonly EraTurn[],
  candidates: readonly OpenCodeTurnCandidate[],
  from: number,
): TurnComparison {
  let r = 0;
  let c = from;
  while (r < turns.length && c < candidates.length) {
    const turn = turns[r] as EraTurn;
    const candidate = candidates[c] as OpenCodeTurnCandidate;
    if (
      sameContent(turn.turnGroup, candidate.turnGroup) ||
      isPromptDrift(turns, r, candidates, c)
    ) {
      r += 1;
      c += 1;
      continue;
    }
    if (turn.msgIndex === undefined) {
      r += 1;
      continue;
    }
    return { outcome: "diverged", matched: c - from, recordedAt: r };
  }
  const leftover = turns.slice(r).some((t) => t.msgIndex !== undefined);
  return {
    outcome: leftover ? "shorter" : "matched",
    matched: c - from,
    recordedAt: null,
  };
}

/**
 * A user message rewritten in place: the next recorded turn still matches in place. A
 * real revert-and-retype only looks like this when the hook for the retyped prompt was
 * lost (failed open) and a later hook sees the retyped prompt followed by a reply equal to
 * the old one: then the old prompt stays recorded.
 */
function isPromptDrift(
  turns: readonly EraTurn[],
  r: number,
  candidates: readonly OpenCodeTurnCandidate[],
  c: number,
): boolean {
  const turn = turns[r];
  const next = turns[r + 1];
  const nextCandidate = candidates[c + 1];
  return (
    turn?.msgIndex !== undefined &&
    turn.turnGroup.kind === "user_turn" &&
    candidates[c]?.turnGroup.kind === "user_turn" &&
    next?.msgIndex !== undefined &&
    nextCandidate !== undefined &&
    sameContent(next.turnGroup, nextCandidate.turnGroup)
  );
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
  first: EraTurn,
): number {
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
      c.msgIndex > afterMsgIndex && sameContent(turn.turnGroup, c.turnGroup),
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
 * what is new (see the module comment). Turns are compared with `compareTurns` (drift is
 * not a divergence). The active task is found in the list by its first recorded turn and
 * compared from there; only when it is not in view are the closed tasks compared. Rules:
 * - every turn matches: record the candidates after the last matched one;
 * - the list is a prefix of the recorded turns: record nothing (a cleared revert matches
 *   again later);
 * - a divergence at d ≥ 1: a revert. The active task's turns from d are withdrawn and the
 *   list is recorded from d; a divergence before the active task's start (a revert across
 *   a close) moves its start back to d, and the closed task keeps its stub and archive;
 * - a pending compaction is resolved first, strictly (no drift): applied unless the list
 *   still starts with the era's earliest recorded turn and holds its latest one; applied
 *   means a new era (see `newEra`); a hook that already resolved it but lost its cursor
 *   write is recognised by the turns it recorded after the index reset;
 * - a divergence at 0 (other than a lone first prompt retyped in place): a new era. The
 *   turn floor is raised, indices restart and the whole list is recorded into the active
 *   task;
 * - a stored converter version that differs from the running one: the log is adopted
 *   behind an era cut and recording resumes at the cursor's count (with a compaction
 *   pending: a new era).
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
  const compactionPending =
    params.resolveCompaction && cursor.compactionPending === true;
  let recordedCount = 0;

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
   * A new era: the floor is raised and the whole list recorded into the active task.
   * With a compaction pending, the old era's last turns that the pre-compaction sync
   * recorded and OpenCode kept are recorded once: kept at the list's start, they are
   * adopted (the floor goes just before them); kept after a leading checkpoint (OpenCode's
   * order), their old copies are withdrawn and they are recorded again in order.
   */
  const newEra = async (
    oldEra: readonly EraTurn[],
  ): Promise<SyncHostHistoryResult> => {
    let newFloor = nextTurnSeq;
    let from = 0;
    if (compactionPending) {
      const tail = preCompactionTail(oldEra, cursor);
      const leading = survivingCount(tail, candidates, 0);
      const first = tail[tail.length - leading];
      if (leading > 0 && first !== undefined) {
        newFloor = first.turnSeq - 1;
        from = leading;
      } else {
        const afterCheckpoint = survivingCount(tail, candidates, 1);
        const kept = tail
          .slice(tail.length - afterCheckpoint)
          .filter((t) => t.taskId === state.activeTaskId)
          .map((t) => t.turnId);
        if (kept.length > 0) {
          await session.withdrawTurns(kept);
        }
      }
    }
    await recordFrom(from);
    return result(0, { eraChanged: true, turnSeqFloor: newFloor });
  };

  if (cursor.converterVersion !== params.converterVersion) {
    if (compactionPending) {
      // Another converter's log cannot tell whether OpenCode compacted: a new era.
      const floor = nextTurnSeq;
      await recordFrom(0);
      return result(0, { eraChanged: true, turnSeqFloor: floor });
    }
    // Adopt the log as it is behind an era cut (its turns are never compared with this
    // converter's) and resume at the cursor's count.
    const floor = nextTurnSeq;
    const resume = Math.max(
      Math.min(cursor.syncedMessageCount, visible.length),
      fromCursor,
    );
    await recordFrom(positionAt(candidates, resume));
    return result(fromCursor, { turnSeqFloor: floor });
  }

  // A pending compaction is resolved first, strictly (no drift): OpenCode puts its
  // checkpoint first, so the list was not compacted only if it still starts with the
  // era's earliest recorded turn and holds its latest one.
  let floor = turnSeqFloor;
  if (compactionPending) {
    const pendingEra = collectEraTurns(state, floor);
    const indexed = pendingEra.filter((t) => t.msgIndex !== undefined);
    const resolvedTail = recordedSinceIndexReset(indexed);
    const earliest = indexed[0];
    const latest = indexed[indexed.length - 1];
    if (
      resolvedTail.length > 0 &&
      resolvedTail.length < indexed.length &&
      resolvedTail.every((turn, i) => {
        const candidate = candidates[i];
        return (
          candidate !== undefined &&
          strictlyEqual(turn.turnGroup, candidate.turnGroup)
        );
      })
    ) {
      // A hook already resolved it (its cursor write was lost): the list starts with the
      // turns it recorded after the index reset. Cut the era just before them.
      floor = (resolvedTail[0] as EraTurn).turnSeq - 1;
    } else {
      const notApplied =
        earliest !== undefined &&
        latest !== undefined &&
        candidates[0] !== undefined &&
        strictlyEqual(earliest.turnGroup, candidates[0].turnGroup) &&
        candidates.some((c) => strictlyEqual(latest.turnGroup, c.turnGroup));
      if (earliest !== undefined && !notApplied) {
        return newEra(pendingEra);
      }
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
    result(activeTaskStartIndex, { ...extra, turnSeqFloor: floor });

  /** Withdraws the active task's turns from `activeLocal` and records from `pos`. */
  const revert = async (
    pos: number,
    activeLocal: number,
    boundary: number,
  ): Promise<SyncHostHistoryResult> => {
    const ids = active.slice(activeLocal).map((t) => t.turnId);
    if (ids.length > 0) {
      await session.withdrawTurns(ids);
    }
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
  const closedEnd = Math.max(
    -1,
    ...closed.flatMap((segment) =>
      segment.turns.flatMap((t) =>
        t.msgIndex !== undefined ? [t.msgIndex] : [],
      ),
    ),
  );
  const anchor =
    first === undefined ? -1 : findRecordedTurn(first, candidates, closedEnd);
  if (first !== undefined && anchor >= 0) {
    // The log wins over a cursor that points past the active task's first turn.
    const boundary = snapToAtomicBoundary(
      visible,
      Math.min(fromCursor, candidates[anchor]?.msgIndex ?? fromCursor),
    );
    const cmp = compareTurns(active, candidates, anchor);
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
    // At the very start, only a retyped (or rewritten) single prompt is a revert. (If the
    // compaction hook failed before saving its flag, a lone pre-compaction prompt is then
    // withdrawn and the compacted list recorded from 0: the archive keeps it out once.)
    const lonePrompt =
      active.length === 1 && first.turnGroup.kind === "user_turn";
    if (at === 0 && !lonePrompt) {
      return newEra(era);
    }
    return revert(at, cmp.recordedAt ?? 0, boundary);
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
    const cmp = compareTurns(segment.turns, candidates, pos);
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
    return revert(at, 0, candidates[at]?.msgIndex ?? fromCursor);
  }

  // An empty active task (a new task or session).
  // With nothing recorded in the era (a converter adoption, a new session), the cursor's
  // count says where recording resumes.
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
      return revert(at, 0, candidates[at]?.msgIndex ?? fromCursor);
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
