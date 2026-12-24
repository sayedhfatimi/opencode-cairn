import type { SessionRequestMessage } from "@opencode/plugin/promise/session";
import { isOpenCodeControlMarker } from "./opencode-messages.js";

// A human `/cairn close` or `/cairn abandon` can be steered in while a run is in flight
// (`CommandInvocation.delivery` "steer"), between two of its steps. The run's prompt and
// everything after it then start the next task, and a run whose prompt opened the active
// task refuses the close (Pi's decision K; the 2026-12-24 review's R4-01). This module
// keeps, in memory, which sessions have a run in flight and where each run's prompt is.

/** The refusal of a human close while the run that opened the active task is in flight. */
export const RUN_OPENED_TASK_REFUSAL =
  "A run that may have started the current task is still in progress; close or abandon it once the run finishes (Esc stops the run).";

interface RunState {
  /** When the plugin saw the run start (its clock): older end events are ignored. */
  readonly startedAt: number;
  /** The run's first step was seen; its next `context` hook notes the prompt. */
  readonly awaitingPrompt: boolean;
  /** The run's prompt in the list its first step sent, and the era it was noted in. */
  readonly prompt?: {
    readonly index: number;
    readonly turnSeqFloor: number;
  };
}

/** The message before `index` that is not an OpenCode control marker, if any. */
function previousMessage(
  messages: readonly SessionRequestMessage[],
  index: number,
): { readonly at: number; readonly message: SessionRequestMessage } | null {
  for (let i = index - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message !== undefined && !isOpenCodeControlMarker(message)) {
      return { at: i, message };
    }
  }
  return null;
}

/** First message of the block of user messages (control markers aside) ending at `index`. */
function userBlockStart(
  messages: readonly SessionRequestMessage[],
  index: number,
): number {
  let start = index;
  for (;;) {
    const before = previousMessage(messages, start);
    if (before === null || before.message.role !== "user") {
      return start;
    }
    start = before.at;
  }
}

/** Index of the trailing user block's first message (the run's input), or null. */
function trailingUserBlockStart(
  messages: readonly SessionRequestMessage[],
): number | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") {
      return userBlockStart(messages, i);
    }
  }
  return null;
}

/**
 * The run's prompt read off the list from `taskStart`: user messages arrive in blocks, and
 * a block right after a tool result reads as steering delivered mid-run. The latest
 * non-steering block is the prompt (its first message from `taskStart` on); failing that,
 * the earliest steering block in the task; failing that, `taskStart` (the run is taken to
 * open the task, so the close is refused rather than archiving its instruction). A
 * compaction checkpoint is a user message, so a task that starts at one is read as opened
 * by the run.
 */
export function findRunPromptInList(
  messages: readonly SessionRequestMessage[],
  taskStart: number,
): number {
  let earliestSteering: number | null = null;
  let i = messages.length - 1;
  while (i >= taskStart) {
    if (messages[i]?.role !== "user") {
      i -= 1;
      continue;
    }
    const blockStart = userBlockStart(messages, i);
    const prompt = Math.max(blockStart, taskStart);
    if (previousMessage(messages, blockStart)?.message.role !== "tool") {
      return prompt;
    }
    earliestSteering = prompt;
    i = blockStart - 1;
  }
  return earliestSteering ?? taskStart;
}

/**
 * Which sessions have a run in flight, from the host's signals: the `experimental.step`
 * hook (before each model step; `first` opens a run), the `experimental.idle` hook (a run
 * finished normally) and the event stream (`session.status`, `session.execution.*`, which
 * also report interruptions and failures). In memory only and bounded; a run whose end the
 * plugin never saw is ended by the next idle signal.
 *
 * The event stream is not ordered against the hooks, so each run keeps the time it started
 * (the plugin's clock) and each session the time its last run ended: an end event created
 * before the run in flight started, or a busy event created before the last end, belongs
 * to an earlier run and is ignored. An event without a creation time is taken as current.
 * Start and end times compare the plugin's clock with the host events' `created` times,
 * so this assumes both run on one machine (clock skew between them would misplace events).
 */
