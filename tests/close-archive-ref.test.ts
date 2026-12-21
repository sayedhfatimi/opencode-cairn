import { describe, expect, test } from "bun:test";
import { ManualClock } from "@sayedhfatimi/cairn/adapters/memory";
import {
  asStubId,
  makeArchiveRef,
  parseArchiveRef,
} from "@sayedhfatimi/cairn/core";
import { toCairnSessionId } from "../src/ids.js";
import { projectOpenCodeContext } from "../src/projector.js";
import { OpenCodeSummarizer } from "../src/provider-bridge.js";
import { CairnSessionManager } from "../src/session-manager.js";
import { OpenCodeStorageSessionStore } from "../src/storage-store.js";
import { registerCairnTools } from "../src/tools.js";
import {
  assistantMsg,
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
