import {
  type ApprovalMode,
  type ArchiveRef,
  asPinId,
  asProposalId,
  type ColdCacheMode,
  type ControllerMode,
  parseArchiveRef,
} from "@sayedhfatimi/cairn/core";
import { classifyOpenCodeSyntheticTurn } from "./projector.js";
import {
  type CairnSessionManager,
  formatInspection,
} from "./session-manager.js";

const HELP_TEXT = [
  "cairn commands (/cairn <subcommand>):",
  "  /cairn inspect                     Show active task, Living Plan, Pins, Lessons, Stubs, and prefix FP",
  "  /cairn plan <text>                 Set or update the Zone 2 Living Plan",
  "  /cairn pin <text>                  Pin a settled decision (stays in-place in Zone 4; promotes on close)",
  "  /cairn unpin <pinId>               Remove an active Pin",
  "  /cairn lesson <text>               Add a durable Lesson (subject to token cap)",
  "  /cairn close <stub summary>        Zero-summarization task-boundary prune (resets Zone 4, promotes Pins)",
  "  /cairn abandon <stub summary>      Abandon current task and reset Zone 4",
  "  /cairn restore <cairn://...>       Restore an archived task/turn/tool output into Zone 4",
  "  /cairn approve <proposalId>        Approve a pending model proposal",
  "  /cairn reject <proposalId>         Reject a pending model proposal",
  "  /cairn mask                        Run Stage-1 deterministic batch masking on older tool outputs",
  "  /cairn mode <strict|provisional>   Set epistemic approval mode",
  "  /cairn controller <human|reversible|autonomous> Set controller authority mode",
  "  /cairn cold-cache <advisory|confirm> Set cold-cache resume guardrail mode",
  "  /cairn ack                         Acknowledge a cold-cache confirmation guardrail",
  "  /cairn reset                       Clear cairn state for this OpenCode session",
].join("\n");

export async function executeCairnCommand(
  manager: CairnSessionManager,
  sessionID: string,
  rawArgs: string,
): Promise<string> {
  const trimmed = rawArgs.trim();
  if (trimmed.length === 0) {
    const { snapshot, cursor, inheritedFrom, parentSnapshot } =
      await manager.inspectWithInheritance(sessionID);
    return `${formatInspection(snapshot, cursor, {
      cacheTTLMs: manager.getDefaultCacheTTLMs(),
      inheritedFrom,
      parentSnapshot,
    })}\n\nRun "/cairn help" for all subcommands.`;
  }

  const match = trimmed.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  const sub = (match?.[1] ?? trimmed).toLowerCase();
  const rest = (match?.[2] ?? "").trim();

  if (sub === "help") {
    return HELP_TEXT;
  }

  if (sub === "inspect" || sub === "status") {
    const { snapshot, cursor, inheritedFrom, parentSnapshot } =
      await manager.inspectWithInheritance(sessionID);
    return formatInspection(snapshot, cursor, {
      cacheTTLMs: manager.getDefaultCacheTTLMs(),
      inheritedFrom,
      parentSnapshot,
    });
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
    return manager.runExclusive(sessionID, async () => {
      const session = await manager.getOrOpen(sessionID);
      await session.updatePlan(rest, "Updated via /cairn plan");
      const rev = session.state.livingPlan?.revision ?? 1;
      return `Living Plan updated to rev ${rev}.`;
    });
  }

  if (sub === "pin") {
    if (rest.length === 0) return "Usage: /cairn pin <settled decision text>";
    return manager.runExclusive(sessionID, async () => {
      const session = await manager.getOrOpen(sessionID);
      const pinId = await session.pin({ kind: "verbatim", content: rest });
      return `Pinned ${pinId} in-place (Zone 4 — zero Zone 1–3 prefix invalidation; promotes to Zone 3 on /cairn close).`;
    });
  }

  if (sub === "unpin") {
    if (rest.length === 0) return "Usage: /cairn unpin <pinId>";
    return manager.runExclusive(sessionID, async () => {
      if (!(await manager.hasActiveState(sessionID))) {
        return "No active cairn session to unpin from.";
      }
      const session = await manager.getOrOpen(sessionID);
      await session.unpin(asPinId(rest), "Unpinned via /cairn unpin");
      return `Unpinned ${rest}.`;
    });
  }

  if (sub === "lesson") {
    if (rest.length === 0) return "Usage: /cairn lesson <lesson text>";
    return manager.runExclusive(sessionID, async () => {
      const session = await manager.getOrOpen(sessionID);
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
    return manager.runExclusive(sessionID, async () => {
      if (!(await manager.hasActiveState(sessionID))) {
        return "No active cairn session to restore from.";
      }
      const session = await manager.getOrOpen(sessionID);
      const restoreId = await session.restore(ref);
      return `Restored ${rest} into Zone 4 (restoreId=${restoreId}; Zones 1–3 prefix unchanged).`;
    });
  }

  if (sub === "approve") {
    if (rest.length === 0) return "Usage: /cairn approve <proposalId>";
    return manager.runExclusive(sessionID, async () => {
      if (!(await manager.hasActiveState(sessionID))) {
        return "No active cairn session with pending proposals.";
      }
      const session = await manager.getOrOpen(sessionID);
      await session.approveProposal(asProposalId(rest));
      return `Approved proposal ${rest}.`;
    });
  }

  if (sub === "reject") {
    if (rest.length === 0) return "Usage: /cairn reject <proposalId>";
    return manager.runExclusive(sessionID, async () => {
      if (!(await manager.hasActiveState(sessionID))) {
        return "No active cairn session with pending proposals.";
      }
      const session = await manager.getOrOpen(sessionID);
      await session.rejectProposal(asProposalId(rest));
      return `Rejected proposal ${rest}.`;
    });
  }

  if (sub === "mask") {
    return manager.runExclusive(sessionID, async () => {
      if (!(await manager.hasActiveState(sessionID))) {
        return "Stage-1 masking skipped: cairn is not active for this session yet.";
      }
      const session = await manager.getOrOpen(sessionID);
      const result = await session.compactWorkingMaterial({
        runStage1: true,
        runStage2: false,
        maskableTurnClassifier: classifyOpenCodeSyntheticTurn,
      });
      return `Stage-1 masking complete: ${result.stage1MaskedCount} tool output(s) masked (~${result.stage1ReclaimedTokens} tokens reclaimed).`;
    });
  }

  if (sub === "mode") {
    if (rest !== "strict" && rest !== "provisional") {
      return "Usage: /cairn mode <strict|provisional>";
    }
    return manager.runExclusive(sessionID, async () => {
      const session = await manager.getOrOpen(sessionID);
      await session.setApprovalMode(rest as ApprovalMode);
      return `Approval mode set to "${rest}".`;
    });
  }

  if (sub === "controller") {
    if (rest !== "human" && rest !== "reversible" && rest !== "autonomous") {
      return "Usage: /cairn controller <human|reversible|autonomous>";
    }
    return manager.runExclusive(sessionID, async () => {
      const session = await manager.getOrOpen(sessionID);
      await session.setControllerMode(rest as ControllerMode);
      return `Controller mode set to "${rest}".`;
    });
  }

  if (sub === "cold-cache") {
    if (rest !== "advisory" && rest !== "confirm") {
      return "Usage: /cairn cold-cache <advisory|confirm>";
    }
    return manager.runExclusive(sessionID, async () => {
      const session = await manager.getOrOpen(sessionID);
      await session.setColdCacheMode(rest as ColdCacheMode);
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
