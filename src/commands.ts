import {
  APPROVAL_MODES,
  type ArchiveRef,
  asPinId,
  asProposalId,
  COLD_CACHE_MODES,
  CONTROLLER_MODES,
  type ContextSession,
  isOneOf,
  parseArchiveRef,
  type RequestProjection,
} from "@sayedhfatimi/cairn/core";
import { renderInspectionReport } from "./inspection-format.js";
import { classifyOpenCodeSyntheticTurn } from "./opencode-messages.js";
import type { CairnSessionManager } from "./session-manager.js";

/** The /cairn subcommands in help order: name, usage and one-line summary. */
const CAIRN_SUBCOMMANDS: readonly {
  readonly name: string;
  readonly usage: string;
  readonly summary: string;
}[] = [
  {
    name: "inspect",
    usage: "/cairn inspect",
    summary:
      "Show active task, Living Plan, Pins, Lessons, Stubs, and prefix FP",
  },
  {
    name: "plan",
    usage: "/cairn plan <text>",
    summary: "Set or update the Zone 2 Living Plan",
  },
  {
    name: "pin",
    usage: "/cairn pin <text>",
    summary:
      "Pin a settled decision (stays in-place in Zone 4; promotes on close)",
  },
  {
    name: "unpin",
    usage: "/cairn unpin <pinId>",
    summary: "Remove an active Pin",
  },
  {
    name: "lesson",
    usage: "/cairn lesson <text>",
    summary: "Add a durable Lesson (subject to token cap)",
  },
  {
    name: "close",
    usage: "/cairn close <stub summary>",
    summary:
      "Zero-summarization task-boundary prune (resets Zone 4, promotes Pins)",
  },
  {
    name: "abandon",
    usage: "/cairn abandon <stub summary>",
    summary: "Abandon current task and reset Zone 4",
  },
  {
    name: "restore",
    usage: "/cairn restore <cairn://...>",
    summary: "Restore an archived task/turn/tool output into Zone 4",
  },
  {
    name: "approve",
    usage: "/cairn approve <proposalId>",
    summary: "Approve a pending model proposal",
  },
  {
    name: "reject",
    usage: "/cairn reject <proposalId>",
    summary: "Reject a pending model proposal",
  },
  {
    name: "mask",
    usage: "/cairn mask",
    summary: "Run Stage-1 deterministic batch masking on older tool outputs",
  },
  {
    name: "mode",
    usage: "/cairn mode <strict|provisional>",
    summary: "Set epistemic approval mode",
  },
  {
    name: "controller",
    usage: "/cairn controller <human|reversible|autonomous>",
    summary: "Set controller authority mode",
  },
  {
    name: "cold-cache",
    usage: "/cairn cold-cache <advisory|confirm>",
    summary: "Set cold-cache resume guardrail mode",
  },
  {
    name: "ack",
    usage: "/cairn ack",
    summary: "Acknowledge a cold-cache confirmation guardrail",
  },
  {
    name: "reset",
    usage: "/cairn reset",
    summary: "Clear cairn state for this OpenCode session",
  },
];

/** Width of the usage column in the help text. */
const HELP_USAGE_WIDTH = 34;

const HELP_TEXT = [
  "cairn commands (/cairn <subcommand>):",
  ...CAIRN_SUBCOMMANDS.map(
    (c) => `  ${c.usage.padEnd(HELP_USAGE_WIDTH)} ${c.summary}`,
  ),
].join("\n");

/** Description of the `/cairn` command registered with OpenCode. */
export const CAIRN_COMMAND_DESCRIPTION = `Manage cairn 4-zone context pruning (/cairn ${[
  "help",
  ...CAIRN_SUBCOMMANDS.map((c) => c.name),
].join("|")})`;

/** Runs `fn` on the session (opened if needed) under the session lock. */
function withSession<T>(
  manager: CairnSessionManager,
  sessionID: string,
  fn: (session: ContextSession<RequestProjection>) => Promise<T>,
): Promise<T> {
  return manager.runExclusive(sessionID, async () =>
    fn(await manager.getOrOpen(sessionID)),
  );
}

/** Like withSession, but returns `inactiveMessage` without opening an inactive session. */
function withActiveSession(
  manager: CairnSessionManager,
  sessionID: string,
  inactiveMessage: string,
  fn: (session: ContextSession<RequestProjection>) => Promise<string>,
): Promise<string> {
  return manager.runExclusive(sessionID, async () => {
    if (!(await manager.hasActiveState(sessionID))) {
      return inactiveMessage;
    }
    return fn(await manager.getOrOpen(sessionID));
  });
}

