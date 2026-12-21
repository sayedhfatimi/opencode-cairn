import type { Context } from "@opencode/plugin/promise/plugin";
import type { TextGenerator } from "./provider-bridge.js";
import type {
  ParentSessionResolver,
  TrailingAssistantFetcher,
} from "./session-manager.js";
import type { CairnPluginOptions } from "./types.js";

export function createOpenCodeTextGenerator(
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

export function createTrailingAssistantFetcher(
  ctx: Context,
): TrailingAssistantFetcher {
  return async (sessionID: string): Promise<string | null> => {
    // Hosts without `session.context` (older or test hosts) skip the trailing sync.
    // Called unbound, as before.
    const contextFn:
      | ((input: { readonly sessionID: string }) => Promise<readonly unknown[]>)
      | undefined = ctx.session.context;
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

export function createParentSessionResolver(
  ctx: Context,
): ParentSessionResolver {
  return async (sessionID: string): Promise<string | null> => {
    // Hosts without `session.get` resolve no parents. Called unbound, as before.
    const getFn:
      | ((input: {
          readonly sessionID: string;
        }) => Promise<{ readonly parentID?: unknown } | null | undefined>)
      | undefined = ctx.session.get;
    if (typeof getFn !== "function") {
      return null;
    }
    const info = await getFn({ sessionID });
    return typeof info?.parentID === "string" && info.parentID.trim().length > 0
      ? info.parentID
      : null;
  };
}
