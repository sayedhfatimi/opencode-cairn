import { describe, expect, test } from "bun:test";
import { ManualClock } from "@sayedhfatimi/cairn/adapters/memory";
import {
  asStubId,
  makeArchiveRef,
  parseArchiveRef,
} from "@sayedhfatimi/cairn/core";
import { storedTranscriptToRequestMessages } from "../src/host-adapters.js";
import { toCairnSessionId } from "../src/ids.js";
import { createCairnPlugin } from "../src/plugin.js";
import { projectOpenCodeContext } from "../src/projector.js";
import { OpenCodeSummarizer } from "../src/provider-bridge.js";
import { CairnSessionManager } from "../src/session-manager.js";
import { OpenCodeStorageSessionStore } from "../src/storage-store.js";
import { registerCairnTools } from "../src/tools.js";
import {
  assistantMsg,
  createFakeHost,
  createMemoryStorage,
  makeEvent,
  userMsg,
} from "./helpers.js";

type ToolExecute = (
  input: unknown,
  ctx: { readonly sessionID: string },
) => Promise<{ readonly content?: string }>;

async function setUp(sid: string) {
  const { storage } = createMemoryStorage();
  const clock = new ManualClock(1_000);
  const manager = new CairnSessionManager({
    store: new OpenCodeStorageSessionStore(storage),
    summarizer: new OpenCodeSummarizer(),
    pluginOptions: {},
    clock,
  });
  const session = await manager.getOrOpen(sid, "anthropic/claude-sonnet-5-5");
  const res = await projectOpenCodeContext({
    session,
    event: makeEvent(sid, [
      userMsg("Where is the retry budget set?"),
      assistantMsg("ARCHIVED_ANSWER_7731: in config/retry.ts."),
    ]),
    cursor: await manager.loadCursor(sid),
    options: {},
    nowMs: clock.advance(1_000),
  });
  await manager.saveCursor(sid, res.cursor);
  const closedTaskId = session.state.activeTaskId;
  if (closedTaskId === null) throw new Error("expected an active task");
  return { manager, session, closedTaskId };
}

function restoreToolOf(manager: CairnSessionManager): ToolExecute | undefined {
  const tools = new Map<string, ToolExecute>();
  registerCairnTools(
    {
      add(tool: { readonly name: string; readonly execute: ToolExecute }) {
        tools.set(tool.name, tool.execute);
      },
    } as never,
    manager,
  );
  return tools.get("cairn_restore");
}

describe("closeAndAdvanceTask archiveRef", () => {
  test("returns the closed stub's own ArchiveRef when the stub is in state", async () => {
    const sid = "sess/archive/found";
    const { manager, session, closedTaskId } = await setUp(sid);

    const closed = await manager.closeAndAdvanceTask(sid, {
      outcome: "completed",
      stubLine: "Retry budget located",
    });

    const stub = session.state.stubs.get(closed.stubId);
    expect(stub).toBeDefined();
    expect<string | undefined>(closed.archiveRef).toBe(stub?.archiveRefs[0]);
    expect(closed.archiveRef).toBe(
      makeArchiveRef(toCairnSessionId(sid), closedTaskId),
    );
  });

  test("falls back to core's ref for the closed task when the stub is missing from state", async () => {
    const sid = "sess/archive/fallback";
    const { manager, session, closedTaskId } = await setUp(sid);

    // Drive the fallback path: closeTask reports a stubId that state does not hold.
    const realCloseTask = session.closeTask.bind(session);
    session.closeTask = async (options) => ({
      ...(await realCloseTask(options)),
      stubId: asStubId("stub-not-in-state"),
    });

    const closed = await manager.closeAndAdvanceTask(sid, {
      outcome: "completed",
      stubLine: "Retry budget located",
    });

    // Guard: the patched closeTask took effect, so this run took the fallback path.
    expect(session.state.stubs.has(closed.stubId)).toBe(false);
    const expected = makeArchiveRef(toCairnSessionId(sid), closedTaskId);
    expect(closed.archiveRef).toBe(expected);
    expect(parseArchiveRef(closed.archiveRef)).toEqual({
      sessionId: toCairnSessionId(sid),
      taskId: closedTaskId,
    });
    // Identical to the ref core itself wrote on the real stub.
    const realStub = [...session.state.stubs.values()].at(-1);
    expect(realStub?.archiveRefs[0]).toBe(expected);

    // cairn_restore resolves the closed task's archive through the fallback ref.
    const restore = restoreToolOf(manager);
    expect(restore).toBeDefined();
    const out = await restore?.(
      { archiveRef: closed.archiveRef },
      { sessionID: sid },
    );
    expect(out?.content).toContain("ARCHIVED_ANSWER_7731");
    expect(out?.content).not.toContain("[cairn error]");
  });
});

