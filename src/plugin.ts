import { Plugin } from "@opencode/plugin";
import type {
  SessionCompaction,
  SessionContext,
} from "@opencode/plugin/promise/session";
import {
  type Clock,
  resolveZone4NudgeThreshold,
} from "@sayedhfatimi/cairn/core";
import { CAIRN_COMMAND_DESCRIPTION, executeCairnCommand } from "./commands.js";
import { resolvePluginOptions } from "./config.js";
import { errorMessage } from "./errors.js";
import {
  createHostTranscriptFetcher,
  createModelContextWindowResolver,
  createOpenCodeTextGenerator,
  createParentSessionResolver,
  createTrailingAssistantFetcher,
} from "./host-adapters.js";
import {
  estimateOpenCodeMessagesTokens,
  openCodeModelId,
  withoutCairnControlMessages,
} from "./opencode-messages.js";
import { isNudgeableOpenCodeTail } from "./pressure-nudge.js";
import {
  projectInheritedParentContext,
  projectOpenCodeContext,
} from "./projector.js";
import { OpenCodeSummarizer } from "./provider-bridge.js";
import { CairnSessionManager } from "./session-manager.js";
import { OpenCodeStorageSessionStore } from "./storage-store.js";
import {
  filterEventToolsForControllerMode,
  registerCairnTools,
} from "./tools.js";
import {
  CAIRN_CONTROL_METADATA_KEY,
  CAIRN_SYSTEM_METADATA_KEY,
  type CairnPluginOptions,
} from "./types.js";
import {
  hasZone23Content,
  renderCairnSystemPartsFromSnapshot,
  withoutCairnSystemParts,
} from "./zone-render.js";

interface ContextHookDeps {
  readonly manager: CairnSessionManager;
  readonly pluginOptions: CairnPluginOptions;
  /** Read on every hook call (as `overrides?.clock?.now()`); projection uses `Date.now()` without a clock. */
  readonly overrides: CreateCairnPluginOptions | undefined;
}

/** System part asking OpenCode's compaction summary to keep cairn's Zones 2–3 verbatim. */
const COMPACTION_GUARD_TEXT =
  "Preserve all cairn Living Plan, Active Pins, Lessons, and Task Stub ArchiveRefs verbatim in the compaction summary.";

/**
 * The `context` hook: filters controller tools for the session's mode, records the
 * transcript, and projects Zones 2–4 (or only inherited parent Zones 2–3 while the
 * session is idle). Fails open: errors are logged, never thrown into OpenCode.
 */
async function handleContextEvent(
  { manager, pluginOptions, overrides }: ContextHookDeps,
  event: SessionContext,
): Promise<void> {
  try {
    // Read-only ancestor lookup runs BEFORE acquiring event.sessionID's lock so
    // even cyclic parentID metadata can never AB-BA deadlock across session locks.
    // The child's per-task snapshot of its parent's Zones 2–3 (never the live parent state).
    const inherited = await manager.getChildInheritedContext(event.sessionID);
    await manager.runExclusive(event.sessionID, async () => {
      const effectiveMode = await manager.getEffectiveControllerMode(
        event.sessionID,
      );
      // Always strip disallowed controller-tier tools so "human" mode adds
      // zero Zone 1 tool-schema tokens.
      filterEventToolsForControllerMode(event.tools, effectiveMode);

      const visibleMessages = withoutCairnControlMessages(event.messages);
      const isActive = await manager.hasActiveState(event.sessionID);
      // In memory only, in every controller mode: a close (model or human `/cairn close`)
      // archives what the model was last shown, even when cairn was not active yet.
      manager.recordObservedMessages(event.sessionID, visibleMessages);

      // Fast-path zero-harm skip on unused sessions (no storage writes until cairn is activated,
      // Zone 4 reaches compactionThreshold with autoMask on, OR a reversible/autonomous session
      // crosses its Zone 4 pressure nudge threshold), while still inheriting read-only parent
      // Zones 2–3 when spawned as a child subagent.
      if (!isActive) {
        const budget = manager.getEffectiveBudget();
        const approxTokens = estimateOpenCodeMessagesTokens(visibleMessages);
        const shouldWakeForAutoMask =
          (pluginOptions.autoMask ?? true) &&
          approxTokens >= budget.compactionThreshold;
        const nudgeThreshold =
          effectiveMode !== "human" ? resolveZone4NudgeThreshold(budget) : 0;
        const shouldWakeForNudge =
          nudgeThreshold > 0 &&
          isNudgeableOpenCodeTail(visibleMessages, 0) &&
          approxTokens >= nudgeThreshold;
        if (!shouldWakeForAutoMask && !shouldWakeForNudge) {
          if (inherited !== null) {
            projectInheritedParentContext({
              parentSnapshot: inherited.snapshot,
              parentSessionId: inherited.parentSessionId,
              event,
              visibleMessages,
              options: pluginOptions,
            });
          } else {
            event.messages = visibleMessages;
          }
          manager.runs.observed(event.sessionID, visibleMessages, 0);
          return;
        }
      }
      const modelId = openCodeModelId(event.model);
      const session = await manager.getOrOpen(event.sessionID, modelId);
      const cursor = await manager.loadCursor(event.sessionID);
      const nowMs = overrides?.clock?.now();
      const result = await projectOpenCodeContext({
        session,
        event,
        cursor,
        options: pluginOptions,
        inheritedParent: inherited,
        ...(nowMs !== undefined ? { nowMs } : {}),
      });
      await manager.saveCursor(event.sessionID, result.cursor);
      manager.runs.observed(
        event.sessionID,
        visibleMessages,
        result.cursor.turnSeqFloor ?? 0,
      );
    });
  } catch (err) {
    // Fail open: never crash OpenCode's Effect fiber on a plugin error. The `/cairn`
    // control notices are still never sent to the model (RX-02), best effort.
    try {
      event.messages = withoutCairnControlMessages(event.messages);
    } catch {
      // Leave the list as OpenCode sent it.
    }
    console.warn(
      `[opencode-cairn] context hook failed open for session "${event.sessionID}": ${errorMessage(
        err,
      )}`,
    );
  }
}

