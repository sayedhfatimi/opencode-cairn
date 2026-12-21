import { describe, expect, test } from "bun:test";
import type { SessionContext } from "@opencode/plugin/promise/session";
import {
  ALL_CONTROLLER_CAIRN_TOOLS,
  AUTONOMOUS_ONLY_CAIRN_TOOLS,
  filterEventToolsForControllerMode,
  getAllowedControllerTools,
  REVERSIBLE_CAIRN_TOOLS,
} from "../../src/index.js";
import {
  assistantMsg,
  assistantToolCallMsg,
  dump,
  expectGolden,
  toolResultMsg,
  userMsg,
} from "../helpers.js";
import {
  buildRichSession,
  extractArchiveRef,
  runContextDump,
  setupGoldenHost,
  useDeterministicRuntime,
} from "./scenario.js";

useDeterministicRuntime();

describe("golden: Zone 1 tool surface", () => {
  test("every registered tool's name, description, options and JSON schema, in registration order", async () => {
    const harness = await setupGoldenHost();
    const tools = [...harness.host.tools.values()].map((tool) => ({
      keys: Object.keys(tool),
      ...tool,
    }));
    const command = harness.host.commands.get("cairn");
    const output = {
      tools,
      command: { keys: Object.keys(command ?? {}), ...command },
      tiers: {
        REVERSIBLE_CAIRN_TOOLS,
        AUTONOMOUS_ONLY_CAIRN_TOOLS,
        ALL_CONTROLLER_CAIRN_TOOLS,
        human: getAllowedControllerTools("human"),
        reversible: getAllowedControllerTools("reversible"),
        autonomous: getAllowedControllerTools("autonomous"),
      },
    };
    await harness.cleanup();
    expectGolden("tools-definitions.golden", dump(output));
  });

  test("filterEventToolsForControllerMode strips namespaced controller tools per mode", () => {
    const output: Record<string, string[]> = {};
    for (const mode of ["human", "reversible", "autonomous"] as const) {
      const eventTools = {
        read: {},
        cairn_inspect: {},
        cairn_close_task: {},
        "mcp:cairn_abandon_task": {},
        "ns.cairn_pin": {},
        "x/cairn_unpin": {},
        cairn_supersede_pin: {},
        cairn_pin_extra: {},
      } as unknown as SessionContext["tools"];
      filterEventToolsForControllerMode(eventTools, mode);
      output[mode] = Object.keys(eventTools);
    }
    filterEventToolsForControllerMode(undefined, "human");
    expectGolden("tools-filter.golden", dump(output));
  });

  test("tool execution outputs and errors across controller modes", async () => {
    const harness = await setupGoldenHost();
    const { host, log } = harness;
    const sid = "oc-gold-tools";
    const tool = async (name: string, input: Record<string, unknown>) => {
      log.push({
        step: `${name} ${JSON.stringify(input)}`,
        output: await host.runTool(sid, name, input),
      });
    };
    await tool("cairn_inspect", {});
    await tool("cairn_propose_pin", { content: "   " });
    await tool("cairn_propose_pin", {
      content: " Use idempotency keys. ",
      kind: "bogus",
    });
    await tool("cairn_propose_lesson", { content: "" });
    await tool("cairn_propose_lesson", { content: "Lesson via tool." });
    await tool("cairn_propose_plan_update", { content: "Plan v2" });
    await tool("cairn_propose_plan_update", {
      content: "Plan v2",
      reason: "scope grew",
    });
    await tool("cairn_restore", {});
    await tool("cairn_restore", { archiveRef: "not-a-ref" });
    await tool("cairn_restore", { archiveRef: "cairn://other-session/task-1" });
    await tool("cairn_close_task", { stubLine: "" });
    await tool("cairn_abandon_task", { stubLine: " " });
    await tool("cairn_pin", { content: "" });
    await tool("cairn_unpin", { pinId: "" });
    await tool("cairn_unpin", { pinId: "pin-missing" });
    await tool("cairn_supersede_pin", { oldPinId: "", content: "x" });
    await tool("cairn_supersede_pin", {
      oldPinId: "pin-missing",
      content: "x",
    });

    await runContextDump(harness, sid, [
      userMsg("Explore the repo."),
      assistantToolCallMsg("call-t1", "glob", { pattern: "**/*.ts" }),
      toolResultMsg("call-t1", "glob", "src/a.ts\nsrc/b.ts"),
    ]);
    await tool("cairn_pin", { content: "Model pin one." });
    await tool("cairn_pin", { content: "Model pin two.", kind: "verbatim" });
    await tool("cairn_pin", {
      content: `Model pin three ${"with a long body ".repeat(8)}`,
    });
    const inspectOut = await host.runTool(sid, "cairn_inspect", {});
    log.push({ step: "cairn_inspect (active)", output: inspectOut });
    const pinIds = [...inspectOut.matchAll(/ {2}- (pin-[^\s:[]+)/g)].map(
      (m) => m[1],
    );
    await tool("cairn_supersede_pin", {
      oldPinId: pinIds[0],
      content: "Model pin one, revised.",
      reason: "revised",
    });
    await tool("cairn_unpin", { pinId: pinIds[1] });
    await host.runCommand(sid, "pin Human pin.");
    const humanPinId =
      (await host.runCommand(sid, "inspect")).match(
        / {2}- (pin-[^\s:[]+): Human pin\./,
      )?.[1] ?? "";
    await tool("cairn_unpin", { pinId: humanPinId });
    await tool("cairn_supersede_pin", {
      oldPinId: humanPinId,
      content: "Tamper",
    });
    await tool("cairn_close_task", { stubLine: "Exploration done" });

    const closeOut = String(log[log.length - 1]?.output);
    const ref = extractArchiveRef(closeOut);
    await tool("cairn_restore", { archiveRef: ` ${ref} ` });
    await tool("cairn_restore", {
      archiveRef: ref,
      query: "src/b|missing",
      contextLines: 0,
      includeToolOutputs: true,
      maxChars: 500,
    });
    await tool("cairn_restore", {
      archiveRef: ref,
      includeToolOutputs: false,
      maxChars: -1,
    });

    await host.runCommand(sid, "controller reversible");
    await tool("cairn_pin", { content: "Blocked in reversible." });
    await tool("cairn_unpin", { pinId: "pin-x" });
    await tool("cairn_supersede_pin", { oldPinId: "pin-x", content: "y" });
    await tool("cairn_close_task", { stubLine: "Reversible close" });
    await host.runCommand(sid, "controller human");
    await tool("cairn_close_task", { stubLine: "Human close" });
    await tool("cairn_abandon_task", { stubLine: "Human abandon" });
    await tool("cairn_pin", { content: "Human-mode pin" });

    await harness.cleanup();
    expectGolden("tools-execution.golden", dump(log));
  });

  test("cairn_abandon_task archives the task as an abandoned [MODEL] stub and prunes Zone 4", async () => {
    const harness = await setupGoldenHost();
    const { host, log } = harness;
    const sid = "oc-gold-abandon";
    const messages = [
      userMsg("Try approach A."),
      assistantToolCallMsg("call-ab", "bash", { command: "bun run a" }),
      toolResultMsg("call-ab", "bash", "approach A fails"),
    ];
    await runContextDump(harness, sid, messages);
    const output = await host.runTool(sid, "cairn_abandon_task", {
      stubLine: " Approach A is a dead end ",
    });
    log.push({ step: "cairn_abandon_task", output });
    expect(output.startsWith("Task abandoned (")).toBe(true);
    log.push({
      step: "cursor",
      output: host.storage.get("cairn:cursor:oc-gold-abandon"),
    });
    log.push({
      step: "inspect",
      output: await host.runCommand(sid, "inspect"),
    });
    log.push({
      step: "next context",
      output: await runContextDump(harness, sid, [
        ...messages,
        assistantToolCallMsg("call-ab2", "cairn_abandon_task", {
          stubLine: "Approach A is a dead end",
        }),
        toolResultMsg("call-ab2", "cairn_abandon_task", output),
        assistantMsg("Switching to approach B."),
        userMsg("Go with B."),
      ]),
    });
    await harness.cleanup();
    expectGolden("tools-abandon-task.golden", dump(log));
  });

  test("rich session tool outputs (pin hygiene hint on autonomous close)", async () => {
    const harness = await setupGoldenHost();
    const sid = "oc-gold-hygiene";
    await buildRichSession(harness, sid);
    for (let i = 0; i < 10; i += 1) {
      await harness.host.runTool(sid, "cairn_pin", {
        content: `Rolling status ${i}`,
      });
    }
    harness.log.push({
      step: "cairn_close_task with 14 [MODEL] pins",
      output: await harness.host.runTool(sid, "cairn_close_task", {
        stubLine: "Task 3: backoff shipped",
      }),
    });
    await harness.cleanup();
    expectGolden(
      "tools-hygiene.golden",
      dump(harness.log.slice(harness.log.length - 1)),
    );
  });
});
