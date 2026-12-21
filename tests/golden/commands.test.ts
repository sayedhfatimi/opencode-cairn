import { describe, test } from "bun:test";
import { dump, expectGolden, userMsg } from "../helpers.js";
import {
  buildRichSession,
  runContextDump,
  setupGoldenHost,
  useDeterministicRuntime,
} from "./scenario.js";

useDeterministicRuntime();

describe("golden: /cairn command output", () => {
  test("help, bare /cairn, usage errors and unknown subcommands on an inactive session", async () => {
    const harness = await setupGoldenHost();
    const sid = "oc-gold-cmd-idle";
    const inputs = [
      "help",
      "",
      "   ",
      "inspect",
      "status",
      "plan",
      "pin",
      "unpin",
      "lesson",
      "close",
      "abandon",
      "restore",
      "approve",
      "reject",
      "mode",
      "mode maybe",
      "controller",
      "controller robot",
      "cold-cache",
      "cold-cache warm",
      "unpin pin-x",
      "approve prop-x",
      "reject prop-x",
      "mask",
      "ack",
      "restore cairn://oc-gold-cmd-idle/task-1",
      "restore not-a-ref",
      "HELP",
      "frobnicate now",
      "reset",
    ];
    for (const text of inputs) {
      harness.log.push({
        step: `/cairn ${text}`,
        output: await harness.host.runCommand(sid, text),
      });
    }
    harness.log.push({
      step: "storage keys after idle commands",
      output: [...harness.host.storage.keys()].sort(),
    });
    await harness.cleanup();
    expectGolden("commands-idle.golden", dump(harness.log));
  });

  test("every subcommand's output on an active session, including inspect with all sections", async () => {
    const harness = await setupGoldenHost();
    const sid = "oc-gold-cmd";
    const { allMessages } = await buildRichSession(harness, sid);
    const cmd = async (text: string) => {
      const output = await harness.host.runCommand(sid, text);
      harness.log.push({ step: `/cairn ${text}`, output });
      return output;
    };
    await runContextDump(harness, sid, allMessages);
    await cmd("inspect");
    await cmd("");
    const proposals = [
      ...(await cmd("inspect")).matchAll(/ {2}- (prop-[^\s(]+) \(/g),
    ].map((m) => m[1]);
    await cmd(`approve ${proposals[0]}`);
    await harness.host.runTool(sid, "cairn_propose_lesson", {
      content: "Lesson to reject.",
    });
    const pending = [
      ...(await cmd("status")).matchAll(/ {2}- (prop-[^\s(]+) \(/g),
    ].map((m) => m[1]);
    await cmd(`reject ${pending[0]}`);
    await cmd(
      "plan Revised plan with a much longer body that exceeds the one hundred character preview limit of the inspect output.",
    );
    const pins = [
      ...(await cmd("inspect")).matchAll(/ {2}- (pin-[^\s:[]+)/g),
    ].map((m) => m[1]);
    await cmd(`unpin ${pins[0]}`);
    await cmd("mask");
    await cmd("mode strict");
    await cmd("controller reversible");
    await cmd("cold-cache confirm");
    await cmd("ack");
    await cmd("cold-cache advisory");
    await cmd("controller autonomous");
    await runContextDump(harness, sid, [
      ...allMessages,
      userMsg("One more turn before closing."),
    ]);
    await cmd("abandon Task 3: abandoned by the human");
    await harness.host.runTool(sid, "cairn_propose_pin", {
      content: "Pending at close.",
    });
    await cmd("close Task 4: closed with a pending proposal");
    await cmd("inspect");
    await cmd("reset");
    await cmd("inspect");
    await harness.cleanup();
    expectGolden("commands-active.golden", dump(harness.log));
  });

  test("/cairn mask on an active session with oversized tool outputs", async () => {
    const harness = await setupGoldenHost({
      options: { budget: { minMaskTargetTokens: 10, maskRecencyTurns: 0 } },
    });
    const sid = "oc-gold-mask";
    await harness.host.runCommand(sid, "pin Mask pin.");
    const big = "line of output\n".repeat(1000);
    await runContextDump(harness, sid, [
      userMsg("Read files."),
      {
        role: "assistant",
        content: [
          { type: "tool-call", id: "call-m1", name: "read", input: {} },
        ],
      } as never,
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            id: "call-m1",
            name: "read",
            result: { type: "text", value: big },
          },
        ],
      } as never,
      userMsg("Next."),
    ]);
    harness.log.push({
      step: "/cairn mask",
      output: await harness.host.runCommand(sid, "mask"),
    });
    harness.log.push({
      step: "context after mask",
      output: await runContextDump(harness, sid, [
        userMsg("Read files."),
        {
          role: "assistant",
          content: [
            { type: "tool-call", id: "call-m1", name: "read", input: {} },
          ],
        } as never,
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              id: "call-m1",
              name: "read",
              result: { type: "text", value: big },
            },
          ],
        } as never,
        userMsg("Next."),
        { role: "assistant", content: [{ type: "text", text: "ok" }] } as never,
        userMsg("Again."),
      ]),
    });
    await harness.cleanup();
    expectGolden("commands-mask.golden", dump(harness.log));
  });
});