export async function executeCairnCommand(
  manager: CairnSessionManager,
  sessionID: string,
  rawArgs: string,
): Promise<string> {
  const trimmed = rawArgs.trim();
  if (trimmed.length === 0) {
    return `${await renderInspectionReport(manager, sessionID)}\n\nRun "/cairn help" for all subcommands.`;
  }

  const match = trimmed.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  const sub = (match?.[1] ?? trimmed).toLowerCase();
  const rest = (match?.[2] ?? "").trim();

  if (sub === "help") {
    return HELP_TEXT;
  }

  if (sub === "inspect" || sub === "status") {
    return renderInspectionReport(manager, sessionID);
  }

  if (sub === "reset") {
    return manager.runExclusive(sessionID, async () => {
      await manager.resetSession(sessionID);
      return "cairn state cleared for this session.";
    });
  }

  // Validate subcommand and required arguments BEFORE activating/persisting a cairn session.
  if (sub === "plan") {
    if (rest.length === 0) return "Usage: /cairn plan <living plan text>";
    return withSession(manager, sessionID, async (session) => {
      await session.updatePlan(rest, "Updated via /cairn plan");
      const rev = session.state.livingPlan?.revision ?? 1;
      return `Living Plan updated to rev ${rev}.`;
    });
  }

  if (sub === "pin") {
    if (rest.length === 0) return "Usage: /cairn pin <settled decision text>";
    return withSession(manager, sessionID, async (session) => {
      const pinId = await session.pin({ kind: "verbatim", content: rest });
      return `Pinned ${pinId} in-place (Zone 4 — zero Zone 1–3 prefix invalidation; promotes to Zone 3 on /cairn close).`;
    });
  }

  if (sub === "unpin") {
    if (rest.length === 0) return "Usage: /cairn unpin <pinId>";
    return withActiveSession(
      manager,
      sessionID,
      "No active cairn session to unpin from.",
      async (session) => {
        await session.unpin(asPinId(rest), "Unpinned via /cairn unpin");
        return `Unpinned ${rest}.`;
      },
    );
  }

  if (sub === "lesson") {
    if (rest.length === 0) return "Usage: /cairn lesson <lesson text>";
    return withSession(manager, sessionID, async (session) => {
      const lessonId = await session.addLesson(rest);
      return `Recorded Lesson ${lessonId}.`;
    });
  }

  if (sub === "close" || sub === "abandon") {
    if (rest.length === 0)
      return `Usage: /cairn ${sub} <one-line task stub summary>`;
    const outcome = sub === "close" ? "completed" : "abandoned";
    return manager.runExclusive(sessionID, async () => {
      const closed = await manager.closeAndAdvanceTask(sessionID, {
        outcome,
        stubLine: rest,
      });
      const pendingNote =
        closed.pendingProposalCount > 0
          ? ` Warning: ${closed.pendingProposalCount} pending proposal(s) remain unapproved (run /cairn inspect to review).`
          : "";
      return `Task ${outcome} (${closed.stubId}, ref: ${closed.archiveRef}, promoted ${closed.promotedCount} pin(s)). Zone 4 will prune on the next turn; active task is now ${closed.nextTaskId}.${pendingNote}`;
    });
  }

  if (sub === "restore") {
    if (rest.length === 0)
      return "Usage: /cairn restore <cairn://session/task[/turn[/toolCall]]>";
    const ref = rest as ArchiveRef;
    parseArchiveRef(ref);
    return withActiveSession(
      manager,
      sessionID,
      "No active cairn session to restore from.",
      async (session) => {
        const restoreId = await session.restore(ref);
        return `Restored ${rest} into Zone 4 (restoreId=${restoreId}; Zones 1–3 prefix unchanged).`;
      },
    );
  }

  if (sub === "approve" || sub === "reject") {
    if (rest.length === 0) return `Usage: /cairn ${sub} <proposalId>`;
    return withActiveSession(
      manager,
      sessionID,
      "No active cairn session with pending proposals.",
      async (session) => {
        if (sub === "approve") {
          await session.approveProposal(asProposalId(rest));
          return `Approved proposal ${rest}.`;
        }
        await session.rejectProposal(asProposalId(rest));
        return `Rejected proposal ${rest}.`;
      },
    );
  }

  if (sub === "mask") {
    return withActiveSession(
      manager,
      sessionID,
      "Stage-1 masking skipped: cairn is not active for this session yet.",
      async (session) => {
        const result = await session.compactWorkingMaterial({
          runStage1: true,
          runStage2: false,
          maskableTurnClassifier: classifyOpenCodeSyntheticTurn,
        });
        return `Stage-1 masking complete: ${result.stage1MaskedCount} tool output(s) masked (~${result.stage1ReclaimedTokens} tokens reclaimed).`;
      },
    );
  }

  if (sub === "mode") {
    if (!isOneOf(APPROVAL_MODES, rest)) {
      return "Usage: /cairn mode <strict|provisional>";
    }
    return withSession(manager, sessionID, async (session) => {
      await session.setApprovalMode(rest);
      return `Approval mode set to "${rest}".`;
    });
  }

  if (sub === "controller") {
    if (!isOneOf(CONTROLLER_MODES, rest)) {
      return "Usage: /cairn controller <human|reversible|autonomous>";
    }
    return withSession(manager, sessionID, async (session) => {
      await session.setControllerMode(rest);
      return `Controller mode set to "${rest}".`;
    });
  }

  if (sub === "cold-cache") {
    if (!isOneOf(COLD_CACHE_MODES, rest)) {
      return "Usage: /cairn cold-cache <advisory|confirm>";
    }
    return withSession(manager, sessionID, async (session) => {
      await session.setColdCacheMode(rest);
      return `Cold-cache mode set to "${rest}".`;
    });
  }

  if (sub === "ack") {
    return manager.runExclusive(sessionID, async () => {
      if (!(await manager.hasActiveState(sessionID))) {
        return "No active cairn session to acknowledge.";
      }
      await manager.acknowledgeNextColdCache(sessionID);
      return "Cold-cache resume acknowledged for the next request.";
    });
  }

  return `Unknown /cairn subcommand "${sub}".\n\n${HELP_TEXT}`;
}
