import { expect } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandDefinition } from "@opencode/plugin/promise/command";
import type { Context } from "@opencode/plugin/promise/plugin";
import type {
  SessionCompaction,
  SessionContext,
  SessionRequestMessage,
} from "@opencode/plugin/promise/session";
import type {
  ToolContext,
  Info as ToolInfo,
} from "@opencode/plugin/promise/tool";
import type { StorageLike } from "../src/types.js";

/** In-memory OpenCode `StorageLike` (values are structured-cloned like real storage). */
export function createMemoryStorage(): {
  readonly storage: StorageLike;
  readonly map: Map<string, unknown>;
} {
  const map = new Map<string, unknown>();
  return {
    map,
    storage: {
      get: async (key) => map.get(key),
      set: async (key, value) => {
        map.set(key, structuredClone(value));
      },
      remove: async (key) => {
        map.delete(key);
      },
    },
  };
}

/**
 * The events of the stream stored for `sessionId` in a raw storage map, read the way the
 * store lays them out: the head at `cairn:stream:<sid>` bounds the segments
 * `cairn:stream-seg:<sid>:<n>` (events past `lastSeq` are not committed), throwing when a
 * segment is missing. A legacy v0.10 value (one `events` array) is returned as is. `null`
 * when there is no stream.
 */
export function storedEvents<T = Record<string, unknown>>(
  map: ReadonlyMap<string, unknown>,
  sessionId: string,
): T[] | null {
  const raw = map.get(`cairn:stream:${sessionId}`) as
    | {
        readonly events?: readonly T[];
        readonly lastSeq?: number;
        readonly segmentCount?: number;
      }
    | undefined;
  if (raw === undefined || raw === null) {
    return null;
  }
  if (Array.isArray(raw.events)) {
    return [...raw.events];
  }
  const events: T[] = [];
  for (let index = 0; index < (raw.segmentCount ?? 0); index += 1) {
    const key = `cairn:stream-seg:${sessionId}:${index}`;
    const segment = map.get(key) as
      | { readonly events: readonly T[] }
      | undefined;
    if (segment === undefined) {
      throw new Error(`storedEvents: ${key} is missing`);
    }
    for (const event of segment.events) {
      if ((event as { readonly seq: number }).seq <= (raw.lastSeq ?? 0)) {
        events.push(event);
      }
    }
  }
  return events;
}

export function userMsg(
  text: string,
  metadata?: Record<string, unknown>,
): SessionRequestMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    ...(metadata ? { metadata } : {}),
  } as unknown as SessionRequestMessage;
}

export function assistantMsg(text: string): SessionRequestMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
  } as unknown as SessionRequestMessage;
}

export function assistantToolCallMsg(
  id: string,
  name: string,
  input: unknown,
): SessionRequestMessage {
  return {
    role: "assistant",
    content: [
      { type: "text", text: `Calling ${name}` },
      { type: "tool-call", id, name, input },
    ],
  } as unknown as SessionRequestMessage;
}

export function toolResultMsg(
  id: string,
  name: string,
  text: string,
): SessionRequestMessage {
  return {
    role: "tool",
    content: [
      { type: "tool-result", id, name, result: { type: "text", value: text } },
    ],
  } as unknown as SessionRequestMessage;
}

/** A `context` hook event on an Anthropic model with a single base system part. */
export function makeEvent(
  sessionID: string,
  messages: SessionRequestMessage[],
  systemText = "You are OpenCode.",
): SessionContext {
  return {
    sessionID,
    agent: "build",
    model: { providerID: "anthropic", id: "claude-sonnet-5-5" },
    system: [{ type: "text", text: systemText }],
    messages: messages.slice(),
    options: {},
    tools: {},
  } as unknown as SessionContext;
}

export interface SyntheticNotice {
  readonly sessionID: string;
  readonly text: string;
  readonly description?: string;
  readonly metadata?: Record<string, unknown>;
  readonly resume?: boolean;
}

/**
 * One fake OpenCode plugin host: captures registered commands and tools, the `context`
 * and `compaction` hooks and synthetic notices, and resolves parent sessions from
 * `params.parents` (or `params.sessionGet`).
 */
