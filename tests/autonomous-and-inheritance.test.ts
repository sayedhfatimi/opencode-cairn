import { describe, expect, test } from "bun:test";
import type { SessionRequestMessage } from "@opencode/plugin/promise/session";
import { ManualClock } from "@sayedhfatimi/cairn/adapters/memory";
import { classifyOpenCodeSyntheticTurn } from "../src/opencode-messages.js";
import { createCairnPlugin } from "../src/plugin.js";
import type { CairnPluginOptions } from "../src/types.js";
import { createFakeHost } from "./helpers.js";

describe("opencode-cairn v0.5.0 autonomous controller, inheritance & background-result masking", () => {
  test("controllerMode tiers filter event.tools in Zone 1 and enforce human-pin protection", async () => {
    const clock = new ManualClock(1_000_000);
    const host = createFakeHost();
    const plugin = createCairnPlugin({ clock });
    const dispose = await plugin.setup(host.ctx);

    try {
      // 0. Default "autonomous" mode: exposes all 5 controller tools with zero storage writes on idle!
      const defaultIdleEvent = host.makeContextEvent("s-default-auto", [
        { role: "user", content: [{ type: "text", text: "hello" }] },
      ]);
      await host.runContext(defaultIdleEvent);
      expect(host.storage.size).toBe(0);
      expect(Object.keys(defaultIdleEvent.tools)).toContain("cairn_close_task");
      expect(Object.keys(defaultIdleEvent.tools)).toContain("cairn_pin");
      expect(Object.keys(defaultIdleEvent.tools)).toContain(
        "cairn_supersede_pin",
      );

      // 1. Explicit "human" mode: strips all 5 controller tools from event.tools and blocks execution!
      const humanHost = createFakeHost();
      const humanPlugin = createCairnPlugin({
        clock,
        optionsOverride: { controllerMode: "human" },
      });
      const disposeHuman = await humanPlugin.setup(humanHost.ctx);
      try {
        const idleEvent = humanHost.makeContextEvent("s-ctrl", [
          { role: "user", content: [{ type: "text", text: "hello" }] },
        ]);
        await humanHost.runContext(idleEvent);
        expect(humanHost.storage.size).toBe(0); // zero storage writes!
        expect(Object.keys(idleEvent.tools)).toContain("read");
        expect(Object.keys(idleEvent.tools)).toContain("cairn_inspect");
        expect(Object.keys(idleEvent.tools)).not.toContain("cairn_close_task");
        expect(Object.keys(idleEvent.tools)).not.toContain(
          "cairn_abandon_task",
        );
        expect(Object.keys(idleEvent.tools)).not.toContain("cairn_pin");
        expect(Object.keys(idleEvent.tools)).not.toContain("cairn_unpin");
        expect(Object.keys(idleEvent.tools)).not.toContain(
          "cairn_supersede_pin",
        );

        const humanCloseErr = await humanHost.runTool(
          "s-ctrl",
          "cairn_close_task",
          { stubLine: "blocked" },
        );
        expect(humanCloseErr).toContain('controllerMode "human"');
      } finally {
        await disposeHuman?.();
      }

      // 2. Switch to "reversible": exposes ONLY cairn_close_task & cairn_abandon_task
      const revOut = await host.runCommand("s-ctrl", "controller reversible");
      expect(revOut).toContain('"reversible"');
      const revEvent = host.makeContextEvent("s-ctrl", [
        { role: "user", content: [{ type: "text", text: "work" }] },
      ]);
      await host.runContext(revEvent);
      expect(Object.keys(revEvent.tools)).toContain("cairn_close_task");
      expect(Object.keys(revEvent.tools)).toContain("cairn_abandon_task");
      expect(Object.keys(revEvent.tools)).not.toContain("cairn_pin");
      expect(Object.keys(revEvent.tools)).not.toContain("cairn_unpin");
      expect(Object.keys(revEvent.tools)).not.toContain("cairn_supersede_pin");

      const pinInRevErr = await host.runTool("s-ctrl", "cairn_pin", {
        content: "nope",
      });
      expect(pinInRevErr).toContain('controllerMode "autonomous"');

      // 3. Switch to "autonomous": exposes all 5, protects human pins, allows MODEL pins
      await host.runCommand("s-ctrl", "controller autonomous");
      const autoEvent = host.makeContextEvent("s-ctrl", [
        { role: "user", content: [{ type: "text", text: "work 2" }] },
      ]);
      await host.runContext(autoEvent);
      expect(Object.keys(autoEvent.tools)).toContain("cairn_pin");
      expect(Object.keys(autoEvent.tools)).toContain("cairn_unpin");
      expect(Object.keys(autoEvent.tools)).toContain("cairn_supersede_pin");

      // Human pin
      const humanPinOut = await host.runCommand(
        "s-ctrl",
        "pin Human invariant: never mutate billing ledger",
      );
      const humanPinId = humanPinOut.match(/pin[_-][a-z0-9_-]+/i)?.[0] ?? "";
      expect(humanPinId).not.toBe("");

      // Model pin
      const modelPinOut = await host.runTool("s-ctrl", "cairn_pin", {
        content: "MODEL finding: auth.ts uses HS256",
      });
      const modelPinId = modelPinOut.match(/pin[_-][a-z0-9_-]+/i)?.[0] ?? "";
      expect(modelPinId).not.toBe("");

      // Model cannot unpin or supersede human pin
      const unpinHumanOut = await host.runTool("s-ctrl", "cairn_unpin", {
        pinId: humanPinId,
      });
      expect(unpinHumanOut).toContain("Error:");
      const supHumanOut = await host.runTool("s-ctrl", "cairn_supersede_pin", {
        oldPinId: humanPinId,
        content: "overwrite",
      });
      expect(supHumanOut).toContain("Error:");

      // Model CAN supersede & unpin its own MODEL pin
      const supModelOut = await host.runTool("s-ctrl", "cairn_supersede_pin", {
        oldPinId: modelPinId,
        content: "MODEL finding updated: auth.ts uses RS256",
      });
      expect(supModelOut).toContain("Superseded [MODEL] Pin");
      const newModelPinId =
        supModelOut.match(/with (pin[_-][a-z0-9_-]+)/i)?.[1] ?? "";
      expect(newModelPinId).not.toBe("");

      const inspectOut = await host.runTool("s-ctrl", "cairn_inspect", {});
      expect(inspectOut).toContain("controller=autonomous");
      expect(inspectOut).toContain(`${newModelPinId} [MODEL]`);
      expect(inspectOut).toContain(`${humanPinId}: Human invariant`);
    } finally {
      await dispose?.();
    }
  });

  test("autonomous mid-turn cairn_close_task archives first-action turns, guards Anthropic assistant-first, and preserves fresh Task 2 prompt", async () => {
    const clock = new ManualClock(2_000_000);
    const host = createFakeHost();
    const plugin = createCairnPlugin({
      clock,
      optionsOverride: { controllerMode: "autonomous" },
    });
    const dispose = await plugin.setup(host.ctx);

    try {
      // --- Case A: End-of-task tool loop (cairn has NO active storage yet!) ---
      const preCloseMsgs: SessionRequestMessage[] = [
        { role: "user", content: [{ type: "text", text: "Audit auth.ts" }] },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              id: "tc-read-1",
              name: "read",
              input: { path: "auth.ts" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              id: "tc-read-1",
              name: "read",
              result: { type: "text", value: "export const JWT_EXP = 600;" },
            },
          ],
        },
      ] as unknown as SessionRequestMessage[];

      // Context hook observes messages in memory (still zero storage writes!)
      await host.runContext(host.makeContextEvent("s-auto", preCloseMsgs));
      expect(host.storage.size).toBe(0);

      // Model invokes cairn_pin + cairn_close_task mid-turn!
      await host.runTool("s-auto", "cairn_pin", {
        content: "auth.ts JWT_EXP=600",
      });
      const closeOut = await host.runTool("s-auto", "cairn_close_task", {
        stubLine: "Audited auth.ts: JWT_EXP=600",
      });
      expect(closeOut).toContain("promoted 1 pin(s)");
      expect(closeOut).toContain("pruned 3 message(s)");
      const ref = closeOut.match(/cairn:\/\/[^\s,)]+/)?.[0] ?? "";
      expect(ref).not.toBe("");

      // Next context hook receives [..., A_call(cairn_close_task), T_result(cairn_close_task)]
      const postCloseMsgs: SessionRequestMessage[] = [
        ...preCloseMsgs,
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              id: "tc-close-1",
              name: "cairn_close_task",
              input: { stubLine: "Audited auth.ts: JWT_EXP=600" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              id: "tc-close-1",
              name: "cairn_close_task",
              result: { type: "text", value: closeOut },
            },
          ],
        },
      ] as unknown as SessionRequestMessage[];

      const postEvent = host.makeContextEvent("s-auto", postCloseMsgs);
      await host.runContext(postEvent);

      // Anthropic assistant-first guard: messages[0] is synthetic user boundary, followed by [A_call, T_result]
      expect(postEvent.messages.length).toBe(3);
      expect(postEvent.messages[0]?.role).toBe("user");
      expect(postEvent.messages[1]?.role).toBe("assistant");
      expect(postEvent.messages[2]?.role).toBe("tool");
      // Zone 3 in event.system has promoted MODEL pin + stub!
      const sysText = postEvent.system.map((p) => p.text).join("\n");
      expect(sysText).toContain("auth.ts JWT_EXP=600");
      expect(sysText).toContain("MODEL");
      expect(sysText).toContain("Audited auth.ts: JWT_EXP=600");

      // Archived Task 1 is losslessly restorable!
      const restored = await host.runTool("s-auto", "cairn_restore", {
        archiveRef: ref,
        query: "JWT_EXP",
      });
      expect(restored).toContain("export const JWT_EXP = 600;");

      // --- Case B: Model finishes reply, user sends fresh Task 2 prompt, model immediately calls cairn_close_task ---
      const task2PromptMsgs: SessionRequestMessage[] = [
        ...postCloseMsgs,
        {
          role: "assistant",
          content: [{ type: "text", text: "Finished auth.ts audit." }],
        },
        {
          role: "user",
          content: [
            { type: "text", text: "Now audit billing.ts for retry bugs!" },
          ],
        },
      ] as unknown as SessionRequestMessage[];
      await host.runContext(host.makeContextEvent("s-auto", task2PromptMsgs));

      const close2Out = await host.runTool("s-auto", "cairn_close_task", {
        stubLine: "Closed wrap-up before billing.ts",
      });
      const afterClose2Msgs: SessionRequestMessage[] = [
        ...task2PromptMsgs,
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              id: "tc-close-2",
              name: "cairn_close_task",
              input: { stubLine: "Closed wrap-up before billing.ts" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              id: "tc-close-2",
              name: "cairn_close_task",
              result: { type: "text", value: close2Out },
            },
          ],
        },
      ] as unknown as SessionRequestMessage[];
      const afterClose2Event = host.makeContextEvent("s-auto", afterClose2Msgs);
      await host.runContext(afterClose2Event);

      // Fresh user prompt "Now audit billing.ts for retry bugs!" MUST survive!
      expect(afterClose2Event.messages.length).toBe(3);
      expect(afterClose2Event.messages[0]?.role).toBe("user");
      expect(JSON.stringify(afterClose2Event.messages[0])).toContain(
        "Now audit billing.ts for retry bugs!",
      );
      expect(afterClose2Event.messages[1]?.role).toBe("assistant");
      expect(afterClose2Event.messages[2]?.role).toBe("tool");
    } finally {
      await dispose?.();
    }
  });

  test("parent -> child read-only Zone 2-3 inheritance, cross-session cairn_restore, security boundary, cycle guard, and opt-out", async () => {
    const clock = new ManualClock(3_000_000);
    const parents = new Map<string, string | undefined>([
      ["child-1", "parent-1"],
      ["grandchild-1", "child-1"],
      ["child-of-idle", "idle-parent"],
      ["cycle-a", "cycle-b"],
      ["cycle-b", "cycle-a"],
    ]);
    const host = createFakeHost({ parents });
    const plugin = createCairnPlugin({ clock });
    const dispose = await plugin.setup(host.ctx);

    try {
      // 1. Zero-harm when parent is idle
      const idleChildEvent = host.makeContextEvent("child-of-idle", [
        { role: "user", content: [{ type: "text", text: "subtask" }] },
      ]);
      await host.runContext(idleChildEvent);
      expect(idleChildEvent.system.length).toBe(1);
      expect(host.storage.size).toBe(0);

      // 2. Cycle-safety: cycle-a -> cycle-b -> cycle-a terminates cleanly
      const cycleEvent = host.makeContextEvent("cycle-a", [
        { role: "user", content: [{ type: "text", text: "loop?" }] },
      ]);
      await host.runContext(cycleEvent);
      expect(cycleEvent.system.length).toBe(1);

      // 3. Populate parent-1 with Plan, consolidated Pin, active mid-task Pin, and archived Task Stub
      await host.runCommand(
        "parent-1",
        "plan Ship v2 payments API with idempotency keys",
      );
      await host.runCommand(
        "parent-1",
        "pin Idempotency-Key header is mandatory on POST /charges",
      );
      await host.runContext(
        host.makeContextEvent("parent-1", [
          {
            role: "user",
            content: [{ type: "text", text: "Check STRIPE_API_VERSION" }],
          },
          {
            role: "assistant",
            content: [
              { type: "text", text: "STRIPE_API_VERSION is 2026-08-01" },
            ],
          },
        ]),
      );
      const parentClose = await host.runCommand(
        "parent-1",
        "close Audited Stripe config: STRIPE_API_VERSION=2026-08-01",
      );
      const parentArchiveRef =
        parentClose.match(/cairn:\/\/[^\s,)]+/)?.[0] ?? "";
      expect(parentArchiveRef).not.toBe("");
      // Also add an active mid-task in-place pin on parent-1
      await host.runCommand("parent-1", "pin In-place parent note: retry=3");

      const storageKeysBeforeChild = new Set(host.storage.keys());

      // 4. Child & grandchild inherit parent Zones 2-3 read-only with ZERO child storage writes!
      const childEvent = host.makeContextEvent("child-1", [
        {
          role: "user",
          content: [{ type: "text", text: "Implement webhook verifier" }],
        },
      ]);
      await host.runContext(childEvent);
      expect(new Set(host.storage.keys())).toEqual(storageKeysBeforeChild);
      const childSys = childEvent.system.map((p) => p.text).join("\n");
      expect(childSys).toContain(
        "inherited read-only from parent session parent-1",
      );
      expect(childSys).toContain("Ship v2 payments API");
      expect(childSys).toContain("Idempotency-Key header is mandatory");
      expect(childSys).toContain("In-place parent note: retry=3");
      expect(childSys).toContain(parentArchiveRef);

      // Gemini child keeps event.system immutable and puts inherited context in leading message
      const geminiChildEvent = host.makeContextEvent(
        "grandchild-1",
        [{ role: "user", content: [{ type: "text", text: "Verify schema" }] }],
        "google",
        "gemini-3-flash",
      );
      await host.runContext(geminiChildEvent);
      expect(geminiChildEvent.system.length).toBe(1);
      expect(JSON.stringify(geminiChildEvent.messages[0])).toContain(
        "Ship v2 payments API",
      );

      // Child cairn_inspect surfaces inherited parent context
      const childInspect = await host.runTool("child-1", "cairn_inspect", {});
      expect(childInspect).toContain(
        'inheriting read-only Zones 2–3 from parent session "parent-1"',
      );
      expect(childInspect).toContain(parentArchiveRef);

      // Child CAN read-only restore parent's ArchiveRef!
      const childRestore = await host.runTool("child-1", "cairn_restore", {
        archiveRef: parentArchiveRef,
        query: "STRIPE_API_VERSION",
      });
      expect(childRestore).toContain("STRIPE_API_VERSION is 2026-08-01");
      expect(new Set(host.storage.keys())).toEqual(storageKeysBeforeChild);

      // Unrelated session CANNOT read parent-1's ArchiveRef (security boundary!)
      const strangerRestore = await host.runTool(
        "stranger-9",
        "cairn_restore",
        {
          archiveRef: parentArchiveRef,
        },
      );
      expect(strangerRestore).toContain("Error:");
      expect(strangerRestore).toContain("does not belong");
    } finally {
      await dispose?.();
    }

    // 5. inheritParentContext: "off" disables inheritance & cross-session restore
    const hostOff = createFakeHost({ parents });
    const optsOff: CairnPluginOptions = { inheritParentContext: "off" };
    const pluginOff = createCairnPlugin({ clock, optionsOverride: optsOff });
    const disposeOff = await pluginOff.setup(hostOff.ctx);
    try {
      await hostOff.runCommand("parent-1", "plan Secret parent plan");
      const childOffEvent = hostOff.makeContextEvent("child-1", [
        { role: "user", content: [{ type: "text", text: "work" }] },
      ]);
      await hostOff.runContext(childOffEvent);
      expect(childOffEvent.system.length).toBe(1);
      expect(childOffEvent.system[0]?.text).not.toContain("Secret parent plan");
    } finally {
      await disposeOff?.();
    }
  });

  test("Stage-1 masks oversized stale OpenCode <background-result> turns while preserving human turns and lossless restore", async () => {
    // Classifier sanity check
    expect(
      classifyOpenCodeSyntheticTurn({
        kind: "user_turn",
        turnId: "t1" as never,
        content: [
          {
            kind: "text",
            text: "<background-result id='bg-1'>Huge subagent dump</background-result>",
          },
        ],
        timestamp: 1,
      }),
    ).toEqual({ label: "background-result" });
    expect(
      classifyOpenCodeSyntheticTurn({
        kind: "user_turn",
        turnId: "t2" as never,
        content: [
          {
            kind: "text",
            text: "Please check <background-result> handling in src/projector.ts",
          },
        ],
        timestamp: 2,
      }),
    ).toBeNull();

    const clock = new ManualClock(4_000_000);
    const host = createFakeHost();
    const plugin = createCairnPlugin({
      clock,
      optionsOverride: {
        budget: {
          compactionThreshold: 300,
          maskRecencyTurns: 2,
        },
      },
    });
    const dispose = await plugin.setup(host.ctx);

    try {
      await host.runCommand("s-bg", "plan Multi-subagent sweep");
      const hugeSubagentPayload = `<background-result task="sweep-1">\nUNIQUE_FINDING_LINE_7742\n${"subagent-output-row ".repeat(1200)}\n</background-result>`;
      const hugeHumanPrompt = `Human spec details (MUST NOT BE MASKED): ${"human-requirement ".repeat(600)}`;

      const messages: SessionRequestMessage[] = [
        { role: "user", content: [{ type: "text", text: hugeHumanPrompt }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "Started sweep" }],
        },
        {
          role: "user",
          content: [{ type: "text", text: hugeSubagentPayload }],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Reviewed sweep 1" }],
        },
        { role: "user", content: [{ type: "text", text: "Check step 2" }] },
        { role: "assistant", content: [{ type: "text", text: "Step 2 done" }] },
        { role: "user", content: [{ type: "text", text: "Final summary?" }] },
      ] as unknown as SessionRequestMessage[];

      // Use OpenAI gpt-5.4 (low cache write:read ratio so Stage-1 amortizes cleanly)
      const event = host.makeContextEvent(
        "s-bg",
        messages,
        "openai",
        "gpt-5.4",
      );
      await host.runContext(event);

      // Human user message at index 0 MUST remain verbatim
      expect(JSON.stringify(event.messages[0])).toContain(
        "Human spec details (MUST NOT BE MASKED)",
      );
      // Stale <background-result> at index 2 MUST be masked with ArchiveRef placeholder!
      const maskedBgText = JSON.stringify(event.messages[2]);
      expect(maskedBgText).toContain("[Masked background-result");
      expect(maskedBgText).toContain("cairn://s-bg/");
      expect(maskedBgText).not.toContain("UNIQUE_FINDING_LINE_7742");

      // Extract the ArchiveRef from the mask placeholder and restore losslessly!
      const bgRef = maskedBgText.match(/cairn:\/\/[^\s"'\\\]})]+/)?.[0] ?? "";
      expect(bgRef).not.toBe("");
      const restored = await host.runTool("s-bg", "cairn_restore", {
        archiveRef: bgRef,
        query: "UNIQUE_FINDING_LINE_7742",
      });
      expect(restored).toContain("UNIQUE_FINDING_LINE_7742");
    } finally {
      await dispose?.();
    }
  });

  test("regression H2 + M3: post-compaction <background-result> at reused index is never masked with stale ArchiveRef, and quoted human text is never masked", async () => {
    // M3: Human message starting with a quoted <background-result> tag plus extra human prose MUST NOT be classified
    expect(
      classifyOpenCodeSyntheticTurn({
        kind: "user_turn",
        turnId: "t-quoted" as never,
        content: [
          {
            kind: "text",
            text: "<background-result id='1'>sample</background-result>\nWhy did the plugin emit this block?",
          },
        ],
        timestamp: 1,
      }),
    ).toBeNull();
    // Unclosed <background-result> tag MUST NOT be classified
    expect(
      classifyOpenCodeSyntheticTurn({
        kind: "user_turn",
        turnId: "t-unclosed" as never,
        content: [
          {
            kind: "text",
            text: "<background-result>broken snippet pasted by user",
          },
        ],
        timestamp: 2,
      }),
    ).toBeNull();

    // H2: Pre-compaction mask at index 2 must NEVER mask a fresh post-compaction <background-result> at index 2
    const clock = new ManualClock(5_000_000);
    const host = createFakeHost();
    const plugin = createCairnPlugin({
      clock,
      optionsOverride: {
        budget: {
          compactionThreshold: 300,
          maskRecencyTurns: 2,
        },
      },
    });
    const dispose = await plugin.setup(host.ctx);

    try {
      await host.runCommand("s-comp", "plan Compaction mask safety");
      const oldBg = `<background-result task="old-1">\nOLD_SECRET_1111\n${"old-row ".repeat(1200)}\n</background-result>`;
      const preCompMsgs: SessionRequestMessage[] = [
        { role: "user", content: [{ type: "text", text: "Start work" }] },
        { role: "assistant", content: [{ type: "text", text: "Started" }] },
        { role: "user", content: [{ type: "text", text: oldBg }] },
        { role: "assistant", content: [{ type: "text", text: "Ack old" }] },
        { role: "user", content: [{ type: "text", text: "Step 2" }] },
        { role: "assistant", content: [{ type: "text", text: "Done 2" }] },
        { role: "user", content: [{ type: "text", text: "Step 3" }] },
      ] as unknown as SessionRequestMessage[];

      const ev1 = host.makeContextEvent(
        "s-comp",
        preCompMsgs,
        "openai",
        "gpt-5.4",
      );
      await host.runContext(ev1);
      expect(JSON.stringify(ev1.messages[2])).toContain(
        "[Masked background-result",
      );

      // OpenCode compacts history -> cursor resets & turnSeqFloor advances!
      await host.runCompaction("s-comp");

      // Brand-new post-compaction <background-result> lands at reused index 2!
      const freshBg = `<background-result task="fresh-2">\nFRESH_FINDING_9999\n</background-result>`;
      const postCompMsgs: SessionRequestMessage[] = [
        {
          role: "user",
          content: [{ type: "text", text: "Compaction summary" }],
        },
        { role: "assistant", content: [{ type: "text", text: "Continuing" }] },
        { role: "user", content: [{ type: "text", text: freshBg }] },
      ] as unknown as SessionRequestMessage[];

      const ev2 = host.makeContextEvent(
        "s-comp",
        postCompMsgs,
        "openai",
        "gpt-5.4",
      );
      await host.runContext(ev2);
      // Fresh background-result MUST remain verbatim (never masked with stale pre-compaction ArchiveRef!)
      expect(JSON.stringify(ev2.messages[2])).toContain("FRESH_FINDING_9999");
      expect(JSON.stringify(ev2.messages[2])).not.toContain(
        "[Masked background-result",
      );
    } finally {
      await dispose?.();
    }
  });

  test("regression M1 + L1: trailing <background-result> archives & prunes on autonomous close, and leading OpenCode control marker still gets Anthropic user boundary", async () => {
    const clock = new ManualClock(6_000_000);
    const host = createFakeHost();
    const plugin = createCairnPlugin({
      clock,
      optionsOverride: { controllerMode: "autonomous" },
    });
    const dispose = await plugin.setup(host.ctx);

    try {
      const bgPayload = `<background-result task="audit-1">AUDIT_TOKEN_8821</background-result>`;
      const preCloseMsgs: SessionRequestMessage[] = [
        {
          role: "user",
          content: [{ type: "text", text: "Run background audit" }],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Launched subagent" }],
        },
        { role: "user", content: [{ type: "text", text: bgPayload }] },
      ] as unknown as SessionRequestMessage[];

      await host.runContext(host.makeContextEvent("s-bg-close", preCloseMsgs));
      const closeOut = await host.runTool("s-bg-close", "cairn_close_task", {
        stubLine: "Completed background audit",
      });
      // Trailing <background-result> MUST be archived & pruned (3 msgs pruned, NOT 2!)
      expect(closeOut).toContain("pruned 3 message(s)");
      const ref = closeOut.match(/cairn:\/\/[^\s,)]+/)?.[0] ?? "";
      const restored = await host.runTool("s-bg-close", "cairn_restore", {
        archiveRef: ref,
        query: "AUDIT_TOKEN_8821",
      });
      expect(restored).toContain("AUDIT_TOKEN_8821");

      // L1: When a leading OpenCode system control marker precedes A_call(cairn_close_task),
      // the Anthropic user boundary is still inserted before the assistant message!
      const postCloseMsgs: SessionRequestMessage[] = [
        ...preCloseMsgs,
        { role: "system", content: [{ type: "effort", value: "high" }] },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              id: "tc-bg-close",
              name: "cairn_close_task",
              input: { stubLine: "Completed background audit" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              id: "tc-bg-close",
              name: "cairn_close_task",
              result: { type: "text", value: closeOut },
            },
          ],
        },
      ] as unknown as SessionRequestMessage[];

      const postEvent = host.makeContextEvent("s-bg-close", postCloseMsgs);
      await host.runContext(postEvent);
      expect(postEvent.messages.map((m) => m.role)).toEqual([
        "system",
        "user",
        "assistant",
        "tool",
      ]);
      expect(JSON.stringify(postEvent.messages[1])).toContain("Task boundary");
    } finally {
      await dispose?.();
    }
  });

  test("regression M2 + L2 + L3: active child retains inherited parent Zones 2-3 & /cairn inspect, and transient session.get failures recover", async () => {
    const clock = new ManualClock(7_000_000);
    let failOnce = true;
    const host = createFakeHost({
      sessionGet: async ({ sessionID }) => {
        if (sessionID === "child-active" && failOnce) {
          failOnce = false;
          throw new Error("transient storage hiccup");
        }
        return sessionID === "child-active"
          ? { id: sessionID, parentID: "parent-root" }
          : { id: sessionID };
      },
    });
    const plugin = createCairnPlugin({
      clock,
      optionsOverride: { controllerMode: "autonomous" },
    });
    const dispose = await plugin.setup(host.ctx);

    try {
      await host.runCommand(
        "parent-root",
        "plan Parent invariant: keep API v2 stable",
      );
      await host.runCommand(
        "parent-root",
        "pin Parent pin: strict UTC timestamps",
      );

      // L2: First lookup throws transiently -> fails open without poisoning parentIdCache!
      const evFail = host.makeContextEvent("child-active", [
        { role: "user", content: [{ type: "text", text: "First turn" }] },
      ]);
      await host.runContext(evFail);
      expect(evFail.system.length).toBe(1);

      // Second lookup succeeds and inherits parent Zones 2-3!
      const evRecover = host.makeContextEvent("child-active", [
        { role: "user", content: [{ type: "text", text: "Second turn" }] },
      ]);
      await host.runContext(evRecover);
      expect(evRecover.system.map((p) => p.text).join("\n")).toContain(
        "Parent invariant: keep API v2 stable",
      );

      // L3: /cairn inspect command on inactive child also shows inherited parent context
      const cmdInspectIdle = await host.runCommand("child-active", "inspect");
      expect(cmdInspectIdle).toContain('from parent session "parent-root"');
      expect(cmdInspectIdle).toContain("Parent pin: strict UTC timestamps");

      // M2: Child activates its own cairn state (e.g. cairn_pin) -> MUST keep BOTH inherited parent AND own state!
      await host.runTool("child-active", "cairn_pin", {
        content: "Child local finding: cache TTL 60s",
      });
      const evActiveChild = host.makeContextEvent("child-active", [
        { role: "user", content: [{ type: "text", text: "Third turn" }] },
      ]);
      await host.runContext(evActiveChild);
      const activeSys = evActiveChild.system.map((p) => p.text).join("\n");
      expect(activeSys).toContain("Parent invariant: keep API v2 stable");
      expect(activeSys).toContain("Parent pin: strict UTC timestamps");
      expect(JSON.stringify(evActiveChild.messages)).toContain(
        "Child local finding: cache TTL 60s",
      );

      // Both cairn_inspect tool and /cairn inspect command still show inherited parent context alongside own state
      const toolInspectActive = await host.runTool(
        "child-active",
        "cairn_inspect",
        {},
      );
      expect(toolInspectActive).toContain("Child local finding: cache TTL 60s");
      expect(toolInspectActive).toContain(
        'Inherited Parent Context (read-only from "parent-root")',
      );
      expect(toolInspectActive).toContain("Parent pin: strict UTC timestamps");

      const cmdInspectActive = await host.runCommand("child-active", "");
      expect(cmdInspectActive).toContain(
        'Inherited Parent Context (read-only from "parent-root")',
      );
    } finally {
      await dispose?.();
    }
  });

  test("Zone 4 pressure nudge: zero in human mode, wakes idle autonomous session mid-tool-loop, preserves byte-identical KV-cache prefix, resets on close/compaction, and respects 0 opt-out", async () => {
    const clock = new ManualClock(1_700_200_000_000);

    // 1. Human mode: zero nudge and zero storage writes even above threshold
    const humanHost = createFakeHost();
    const humanPlugin = createCairnPlugin({
      clock,
      optionsOverride: {
        controllerMode: "human",
        autoMask: false,
        budget: { compactionThreshold: 400, zone4NudgeThreshold: 250 },
      },
    });
    const disposeHuman = await humanPlugin.setup(humanHost.ctx);
    try {
      const ev = humanHost.makeContextEvent("human-nudge", [
        {
          role: "user",
          content: [
            { type: "text", text: `Heavy prompt:\n${"H".repeat(1_500)}` },
          ],
        },
      ]);
      await humanHost.runContext(ev);
      expect(JSON.stringify(ev.messages)).not.toContain("<cairn_advisory>");
      expect(humanHost.storage.size).toBe(0);
    } finally {
      await disposeHuman?.();
    }

    // 2. Idle autonomous session with zero prior /cairn commands:
    //    - stays zero-storage below threshold
    //    - wakes up and anchors nudge onto brand-new tool-result mid-tool-loop
    //    - keeps prefix through anchored turn 100% byte-identical across subsequent turns (once per task!)
    //    - resets after cairn_close_task and after compaction
    const autoHost = createFakeHost();
    const autoPlugin = createCairnPlugin({
      clock,
      optionsOverride: {
        controllerMode: "autonomous",
        autoMask: false,
        budget: { compactionThreshold: 400, zone4NudgeThreshold: 250 },
      },
    });
    const disposeAuto = await autoPlugin.setup(autoHost.ctx);
    try {
      // Turn 1: below threshold -> zero storage writes
      const smallMsgs: SessionRequestMessage[] = [
        {
          role: "user",
          content: [{ type: "text", text: "Audit billing.ts" }],
        },
      ];
      const evSmall = autoHost.makeContextEvent("auto-nudge", smallMsgs);
      await autoHost.runContext(evSmall);
      expect(autoHost.storage.size).toBe(0);
      expect(JSON.stringify(evSmall.messages)).not.toContain(
        "<cairn_advisory>",
      );

      // Turn 2: mid-tool-loop heavy tool-result crosses 250-token threshold
      const crossedMsgs: SessionRequestMessage[] = [
        ...smallMsgs,
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              id: "tc-oc-1",
              name: "read",
              input: { path: "billing.ts" },
            },
          ],
        } as unknown as SessionRequestMessage,
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              id: "tc-oc-1",
              name: "read",
              result: {
                type: "text",
                value: `FILE_DATA:\n${"F".repeat(1_400)}`,
              },
            },
          ],
        } as unknown as SessionRequestMessage,
      ];
      // Early tool message (only 2 msgs after U0): defers nudge to avoid prompt-injection
      // filtering inside tool outputs (stays zero-storage on idle session!)
      const evEarlyTool = autoHost.makeContextEvent(
        "auto-nudge",
        structuredClone(crossedMsgs),
      );
      await autoHost.runContext(evEarlyTool);
      expect(autoHost.storage.size).toBe(0);
      expect(JSON.stringify(evEarlyTool.messages)).not.toContain(
        "<cairn_advisory>",
      );

      // Long single-prompt tool loop (6+ post-user messages): falls back to anchoring on
      // the brand-new tool message without mutating earlier cached turns!
      const longLoopMsgs: SessionRequestMessage[] = [
        ...crossedMsgs,
        {
          role: "assistant",
          content: [
            { type: "tool-call", id: "tc-oc-2", name: "read", input: {} },
          ],
        } as unknown as SessionRequestMessage,
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              id: "tc-oc-2",
              name: "read",
              result: { type: "text", value: "STEP_2" },
            },
          ],
        } as unknown as SessionRequestMessage,
        {
          role: "assistant",
          content: [
            { type: "tool-call", id: "tc-oc-3", name: "read", input: {} },
          ],
        } as unknown as SessionRequestMessage,
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              id: "tc-oc-3",
              name: "read",
              result: { type: "text", value: "STEP_3" },
            },
          ],
        } as unknown as SessionRequestMessage,
      ];
      const evCrossed = autoHost.makeContextEvent(
        "auto-nudge",
        structuredClone(longLoopMsgs),
      );
      await autoHost.runContext(evCrossed);
      expect(evCrossed.messages).toHaveLength(7);
      // Prior messages [0..5] are untouched (zero cache bust!)
      for (let i = 0; i < 6; i += 1) {
        expect(JSON.stringify(evCrossed.messages[i])).not.toContain(
          "<cairn_advisory>",
        );
      }
      // Brand-new tool message (index 6) carries autonomous nudge + single-turn subagent sub-phase hint
      const toolTailStr = JSON.stringify(evCrossed.messages[6]);
      expect(toolTailStr).toContain("<cairn_advisory>");
      expect(toolTailStr).toContain("cairn_pin");
      expect(toolTailStr).toContain("cairn_supersede_pin");
      expect(toolTailStr).toContain("cairn_close_task");
      expect(toolTailStr).toContain(
        "single-turn investigation or subagent run",
      );

      // Next step in SAME task: another tool call without closing yet
      const nextMsgs: SessionRequestMessage[] = [
        ...longLoopMsgs,
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              id: "tc-oc-4",
              name: "read",
              input: { path: "pricing.ts" },
            },
          ],
        } as unknown as SessionRequestMessage,
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              id: "tc-oc-4",
              name: "read",
              result: {
                type: "text",
                value: `MORE_DATA:\n${"M".repeat(800)}`,
              },
            },
          ],
        } as unknown as SessionRequestMessage,
      ];
      const evNext = autoHost.makeContextEvent(
        "auto-nudge",
        structuredClone(nextMsgs),
      );
      await autoHost.runContext(evNext);
      expect(evNext.messages).toHaveLength(9);
      // Prefix [0..6] is 100% BYTE-IDENTICAL to previous turn -> 100% KV-cache HIT!
      expect(JSON.stringify(evNext.messages.slice(0, 7))).toBe(
        JSON.stringify(evCrossed.messages),
      );
      // Latest tool result does NOT get spammed with a second nudge!
      expect(JSON.stringify(evNext.messages[8])).not.toContain(
        "<cairn_advisory>",
      );

      // Model closes Task 1 -> Task 2 resets nudge state and can nudge again
      await autoHost.runTool("auto-nudge", "cairn_close_task", {
        stubLine: "Completed billing audit",
      });
      const task2Msgs: SessionRequestMessage[] = [
        ...nextMsgs,
        {
          role: "user",
          content: [
            {
              type: "text",
              text: `Task 2 heavy prompt:\n${"T".repeat(1_400)}`,
            },
          ],
        },
      ];
      const evTask2 = autoHost.makeContextEvent(
        "auto-nudge",
        structuredClone(task2Msgs),
      );
      await autoHost.runContext(evTask2);
      expect(evTask2.messages).toHaveLength(1);
      const task2MsgStr = JSON.stringify(evTask2.messages[0]);
      expect(task2MsgStr).toContain("<cairn_advisory>");
      // User-boundary nudge omits the single-turn tool-fallback subagent addendum
      expect(task2MsgStr).not.toContain(
        "single-turn investigation or subagent run",
      );
      expect(evTask2.system.map((p) => p.text).join("\n")).toContain(
        "Completed billing audit",
      );

      // Rolling-progress [MODEL] pin hygiene: once >= 3 active [MODEL] pins exist,
      // cairn_pin and cairn_close_task surface exact [MODEL] pin IDs (excluding human pins)
      await autoHost.runCommand(
        "auto-nudge",
        "pin Human pin excluded from MODEL list",
      );
      const pin1Out = await autoHost.runTool("auto-nudge", "cairn_pin", {
        content: "Progress snapshot 1",
      });
      expect(pin1Out).not.toContain("Active [MODEL] pins");
      await autoHost.runTool("auto-nudge", "cairn_pin", {
        content: "Progress snapshot 2",
      });
      const pin3Out = await autoHost.runTool("auto-nudge", "cairn_pin", {
        content: "Progress snapshot 3",
      });
      expect(pin3Out).toContain("Active [MODEL] pins (3):");
      expect(pin3Out).toContain("cairn_supersede_pin");
      expect(pin3Out).not.toContain("Human pin excluded from MODEL list");
      const closeOut = await autoHost.runTool(
        "auto-nudge",
        "cairn_close_task",
        { stubLine: "Closed task with 3 MODEL pins" },
      );
      expect(closeOut).toContain("Active [MODEL] pins (3):");

      // Downgrading to "reversible" omits the cairn_supersede_pin hygiene tip on cairn_close_task
      await autoHost.runCommand("auto-nudge", "controller reversible");
      const closeInRev = await autoHost.runTool(
        "auto-nudge",
        "cairn_close_task",
        { stubLine: "Closed in reversible mode" },
      );
      expect(closeInRev).not.toContain("Active [MODEL] pins");
      await autoHost.runCommand("auto-nudge", "controller autonomous");

      // Compaction resets anchored nudge cursor cleanly
      await autoHost.runCompaction("auto-nudge");
      const postCompactEv = autoHost.makeContextEvent("auto-nudge", [
        {
          role: "user",
          content: [{ type: "text", text: "Short post-compaction message" }],
        },
      ]);
      await autoHost.runContext(postCompactEv);
      expect(JSON.stringify(postCompactEv.messages)).not.toContain(
        "<cairn_advisory>",
      );
    } finally {
      await disposeAuto?.();
    }

    // 3. Explicit zone4NudgeThreshold: 0 disables nudges completely in autonomous mode
    const optOutHost = createFakeHost();
    const optOutPlugin = createCairnPlugin({
      clock,
      optionsOverride: {
        controllerMode: "autonomous",
        autoMask: false,
        budget: { compactionThreshold: 400, zone4NudgeThreshold: 0 },
      },
    });
    const disposeOptOut = await optOutPlugin.setup(optOutHost.ctx);
    try {
      const ev = optOutHost.makeContextEvent("opt-out-nudge", [
        {
          role: "user",
          content: [
            { type: "text", text: `Heavy prompt:\n${"Z".repeat(1_500)}` },
          ],
        },
      ]);
      await optOutHost.runContext(ev);
      expect(JSON.stringify(ev.messages)).not.toContain("<cairn_advisory>");
      expect(optOutHost.storage.size).toBe(0);
    } finally {
      await disposeOptOut?.();
    }

    // 4. Mid-task downgrade autonomous -> human clears anchored nudge, non-nudgeable JSON tool tail
    //    stays zero-storage on idle sessions, and nudge-awakened child never shadows parent from grandchild
    const parents = new Map<string, string | undefined>([
      ["child-nudged", "parent-with-plan"],
      ["grandchild", "child-nudged"],
    ]);
    const edgeHost = createFakeHost({ parents });
    const edgePlugin = createCairnPlugin({
      clock,
      optionsOverride: {
        controllerMode: "autonomous",
        autoMask: false,
        budget: { compactionThreshold: 400, zone4NudgeThreshold: 250 },
      },
    });
    const disposeEdge = await edgePlugin.setup(edgeHost.ctx);
    try {
      // Non-nudgeable JSON-only tool tail on idle session does NOT wake storage
      const jsonOnlyEv = edgeHost.makeContextEvent("idle-json-tail", [
        { role: "user", content: [{ type: "text", text: "Run query" }] },
        {
          role: "assistant",
          content: [{ type: "tool-call", id: "tc-j", name: "sql", input: {} }],
        } as unknown as SessionRequestMessage,
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              id: "tc-j",
              name: "sql",
              result: { type: "json", value: { blob: "J".repeat(1_600) } },
            },
          ],
        } as unknown as SessionRequestMessage,
      ]);
      await edgeHost.runContext(jsonOnlyEv);
      expect(edgeHost.storage.size).toBe(0);

      // Parent has Living Plan; child wakes up solely for a Zone 4 nudge (no own Zones 2-3);
      // grandchild MUST still inherit parent's Living Plan (no shadowing!)
      await edgeHost.runCommand(
        "parent-with-plan",
        "plan Root invariant: preserve parent plan",
      );
      const childHeavy: SessionRequestMessage[] = [
        {
          role: "user",
          content: [
            { type: "text", text: `Child heavy task:\n${"C".repeat(1_400)}` },
          ],
        },
      ];
      const evChild = edgeHost.makeContextEvent(
        "child-nudged",
        structuredClone(childHeavy),
      );
      await edgeHost.runContext(evChild);
      expect(JSON.stringify(evChild.messages)).toContain("<cairn_advisory>");
      expect(evChild.system.map((p) => p.text).join("\n")).toContain(
        "Root invariant: preserve parent plan",
      );

      const evGrandchild = edgeHost.makeContextEvent("grandchild", [
        { role: "user", content: [{ type: "text", text: "Grandchild turn" }] },
      ]);
      await edgeHost.runContext(evGrandchild);
      expect(evGrandchild.system.map((p) => p.text).join("\n")).toContain(
        "Root invariant: preserve parent plan",
      );

      // Downgrade child-nudged to human -> stale autonomous nudge immediately disappears & clears cursor
      await edgeHost.runCommand("child-nudged", "controller human");
      const evChildAfterHuman = edgeHost.makeContextEvent("child-nudged", [
        ...structuredClone(childHeavy),
        { role: "user", content: [{ type: "text", text: "Human follow-up" }] },
      ]);
      await edgeHost.runContext(evChildAfterHuman);
      expect(JSON.stringify(evChildAfterHuman.messages)).not.toContain(
        "<cairn_advisory>",
      );

      // Adding a human pin after downgrade does NOT resurrect the stale autonomous nudge
      await edgeHost.runCommand("child-nudged", "pin Human pin in child");
      const evChildAfterPin = edgeHost.makeContextEvent("child-nudged", [
        ...structuredClone(childHeavy),
        { role: "user", content: [{ type: "text", text: "Human follow-up" }] },
        { role: "user", content: [{ type: "text", text: "After pin" }] },
      ]);
      await edgeHost.runContext(evChildAfterPin);
      expect(JSON.stringify(evChildAfterPin.messages)).toContain(
        "Human pin in child",
      );
      expect(JSON.stringify(evChildAfterPin.messages)).not.toContain(
        "<cairn_advisory>",
      );
    } finally {
      await disposeEdge?.();
    }
  });
});

