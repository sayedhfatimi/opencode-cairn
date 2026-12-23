import { describe, test } from "bun:test";
import type { SessionCompaction } from "@opencode/plugin/promise/session";
import {
  CairnSessionManager,
  OpenCodeStorageSessionStore,
  OpenCodeSummarizer,
  projectInheritedParentContext,
  renderCairnSystemParts,
} from "../../src/index.js";
import {
  assistantMsg,
  assistantToolCallMsg,
  createMemoryStorage,
  dump,
  expectGolden,
  makeEvent,
  toolResultMsg,
  userMsg,
} from "../helpers.js";
import {
  buildRichSession,
  extractArchiveRef,
  GOLDEN_NOW_MS,
  runContextDump,
  setupGoldenHost,
  TASK3_PROMPT,
  useDeterministicRuntime,
} from "./scenario.js";

useDeterministicRuntime();

describe("golden: model-visible Zone 2–4 projection text", () => {
  test("rich session: Zones 2–3 in event.system and the Zone 4 envelope (anthropic, system placement)", async () => {
    const harness = await setupGoldenHost();
    const { allMessages } = await buildRichSession(harness, "oc-gold-rich");
    harness.log.push({
      step: "context task3 projected",
      output: await runContextDump(harness, "oc-gold-rich", [
        ...allMessages,
        assistantMsg("Implementing backoff now."),
        userMsg("Continue."),
      ]),
    });
    await harness.cleanup();
    expectGolden("projection-rich-anthropic.golden", dump(harness.log));
  });

  test("rich session on google: Zones 2–3 in the leading <cairn_session_context> block", async () => {
    const harness = await setupGoldenHost();
    const { allMessages } = await buildRichSession(harness, "oc-gold-google");
    const output = await runContextDump(
      harness,
      "oc-gold-google",
      allMessages,
      "google",
      "gemini-2.5-flash",
    );
    await harness.cleanup();
    expectGolden("projection-rich-google.golden", dump(output));
  });

  test("leading-message placement prepends a synthetic user block when Zone 4 starts with an assistant turn", async () => {
    const harness = await setupGoldenHost({
      options: { zone23Placement: "leading-message" },
    });
    const sid = "oc-gold-leading";
    await harness.host.runCommand(sid, "plan Leading-message plan.");
    const messages = [
      userMsg("Investigate the flaky test."),
      assistantToolCallMsg("call-a", "bash", { command: "bun test" }),
      toolResultMsg("call-a", "bash", "flaky: timing"),
    ];
    harness.log.push({
      step: "context before close",
      output: await runContextDump(harness, sid, messages),
    });
    harness.log.push({
      step: "cairn_close_task",
      output: await harness.host.runTool(sid, "cairn_close_task", {
        stubLine: "Flaky test traced to timing",
      }),
    });
    harness.log.push({
      step: "context after mid-turn close",
      output: await runContextDump(harness, sid, [
        ...messages,
        assistantToolCallMsg("call-b", "cairn_close_task", {
          stubLine: "Flaky test traced to timing",
        }),
        toolResultMsg("call-b", "cairn_close_task", "Task completed"),
      ]),
    });
    await harness.cleanup();
    expectGolden("projection-leading-message.golden", dump(harness.log));
  });

  test("system placement inserts the task-boundary user turn when Zone 4 starts with an assistant turn", async () => {
    const harness = await setupGoldenHost();
    const sid = "oc-gold-boundary";
    await harness.host.runCommand(sid, "pin Boundary pin.");
    const messages = [
      userMsg("Gather evidence."),
      assistantToolCallMsg("call-x", "grep", { pattern: "TODO" }),
      toolResultMsg("call-x", "grep", "3 matches"),
    ];
    await runContextDump(harness, sid, messages);
    await harness.host.runTool(sid, "cairn_close_task", {
      stubLine: "Evidence gathered",
    });
    const output = await runContextDump(harness, sid, [
      ...messages,
      assistantToolCallMsg("call-y", "cairn_close_task", {
        stubLine: "Evidence gathered",
      }),
      toolResultMsg("call-y", "cairn_close_task", "Task completed"),
    ]);
    await harness.cleanup();
    expectGolden("projection-task-boundary.golden", dump(output));
  });

  test("blocked ColdCacheConfirmation keeps Zones 2–3 (snapshot render) and the state-built Zone 4 envelope", async () => {
    const harness = await setupGoldenHost({
      options: { budget: { coldCacheThresholdTokens: 1 } },
    });
    const { allMessages } = await buildRichSession(harness, "oc-gold-cold");
    await harness.host.runCommand("oc-gold-cold", "cold-cache confirm");
    await runContextDump(harness, "oc-gold-cold", allMessages);
    harness.clock.advance(6 * 60 * 1_000);
    harness.log.push({
      step: "context after idle (blocked)",
      output: await runContextDump(harness, "oc-gold-cold", [
        ...allMessages,
        userMsg("Resuming after lunch."),
      ]),
    });
    harness.log.push({
      step: "/cairn ack",
      output: await harness.host.runCommand("oc-gold-cold", "ack"),
    });
    harness.log.push({
      step: "context after ack",
      output: await runContextDump(harness, "oc-gold-cold", [
        ...allMessages,
        userMsg("Resuming after lunch."),
      ]),
    });
    await harness.cleanup();
    expectGolden("projection-cold-cache.golden", dump(harness.log));
  });

  test("cold-cache advisory and pins soft-cap advisory lines in the Zone 4 envelope", async () => {
    const harness = await setupGoldenHost({
      options: { budget: { coldCacheThresholdTokens: 1, pinsSoftCap: 1 } },
    });
    const sid = "oc-gold-advisory";
    await harness.host.runCommand(sid, "pin Advisory pin one.");
    await runContextDump(harness, sid, [userMsg("First prompt.")]);
    harness.clock.advance(6 * 60 * 1_000);
    const output = await runContextDump(harness, sid, [
      userMsg("First prompt."),
      assistantMsg("First reply."),
      userMsg("Second prompt after idle."),
    ]);
    await harness.cleanup();
    expectGolden("projection-advisories.golden", dump(output));
  });

  test("blocked BudgetConflict keeps Zones 2–3 and adds the unpin/close advisory", async () => {
    const harness = await setupGoldenHost({
      options: { defaultContextWindow: 20_000 },
    });
    const sid = "oc-gold-budget";
    await harness.host.runCommand(sid, "plan Budget plan.");
    await harness.host.runCommand(sid, "pin Budget pin.");
    const output = await runContextDump(harness, sid, [
      userMsg("Prompt under a tiny window."),
    ]);
    await harness.cleanup();
    expectGolden("projection-budget-conflict.golden", dump(output));
  });

  test("autoMask Stage-1 masks stale tool output and <background-result> turns in the projected messages", async () => {
    const harness = await setupGoldenHost({
      options: {
        budget: {
          compactionThreshold: 500,
          minMaskTargetTokens: 10,
          maskRecencyTurns: 1,
        },
      },
    });
    const sid = "oc-gold-automask";
    const big = "stale output line\n".repeat(800);
    const background = `<background-result id="bg-1">\n${"subagent finding\n".repeat(800)}</background-result>`;
    const messages = [
      userMsg("Run the audit."),
      assistantToolCallMsg("call-big", "bash", { command: "cat big.log" }),
      toolResultMsg("call-big", "bash", big),
      userMsg(background),
      assistantMsg("Audit summarised."),
      userMsg("Next step."),
      assistantMsg("Working."),
      userMsg("And the next."),
    ];
    await harness.host.runCommand(sid, "pin Automask pin.");
    harness.log.push({
      step: "context under pressure",
      output: await runContextDump(
        harness,
        sid,
        messages,
        "anthropic",
        "claude-3-7-sonnet",
      ),
    });
    harness.log.push({
      step: "next context keeps the masks",
      output: await runContextDump(
        harness,
        sid,
        [...messages, assistantMsg("Done."), userMsg("Last.")],
        "anthropic",
        "claude-3-7-sonnet",
      ),
    });
    await harness.cleanup();
    expectGolden("projection-automask.golden", dump(harness.log));
  });

  test("legacy cairn_restore output (restoreId=…) suppresses that restored span in the Zone 4 envelope", async () => {
    const harness = await setupGoldenHost();
    const sid = "oc-gold-legacy-restore";
    await harness.host.runCommand(sid, "pin Legacy pin.");
    const first = [userMsg("Task 1.")];
    await runContextDump(harness, sid, first);
    const closeOut = await harness.host.runCommand(sid, "close Task 1 done");
    const ref = extractArchiveRef(closeOut);
    const restoreOut = await harness.host.runCommand(sid, `restore ${ref}`);
    const restoreId = restoreOut.match(/restoreId=([^;]+);/)?.[1] ?? "";
    harness.log.push({ step: "restores", output: restoreOut });
    for (const toolName of ["execute", "mcp/CAIRN_RESTORE", "other_tool"]) {
      harness.log.push({
        step: `context with legacy output from ${toolName}`,
        output: await runContextDump(harness, sid, [
          ...first,
          assistantMsg("Closed."),
          userMsg("Task 2."),
          assistantToolCallMsg(`call-${toolName}`, toolName, { ref }),
          toolResultMsg(
            `call-${toolName}`,
            toolName,
            `Restored ${ref} (restoreId=${restoreId}) into Zone 4`,
          ),
        ]),
      });
    }
    await harness.cleanup();
    expectGolden("projection-legacy-restore.golden", dump(harness.log));
  });

  test("Zone 4 pressure nudge: anchored on the user tail, then on a tool result in a long single turn, carried byte-identical", async () => {
    const harness = await setupGoldenHost({
      options: { budget: { zone4NudgeThreshold: 40 } },
    });
    const long = "x".repeat(200);
    const userTail = [userMsg(`Start a long investigation. ${long}`)];
    harness.log.push({
      step: "idle session wakes on a nudgeable user tail",
      output: await runContextDump(harness, "oc-gold-nudge-user", userTail),
    });
    harness.log.push({
      step: "next turn carries the same anchored nudge",
      output: await runContextDump(harness, "oc-gold-nudge-user", [
        ...userTail,
        assistantMsg("Looking."),
        userMsg("Keep going."),
      ]),
    });
    harness.log.push({
      step: "cursor",
      output: harness.host.storage.get("cairn:cursor:oc-gold-nudge-user"),
    });

    const loop = [userMsg("Investigate in one turn.")];
    for (let i = 0; i < 3; i += 1) {
      loop.push(
        assistantToolCallMsg(`call-n${i}`, "read", { path: `f${i}.ts` }),
        toolResultMsg(`call-n${i}`, "read", `${long} ${i}`),
      );
    }
    harness.log.push({
      step: "single-turn tool loop: nudge with the sub-phase hint on a tool result",
      output: await runContextDump(harness, "oc-gold-nudge-tool", loop),
    });
    harness.log.push({
      step: "human mode never nudges",
      output: await harness.host.runCommand(
        "oc-gold-nudge-human",
        "controller human",
      ),
    });
    harness.log.push({
      step: "human-mode context",
      output: await runContextDump(harness, "oc-gold-nudge-human", loop),
    });
    await harness.cleanup();
    expectGolden("projection-nudge.golden", dump(harness.log));
  });

  test("compaction hook renders Zones 2–3 with in-place pins and the compaction guard", async () => {
    const harness = await setupGoldenHost();
    const { allMessages } = await buildRichSession(harness, "oc-gold-compact");
    // OpenCode compacts the list the last hook saw plus a reply no hook saw yet.
    const event = await harness.host.runCompaction(
      harness.host.makeContextEvent("oc-gold-compact", [
        ...allMessages,
        assistantMsg("Backoff is in place."),
      ]) as unknown as SessionCompaction,
    );
    harness.log.push({ step: "compaction event.system", output: event.system });
    harness.log.push({
      step: "cursor after compaction",
      output: harness.host.storage.get("cairn:cursor:oc-gold-compact"),
    });
    await harness.cleanup();
    expectGolden("projection-compaction.golden", dump(harness.log));
  });

  test("child session inherits parent Zones 2–3 read-only (system and leading-message placement)", async () => {
    const parents = new Map<string, string | undefined>([
      ["oc-gold-child", "oc-gold-parent"],
      ["oc-gold-child-g", "oc-gold-parent"],
    ]);
    const harness = await setupGoldenHost({ parents });
    await buildRichSession(harness, "oc-gold-parent");
    harness.log.push({
      step: "child context (anthropic)",
      output: await runContextDump(harness, "oc-gold-child", [
        userMsg("Subagent: audit the retry code."),
      ]),
    });
    harness.log.push({
      step: "child context (google)",
      output: await runContextDump(
        harness,
        "oc-gold-child-g",
        [assistantMsg("Subagent preamble."), userMsg("Audit the retry code.")],
        "google-vertex",
        "gemini-2.5-pro",
      ),
    });
    harness.log.push({
      step: "child /cairn pin (activates own state)",
      output: await harness.host.runCommand("oc-gold-child", "pin Child pin."),
    });
    harness.log.push({
      step: "active child context (inherited + own Zones 2–3)",
      output: await runContextDump(harness, "oc-gold-child", [
        userMsg("Subagent: audit the retry code."),
        assistantMsg("Auditing."),
        userMsg("Continue the audit."),
      ]),
    });
    harness.log.push({
      step: "child /cairn inspect",
      output: await harness.host.runCommand("oc-gold-child", "inspect"),
    });
    harness.log.push({
      step: "inactive child /cairn inspect",
      output: await harness.host.runCommand("oc-gold-child-g", "inspect"),
    });
    await harness.cleanup();
    expectGolden("projection-inherited.golden", dump(harness.log));
  });

  test("projectInheritedParentContext and renderCairnSystemParts called directly", async () => {
    const { storage } = createMemoryStorage();
    const manager = new CairnSessionManager({
      store: new OpenCodeStorageSessionStore(storage),
      summarizer: new OpenCodeSummarizer(),
      pluginOptions: {},
    });
    const session = await manager.getOrOpen("oc-gold-direct");
    await session.updatePlan("Direct plan.", "golden");
    await session.pin({ kind: "verbatim", content: "Direct human pin." });
    await session.pin({
      kind: "distilled",
      content: "Direct model pin.",
      actor: "model_autonomous",
    });
    await session.addLesson("Direct lesson.");
    await session.closeTask({ outcome: "completed", stubLine: "Direct stub" });
    await session.startTask("Task 2");
    const prepared = await session.prepareRequest(
      { systemPrompt: "Direct system." },
      [{ kind: "text", text: "Next prompt." }],
    );
    if (prepared.status !== "ready") {
      throw new Error("expected a ready projection");
    }
    const log: Array<{ step: string; output: unknown }> = [];
    log.push({
      step: "renderCairnSystemParts",
      output: renderCairnSystemParts(prepared.projection),
    });
    for (const zone23Placement of [
      "system",
      "leading-message",
      "auto",
    ] as const) {
      const event = makeEvent("oc-gold-direct-child", [
        userMsg("Child prompt."),
      ]);
      const applied = projectInheritedParentContext({
        parentSnapshot: session.inspect(),
        parentSessionId: "oc-gold-direct",
        event,
        visibleMessages: event.messages,
        options: { zone23Placement },
      });
      log.push({
        step: `projectInheritedParentContext ${zone23Placement}`,
        output: { applied, system: event.system, messages: event.messages },
      });
    }
    const emptyEvent = makeEvent("oc-gold-direct-empty", [TASK3_PROMPT]);
    const emptyManager = new CairnSessionManager({
      store: new OpenCodeStorageSessionStore(createMemoryStorage().storage),
      summarizer: new OpenCodeSummarizer(),
      pluginOptions: {},
      clock: { now: () => GOLDEN_NOW_MS },
    });
    const emptySession = await emptyManager.getOrOpen("oc-gold-empty-parent");
    log.push({
      step: "projectInheritedParentContext with an empty parent",
      output: {
        applied: projectInheritedParentContext({
          parentSnapshot: emptySession.inspect(),
          parentSessionId: "oc-gold-empty-parent",
          event: emptyEvent,
          visibleMessages: emptyEvent.messages,
          options: {},
        }),
        system: emptyEvent.system,
        messages: emptyEvent.messages,
      },
    });
    expectGolden("projection-direct.golden", dump(log));
  });
});
