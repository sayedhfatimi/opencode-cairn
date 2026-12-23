import { describe, expect, test } from "bun:test";
import { ManualClock } from "@sayedhfatimi/cairn/adapters/memory";
import {
  asStubId,
  makeArchiveRef,
  parseArchiveRef,
} from "@sayedhfatimi/cairn/core";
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
