import { Plugin } from "@opencode/plugin";
import {
  type Clock,
  resolveZone4NudgeThreshold,
} from "@sayedhfatimi/cairn/core";
import { executeCairnCommand } from "./commands.js";
import { parsePluginOptions } from "./config.js";
import {
  createOpenCodeTextGenerator,
  createParentSessionResolver,
  createTrailingAssistantFetcher,
} from "./host-adapters.js";
import {
  estimateOpenCodeMessagesTokens,
  isCairnControlMessage,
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
import { renderCairnSystemPartsFromSnapshot } from "./zone-render.js";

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
