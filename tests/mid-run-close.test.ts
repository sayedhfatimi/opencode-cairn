import { afterEach, describe, expect, test } from "bun:test";
import type {
  SessionCompaction,
  SessionRequestMessage,
} from "@opencode/plugin/promise/session";
import { ManualClock } from "@sayedhfatimi/cairn/adapters/memory";
import { createCairnPlugin } from "../src/plugin.js";
import {
  assistantMsg,
  assistantToolCallMsg,
  createFakeHost,
  storedEvents,
  toolResultMsg,
  userMsg,
} from "./helpers.js";

// R4-01 (2026-12-24 review): a human `/cairn close` or `/cairn abandon` steered in while a
// run is in flight starts the next task at that run's prompt (Pi's decision K); when that
// prompt opened the active task, the close is refused and nothing changes. A request is
// never projected with no messages.

const REFUSAL =
  "A run that may have started the current task is still in progress; close or abandon it once the run finishes (Esc stops the run).";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) {
    await dispose();
  }
});

async function setup(params?: { readonly omitEvents?: boolean }) {
  const host = createFakeHost(
    params?.omitEvents === true ? { omitEvents: true } : {},
  );
  const plugin = createCairnPlugin({ clock: new ManualClock(1_000) });
  const dispose = await plugin.setup(host.ctx);
  disposers.push(async () => {
    await dispose?.();
  });
  /** One model step: the step hook, then the context hook; returns what is sent. */
  const step = async (
    sid: string,
    first: boolean,
    messages: SessionRequestMessage[],
  ): Promise<SessionRequestMessage[]> => {
    await host.runStep(sid, first);
    const event = host.makeContextEvent(sid, messages.slice());
    await host.runContext(event);
    return event.messages;
  };
  const restore = (sid: string, ref: string) =>
    host.runTool(sid, "cairn_restore", { archiveRef: ref });
  const refOf = (out: string): string => {
    const ref = out.match(/ref: (cairn:\/\/[^,)\s]+)/)?.[1];
    if (ref === undefined) throw new Error(`close failed: ${out}`);
    return ref;
  };
  return { host, step, restore, refOf };
}

const textOf = (messages: readonly SessionRequestMessage[]): string =>
  JSON.stringify(messages);

const occurrences = (text: string, needle: string): number =>
  text.split(needle).length - 1;

const Q0 = userMsg("Q0");
const A0 = assistantMsg("A0");
const Q1 = userMsg("Q1");
const CALL_READ = assistantToolCallMsg("c1", "read", { path: "a.ts" });
const RESULT_READ = toolResultMsg("c1", "read", "READ-RESULT-1");
const CALL_EDIT = assistantToolCallMsg("c2", "edit", { path: "a.ts" });
const RESULT_EDIT = toolResultMsg("c2", "edit", "EDIT-RESULT-2");

