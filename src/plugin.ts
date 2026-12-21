import { Plugin } from "@opencode/plugin";
import type { Context } from "@opencode/plugin/promise/plugin";
import {
  type Clock,
  CONTROLLER_MODES,
  isOneOf,
  resolveZone4NudgeThreshold,
} from "@sayedhfatimi/cairn/core";
import { executeCairnCommand } from "./commands.js";
import {
  estimateOpenCodeMessagesTokens,
  isCairnControlMessage,
} from "./opencode-messages.js";
import { isNudgeableOpenCodeTail } from "./pressure-nudge.js";
import {
  projectInheritedParentContext,
  projectOpenCodeContext,
} from "./projector.js";
import { OpenCodeSummarizer, type TextGenerator } from "./provider-bridge.js";
import {
  CairnSessionManager,
  type ParentSessionResolver,
  type TrailingAssistantFetcher,
} from "./session-manager.js";
import { OpenCodeStorageSessionStore } from "./storage-store.js";
import {
  filterEventToolsForControllerMode,
  registerCairnTools,
} from "./tools.js";
import {
  CAIRN_CONTROL_METADATA_KEY,
  CAIRN_SYSTEM_METADATA_KEY,
  type CairnPluginOptions,
  INHERIT_PARENT_CONTEXT_MODES,
} from "./types.js";
import { renderCairnSystemPartsFromSnapshot } from "./zone-render.js";

function parsePluginOptions(raw: unknown): CairnPluginOptions {
  if (raw === null || raw === undefined || typeof raw !== "object") {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  const sanitized: Record<string, unknown> = { ...obj };
  if (
    obj.controllerMode !== undefined &&
    !isOneOf(CONTROLLER_MODES, obj.controllerMode)
  ) {
    delete sanitized.controllerMode;
  }
  if (
    obj.inheritParentContext !== undefined &&
    !isOneOf(INHERIT_PARENT_CONTEXT_MODES, obj.inheritParentContext)
  ) {
    delete sanitized.inheritParentContext;
  }
  return sanitized as CairnPluginOptions;
}

function createOpenCodeTextGenerator(
  ctx: Context,
  options: CairnPluginOptions,
): TextGenerator | undefined {
  if (options.summarizerModel === undefined) {
    return undefined;
  }
  const model = options.summarizerModel;
  return async ({ prompt, system }) => {
    // ExperimentalGenerateTextInput accepts `{ model, prompt }`; prepend system directives
    // cleanly into `prompt` so summarizer instructions are never dropped.
    const combinedPrompt =
      system !== undefined && system.trim().length > 0
        ? `${system.trim()}\n\n${prompt}`
        : prompt;
    const res = await ctx.experimental.generate.text({
      model: model as unknown as Parameters<
        typeof ctx.experimental.generate.text
      >[0]["model"],
      prompt: combinedPrompt,
    });
    return typeof res === "string"
      ? res
      : ((res as { readonly text?: string }).text ?? "");
  };
}

function createTrailingAssistantFetcher(
  ctx: Context,
): TrailingAssistantFetcher {
  return async (sessionID: string): Promise<string | null> => {
    const contextFn = (
      ctx.session as {
        readonly context?: (input: {
          readonly sessionID: string;
        }) => Promise<readonly unknown[]>;
      }
    ).context;
    if (typeof contextFn !== "function") {
      return null;
    }
    const messages = await contextFn({ sessionID });
    for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
      const msg = messages[idx] as {
        readonly type?: unknown;
        readonly content?: readonly {
          readonly type?: unknown;
          readonly text?: unknown;
        }[];
      };
      if (msg?.type === "user") {
        // Reached the latest user prompt without finding a newer assistant reply
        return null;
      }
      if (msg?.type === "assistant" && Array.isArray(msg.content)) {
        const textParts = msg.content
          .filter(
            (p) =>
              p?.type === "text" &&
              typeof p.text === "string" &&
              p.text.trim().length > 0,
          )
          .map((p) => p.text as string);
        if (textParts.length > 0) {
          return textParts.join("\n");
        }
      }
    }
    return null;
  };
}

