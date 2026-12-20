import { Plugin } from "@opencode/plugin";
import type { Context } from "@opencode/plugin/promise/plugin";
import type { Clock } from "@sayedhfatimi/cairn/core";
import { executeCairnCommand } from "./commands.js";
import {
  CAIRN_CONTROL_METADATA_KEY,
  CAIRN_SYSTEM_METADATA_KEY,
  projectOpenCodeContext,
  renderCairnSystemParts,
} from "./projector.js";
import { OpenCodeSummarizer, type TextGenerator } from "./provider-bridge.js";
import { CairnSessionManager } from "./session-manager.js";
import { OpenCodeStorageSessionStore } from "./storage-store.js";
import { registerCairnTools } from "./tools.js";
import type { CairnPluginOptions } from "./types.js";

function parsePluginOptions(raw: unknown): CairnPluginOptions {
  if (raw === null || raw === undefined || typeof raw !== "object") {
    return {};
  }
  return raw as CairnPluginOptions;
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
    const res = await ctx.experimental.generate.text({
      model: model as unknown as Parameters<
        typeof ctx.experimental.generate.text
      >[0]["model"],
      prompt,
      ...(system !== undefined ? { system } : {}),
    });
    return typeof res === "string"
      ? res
      : ((res as { readonly text?: string }).text ?? "");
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
      });

      const disposables: Array<{ dispose(): Promise<void> }> = [];

      disposables.push(
        await ctx.command.transform((editor) => {
          editor.add({
            name: "cairn",
            description:
              "Manage cairn 4-zone context pruning (/cairn help|inspect|plan|pin|unpin|lesson|close|abandon|restore|approve|reject|mask|mode|cold-cache|ack|reset)",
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
          const modelId = `${event.model.providerID}/${event.model.id}`;
          const session = await manager.getOrOpen(event.sessionID, modelId);
          const cursor = await manager.loadCursor(event.sessionID);
          const result = await projectOpenCodeContext({
            session,
            event,
            cursor,
            options: pluginOptions,
            nowMs: overrides?.clock?.now(),
          });
          await manager.saveCursor(event.sessionID, result.cursor);
        }),
      );

      disposables.push(
        await ctx.session.hook("compaction", async (event) => {
          const modelId = `${event.model.providerID}/${event.model.id}`;
          const session = await manager.getOrOpen(event.sessionID, modelId);
          const snap = session.inspect();
          if (
            snap.livingPlan === null &&
            snap.consolidatedPins.length === 0 &&
            snap.inPlacePins.length === 0 &&
            snap.activeLessons.length === 0 &&
            snap.activeStubs.length === 0
          ) {
            return;
          }
          const baseSystem = event.system.filter(
            (part) => part.metadata?.[CAIRN_SYSTEM_METADATA_KEY] === undefined,
          );
          const prepared = await session.prepareRequest(
            {
              systemPrompt:
                baseSystem.map((p) => p.text).join("\n\n") || "OpenCode",
            },
            [],
            { autoCompact: false },
          );
          if (prepared.status === "ready") {
            const parts = renderCairnSystemParts(prepared.projection);
            event.system = [
              ...baseSystem,
              ...parts,
              {
                type: "text",
                text: "Preserve all cairn Living Plan, Active Pins, Lessons, and Task Stub ArchiveRefs verbatim in the compaction summary.",
                metadata: { [CAIRN_SYSTEM_METADATA_KEY]: "compaction-guard" },
              },
            ];
          }
        }),
      );

      return async () => {
        for (const reg of disposables.reverse()) {
          await reg.dispose();
        }
      };
    },
  });
}