describe("a human close during a run (R4-01)", () => {
  test("T5: a close steered between two steps starts the next task at the run's prompt; the run stays in view and is archived once", async () => {
    const { host, step, restore, refOf } = await setup();
    const sid = "mid-run-t5";
    await host.runCommand(sid, "plan Mid-run close.");
    await step(sid, true, [Q0]);
    await host.runIdle(sid);

    await step(sid, true, [Q0, A0, Q1]);
    await step(sid, false, [Q0, A0, Q1, CALL_READ, RESULT_READ]);
    const ref1 = refOf(await host.runCommand(sid, "close Q0 answered"));

    const sent = await step(sid, false, [
      Q0,
      A0,
      Q1,
      CALL_READ,
      RESULT_READ,
      CALL_EDIT,
      RESULT_EDIT,
    ]);
    expect(sent.length).toBeGreaterThan(0);
    const sentText = textOf(sent);
    expect(sentText.includes('"Q1"')).toBe(true);
    expect(sentText.includes("READ-RESULT-1")).toBe(true);
    expect(sentText.includes("EDIT-RESULT-2")).toBe(true);
    expect(sentText.includes('"Q0"')).toBe(false);

    await step(sid, false, [
      Q0,
      A0,
      Q1,
      CALL_READ,
      RESULT_READ,
      CALL_EDIT,
      RESULT_EDIT,
      assistantMsg("A1-FINAL"),
    ]);
    await host.runIdle(sid);
    await step(sid, true, [
      Q0,
      A0,
      Q1,
      CALL_READ,
      RESULT_READ,
      CALL_EDIT,
      RESULT_EDIT,
      assistantMsg("A1-FINAL"),
      userMsg("Q2"),
    ]);
    const ref2 = refOf(await host.runCommand(sid, "close run 1 done"));

    const archive1 = await restore(sid, ref1);
    expect(archive1.includes("Q0")).toBe(true);
    expect(archive1.includes("A0")).toBe(true);
    expect(archive1.includes("Q1")).toBe(false);
    const archive2 = await restore(sid, ref2);
    for (const text of [
      "Q1",
      "READ-RESULT-1",
      "Calling edit",
      "EDIT-RESULT-2",
      "A1-FINAL",
    ]) {
      expect(occurrences(archive2, text)).toBe(1);
    }
  });

  test("/cairn abandon during a run behaves as a close", async () => {
    const { host, step } = await setup();
    const sid = "mid-run-abandon";
    await host.runCommand(sid, "plan Mid-run abandon.");
    await step(sid, true, [Q0]);
    await host.runIdle(sid);
    await step(sid, true, [Q0, A0, Q1]);
    await step(sid, false, [Q0, A0, Q1, CALL_READ, RESULT_READ]);
    const out = await host.runCommand(sid, "abandon dead end");
    expect(out.startsWith("[cairn error]")).toBe(false);
    const sent = await step(sid, false, [
      Q0,
      A0,
      Q1,
      CALL_READ,
      RESULT_READ,
      CALL_EDIT,
      RESULT_EDIT,
    ]);
    expect(textOf(sent).includes("EDIT-RESULT-2")).toBe(true);
    expect(textOf(sent).includes('"Q1"')).toBe(true);
  });

  test("the run's prompt opened the active task: the close is refused and nothing changes", async () => {
    const { host, step, refOf } = await setup();
    const sid = "mid-run-refused";
    await host.runCommand(sid, "plan Mid-run refusal.");
    await step(sid, true, [Q0]);
    await host.runIdle(sid);
    await step(sid, true, [Q0, A0]);
    await host.runIdle(sid);
    refOf(await host.runCommand(sid, "close Q0 answered"));

    // The next run's prompt Q1 opens the active task.
    await step(sid, true, [Q0, A0, Q1]);
    await step(sid, false, [Q0, A0, Q1, CALL_READ, RESULT_READ]);
    const before = [...host.storage.entries()].map(([k, v]) => [
      k,
      JSON.stringify(v),
    ]);
    const out = await host.runCommand(sid, "close too early");
    expect(out).toBe(`[cairn error] ${REFUSAL}`);
    const after = [...host.storage.entries()].map(([k, v]) => [
      k,
      JSON.stringify(v),
    ]);
    expect(after).toEqual(before);
    const abandon = await host.runCommand(sid, "abandon too early");
    expect(abandon).toBe(`[cairn error] ${REFUSAL}`);

    const sent = await step(sid, false, [
      Q0,
      A0,
      Q1,
      CALL_READ,
      RESULT_READ,
      CALL_EDIT,
      RESULT_EDIT,
    ]);
    expect(textOf(sent).includes('"Q1"')).toBe(true);
    expect(textOf(sent).includes("EDIT-RESULT-2")).toBe(true);
  });

  test("right after a compaction (the task starts at the checkpoint): refused, and the next request is never empty", async () => {
    const { host, step } = await setup();
    const sid = "mid-run-after-compaction";
    await host.runCommand(sid, "plan Mid-run close after a compaction.");
    await step(sid, true, [Q0]);
    await host.runIdle(sid);
    await step(sid, true, [Q0, A0, Q1]);
    await step(sid, false, [Q0, A0, Q1, CALL_READ, RESULT_READ]);
    // OpenCode compacts inside the run's step.
    await host.runCompaction(
      host.makeContextEvent(sid, [
        Q0,
        A0,
        Q1,
        CALL_READ,
        RESULT_READ,
      ]) as unknown as SessionCompaction,
    );
    const checkpoint = userMsg("<conversation-checkpoint>S");
    await step(sid, false, [checkpoint]);
    const out = await host.runCommand(sid, "close after compaction");
    expect(out).toBe(`[cairn error] ${REFUSAL}`);
    const sent = await step(sid, false, [checkpoint, CALL_EDIT, RESULT_EDIT]);
    expect(sent.length).toBeGreaterThan(0);
    expect(textOf(sent).includes("EDIT-RESULT-2")).toBe(true);
    expect(textOf(sent).includes("conversation-checkpoint")).toBe(true);
  });

  test("a run reported busy only by the event stream (no first step seen): the prompt is read off the list", async () => {
    const { host, refOf, restore } = await setup();
    const sid = "mid-run-events-only";
    await host.runCommand(sid, "plan Busy from events.");
    const context = async (messages: SessionRequestMessage[]) => {
      const event = host.makeContextEvent(sid, messages.slice());
      await host.runContext(event);
      return event.messages;
    };
    await context([Q0, A0, Q1, CALL_READ, RESULT_READ]);
    await host.emitEvent({
      type: "session.status",
      data: { sessionID: sid, status: { type: "busy" } },
    });
    const ref1 = refOf(await host.runCommand(sid, "close Q0 answered"));
    const sent = await context([
      Q0,
      A0,
      Q1,
      CALL_READ,
      RESULT_READ,
      CALL_EDIT,
      RESULT_EDIT,
    ]);
    expect(textOf(sent).includes('"Q1"')).toBe(true);
    expect(textOf(sent).includes('"Q0"')).toBe(false);
    expect((await restore(sid, ref1)).includes("Q1")).toBe(false);
  });

  test("a steered message after a tool result is not taken for the run's prompt", async () => {
    const { host, step, refOf, restore } = await setup();
    const sid = "mid-run-steer";
    await host.runCommand(sid, "plan Steering.");
    await host.emitEvent({
      type: "session.status",
      data: { sessionID: sid, status: { type: "busy" } },
    });
    const steer = userMsg("STEER also check b.ts");
    // No first step seen (the plugin started mid-run): the list is read.
    await step(sid, false, [Q0, A0, Q1, CALL_READ, RESULT_READ, steer]);
    const ref1 = refOf(await host.runCommand(sid, "close Q0 answered"));
    const archive1 = await restore(sid, ref1);
    expect(archive1.includes("Q1")).toBe(false);
    expect(archive1.includes("STEER")).toBe(false);
  });

  test("a run that ended (idle hook, or an interrupted or failed execution) closes as an idle close", async () => {
    for (const end of ["idle", "interrupted", "failed", "status-idle"]) {
      const { host, step, refOf, restore } = await setup();
      const sid = `mid-run-ended-${end}`;
      await host.runCommand(sid, "plan Ended runs.");
      await step(sid, true, [Q0, A0, Q1, CALL_READ, RESULT_READ]);
      if (end === "idle") {
        await host.runIdle(sid);
      } else if (end === "status-idle") {
        await host.emitEvent({
          type: "session.status",
          data: { sessionID: sid, status: { type: "idle" } },
        });
      } else {
        await host.emitEvent({
          type: `session.execution.${end}`,
          data: { sessionID: sid, reason: "user", error: {} },
        });
      }
      const ref = refOf(await host.runCommand(sid, "close all"));
      // An idle close archives the whole observed list, the run included.
      expect((await restore(sid, ref)).includes("READ-RESULT-1")).toBe(true);
    }
  });

  test("a late idle event from the previous run does not end the run in flight (F2)", async () => {
    const { host, step, restore, refOf } = await setup();
    const sid = "mid-run-late-idle";
    await host.runCommand(sid, "plan Late idle.");
    await step(sid, true, [Q0]);
    await host.runIdle(sid);
    await step(sid, true, [Q0, A0, Q1]);
    await step(sid, false, [Q0, A0, Q1, CALL_READ, RESULT_READ]);
    // Run 1's stream idle arrives only now, stamped before run 2 started.
    await host.emitEvent({
      type: "session.status",
      created: 999,
      data: { sessionID: sid, status: { type: "idle" } },
    });
    const ref1 = refOf(await host.runCommand(sid, "close Q0 answered"));
    const full = [Q0, A0, Q1, CALL_READ, RESULT_READ, CALL_EDIT, RESULT_EDIT];
    const sent = await step(sid, false, full);
    expect(textOf(sent).includes("EDIT-RESULT-2")).toBe(true);
    await step(sid, false, [...full, assistantMsg("A1-FINAL")]);
    await host.runIdle(sid);
    await step(sid, true, [...full, assistantMsg("A1-FINAL"), userMsg("Q2")]);
    const ref2 = refOf(await host.runCommand(sid, "close run done"));
    const archives = (await restore(sid, ref1)) + (await restore(sid, ref2));
    expect(occurrences(archives, "EDIT-RESULT-2")).toBe(1);
    expect(archives.split("\n").filter((line) => line === "Q1")).toHaveLength(
      1,
    );
  });

  test("a late busy event after the run ended does not start a run (F2 mirror)", async () => {
    const { host, step, restore, refOf } = await setup();
    const sid = "mid-run-late-busy";
    await host.runCommand(sid, "plan Late busy.");
    await step(sid, true, [Q0, A0, Q1, CALL_READ, RESULT_READ]);
    await host.runIdle(sid);
    await host.emitEvent({
      type: "session.status",
      created: 999,
      data: { sessionID: sid, status: { type: "busy" } },
    });
    // An idle close: the whole observed list is archived, the run included.
    const ref = refOf(await host.runCommand(sid, "close all"));
    expect((await restore(sid, ref)).includes("READ-RESULT-1")).toBe(true);
  });

  test("a host without an event stream still loads the plugin and closes", async () => {
    const { host, step, refOf } = await setup({ omitEvents: true });
    const sid = "mid-run-no-events";
    await host.runCommand(sid, "plan No events.");
    await step(sid, true, [Q0, A0]);
    await host.runIdle(sid);
    refOf(await host.runCommand(sid, "close done"));
  });

  test("a close the host reported no run for, then a step with no new prompt: the request is never empty (the closed task stays pruned)", async () => {
    const { host } = await setup({ omitEvents: true });
    const sid = "mid-run-unseen";
    await host.runCommand(sid, "plan Unseen run.");
    const context = async (messages: SessionRequestMessage[]) => {
      const event = host.makeContextEvent(sid, messages.slice());
      await host.runContext(event);
      return event.messages;
    };
    await context([Q0, A0, Q1, CALL_READ, RESULT_READ]);
    await host.runCommand(sid, "close no run seen");
    const sent = await context([
      Q0,
      A0,
      Q1,
      CALL_READ,
      RESULT_READ,
      CALL_EDIT,
      RESULT_EDIT,
    ]);
    expect(sent.length).toBeGreaterThan(0);
    expect(textOf(sent)).toContain("[Task boundary");
    expect(textOf(sent).includes('"Q1"')).toBe(false);
  });

  test("a mid-run close records no event twice", async () => {
    const { host, step, refOf } = await setup();
    const sid = "mid-run-once";
    await host.runCommand(sid, "plan Once.");
    await step(sid, true, [Q0]);
    await host.runIdle(sid);
    await step(sid, true, [Q0, A0, Q1]);
    await step(sid, false, [Q0, A0, Q1, CALL_READ, RESULT_READ]);
    refOf(await host.runCommand(sid, "close Q0 answered"));
    await step(sid, false, [
      Q0,
      A0,
      Q1,
      CALL_READ,
      RESULT_READ,
      CALL_EDIT,
      RESULT_EDIT,
    ]);
    const events =
      storedEvents<{
        readonly type: string;
        readonly turnIds?: readonly string[];
      }>(host.storage, sid) ?? [];
    const withdrawn = new Set(
      events
        .filter((e) => e.type === "TurnsWithdrawn")
        .flatMap((e) => [...(e.turnIds ?? [])]),
    );
    const live = events.filter(
      (e) =>
        e.type === "TurnRecorded" &&
        !withdrawn.has(
          (e as unknown as { turnGroup: { turnId: string } }).turnGroup.turnId,
        ),
    );
    const texts = live.map((e) =>
      JSON.stringify((e as unknown as { turnGroup: unknown }).turnGroup),
    );
    expect(texts.filter((t) => t.includes('"Q1"')).length).toBe(1);
    expect(texts.filter((t) => t.includes("READ-RESULT-1")).length).toBe(1);
  });
});

describe("run tracker times", () => {
  test("a late end event never moves the last end back, so an older busy stays ignored", async () => {
    const { RunTracker } = await import("../src/run-state.js");
    const tracker = new RunTracker(8, () => 5_000);
    tracker.ended("s", 2_000);
    tracker.ended("s", 1_000);
    tracker.busy("s", 1_500);
    expect(tracker.inFlight("s")).toBe(false);
    tracker.busy("s", 2_500);
    expect(tracker.inFlight("s")).toBe(true);
  });
});