/**
 * The `compaction` hook: records what is about to be compacted and marks the compaction
 * pending (the next `context` hook resolves it), then adds the session's Zones 2–3 (with
 * in-place pins) and a guard to the compaction prompt. Fails open like the context hook.
 */
async function handleCompactionEvent(
  manager: CairnSessionManager,
  event: SessionCompaction,
): Promise<void> {
  try {
    await manager.runExclusive(event.sessionID, async () => {
      if (!(await manager.hasActiveState(event.sessionID))) {
        return;
      }
      // Archive what is about to be compacted away (e.g. a final reply no hook synced) and
      // mark the compaction pending. A failure there (e.g. a cursor write) still leaves the
      // compaction prompt its Zones 2–3 and guard.
      try {
        await manager.prepareCompaction(event.sessionID, event.messages);
      } catch (err) {
        console.warn(
          `[opencode-cairn] compaction hook could not sync session "${event.sessionID}": ${errorMessage(
            err,
          )}`,
        );
      }
      const { snapshot } = await manager.inspect(event.sessionID);
      if (snapshot === null || !hasZone23Content(snapshot)) {
        return;
      }
      const baseSystem = withoutCairnSystemParts(event.system);
      // Render directly from read-only snapshot (never call prepareRequest during compaction)
      const parts = renderCairnSystemPartsFromSnapshot(snapshot, {
        includeInPlacePins: true,
      });
      event.system = [
        ...baseSystem,
        ...parts,
        {
          type: "text",
          text: COMPACTION_GUARD_TEXT,
          metadata: { [CAIRN_SYSTEM_METADATA_KEY]: "compaction-guard" },
        },
      ];
    });
  } catch (err) {
    console.warn(
      `[opencode-cairn] compaction hook failed open for session "${event.sessionID}": ${errorMessage(
        err,
      )}`,
    );
  }
}

/** Host events that tell whether a session's run is in flight (R4-01). */
const RUN_EVENT_TYPES = [
  "session.status",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
] as const;

/**
 * Follows the host's run events into `manager.runs` until `signal` aborts. The stream has
 * no initial snapshot, so a run already in flight is seen at its next step or status
 * change. Ends quietly when the host has no event stream or the stream fails.
 */