describe("human-mode first close (R4-06)", () => {
  test("archives the transcript cairn had not activated for, so the stub restores it", async () => {
    const host = createFakeHost();
    const plugin = createCairnPlugin({
      clock: new ManualClock(1_000),
      optionsOverride: { controllerMode: "human" },
    });
    const dispose = await plugin.setup(host.ctx);
    try {
      const sid = "sess-human-first-close";
      const task1 = [
        userMsg("Where is the retry budget set?"),
        assistantMsg("UNARCHIVED_ANSWER_5150: in config/retry.ts."),
      ];
      // cairn is not active yet: the hook passes through and writes nothing.
      await host.runContext(host.makeContextEvent(sid, task1.slice()));
      expect(host.storage.size).toBe(0);

      const closeOut = await host.runCommand(sid, "close Retry budget located");
      const ref = closeOut.match(/ref: (cairn:\/\/[^,)\s]+)/)?.[1] ?? "";
      expect(ref).not.toBe("");

      // The next prompt prunes task 1 from the request...
      const next = host.makeContextEvent(sid, [
        ...task1,
        userMsg("[next task]"),
      ]);
      await host.runContext(next);
      expect(JSON.stringify(next.messages)).not.toContain(
        "UNARCHIVED_ANSWER_5150",
      );

      // ...so the stub's ArchiveRef must restore it.
      const restored = await host.runTool(sid, "cairn_restore", {
        archiveRef: ref,
      });
      expect(restored).toContain("Where is the retry budget set?");
      expect(restored).toContain("UNARCHIVED_ANSWER_5150");
    } finally {
      await dispose?.();
    }
  });
});