function createParentSessionResolver(ctx: Context): ParentSessionResolver {
  return async (sessionID: string): Promise<string | null> => {
    const getFn = (
      ctx.session as {
        readonly get?: (input: {
          readonly sessionID: string;
        }) => Promise<{ readonly parentID?: unknown } | null | undefined>;
      }
    ).get;
    if (typeof getFn !== "function") {
      return null;
    }
    const info = await getFn({ sessionID });
    return typeof info?.parentID === "string" && info.parentID.trim().length > 0
      ? info.parentID
      : null;
  };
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
      const pluginOptions: CairnPluginOptions = {
        ...parsePluginOptions(ctx.options),
        ...overrides?.optionsOverride,
      };
      const store = new OpenCodeStorageSessionStore(ctx.storage);
      const summarizer = new OpenCodeSummarizer(
        createOpenCodeTextGenerator(ctx, pluginOptions),
      );
      const manager = new CairnSessionManager({
        store,
        summarizer,
        pluginOptions,
        clock: overrides?.clock,
        fetchTrailingAssistantText: createTrailingAssistantFetcher(ctx),
        resolveParentSessionId: createParentSessionResolver(ctx),
      });

      const disposables: Array<{ dispose(): Promise<void> }> = [];

      disposables.push(
        await ctx.command.transform((editor) => {
          editor.add({
            name: "cairn",
            description:
              "Manage cairn 4-zone context pruning (/cairn help|inspect|plan|pin|unpin|lesson|close|abandon|restore|approve|reject|mask|mode|controller|cold-cache|ack|reset)",
            execute: async (invocation) => {
              let output: string;
              try {
                output = await executeCairnCommand(
                  manager,
                  invocation.sessionID,
                  invocation.prompt.text,
                );
              } catch (err) {
                output = `[cairn error] ${err instanceof Error ? err.message : String(err)}`;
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
        await ctx.session.hook("context", async (event) => {
          try {
            // Read-only ancestor lookup runs BEFORE acquiring event.sessionID's lock so
            // even cyclic parentID metadata can never AB-BA deadlock across session locks.
            const inherited = await manager.getInheritedParentSnapshot(
              event.sessionID,
            );
            await manager.runExclusive(event.sessionID, async () => {
              const effectiveMode = await manager.getEffectiveControllerMode(
                event.sessionID,
              );
              // Always strip disallowed controller-tier tools so "human" mode adds
              // zero Zone 1 tool-schema tokens.
              filterEventToolsForControllerMode(event.tools, effectiveMode);

              const visibleMessages = event.messages.filter(
                (m) => !isCairnControlMessage(m),
              );
              const isActive = await manager.hasActiveState(event.sessionID);
              if (isActive || effectiveMode !== "human") {
                manager.recordObservedMessages(
                  event.sessionID,
                  visibleMessages,
                );
              }

              // Fast-path zero-harm skip on unused sessions (no storage writes until cairn is activated,
              // OR a reversible/autonomous session crosses its Zone 4 pressure nudge threshold),
              // while still inheriting read-only parent Zones 2–3 when spawned as a child subagent.
              if (!isActive) {
                const nudgeThreshold =
                  effectiveMode !== "human"
                    ? resolveZone4NudgeThreshold(manager.getEffectiveBudget())
                    : 0;
                const shouldWakeForNudge =
                  nudgeThreshold > 0 &&
                  isNudgeableOpenCodeTail(visibleMessages, 0) &&
                  estimateOpenCodeMessagesTokens(visibleMessages) >=
                    nudgeThreshold;
                if (!shouldWakeForNudge) {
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
                  return;
                }
              }
              const modelId = `${event.model.providerID}/${event.model.id}`;
              const session = await manager.getOrOpen(event.sessionID, modelId);
              const cursor = await manager.loadCursor(event.sessionID);
              const result = await projectOpenCodeContext({
                session,
                event,
                cursor,
                options: pluginOptions,
                inheritedParent: inherited,
                nowMs: overrides?.clock?.now(),
              });
              await manager.saveCursor(event.sessionID, result.cursor);
            });
          } catch (err) {
            // Fail open: never crash OpenCode's Effect fiber on a plugin error.
            console.warn(
              `[opencode-cairn] context hook failed open for session "${event.sessionID}": ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }),
      );

      disposables.push(
        await ctx.session.hook("compaction", async (event) => {
          try {
            await manager.runExclusive(event.sessionID, async () => {
              if (!(await manager.hasActiveState(event.sessionID))) {
                return;
              }
              const { snapshot } = await manager.inspect(event.sessionID);
              if (
                snapshot === null ||
                (snapshot.livingPlan === null &&
                  snapshot.consolidatedPins.length === 0 &&
                  snapshot.inPlacePins.length === 0 &&
                  snapshot.activeLessons.length === 0 &&
                  snapshot.activeStubs.length === 0)
              ) {
                await manager.resetCursorAfterCompaction(event.sessionID);
                return;
              }
              const baseSystem = event.system.filter(
                (part) =>
                  part.metadata?.[CAIRN_SYSTEM_METADATA_KEY] === undefined,
              );
              // Render directly from read-only snapshot (never call prepareRequest during compaction)
              const parts = renderCairnSystemPartsFromSnapshot(snapshot, {
                includeInPlacePins: true,
              });
              event.system = [
                ...baseSystem,
                ...parts,
                {
                  type: "text",
                  text: "Preserve all cairn Living Plan, Active Pins, Lessons, and Task Stub ArchiveRefs verbatim in the compaction summary.",
                  metadata: { [CAIRN_SYSTEM_METADATA_KEY]: "compaction-guard" },
                },
              ];
              await manager.resetCursorAfterCompaction(event.sessionID);
            });
          } catch (err) {
            console.warn(
              `[opencode-cairn] compaction hook failed open for session "${event.sessionID}": ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }),
      );

      return async () => {
        manager.dispose();
        for (const reg of disposables.reverse()) {
          await reg.dispose();
        }
      };
    },
  });
}
