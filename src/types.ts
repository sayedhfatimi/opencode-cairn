import type {
  ApprovalMode,
  BudgetConfig,
  ColdCacheMode,
  ControllerMode,
} from "@sayedhfatimi/cairn/core";

export interface StorageLike {
  readonly get: (key: string) => Promise<unknown>;
  // biome-ignore lint/suspicious/noExplicitAny: OpenCode StorageDomain expects Schema.Json, compatible with JSON-serializable payloads.
  readonly set: (key: string, value: any) => Promise<void>;
  readonly remove: (key: string) => Promise<void>;
}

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
  readonly inheritParentContext?: "readonly" | "off";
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
  readonly zone23Placement?: "auto" | "system" | "leading-message";
  /** Optional model ref string (e.g. { providerID: "anthropic", id: "claude-haiku-4-5" }) for Stage-2 compaction & consolidation. */
  readonly summarizerModel?: {
    readonly providerID: string;
    readonly id: string;
  };
}

export interface OpenCodeSessionCursor {
  /** Index in OpenCode's non-control message list where the current active task begins. */
  readonly activeTaskStartIndex: number;
  /** Total non-control OpenCode messages already ingested into cairn's canonical event log. */
  readonly syncedMessageCount: number;
  /** Last observed OpenCode message count (used by /cairn close to advance activeTaskStartIndex). */
  readonly lastObservedMessageCount: number;
  /** Monotonic turn sequence counter so TurnIds never collide after OpenCode compaction or revert. */
  readonly nextTurnSeq?: number;
  /**
   * Minimum turn sequence (exclusive) for `user_turn` Stage-1 masks to remain eligible
   * for message-index projection; raised whenever OpenCode compacts or shrinks history
   * so pre-compaction masks can never alias fresh post-compaction messages at reused indices.
   */
  readonly turnSeqFloor?: number;
  /**
   * Set true when /cairn close or /cairn abandon runs between LLM turns so the next
   * context hook advances activeTaskStartIndex past the closing task's final assistant reply.
   */
  readonly pendingBoundaryAdvance?: boolean;
  /** Set true by /cairn ack so the next prepareRequest passes acknowledgeColdCache: true. */
  readonly acknowledgeNextColdCache?: boolean;
  /** Last observed model ID (`provider/model`). */
  readonly lastModelId?: string;
  /** Active taskId for which a once-per-task Zone 4 pressure nudge was anchored. */
  readonly nudgedTaskId?: string;
  /** Absolute non-control OpenCode message index where the deterministic Zone 4 pressure nudge is anchored. */
  readonly nudgedMsgIndex?: number;
  /** Exact deterministic Zone 4 pressure nudge text re-applied at `nudgedMsgIndex` for KV-cache stability. */
  readonly nudgedMessage?: string;
}

export const INITIAL_CURSOR: OpenCodeSessionCursor = {
  activeTaskStartIndex: 0,
  syncedMessageCount: 0,
  lastObservedMessageCount: 0,
  nextTurnSeq: 0,
};

export interface CairnControlMetadata {
  readonly cairnControl?: boolean;
}
