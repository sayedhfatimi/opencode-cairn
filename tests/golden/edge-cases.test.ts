import { describe, setSystemTime, test } from "bun:test";
import type { SessionRequestMessage } from "@opencode/plugin/promise/session";
import { createCairnPlugin } from "../../src/index.js";
import {
  assistantMsg,
  assistantToolCallMsg,
  dump,
  expectGolden,
  toolResultMsg,
  userMsg,
} from "../helpers.js";
import {
  extractArchiveRef,
  GOLDEN_NOW_MS,
  type GoldenHarness,
  runContextDump,
  setupGoldenHost,
  useDeterministicRuntime,
} from "./scenario.js";

useDeterministicRuntime();

const msg = (value: unknown) => value as SessionRequestMessage;

function storedEvents(harness: GoldenHarness, cairnSessionId: string) {
  const stream = harness.host.storage.get(`cairn:stream:${cairnSessionId}`) as
    | { readonly events?: readonly unknown[] }
    | undefined;
  return stream?.events ?? null;
}

describe("golden: edge cases of conversion, ids, nudges, restores and options", () => {
  test("turn conversion: error/empty/string/content/json results, provider metadata, provider-executed and running calls, control markers, slash and empty ids", async () => {
    const harness = await setupGoldenHost({
      options: {
        budget: { compactionThreshold: 200, minMaskTargetTokens: 5 },
      },
    });
    const sid = "oc/slash session";
    await harness.host.runCommand(sid, "pin Edge pin.");
    const big = "error detail line\n".repeat(700);
    const messages: SessionRequestMessage[] = [
      userMsg("Edge-case turn."),
      msg({
        role: "assistant",
        content: [
          { type: "text", text: "Running several tools." },
          {
            type: "tool-call",
            id: "",
            name: "read",
            input: { path: "a" },
            providerMetadata: { anthropic: { cacheControl: "x" } },
          },
          {
            type: "tool-call",
            id: " id/with/slash ",
            name: "grep",
            input: { q: "b" },
            native: { openai: { itemId: "it-1" } },
          },
          {
            type: "tool-call",
            id: "call-web",
            name: "web_search",
            input: {},
            providerExecuted: true,
          },
          { type: "tool-call", id: "call-str", name: "echo", input: {} },
          { type: "tool-call", id: "call-content", name: "view", input: {} },
          { type: "tool-call", id: "call-json", name: "stat", input: {} },
        ],
      }),
      msg({ role: "system", content: [{ type: "effort", level: "high" }] }),
      msg({
        role: "tool",
        content: [
          {
            type: "tool-result",
            id: "",
            name: "read",
            result: { type: "error", value: big },
          },
          {
            type: "tool-result",
            id: " id/with/slash ",
            name: "grep",
            result: { type: "text", value: "" },
          },
        ],
      }),
      msg({
        role: "tool",
        content: [
          {
            type: "tool-result",
            id: "call-str",
            name: "echo",
            result: "plain string result",
          },
          {
            type: "tool-result",
            id: "call-content",
            name: "view",
            result: {
              type: "content",
              value: [
                { type: "text", text: "first part" },
                { type: "image", data: "AAAA" },
                { type: "text", text: "second part" },
              ],
            },
          },
          {
            type: "tool-result",
            id: "call-json",
            name: "stat",
            result: { type: "json", value: { size: 3, ok: true } },
          },
        ],
      }),
      assistantMsg("Tools done."),
      msg({
        role: "assistant",
        content: [
          { type: "text", text: "Starting a long tool." },
          { type: "tool-call", id: "call-run", name: "bash", input: {} },
        ],
      }),
      msg({
        role: "tool",
        content: [
          {
            type: "tool-result",
            id: "call-run",
            name: "bash",
            running: true,
            result: { type: "text", value: "partial" },
          },
        ],
      }),
      userMsg("Interrupted; next prompt."),
      assistantMsg("Ack."),
      userMsg("More."),
      assistantMsg("Still."),
      userMsg("Last."),
    ];
    harness.log.push({
      step: "context",
      output: await runContextDump(
        harness,
        sid,
        messages,
        "anthropic",
        "claude-3-7-sonnet",
      ),
    });
    harness.log.push({
      step: "persisted events",
      output: storedEvents(harness, "oc_slash session"),
    });
    harness.log.push({
      step: "cursor key uses the raw session id",
      output: [...harness.host.storage.keys()].sort(),
    });
    harness.log.push({
      step: "/cairn reset",
      output: await harness.host.runCommand(sid, "reset"),
    });
    harness.log.push({
      step: "storage keys after reset",
      output: [...harness.host.storage.keys()].sort(),
    });
    await harness.cleanup();
    expectGolden("edge-conversion.golden", dump(harness.log));
  });

  test("nudge anchors on string, error and content-array tool results; reversible mode drops a carried cairn_pin nudge", async () => {
    const harness = await setupGoldenHost({
      options: { budget: { zone4NudgeThreshold: 40 } },
    });
    const long = "y".repeat(200);
    const results: Record<string, unknown> = {
      string: `${long} raw`,
      error: { type: "error", value: `${long} failed` },
      content: { type: "content", value: [{ type: "text", text: long }] },
      json: { type: "json", value: { long } },
    };
    for (const [kind, result] of Object.entries(results)) {
      const loop: SessionRequestMessage[] = [userMsg("Single long turn.")];
      for (let i = 0; i < 3; i += 1) {
        loop.push(
          assistantToolCallMsg(`call-${kind}-${i}`, "read", { i }),
          i < 2
            ? toolResultMsg(`call-${kind}-${i}`, "read", long)
            : msg({
                role: "tool",
                content: [
                  {
                    type: "tool-result",
                    id: `call-${kind}-${i}`,
                    name: "read",
                    result,
                  },
                ],
              }),
        );
      }
      harness.log.push({
        step: `nudge on a ${kind} tool result`,
        output: await runContextDump(harness, `oc-gold-nudge-${kind}`, loop),
      });
    }

    const sid = "oc-gold-nudge-rev";
    const base = [userMsg(`Long prompt ${long}`)];
    harness.log.push({
      step: "autonomous nudge",
      output: await runContextDump(harness, sid, base),
    });
    harness.log.push({
      step: "/cairn controller reversible",
      output: await harness.host.runCommand(sid, "controller reversible"),
    });
    harness.log.push({
      step: "reversible context drops the cairn_pin nudge and re-anchors",
      output: await runContextDump(harness, sid, [
        ...base,
        assistantMsg("Ok."),
        userMsg(`Another long prompt ${long}`),
      ]),
    });
    harness.log.push({
      step: "cursor",
      output: harness.host.storage.get(`cairn:cursor:${sid}`),
    });
    await harness.cleanup();
    expectGolden("edge-nudge.golden", dump(harness.log));
  });

  test("Zone 4 envelope with several restored spans (projection path and blocked fallback)", async () => {
    const harness = await setupGoldenHost({
      options: { budget: { coldCacheThresholdTokens: 1 } },
    });
    const sid = "oc-gold-spans";
    const { host } = harness;
    await host.runCommand(sid, "pin Spans pin.");
    await runContextDump(harness, sid, [userMsg("Task A body.")]);
    const refA = extractArchiveRef(await host.runCommand(sid, "close Task A"));
    await runContextDump(harness, sid, [
      userMsg("Task A body."),
      assistantMsg("A done."),
      userMsg("Task B body."),
    ]);
    const refB = extractArchiveRef(await host.runCommand(sid, "close Task B"));
    const messages = [
      userMsg("Task A body."),
      assistantMsg("A done."),
      userMsg("Task B body."),
      assistantMsg("B done."),
      userMsg("Task C body."),
    ];
    await runContextDump(harness, sid, messages);
    for (const ref of [refA, refB, refB]) {
      harness.log.push({
        step: `/cairn restore ${ref}`,
        output: await host.runCommand(sid, `restore ${ref}`),
      });
    }
    harness.log.push({
      step: "projection path",
      output: await runContextDump(harness, sid, messages),
    });
    await host.runCommand(sid, "cold-cache confirm");
    harness.clock.advance(6 * 60 * 1_000);
    harness.log.push({
      step: "blocked fallback",
      output: await runContextDump(harness, sid, [
        ...messages,
        assistantMsg("C working."),
        userMsg("Resume."),
      ]),
    });
    await harness.cleanup();
    expectGolden("edge-restored-spans.golden", dump(harness.log));
  });

  test("human /cairn close syncs the trailing assistant reply from session.context", async () => {
    const harness = await setupGoldenHost({
      host: {
        sessionContext: async () => [
          { type: "user", content: [{ type: "text", text: "Earlier." }] },
          {
            type: "assistant",
            content: [
              { type: "text", text: "Final reply line 1." },
              { type: "reasoning", text: "hidden" },
              { type: "text", text: "Final reply line 2." },
            ],
          },
        ],
      },
    });
    const sid = "oc-gold-trailing";
    await harness.host.runCommand(sid, "pin Trailing pin.");
    await runContextDump(harness, sid, [userMsg("Do the thing.")]);
    harness.log.push({
      step: "/cairn close",
      output: await harness.host.runCommand(sid, "close Thing done"),
    });
    harness.log.push({
      step: "persisted events",
      output: storedEvents(harness, sid),
    });
    harness.log.push({
      step: "cursor",
      output: harness.host.storage.get(`cairn:cursor:${sid}`),
    });
    await harness.cleanup();
    expectGolden("edge-trailing-assistant.golden", dump(harness.log));
  });

  test("inspect labels across controller, cold-cache and nudge settings, and the COLD idle label", async () => {
    const harness = await setupGoldenHost({
      options: { budget: { zone4NudgeThreshold: 0 } },
    });
    const sid = "oc-gold-inspect";
    const { host, log } = harness;
    await host.runCommand(sid, "pin Inspect pin.");
    log.push({ step: "nudge off", output: await host.runCommand(sid, "") });
    await host.runCommand(sid, "controller reversible");
    await host.runCommand(sid, "cold-cache confirm");
    log.push({
      step: "reversible + confirm",
      output: await host.runCommand(sid, "inspect"),
    });
    await host.runCommand(sid, "controller human");
    log.push({
      step: "human",
      output: await host.runCommand(sid, "inspect"),
    });
    await runContextDump(harness, sid, [userMsg("A request.")]);
    log.push({
      step: "warm",
      output: await host.runCommand(sid, "inspect"),
    });
    setSystemTime(new Date(GOLDEN_NOW_MS + 10 * 60 * 1_000));
    log.push({
      step: "cold",
      output: await host.runCommand(sid, "inspect"),
    });
    log.push({
      step: "/cairn ack",
      output: await host.runCommand(sid, "ack"),
    });
    log.push({
      step: "cursor after ack",
      output: host.storage.get(`cairn:cursor:${sid}`),
    });
    log.push({ step: "synthetic notices", output: host.synthetics });
    await harness.cleanup();
    expectGolden("edge-inspect.golden", dump(log));
  });

  test("ctx.options parsing, setCacheAffinity, base system filtering and the system-prompt fallback", async () => {
    const log: Array<{ step: string; output: unknown }> = [];
    const configs: Record<string, unknown> = {
      junk: {
        controllerMode: "robot",
        inheritParentContext: "maybe",
        approvalMode: "provisional",
        coldCacheMode: "confirm",
        budget: {
          maskRecencyTurns: 2.5,
          foo: 1,
          outputReserve: -1,
          lessonsCap: 10,
          zone4NudgeThreshold: 0,
          compactionKeepRecentTurns: 2,
          coldCacheThresholdTokens: Number.NaN,
        },
        defaultContextWindow: -5,
        defaultCacheTTLMs: 0,
        setCacheAffinity: true,
      },
      "array budget": { controllerMode: "reversible", budget: [1, 2] },
      "null budget": { inheritParentContext: "off", budget: null },
      "not an object": "autonomous",
      null: null,
    };
    for (const [label, options] of Object.entries(configs)) {
      const harness = await setupGoldenHost({ host: { options } });
      const sid = `oc-gold-opts-${label.replaceAll(" ", "-")}`;
      await harness.host.runCommand(sid, "pin Options pin.");
      const event = harness.host.makeContextEvent(
        sid,
        [userMsg("Hello.")],
        "openai",
        "gpt-5",
      );
      await harness.host.runContext(event);
      log.push({
        step: label,
        output: {
          inspect: await harness.host.runCommand(sid, "inspect"),
          opened: (storedEvents(harness, sid) ?? [])[0],
          promptCacheKey: event.options.promptCacheKey,
          tools: Object.keys(event.tools ?? {}),
        },
      });
      await harness.cleanup();
    }

    const harness = await setupGoldenHost({
      options: { setCacheAffinity: true },
    });
    const sid = "oc-gold-system";
    await harness.host.runCommand(sid, "plan System plan.");
    const preset = harness.host.makeContextEvent(
      sid,
      [userMsg("Preset key.")],
      "openai",
      "gpt-5",
    );
    preset.options.promptCacheKey = "host-key";
    preset.system = [
      { type: "text", text: "Base part one." },
      {
        type: "text",
        text: "stale cairn zone",
        metadata: { cairnZone: 3 },
      },
      { type: "text", text: "Base part two." },
    ] as typeof preset.system;
    await harness.host.runContext(preset);
    log.push({
      step: "preset promptCacheKey, multi-part system with a stale cairn part",
      output: {
        system: preset.system,
        promptCacheKey: preset.options.promptCacheKey,
        inspect: await harness.host.runCommand(sid, "inspect"),
      },
    });
    const empty = harness.host.makeContextEvent(sid, [
      userMsg("Preset key."),
      assistantMsg("Ok."),
      userMsg("Empty system."),
    ]);
    empty.system = [];
    await harness.host.runContext(empty);
    log.push({
      step: "empty base system (header fallback)",
      output: {
        system: empty.system,
        promptCacheKey: empty.options.promptCacheKey,
        inspect: await harness.host.runCommand(sid, "inspect"),
      },
    });
    await harness.cleanup();
    expectGolden("edge-options.golden", dump(log));
  });

  test("raw tool results, plugin identity, hosts without session.get, and an old cursor driven through projection", async () => {
    const log: Array<{ step: string; output: unknown }> = [];
    const plugin = createCairnPlugin();
    log.push({
      step: "plugin",
      output: { keys: Object.keys(plugin), id: plugin.id },
    });

    const harness = await setupGoldenHost({ host: { omitSessionGet: true } });
    const sid = "oc-gold-raw";
    const ctx = harness.host.toolCtx(sid);
    for (const [name, input] of [
      ["cairn_inspect", {}],
      ["cairn_propose_pin", { content: "" }],
      ["cairn_propose_pin", { content: "Raw pin." }],
      ["cairn_pin", { content: "Raw model pin." }],
      ["cairn_restore", { archiveRef: "cairn://oc-gold-raw/task-x" }],
    ] as const) {
      const tool = harness.host.tools.get(name);
      log.push({
        step: `raw ${name}`,
        output: await tool?.execute(input as never, ctx),
      });
    }
    log.push({
      step: "child without session.get (no inheritance)",
      output: await runContextDump(harness, "oc-gold-raw-child", [
        userMsg("Child."),
      ]),
    });

    const oldSid = "oc-gold-old-cursor";
    await harness.host.runCommand(oldSid, "plan Old cursor plan.");
    await harness.host.ctx.storage.set(`cairn:cursor:${oldSid}`, {
      activeTaskStartIndex: 2,
      syncedMessageCount: 2,
      lastObservedMessageCount: 2,
      pendingBoundaryAdvance: true,
      acknowledgeNextColdCache: false,
      lastModelId: "anthropic/claude-sonnet-4-5",
    });
    log.push({
      step: "context from a v0.2 cursor",
      output: await runContextDump(harness, oldSid, [
        userMsg("Old task."),
        assistantMsg("Old reply."),
        assistantMsg("Closing reply."),
        userMsg("New task after upgrade."),
      ]),
    });
    log.push({
      step: "cursor after projection",
      output: harness.host.storage.get(`cairn:cursor:${oldSid}`),
    });
    log.push({ step: "synthetic notices", output: harness.host.synthetics });
    await harness.cleanup();
    expectGolden("edge-raw.golden", dump(log));
  });
});