export class RunTracker {
  private readonly runs = new Map<string, RunState>();
  private readonly endedAt = new Map<string, number>();

  constructor(
    private readonly maxSessions: number,
    private readonly now: () => number,
  ) {}

  private bounded<V>(map: Map<string, V>, sessionID: string, value: V): void {
    map.delete(sessionID);
    if (map.size >= this.maxSessions) {
      const oldest = map.keys().next();
      if (!oldest.done) map.delete(oldest.value);
    }
    map.set(sessionID, value);
  }

  private set(sessionID: string, state: RunState): void {
    this.bounded(this.runs, sessionID, state);
  }

  /** A model step is about to run; `first` starts a new run. */
  step(sessionID: string, first: boolean): void {
    if (first) {
      this.set(sessionID, { startedAt: this.now(), awaitingPrompt: true });
    } else if (!this.runs.has(sessionID)) {
      // A run already in flight when the plugin started: its prompt is read off the list.
      this.set(sessionID, { startedAt: this.now(), awaitingPrompt: false });
    }
  }

  /**
   * The host reports the session busy at `createdAt` (keeps a run already noted; ignored
   * when created before the session's last run ended).
   */
  busy(sessionID: string, createdAt?: number): void {
    if (this.runs.has(sessionID)) return;
    const ended = this.endedAt.get(sessionID);
    if (createdAt !== undefined && ended !== undefined && createdAt < ended) {
      return;
    }
    this.set(sessionID, {
      startedAt: createdAt ?? this.now(),
      awaitingPrompt: false,
    });
  }

  /**
   * The run finished, was interrupted or failed, at `createdAt` (the idle hook: now). An
   * end created before the run in flight started is an earlier run's, and is ignored.
   */
  ended(sessionID: string, createdAt?: number): void {
    const run = this.runs.get(sessionID);
    if (
      run !== undefined &&
      createdAt !== undefined &&
      createdAt < run.startedAt
    ) {
      return;
    }
    this.runs.delete(sessionID);
    // A late end of an earlier run never moves the last end back.
    const at = createdAt ?? this.now();
    const last = this.endedAt.get(sessionID);
    this.bounded(
      this.endedAt,
      sessionID,
      last !== undefined && last > at ? last : at,
    );
  }

  /**
   * After a `context` hook: when it was the run's first step, its list ends with the run's
   * input, the prompt (noted with the era's turn floor, as indices restart in a new era).
   */
  observed(
    sessionID: string,
    visible: readonly SessionRequestMessage[],
    turnSeqFloor: number,
  ): void {
    const run = this.runs.get(sessionID);
    if (run?.awaitingPrompt !== true) {
      return;
    }
    const index = trailingUserBlockStart(visible);
    this.runs.set(
      sessionID,
      index !== null
        ? {
            startedAt: run.startedAt,
            awaitingPrompt: false,
            prompt: { index, turnSeqFloor },
          }
        : { startedAt: run.startedAt, awaitingPrompt: false },
    );
  }

  inFlight(sessionID: string): boolean {
    return this.runs.has(sessionID);
  }

  /**
   * Where the in-flight run's prompt is in `visible`, never before `taskStart`: the prompt
   * noted at its first step while it is still in the same era and a user message, else read
   * off the list (`findRunPromptInList`).
   */
  promptIndex(
    sessionID: string,
    visible: readonly SessionRequestMessage[],
    taskStart: number,
    turnSeqFloor: number,
  ): number {
    const noted = this.runs.get(sessionID)?.prompt;
    if (
      noted !== undefined &&
      noted.turnSeqFloor === turnSeqFloor &&
      visible[noted.index]?.role === "user"
    ) {
      return Math.max(noted.index, taskStart);
    }
    return findRunPromptInList(visible, taskStart);
  }

  clear(sessionID?: string): void {
    if (sessionID === undefined) {
      this.runs.clear();
      this.endedAt.clear();
    } else {
      this.runs.delete(sessionID);
      this.endedAt.delete(sessionID);
    }
  }
}
