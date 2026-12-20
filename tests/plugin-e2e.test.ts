import { describe, expect, test } from "bun:test";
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
import { ManualClock } from "@sayedhfatimi/cairn/adapters/memory";
import { createCairnPlugin } from "../src/plugin.js";
import { CAIRN_CONTROL_METADATA_KEY } from "../src/projector.js";

function createFakeOpenCodeHost() {
  const storage = new Map<string, unknown>();
  const commands = new Map<string, CommandDefinition>();
  const tools = new Map<string, ToolInfo>();
  const synthetics: Array<{
    sessionID: string;
    text: string;
    metadata?: Record<string, unknown>;
  }> = [];
  let contextHook:
    | ((event: SessionContext) => Promise<void> | void)
    | undefined;
  let compactionHook:
    | ((event: SessionCompaction) => Promise<void> | void)
    | undefined;

  const ctx = {
    options: {},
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
      synthetic: async (input: {
        sessionID: string;
        text: string;
        description?: string;
        metadata?: Record<string, unknown>;
        resume?: boolean;
      }) => {
        synthetics.push(input);
      },
      hook: async (
        name: string,
        fn: (event: never) => Promise<void> | void,
      ) => {
        if (name === "context") contextHook = fn as typeof contextHook;
        if (name === "compaction") compactionHook = fn as typeof compactionHook;
        return {
          dispose: async () => {
            if (name === "context") contextHook = undefined;
            if (name === "compaction") compactionHook = undefined;
          },
        };
      },
    },
  } as unknown as Context;

  return {
    ctx,
    commands,
    tools,
    synthetics,
    runContext: async (event: SessionContext) => {
      if (!contextHook) throw new Error("context hook not registered");
      await contextHook(event);
    },
    runCompaction: async (event: SessionCompaction) => {
      if (!compactionHook) throw new Error("compaction hook not registered");
      await compactionHook(event);
    },
  };
}

describe("opencode-cairn end-to-end plugin host", () => {
  test("drives /cairn commands, epistemic proposal tools, context projection, compaction guard, and dispose", async () => {
    const clock = new ManualClock(5_000);
    const host = createFakeOpenCodeHost();
    const plugin = createCairnPlugin({ clock });
    const cleanup = await plugin.setup(host.ctx);

    expect(host.commands.has("cairn")).toBe(true);
    expect([...host.tools.keys()].sort()).toEqual([
      "cairn_abandon_task",
      "cairn_close_task",
      "cairn_inspect",
      "cairn_pin",
      "cairn_propose_lesson",
      "cairn_propose_pin",
      "cairn_propose_plan_update",
      "cairn_restore",
      "cairn_supersede_pin",
      "cairn_unpin",
    ]);

    const sid = "oc-e2e-1";
    const runCmd = async (text: string) => {
      const cmd = host.commands.get("cairn");
      if (!cmd) throw new Error("missing /cairn command");
      await cmd.execute({
        sessionID: sid as never,
        prompt: { text } as never,
        delivery: "steer" as never,
      });
      return host.synthetics[host.synthetics.length - 1];
    };

    // 1. Human sets Living Plan via /cairn plan
    const planNotice = await runCmd(
      "plan Build checkout service with idempotent webhooks.",
    );
    expect(planNotice?.text).toContain("Living Plan updated to rev 1");
    expect(planNotice?.metadata?.[CAIRN_CONTROL_METADATA_KEY]).toBe(true);

    // 2. Model calls cairn_propose_pin -> stays derived, NOT promoted into Zone 3!
    const proposeTool = host.tools.get("cairn_propose_pin");
    if (!proposeTool) throw new Error("missing cairn_propose_pin");
    const toolCtx = { sessionID: sid } as unknown as ToolContext;
    const propResult = await proposeTool.execute(
      { content: "All webhooks require HMAC-SHA256 verification." },
      toolCtx,
    );
    const propText = String(propResult.content ?? "");
    const match = propText.match(/Proposed Pin \(([^,]+),/);
    expect(match).not.toBeNull();
    const proposalId = match?.[1] ?? "";

    // Before approval, context hook must NOT show the unapproved pin in Zone 3
    const evBefore = {
      sessionID: sid,
      agent: "build",
      model: { providerID: "openai", id: "gpt-4o-mini" },
      system: [{ type: "text", text: "OpenCode base" }],
      messages: [
        { role: "user", content: [{ type: "text", text: "Turn 1 prompt" }] },
      ] as unknown as SessionRequestMessage[],
      options: {},
      tools: {},
    } as unknown as SessionContext;
    await host.runContext(evBefore);
    expect(JSON.stringify(evBefore.system)).not.toContain("HMAC-SHA256");
    expect(evBefore.options.promptCacheKey).toBeUndefined();

    // 3. Human approves proposal via /cairn approve <id> and closes task via /cairn close
    const approveNotice = await runCmd(`approve ${proposalId}`);
    expect(approveNotice?.text).toContain(`Approved proposal ${proposalId}`);

    const closeNotice = await runCmd(
      "close Task 1: webhook verification agreed",
    );
    expect(closeNotice?.text).toContain("Task completed");

    // 4. Next turn: Task 1 messages pruned, promoted Pin visible in Zone 3
    const evAfter = {
      sessionID: sid,
      agent: "build",
      model: { providerID: "openai", id: "gpt-4o-mini" },
      system: [{ type: "text", text: "OpenCode base" }],
      messages: [
        { role: "user", content: [{ type: "text", text: "Turn 1 prompt" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "Turn 1 reply" }],
        },
        { role: "user", content: [{ type: "text", text: "Turn 2 prompt" }] },
      ] as unknown as SessionRequestMessage[],
      options: {},
      tools: {},
    } as unknown as SessionContext;
    await host.runContext(evAfter);

    expect(evAfter.messages).toHaveLength(1);
    expect(JSON.stringify(evAfter.messages[0])).toContain("Turn 2 prompt");
    expect(JSON.stringify(evAfter.system)).toContain("HMAC-SHA256");
    expect(JSON.stringify(evAfter.system)).toContain(
      "Task 1: webhook verification agreed",
    );

    // 5. Compaction hook injects cairn survivors so OpenCode compaction preserves them
    const compEv = {
      sessionID: sid,
      agent: "build",
      model: { providerID: "openai", id: "gpt-4o-mini" },
      system: [{ type: "text", text: "Compaction prompt" }],
      messages: [],
      options: {},
      tools: {},
    } as unknown as SessionCompaction;
    await host.runCompaction(compEv);
    expect(JSON.stringify(compEv.system)).toContain("HMAC-SHA256");
    expect(JSON.stringify(compEv.system)).toContain(
      "Preserve all cairn Living Plan",
    );

    // 6. Inspect tool returns readable HUD snapshot
    const inspectTool = host.tools.get("cairn_inspect");
    if (!inspectTool) throw new Error("missing cairn_inspect");
    const inspectRes = await inspectTool.execute({}, toolCtx);
    expect(String(inspectRes.content)).toContain(
      "Pins: 1 consolidated (Zone 3)",
    );

    // 7. Cleanup disposes all hooks cleanly
    if (typeof cleanup === "function") {
      await cleanup();
    }
    expect(host.commands.size).toBe(0);
    expect(host.tools.size).toBe(0);
  });
});