export function createFakeHost(params?: {
  readonly parents?: ReadonlyMap<string, string | undefined>;
  readonly sessionGet?: (input: {
    readonly sessionID: string;
  }) => Promise<{ readonly id: string; readonly parentID?: string }>;
  /** Leave `ctx.session.get` undefined (hosts without parent lookup). */
  readonly omitSessionGet?: boolean;
  /** Raw plugin options as OpenCode passes them (`ctx.options`, parsed by the plugin). */
  readonly options?: unknown;
  /** `ctx.session.context` (latest host transcript); absent when undefined. */
  readonly sessionContext?: (input: {
    readonly sessionID: string;
  }) => Promise<readonly unknown[]>;
  /** `ctx.model.list()` (OpenCode's model catalog); `ctx.model` is absent when undefined. */
  readonly modelList?: () => Promise<unknown>;
  /** Leave `ctx.event` undefined (hosts without an event stream). */
  readonly omitEvents?: boolean;
}) {
  const storage = new Map<string, unknown>();
  const commands = new Map<string, CommandDefinition>();
  const tools = new Map<string, ToolInfo>();
  const synthetics: SyntheticNotice[] = [];
  let contextHook:
    | ((event: SessionContext) => Promise<void> | void)
    | undefined;
  let compactionHook:
    | ((event: SessionCompaction) => Promise<void> | void)
    | undefined;
  let stepHook:
    | ((event: {
        readonly sessionID: string;
        readonly first: boolean;
        readonly messages: unknown[];
      }) => Promise<void> | void)
    | undefined;
  let idleHook:
    | ((event: {
        readonly sessionID: string;
        readonly background: unknown[];
      }) => Promise<void> | void)
    | undefined;
  const eventStream = createFakeEventStream();

  const ctx = {
    options: params?.options ?? {},
    ...(params?.omitEvents === true
      ? {}
      : { event: { subscribe: eventStream.subscribe } }),
    ...(params?.modelList !== undefined
      ? { model: { list: params.modelList } }
      : {}),
    storage: {
      get: async (k: string) => storage.get(k),
      set: async (k: string, v: unknown) => {
        storage.set(k, structuredClone(v));
      },
      remove: async (k: string) => {
        storage.delete(k);
      },
      scan: async () => ({ entries: [] }),
    },
    command: {
      transform: async (
        fn: (editor: { add(def: CommandDefinition): void }) => void,
      ) => {
        fn({
          add: (def) => {
            commands.set(def.name, def);
          },
        });
        return {
          dispose: async () => {
            commands.clear();
          },
        };
      },
    },
    tool: {
      transform: async (
        fn: (editor: { add(tool: ToolInfo): void }) => void,
      ) => {
        fn({
          add: (tool) => {
            tools.set(tool.name, tool);
          },
        });
        return {
          dispose: async () => {
            tools.clear();
          },
        };
      },
    },
    session: {
      ...(params?.sessionContext !== undefined
        ? { context: params.sessionContext }
        : {}),
      ...(params?.omitSessionGet === true
        ? {}
        : {
            get: async (input: { readonly sessionID: string }) => {
              if (params?.sessionGet !== undefined) {
                return params.sessionGet(input);
              }
              const parentID = params?.parents?.get(input.sessionID);
              return parentID !== undefined
                ? { id: input.sessionID, parentID }
                : { id: input.sessionID };
            },
          }),
      synthetic: async (input: SyntheticNotice) => {
        synthetics.push(input);
      },
      hook: async (
        name: string,
        fn: (event: never) => Promise<void> | void,
      ) => {
        if (name === "context") contextHook = fn as typeof contextHook;
        if (name === "compaction") compactionHook = fn as typeof compactionHook;
        if (name === "experimental.step") stepHook = fn as typeof stepHook;
        if (name === "experimental.idle") idleHook = fn as typeof idleHook;
        return {
          dispose: async () => {
            if (name === "context") contextHook = undefined;
            if (name === "compaction") compactionHook = undefined;
            if (name === "experimental.step") stepHook = undefined;
            if (name === "experimental.idle") idleHook = undefined;
          },
        };
      },
    },
  } as unknown as Context;

  function makeEventTools(): SessionContext["tools"] {
    const map: SessionContext["tools"] = {
      read: { description: "read", input: { type: "object" } },
    };
    for (const [name, info] of tools.entries()) {
      map[name] = { description: info.description, input: info.input as never };
    }
    return map;
  }

  function makeContextEvent(
    sessionID: string,
    messages: SessionRequestMessage[],
    providerID = "anthropic",
    modelId = "claude-sonnet-5-5",
  ): SessionContext {
    return {
      sessionID,
      model: { providerID, id: modelId },
      system: [{ type: "text", text: "OpenCode base system prompt" }],
      messages,
      tools: makeEventTools(),
      options: {},
    } as unknown as SessionContext;
  }

  const toolCtx = (sessionID: string): ToolContext =>
    ({ sessionID }) as unknown as ToolContext;

  return {
    ctx,
    storage,
    commands,
    tools,
    synthetics,
    makeContextEvent,
    toolCtx,
    runContext: async (event: SessionContext) => {
      if (!contextHook) throw new Error("context hook not registered");
      await contextHook(event);
    },
    /** Runs the `experimental.step` hook (before a model step; `first` opens a run). */
    runStep: async (sessionID: string, first: boolean) => {
      if (!stepHook) throw new Error("experimental.step hook not registered");
      await stepHook({ sessionID, first, messages: [] });
    },
    /** Runs the `experimental.idle` hook (a run finished normally). */
    runIdle: async (sessionID: string) => {
      if (!idleHook) throw new Error("experimental.idle hook not registered");
      await idleHook({ sessionID, background: [] });
    },
    /** Delivers an event to every `ctx.event.subscribe` stream whose types select it. */
    emitEvent: eventStream.emit,
    /** Runs the compaction hook on `event`, or on a fresh base-system event for a sessionID. */
    runCompaction: async (sessionIDOrEvent: string | SessionCompaction) => {
      if (!compactionHook) throw new Error("compaction hook not registered");
      const event =
        typeof sessionIDOrEvent === "string"
          ? ({
              sessionID: sessionIDOrEvent,
              system: [
                { type: "text" as const, text: "OpenCode base system prompt" },
              ],
            } as unknown as SessionCompaction)
          : sessionIDOrEvent;
      await compactionHook(event);
      return event;
    },
    runCommand: async (sessionID: string, text: string) => {
      const cmd = commands.get("cairn");
      if (!cmd) throw new Error("cairn command missing");
      await cmd.execute({
        sessionID,
        prompt: { text },
      } as never);
      return synthetics[synthetics.length - 1]?.text ?? "";
    },
    runTool: async (
      sessionID: string,
      name: string,
      input: Record<string, unknown>,
    ) => {
      const tool = tools.get(name);
      if (!tool) throw new Error(`tool ${name} missing`);
      const res = await tool.execute(input as never, toolCtx(sessionID));
      return typeof res === "string"
        ? res
        : ((res as { content?: string }).content ?? "");
    },
  };
}