describe("first close after an OpenCode restart, before any hook (R4-06 follow-up)", () => {
  const TASK1 = [
    userMsg("Where is the retry budget set?"),
    assistantMsg("UNARCHIVED_ANSWER_5150: in config/retry.ts."),
  ];
  /** The same transcript as OpenCode stores it (`ctx.session.context()`). */
  const STORED = [
    { type: "user", id: "m1", text: "Where is the retry budget set?" },
    {
      type: "assistant",
      id: "m2",
      content: [
        { type: "reasoning", text: "hidden" },
        { type: "text", text: "UNARCHIVED_ANSWER_5150: in config/retry.ts." },
      ],
    },
    {
      type: "synthetic",
      id: "m3",
      text: "cairn session: inactive",
      metadata: { cairnControl: true },
    },
  ];

  async function restartThenClose(
    controllerMode: "human" | "autonomous",
    sessionContext?: () => Promise<readonly unknown[]>,
    stubs: readonly string[] = ["Retry budget located"],
  ) {
    const host = createFakeHost(
      sessionContext !== undefined ? { sessionContext } : {},
    );
    const options = { optionsOverride: { controllerMode } } as const;
    const sid = `restart-close-${controllerMode}`;
    const first = createCairnPlugin({
      clock: new ManualClock(1_000),
      ...options,
    });
    const disposeFirst = await first.setup(host.ctx);
    await host.runContext(host.makeContextEvent(sid, TASK1.slice()));
    await disposeFirst?.();

    // OpenCode restarts: same storage, new plugin; the human closes before any hook.
    const second = createCairnPlugin({
      clock: new ManualClock(2_000),
      ...options,
    });
    const dispose = await second.setup(host.ctx);
    try {
      const storageBefore = JSON.stringify([...host.storage.entries()]);
      const closeOuts: string[] = [];
      for (const stub of stubs) {
        closeOuts.push(await host.runCommand(sid, `close ${stub}`));
      }
      const storageChanged =
        JSON.stringify([...host.storage.entries()]) !== storageBefore;
      const refs = closeOuts.map(
        (out) => out.match(/ref: (cairn:\/\/[^,)\s]+)/)?.[1] ?? "",
      );
      const next = host.makeContextEvent(sid, [
        ...TASK1,
        userMsg("[next task]"),
      ]);
      await host.runContext(next);
      const restoredAll: string[] = [];
      for (const ref of refs) {
        restoredAll.push(
          await host.runTool(sid, "cairn_restore", { archiveRef: ref }),
        );
      }
      return {
        sent: JSON.stringify(next.messages),
        restored: restoredAll[0] ?? "",
        restoredAll,
        closeOuts,
        storageChanged,
      };
    } finally {
      await dispose?.();
    }
  }

  for (const mode of ["human", "autonomous"] as const) {
    test(`${mode}: the close archives the host transcript, so what it prunes restores`, async () => {
      const { sent, restored } = await restartThenClose(mode, async () =>
        STORED.slice(),
      );
      expect(sent.includes("UNARCHIVED_ANSWER_5150")).toBe(false);
      expect(restored.includes("Where is the retry budget set?")).toBe(true);
      expect(restored.includes("UNARCHIVED_ANSWER_5150")).toBe(true);
      expect(restored.includes("cairn session: inactive")).toBe(false);
    });

    test(`${mode}: without a host transcript the close is refused and changes nothing`, async () => {
      const { sent, closeOuts, storageChanged } = await restartThenClose(mode);
      expect(closeOuts[0]).toContain("[cairn error]");
      expect(closeOuts[0]).toContain("Send a message first");
      expect(storageChanged).toBe(false);
      expect(sent.includes("UNARCHIVED_ANSWER_5150")).toBe(true);
      expect(sent.includes("[next task]")).toBe(true);
    });

    test(`${mode}: a second close in a row does not archive the host transcript again`, async () => {
      const { restoredAll, closeOuts } = await restartThenClose(
        mode,
        async () => STORED.slice(),
        ["First", "Second"],
      );
      expect(closeOuts[1]?.startsWith("Task completed")).toBe(true);
      expect(restoredAll[0]?.includes("UNARCHIVED_ANSWER_5150")).toBe(true);
      expect(restoredAll[1]?.includes("UNARCHIVED_ANSWER_5150")).toBe(false);
    });
  }
});

describe("stored transcript conversion", () => {
  test("keeps text and finished tool calls with their results; drops reasoning, running tools and /cairn notices", () => {
    const messages = storedTranscriptToRequestMessages([
      { type: "user", text: "Read the config" },
      {
        type: "assistant",
        content: [
          { type: "reasoning", text: "hidden" },
          { type: "text", text: "Reading." },
          {
            type: "tool",
            id: "t1",
            name: "read",
            state: {
              status: "completed",
              input: { path: "cfg" },
              content: [{ type: "text", text: "CONFIG_FILE_CONTENTS" }],
            },
          },
          {
            type: "tool",
            id: "t2",
            name: "bash",
            state: { status: "error", input: {}, error: { message: "boom" } },
          },
          {
            type: "tool",
            id: "t3",
            name: "bash",
            state: { status: "running" },
          },
        ],
      },
      { type: "synthetic", text: "notice", metadata: { cairnControl: true } },
      { type: "system", text: "ignored" },
    ]);
    expect(messages).toEqual([
      { role: "user", content: [{ type: "text", text: "Read the config" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Reading." },
          { type: "tool-call", id: "t1", name: "read", input: { path: "cfg" } },
          { type: "tool-call", id: "t2", name: "bash", input: {} },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            id: "t1",
            name: "read",
            result: { type: "text", value: "CONFIG_FILE_CONTENTS" },
          },
          {
            type: "tool-result",
            id: "t2",
            name: "bash",
            result: { type: "error", value: "boom" },
          },
        ],
      },
    ] as never);
  });
});