describe("child inheritance snapshot per child task (R4-05)", () => {
  /** The inherited (parent) system parts a child request carried, as one string. */
  const inheritedParts = (event: { system: readonly { text: string }[] }) =>
    event.system
      .map((p) => p.text)
      .filter((t) => t.includes("inherited read-only from parent session"))
      .join("\n---\n");

  test("a parent pin never rewrites the child's inherited Zones 2–3 mid-task; the child re-takes them at its task boundary and after a restart", async () => {
    const clock = new ManualClock(9_000_000);
    const parents = new Map<string, string | undefined>([
      ["child-snap", "parent-snap"],
    ]);
    const host = createFakeHost({ parents });
    const plugin = createCairnPlugin({ clock });
    const dispose = await plugin.setup(host.ctx);
    const turns: SessionRequestMessage[] = [
      {
        role: "user",
        content: [{ type: "text", text: "Subtask: audit retries" }],
      },
    ] as unknown as SessionRequestMessage[];
    const childContext = async (extra: string) => {
      turns.push(
        {
          role: "assistant",
          content: [{ type: "text", text: `ok ${extra}` }],
        } as unknown as SessionRequestMessage,
        {
          role: "user",
          content: [{ type: "text", text: extra }],
        } as unknown as SessionRequestMessage,
      );
      const event = host.makeContextEvent("child-snap", turns.slice());
      await host.runContext(event);
      return event;
    };
    try {
      await host.runCommand("parent-snap", "plan Parent plan: ship retries");
      await host.runCommand("parent-snap", "pin PARENT_PIN_ONE");

      // Inactive child: snapshot taken at its first hook.
      const first = host.makeContextEvent("child-snap", turns.slice());
      await host.runContext(first);
      const sys1 = inheritedParts(first);
      expect(sys1).toContain("PARENT_PIN_ONE");

      await host.runCommand("parent-snap", "pin PARENT_PIN_TWO");
      const second = await childContext("step 2");
      expect(inheritedParts(second)).toBe(sys1);

      // The child activates (its own pin): still the same inherited bytes.
      await host.runTool("child-snap", "cairn_pin", { content: "CHILD_PIN" });
      const third = await childContext("step 3");
      expect(inheritedParts(third)).toBe(sys1);
      await host.runCommand("parent-snap", "pin PARENT_PIN_THREE");
      const fourth = await childContext("step 4");
      expect(inheritedParts(fourth)).toBe(sys1);

      // Child task boundary: the snapshot is re-taken.
      await host.runTool("child-snap", "cairn_close_task", {
        stubLine: "Retries audited",
      });
      const fifth = await childContext("next subtask");
      expect(inheritedParts(fifth)).toContain("PARENT_PIN_THREE");
      const sys5 = inheritedParts(fifth);
      await host.runCommand("parent-snap", "pin PARENT_PIN_FOUR");
      expect(inheritedParts(await childContext("step 6"))).toBe(sys5);
    } finally {
      await dispose?.();
    }

    // After a restart (same storage, new plugin) the snapshot is re-taken once.
    const restarted = createCairnPlugin({ clock });
    const disposeRestarted = await restarted.setup(host.ctx);
    try {
      const event = host.makeContextEvent("child-snap", turns.slice());
      await host.runContext(event);
      expect(inheritedParts(event)).toContain("PARENT_PIN_FOUR");
    } finally {
      await disposeRestarted?.();
    }
  });
});