/**
 * A fake `ctx.event.subscribe`: each subscription is an async iterable of the events
 * emitted after it, filtered by `types`, ending when its `signal` aborts. `emit` resolves
 * after a macrotask, so subscribers have handled the event.
 */
function createFakeEventStream() {
  type Event = {
    readonly type: string;
    readonly created?: number;
    readonly data?: unknown;
  };
  const subscribers = new Set<(event: Event) => void>();
  const subscribe = (options?: {
    readonly types?: readonly string[];
    readonly signal?: AbortSignal;
  }): AsyncIterable<Event> => ({
    [Symbol.asyncIterator]() {
      const queue: Event[] = [];
      let wake: (() => void) | undefined;
      let done = options?.signal?.aborted === true;
      const push = (event: Event) => {
        if (options?.types !== undefined && !options.types.includes(event.type))
          return;
        queue.push(event);
        wake?.();
      };
      const finish = () => {
        done = true;
        subscribers.delete(push);
        wake?.();
      };
      if (!done) subscribers.add(push);
      options?.signal?.addEventListener("abort", finish);
      return {
        async next(): Promise<IteratorResult<Event>> {
          for (;;) {
            const event = queue.shift();
            if (event !== undefined) return { value: event, done: false };
            if (done) return { value: undefined, done: true };
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
            wake = undefined;
          }
        },
        async return(): Promise<IteratorResult<Event>> {
          finish();
          return { value: undefined, done: true };
        },
      };
    },
  });
  const emit = async (event: Event): Promise<void> => {
    for (const push of subscribers) push(event);
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { subscribe, emit };
}

const UNDEFINED_MARKER = "<undefined>";

/**
 * Exact text dump for golden comparisons: JSON with 2-space indent that keeps key order
 * and marks keys whose value is `undefined` (which plain `JSON.stringify` drops), so
 * "present but undefined" and "absent" stay distinguishable.
 */
export function dump(value: unknown): string {
  return `${JSON.stringify(
    value,
    (_key, v: unknown) => (v === undefined ? UNDEFINED_MARKER : v),
    2,
  )}\n`;
}

const GOLDEN_DIR = join(import.meta.dir, "golden", "__fixtures__");

/**
 * Compares `actual` byte-for-byte with `tests/golden/__fixtures__/<name>`. The fixtures
 * were written from the v0.7.0 base; set `CAIRN_WRITE_GOLDENS=1` only to create a
 * missing fixture, never to update an existing one in a refactor.
 */
export function expectGolden(name: string, actual: string): void {
  const path = join(GOLDEN_DIR, name);
  if (process.env.CAIRN_WRITE_GOLDENS === "1" && !existsSync(path)) {
    writeFileSync(path, actual);
  }
  if (!existsSync(path)) {
    throw new Error(`Missing golden fixture ${path}`);
  }
  expect(actual).toBe(readFileSync(path, "utf8"));
}
