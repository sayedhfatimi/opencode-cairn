import type { Context } from "@opencode/plugin/promise/plugin";
import type { SessionRequestMessage } from "@opencode/plugin/promise/session";
import { isValidContextWindow, isValidSummarizerModel } from "./config.js";
import type { TextGenerator } from "./provider-bridge.js";
import type {
  HostTranscriptFetcher,
  ModelContextWindowResolver,
  ParentSessionResolver,
  TrailingAssistantFetcher,
} from "./session-manager.js";
import {
  CAIRN_CONTROL_METADATA_KEY,
  type CairnPluginOptions,
} from "./types.js";

export function createOpenCodeTextGenerator(
  ctx: Context,
  options: CairnPluginOptions,
): TextGenerator | undefined {
  // Options normally arrive parsed; checked again so a malformed ref never reaches OpenCode.
  if (!isValidSummarizerModel(options.summarizerModel)) {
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

/** A model catalog entry, as far as the context window lookup reads it. */
interface CatalogModel {
  readonly providerID?: unknown;
  readonly id?: unknown;
  readonly limit?: {
    readonly context?: unknown;
    readonly input?: unknown;
  } | null;
}

/**
 * Resolves a cairn model id (`<providerID>/<id>`, see `openCodeModelId`) to the model's
 * `limit.input` (else `limit.context`) from OpenCode's model catalog (`ctx.model.list()`),
 * or null when the host has no catalog, the model is not listed, or neither limit is a
 * number `> 0`.
 * Catalog failures propagate so the caller can fall back without caching them.
 */
export function createModelContextWindowResolver(
  ctx: Context,
): ModelContextWindowResolver {
  return async (modelId: string): Promise<number | null> => {
    // Hosts without a model catalog (older or test hosts) resolve no windows.
    const listFn: (() => Promise<unknown>) | undefined = (
      ctx as { readonly model?: { readonly list?: () => Promise<unknown> } }
    ).model?.list;
    if (typeof listFn !== "function") {
      return null;
    }
    const listed = await listFn.call(ctx.model);
    const models: readonly unknown[] = Array.isArray(listed)
      ? listed
      : Array.isArray((listed as { readonly data?: unknown } | null)?.data)
        ? (listed as { readonly data: readonly unknown[] }).data
        : [];
    for (const entry of models) {
      const model = entry as CatalogModel | null;
      if (
        typeof model?.providerID === "string" &&
        typeof model.id === "string" &&
        `${model.providerID}/${model.id}` === modelId
      ) {
        // Some models accept less input than their context (e.g. 400K context, 272K
        // input); cairn subtracts only outputReserve, so the input limit is the window.
        const input = model.limit?.input;
        if (isValidContextWindow(input)) {
          return input;
        }
        const context = model.limit?.context;
        return isValidContextWindow(context) ? context : null;
      }
    }
    return null;
  };
}

interface StoredToolContent {
  readonly type?: unknown;
  readonly text?: unknown;
}

interface StoredPart {
  readonly type?: unknown;
  readonly text?: unknown;
  readonly id?: unknown;
  readonly name?: unknown;
  readonly state?: {
    readonly status?: unknown;
    readonly input?: unknown;
    readonly content?: readonly {
      readonly type?: unknown;
      readonly text?: unknown;
    }[];
    readonly error?: { readonly message?: unknown };
  };
}

interface StoredMessage {
  readonly type?: unknown;
  readonly text?: unknown;
  readonly content?: readonly StoredPart[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

const textOf = (value: unknown): string =>
  typeof value === "string" ? value : "";

/** The text parts of a stored message's `text` field or `content` text parts. */
function storedTexts(msg: StoredMessage): string[] {
  const texts: string[] = [];
  if (textOf(msg.text).trim().length > 0) texts.push(textOf(msg.text));
  if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (part?.type === "text" && textOf(part.text).trim().length > 0) {
        texts.push(textOf(part.text));
      }
    }
  }
  return texts;
}

/**
 * Converts OpenCode's stored transcript (`ctx.session.context()`) into request-shaped
 * messages for archiving: user and non-control synthetic messages become `user` text,
 * assistant messages keep their text and finished tool calls (each followed by a `tool`
 * message with its result); reasoning, running tools, /cairn notices and other entries are
 * left out. Archive content only: indices need not line up with the context hook's list.
 */
export function storedTranscriptToRequestMessages(
  stored: readonly unknown[],
): SessionRequestMessage[] {
  const out: SessionRequestMessage[] = [];
  for (const entry of stored) {
    const msg = entry as StoredMessage | null;
    if (msg === null || typeof msg !== "object") continue;
    if (msg.type === "user" || msg.type === "synthetic") {
      if (msg.metadata?.[CAIRN_CONTROL_METADATA_KEY] === true) continue;
      const texts = storedTexts(msg);
      if (texts.length > 0) {
        out.push({
          role: "user",
          content: texts.map((text) => ({ type: "text", text })),
        } as unknown as SessionRequestMessage);
      }
      continue;
    }
    if (msg.type !== "assistant" || !Array.isArray(msg.content)) continue;
    const parts: unknown[] = [];
    const results: unknown[] = [];
    for (const part of msg.content) {
      if (part?.type === "text" && textOf(part.text).trim().length > 0) {
        parts.push({ type: "text", text: textOf(part.text) });
      } else if (
        part?.type === "tool" &&
        typeof part.id === "string" &&
        typeof part.name === "string" &&
        (part.state?.status === "completed" || part.state?.status === "error")
      ) {
        parts.push({
          type: "tool-call",
          id: part.id,
          name: part.name,
          input: part.state.input ?? {},
        });
        const contents: readonly StoredToolContent[] = Array.isArray(
          part.state.content,
        )
          ? part.state.content
          : [];
        const output = contents
          .map((c) => (c?.type === "text" ? textOf(c.text) : ""))
          .filter((text) => text.length > 0)
          .join("\n");
        results.push({
          type: "tool-result",
          id: part.id,
          name: part.name,
          result:
            part.state.status === "error"
              ? {
                  type: "error",
                  value: textOf(part.state.error?.message) || output,
                }
              : { type: "text", value: output },
        });
      }
    }
    if (parts.length > 0) {
      out.push({
        role: "assistant",
        content: parts,
      } as unknown as SessionRequestMessage);
    }
    if (results.length > 0) {
      out.push({
        role: "tool",
        content: results,
      } as unknown as SessionRequestMessage);
    }
  }
  return out;
}

/**
 * Fetches the session's stored transcript as request-shaped messages (see
 * `storedTranscriptToRequestMessages`), or null on hosts without `session.context`.
 */
export function createHostTranscriptFetcher(
  ctx: Context,
): HostTranscriptFetcher {
  return async (sessionID: string) => {
    // Hosts without `session.context` (older or test hosts) have no transcript. Called unbound, as before.
    const contextFn:
      | ((input: { readonly sessionID: string }) => Promise<readonly unknown[]>)
      | undefined = ctx.session.context;
    if (typeof contextFn !== "function") {
      return null;
    }
    const stored = await contextFn({ sessionID });
    return Array.isArray(stored)
      ? storedTranscriptToRequestMessages(stored)
      : null;
  };
}
