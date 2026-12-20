import {
  type ApprovalMode,
  type ArchiveRef,
  asPinId,
  asProposalId,
  type ColdCacheMode,
  parseArchiveRef,
} from "@sayedhfatimi/cairn/core";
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
    const { snapshot, cursor } = await manager.inspect(sessionID);
    return `${formatInspection(snapshot, cursor)}\n\nRun "/cairn help" for all subcommands.`;
  }

  const spaceIdx = trimmed.indexOf(" ");
  const sub = (
    spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)
  ).toLowerCase();
  const rest = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

  if (sub === "help") {
    return HELP_TEXT;
  }

  if (sub === "inspect" || sub === "status") {
    const { snapshot, cursor } = await manager.inspect(sessionID);
    return formatInspection(snapshot, cursor);
  }

  if (sub === "reset") {
    await manager.resetSession(sessionID);
    return "cairn state cleared for this session.";
  }

  const session = await manager.getOrOpen(sessionID);

  if (sub === "plan") {
    if (rest.length === 0) return "Usage: /cairn plan <living plan text>";
    await session.updatePlan(rest, "Updated via /cairn plan");
    const rev = session.state.livingPlan?.revision ?? 1;
    return `Living Plan updated to rev ${rev}.`;
  }

  if (sub === "pin") {
    if (rest.length === 0) return "Usage: /cairn pin <settled decision text>";
    const pinId = await session.pin({ kind: "verbatim", content: rest });
    return `Pinned ${pinId} in-place (Zone 4 — zero prefix invalidation; promotes to Zone 3 on /cairn close).`;
  }

  if (sub === "unpin") {
    if (rest.length === 0) return "Usage: /cairn unpin <pinId>";
    await session.unpin(asPinId(rest), "Unpinned via /cairn unpin");
    return `Unpinned ${rest}.`;
  }

  if (sub === "lesson") {
    if (rest.length === 0) return "Usage: /cairn lesson <lesson text>";
    const lessonId = await session.addLesson(rest);
    return `Recorded Lesson ${lessonId}.`;
  }

  if (sub === "close" || sub === "abandon") {
    if (rest.length === 0)
      return `Usage: /cairn ${sub} <one-line task stub summary>`;
    const outcome = sub === "close" ? "completed" : "abandoned";
    const closed = await manager.closeAndAdvanceTask(sessionID, {
      outcome,
      stubLine: rest,
    });
    return `Task ${outcome} (${closed.stubId}, ref: ${closed.archiveRef}, promoted ${closed.promotedCount} pin(s)). Zone 4 will prune on the next turn; active task is now ${closed.nextTaskId}.`;
  }

  if (sub === "restore") {
    if (rest.length === 0)
      return "Usage: /cairn restore <cairn://session/task[/turn[/toolCall]]>";
    const ref = rest as ArchiveRef;
    parseArchiveRef(ref);
    const restoreId = await session.restore(ref);
    return `Restored ${rest} into Zone 4 (restoreId=${restoreId}; Zones 1–3 prefix unchanged).`;
  }

  if (sub === "approve") {
    if (rest.length === 0) return "Usage: /cairn approve <proposalId>";
    await session.approveProposal(asProposalId(rest));
    return `Approved proposal ${rest}.`;
  }

  if (sub === "reject") {
    if (rest.length === 0) return "Usage: /cairn reject <proposalId>";
    await session.rejectProposal(asProposalId(rest));
    return `Rejected proposal ${rest}.`;
  }

  if (sub === "mask") {
    const result = await session.compactWorkingMaterial({
      runStage1: true,
      runStage2: false,
    });
    return `Stage-1 masking complete: ${result.stage1MaskedCount} tool output(s) masked (~${result.stage1ReclaimedTokens} tokens reclaimed).`;
  }

  if (sub === "mode") {
    if (rest !== "strict" && rest !== "provisional") {
      return "Usage: /cairn mode <strict|provisional>";
    }
    await session.setApprovalMode(rest as ApprovalMode);
    return `Approval mode set to "${rest}".`;
  }

  if (sub === "cold-cache") {
    if (rest !== "advisory" && rest !== "confirm") {
      return "Usage: /cairn cold-cache <advisory|confirm>";
    }
    await session.setColdCacheMode(rest as ColdCacheMode);
    return `Cold-cache mode set to "${rest}".`;
  }

  if (sub === "ack") {
    await manager.acknowledgeNextColdCache(sessionID);
    return "Cold-cache resume acknowledged for the next request.";
  }

  return `Unknown /cairn subcommand "${sub}".\n\n${HELP_TEXT}`;
}