async function followRunEvents(
  ctx: { readonly event?: Plugin.Context["event"] },
  manager: CairnSessionManager,
  signal: AbortSignal,
): Promise<void> {
  if (typeof ctx.event?.subscribe !== "function") {
    return;
  }
  try {
    for await (const event of ctx.event.subscribe({
      types: RUN_EVENT_TYPES,
      signal,
    })) {
      if (signal.aborted) return;
      const createdAt = (event as { readonly created?: unknown }).created;
      const at = typeof createdAt === "number" ? createdAt : undefined;
      const data = (event as { readonly data?: unknown }).data as
        | {
            readonly sessionID?: unknown;
            readonly status?: { readonly type?: unknown };
          }
        | undefined;
      const sessionID = data?.sessionID;
      if (typeof sessionID !== "string") continue;
      if (event.type === "session.status") {
        if (data?.status?.type === "idle") {
          manager.runs.ended(sessionID, at);
        } else {
          manager.runs.busy(sessionID, at);
        }
      } else if (event.type === "session.execution.started") {
        manager.runs.busy(sessionID, at);
      } else {
        manager.runs.ended(sessionID, at);
      }
    }
  } catch (err) {
    if (!signal.aborted) {
      console.warn(
        `[opencode-cairn] run event stream ended; a /cairn close during a run is then treated as idle: ${errorMessage(
          err,
        )}`,
      );
    }
  }
}

/** Registers a session hook, or nothing when the host does not offer it. */
async function tryHook(
  register: () => Promise<{ dispose(): Promise<void> }>,
): Promise<{ dispose(): Promise<void> } | null> {
  try {
    return await register();
  } catch {
    return null;
  }
}

export interface CreateCairnPluginOptions {
  readonly clock?: Clock;
  readonly optionsOverride?: CairnPluginOptions;
}

export function createCairnPlugin(
  overrides?: CreateCairnPluginOptions,
): Plugin.Plugin {
  return Plugin.define({
    id: "cairn",
    async setup(ctx) {
      const pluginOptions = resolvePluginOptions(
        ctx.options,
        overrides?.optionsOverride,
      );
      const store = new OpenCodeStorageSessionStore(ctx.storage);
      const summarizer = new OpenCodeSummarizer(
        createOpenCodeTextGenerator(ctx, pluginOptions),
      );
      const manager = new CairnSessionManager({
        store,
        summarizer,
        pluginOptions,
        ...(overrides?.clock !== undefined ? { clock: overrides.clock } : {}),
        fetchTrailingAssistantText: createTrailingAssistantFetcher(ctx),
        resolveParentSessionId: createParentSessionResolver(ctx),
        resolveModelContextWindow: createModelContextWindowResolver(ctx),
        fetchHostTranscript: createHostTranscriptFetcher(ctx),
      });

      const hookDeps: ContextHookDeps = {
        manager,
        pluginOptions,
        overrides,
      };
      const disposables: Array<{ dispose(): Promise<void> }> = [];

      disposables.push(
        await ctx.command.transform((editor) => {
          editor.add({
            name: "cairn",
            description: CAIRN_COMMAND_DESCRIPTION,
            execute: async (invocation) => {
              let output: string;
              try {
                output = await executeCairnCommand(
                  manager,
                  invocation.sessionID,
                  invocation.prompt.text,
                );
              } catch (err) {
                output = `[cairn error] ${errorMessage(err)}`;
              }
              await ctx.session.synthetic({
                sessionID: invocation.sessionID,
                text: output,
                description: output,
                metadata: { [CAIRN_CONTROL_METADATA_KEY]: true },
                resume: false,
              });
            },
          });
        }),
      );

      disposables.push(
        await ctx.tool.transform((editor) => {
          registerCairnTools(editor, manager);
        }),
      );

      disposables.push(
        await ctx.session.hook("context", (event) =>
          handleContextEvent(hookDeps, event),
        ),
      );

      disposables.push(
        await ctx.session.hook("compaction", (event) =>
          handleCompactionEvent(manager, event),
        ),
      );

      // Run state for a human close during a run (R4-01): each model step marks a run in
      // flight (the first notes its prompt at the next context hook); the idle hook and the
      // event stream end it (the idle hook does not run after an interruption or failure).
      for (const registration of [
        await tryHook(() =>
          ctx.session.hook("experimental.step", (event) => {
            manager.runs.step(event.sessionID, event.first);
          }),
        ),
        await tryHook(() =>
          ctx.session.hook("experimental.idle", (event) => {
            manager.runs.ended(event.sessionID);
          }),
        ),
      ]) {
        if (registration !== null) disposables.push(registration);
      }
      const runEvents = new AbortController();
      void followRunEvents(ctx, manager, runEvents.signal);

      return async () => {
        runEvents.abort();
        manager.dispose();
        for (const reg of disposables.reverse()) {
          await reg.dispose();
        }
      };
    },
  });
}