describe("reset fixes (R6-01, R6-03)", () => {
  const msg = (role: "user" | "assistant", text: string) =>
    ({
      role,
      content: [{ type: "text", text }],
    }) as unknown as SessionRequestMessage;

  test("R6-01: a stored cursor whose stream is gone (an interrupted reset) is ignored when the session is opened again", async () => {
    const clock = new ManualClock(1_000);
    const host = createFakeHost();
    const sid = "r6-01-partial-reset";
    const task1 = [
      msg("user", "TASK1 question"),
      msg("assistant", "TASK1 answer"),
    ];
    const all = [...task1, msg("user", "TASK2 question")];
    const first = createCairnPlugin({ clock });
    const disposeFirst = await first.setup(host.ctx);
    await host.runCommand(sid, "plan Two tasks.");
    await host.runContext(host.makeContextEvent(sid, task1.slice()));
    await host.runCommand(sid, "close Task 1 done");
    await host.runContext(host.makeContextEvent(sid, all.slice()));
    await disposeFirst?.();
    // The reset died after removing the stream: only the cursor is left.
    for (const key of [...host.storage.keys()]) {
      if (key.startsWith("cairn:stream")) host.storage.delete(key);
    }
    expect(host.storage.has(`cairn:cursor:${sid}`)).toBe(true);

    const second = createCairnPlugin({ clock });
    const dispose = await second.setup(host.ctx);
    try {
      const idle = host.makeContextEvent(sid, all.slice());
      await host.runContext(idle);
      expect(JSON.stringify(idle.messages)).toContain("TASK1");
      // Waking the session (a pin) opens it afresh: the stale cursor prunes nothing.
      await host.runCommand(sid, "pin something");
      const woken = host.makeContextEvent(sid, all.slice());
      await host.runContext(woken);
      const sent = JSON.stringify(woken.messages);
      expect(sent).toContain("TASK1");
      expect(sent).toContain("TASK2");
    } finally {
      await dispose?.();
    }
  });

  test("R6-03: a parent's /cairn reset drops its idle children's kept snapshots", async () => {
    const parents = new Map<string, string | undefined>([
      ["r6-03-child", "r6-03-parent"],
    ]);
    const host = createFakeHost({ parents });
    const plugin = createCairnPlugin({ clock: new ManualClock(1_000) });
    const dispose = await plugin.setup(host.ctx);
    try {
      await host.runCommand("r6-03-parent", "plan PARENT_PLAN_MARKER");
      await host.runContext(
        host.makeContextEvent("r6-03-parent", [msg("user", "parent work")]),
      );
      await host.runCommand("r6-03-parent", "close parent task");
      const childTurns = [msg("user", "child subtask")];
      const before = host.makeContextEvent("r6-03-child", childTurns.slice());
      await host.runContext(before);
      expect(JSON.stringify(before.system)).toContain("PARENT_PLAN_MARKER");

      await host.runCommand("r6-03-parent", "reset");
      const after = host.makeContextEvent("r6-03-child", childTurns.slice());
      await host.runContext(after);
      expect(JSON.stringify(after.system)).not.toContain("PARENT_PLAN_MARKER");
      expect(JSON.stringify(after.system)).not.toContain("cairn_restore");
    } finally {
      await dispose?.();
    }
  });
});
