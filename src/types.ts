import type {
  ApprovalMode,
  BudgetConfig,
  ColdCacheMode,
  ControllerMode,
  HarnessCursorBase,
  SessionInspection,
} from "@sayedhfatimi/cairn/core";

export interface StorageLike {
  readonly get: (key: string) => Promise<unknown>;
  // biome-ignore lint/suspicious/noExplicitAny: OpenCode StorageDomain expects Schema.Json, compatible with JSON-serializable payloads.
  readonly set: (key: string, value: any) => Promise<void>;
  readonly remove: (key: string) => Promise<void>;
}

/** Accepted values of `CairnPluginOptions.inheritParentContext`. */
export const INHERIT_PARENT_CONTEXT_MODES = ["readonly", "off"] as const;

export type InheritParentContextMode =
  (typeof INHERIT_PARENT_CONTEXT_MODES)[number];

/** Accepted values of `CairnPluginOptions.zone23Placement`. */
export const ZONE23_PLACEMENTS = ["auto", "system", "leading-message"] as const;

export type Zone23Placement = (typeof ZONE23_PLACEMENTS)[number];

export interface CairnPluginOptions {
  /** Default approval mode for new sessions ("strict" | "provisional"). Defaults to "strict". */
  readonly approvalMode?: ApprovalMode;
  /** Default controller authority mode ("human" | "reversible" | "autonomous"). Defaults to "autonomous". */
  readonly controllerMode?: ControllerMode;
  /**
   * Whether child subagent sessions automatically inherit their active parent session's
   * Zones 2–3 read-only (and allow read-only `cairn_restore` against parent ArchiveRefs).
   * Defaults to "readonly" (zero-harm when the parent has no active cairn state).
   */
  readonly inheritParentContext?: InheritParentContextMode;
  /** Default cold-cache guardrail mode ("advisory" | "confirm"). Defaults to "advisory". */
  readonly coldCacheMode?: ColdCacheMode;
  /** Default context window size when model catalog metadata is unavailable. Defaults to 200_000. */
  readonly defaultContextWindow?: number;
  /** Default provider prompt-cache TTL in ms. Defaults to 5 minutes (300_000). */
  readonly defaultCacheTTLMs?: number;
  /** Optional partial BudgetConfig overrides applied to new sessions. */
  readonly budget?: Partial<BudgetConfig>;
  /** Whether to run Stage-1 deterministic batch masking automatically under pressure. Defaults to true. */
  readonly autoMask?: boolean;
  /** Whether to pass OpenAI promptCacheKey / cache affinity options when unset. Defaults to false (OpenCode manages affinity natively). */
  readonly setCacheAffinity?: boolean;
  /**
   * Where cairn places Zone 2 (Living Plan) and Zone 3 (Consolidated Survivors):
   * - "auto" (default): appends to `event.system` for Anthropic/OpenAI/etc., and places in a leading
   *   `event.messages[0]` block for `google`/`google-vertex` so Gemini's implicit cache keeps Zone 1
   *   (`systemInstruction`) 100% immutable across `/cairn close` boundaries.
   * - "system": always append Zones 2–3 to `event.system`.
   * - "leading-message": always keep `event.system` immutable and place Zones 2–3 at `event.messages[0]`.
   */
  readonly zone23Placement?: Zone23Placement;
  /**
   * Optional model ref object (e.g. `{ providerID: "<provider>", id: "<model id>" }`) for
   * OpenCode's text generator, used by the plugin's summarizer. Currently has no effect: the
   * plugin never runs Stage-2 LLM compaction, pin distillation or pin consolidation (the
   * context hook and `/cairn mask` run only deterministic Stage-1 masking; a `distilled`
   * pin, the default kind of `cairn_pin` / `cairn_propose_pin`, stores the model's own text
   * with no summarizer involved), and `CairnSessionManager` never reads it (callers pass
   * their own `summarizer`).
   */
  readonly summarizerModel?: {
    readonly providerID: string;
    readonly id: string;
    /** OpenCode's optional model variant; when set, a non-blank string. */
    readonly variant?: string;
  };
}

/**
 * OpenCode's persisted `cairn:cursor:<sessionID>` record: the core harness cursor fields
 * (message indices into OpenCode's non-control message list, boundary/cold-cache flags,
 * last model id and the Zone 4 nudge anchor) plus OpenCode's turn sequence counters.
 */
export interface OpenCodeSessionCursor extends HarnessCursorBase {
  /** Monotonic turn sequence counter so TurnIds never collide after OpenCode compaction or revert. */
  readonly nextTurnSeq?: number;
  /**
   * Minimum turn sequence (exclusive) of the current era: turns at or below it were
   * recorded from an earlier OpenCode list, so they are left out of history sync and of
   * `user_turn` Stage-1 mask projection by message index. Raised when a new era begins
   * (the hook after a compaction sees the compacted list), never on a revert, so
   * pre-compaction masks can never alias fresh post-compaction messages at reused indices.
   */
  readonly turnSeqFloor?: number;
  /**
   * Set by the `compaction` hook: OpenCode was asked to compact, and the next `context`
   * hook resolves it (a compacted list starts a new era; otherwise the flag is cleared).
   */
  readonly compactionPending?: true;
}

/**
 * The message converter version this build records turns with; `undefined` is the
 * converter in use from 0.8.3 to 0.11.0 (a cursor without `converterVersion` was written
 * by it). A change to the converter's output sets a number here. A log recorded by another
 * converter is reconciled like any other (since 1; owner, 2026-12-24): a turn it wrote
 * differently in the active task is withdrawn and recorded again, once, and closed tasks
 * are never withdrawn. 1: partly answered and `running` tool calls are kept as exchanges
 * (R4-03).
 */
export const OPENCODE_CONVERTER_VERSION: number | undefined = 1;

export const DEFAULT_OPENCODE_CURSOR: OpenCodeSessionCursor = {
  activeTaskStartIndex: 0,
  syncedMessageCount: 0,
  lastObservedMessageCount: 0,
  nextTurnSeq: 0,
};

/** A copy of `cursor` without its Zone 4 nudge anchor (other keys keep their order). */
export function withoutNudgeAnchor(
  cursor: OpenCodeSessionCursor,
): Omit<
  OpenCodeSessionCursor,
  "nudgedTaskId" | "nudgedMsgIndex" | "nudgedMessage"
> {
  const {
    nudgedTaskId: _taskId,
    nudgedMsgIndex: _msgIndex,
    nudgedMessage: _message,
    ...rest
  } = cursor;
  return rest;
}

/** `metadata` key marking cairn's own `event.system` parts (value: zone number or tag). */
export const CAIRN_SYSTEM_METADATA_KEY = "cairnZone";
/** `metadata` key marking synthetic /cairn command notices (never sent to the LLM). */
export const CAIRN_CONTROL_METADATA_KEY = "cairnControl";

export interface CairnControlMetadata {
  readonly [CAIRN_CONTROL_METADATA_KEY]?: boolean;
}

/** The nearest active ancestor session's read-only state, inherited by a child session. */
export interface InheritedParentContext {
  readonly parentSessionId: string;
  readonly snapshot: SessionInspection;
}

/**
 * `cursor` stamped with the running converter's version: the key is set to `version`, or
 * removed when it is `undefined` (today's converter), keeping the other keys' order.
 */
export function withConverterVersion(
  cursor: OpenCodeSessionCursor,
  version: number | undefined,
): OpenCodeSessionCursor {
  const { converterVersion: _stored, ...rest } = cursor;
  return version !== undefined ? { ...rest, converterVersion: version } : rest;
}
