import {
  resolveZone4NudgeThreshold,
  type SessionInspection,
  toSingleLine,
} from "@sayedhfatimi/cairn/core";
import { INSPECT_MODEL_TAG, modelTag, ZONE_MODEL_TAG } from "./authority.js";
import { DEFAULT_CACHE_TTL_MS } from "./config.js";
import type { CairnSessionManager } from "./session-manager.js";
import {
  DEFAULT_OPENCODE_CURSOR,
  type OpenCodeSessionCursor,
} from "./types.js";
import { renderedPinContent } from "./zone-render.js";

/** Living Plan characters shown in the inspect summary line. */
const PLAN_PREVIEW_CHARS = 100;

export interface FormatInspectionOptions {
  readonly nowMs?: number;
  readonly cacheTTLMs?: number;
  readonly inheritedFrom?: string | null;
  readonly parentSnapshot?: SessionInspection | null;
}

/** The inherited parent's own inspect text (same clock and TTL), when there is one. */
function formatInheritedParent(opts: FormatInspectionOptions | undefined): {
  readonly inheritedFrom: string;
  readonly summary: string;
} | null {
  if (
    opts?.parentSnapshot === undefined ||
    opts.parentSnapshot === null ||
    opts.inheritedFrom === undefined ||
    opts.inheritedFrom === null
  ) {
    return null;
  }
  return {
    inheritedFrom: opts.inheritedFrom,
    summary: formatInspection(opts.parentSnapshot, DEFAULT_OPENCODE_CURSOR, {
      ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
      ...(opts.cacheTTLMs !== undefined ? { cacheTTLMs: opts.cacheTTLMs } : {}),
    }),
  };
}

export function formatInspection(
  snapshot: SessionInspection | null,
  cursor: OpenCodeSessionCursor,
  opts?: FormatInspectionOptions,
): string {
  if (snapshot === null) {
    const inherited = formatInheritedParent(opts);
    if (inherited !== null) {
      return [
        `cairn session: inactive (inheriting read-only Zones 2–3 from parent session "${inherited.inheritedFrom}"; parent ArchiveRefs are restorable via cairn_restore).`,
        "",
        "--- Inherited Parent Context (read-only) ---",
        inherited.summary,
      ].join("\n");
    }
    return "cairn session: inactive (no Living Plan, Pins, Lessons, or Tasks recorded yet; run /cairn plan <text> or /cairn pin <text> to start).";
  }

  const nowMs = opts?.nowMs ?? Date.now();
  const cacheTTLMs = opts?.cacheTTLMs ?? DEFAULT_CACHE_TTL_MS;
  let cacheStatus = "idle n/a (no requests sent yet)";
  if (snapshot.lastRequestAt !== null) {
    const idleSec = Math.max(
      0,
      Math.round((nowMs - snapshot.lastRequestAt) / 1_000),
    );
    const ttlSec = Math.round(cacheTTLMs / 1_000);
    const stateLabel =
      nowMs - snapshot.lastRequestAt > cacheTTLMs
        ? "COLD (closing/pruning is cache-free now)"
        : "WARM";
    cacheStatus = `idle ${idleSec}s / ${ttlSec}s TTL (${stateLabel})`;
  }

  const planPreview =
    snapshot.livingPlan === null
      ? "(none)"
      : `rev ${snapshot.livingPlan.revision} — ${
          snapshot.livingPlan.content.length > PLAN_PREVIEW_CHARS
            ? `${snapshot.livingPlan.content.slice(0, PLAN_PREVIEW_CHARS).replace(/\s+/g, " ")}...`
            : snapshot.livingPlan.content.replace(/\s+/g, " ")
        }`;

  const nudgeThreshold = resolveZone4NudgeThreshold(snapshot.budget);
  const nudgeSummary =
    snapshot.controllerMode !== "human"
      ? `, nudge ${nudgeThreshold > 0 ? nudgeThreshold : "off"}`
      : "";
  const lines: string[] = [
    `cairn session: ${snapshot.sessionId ?? "unopened"} (events=${snapshot.eventCount}, mode=${snapshot.approvalMode}, controller=${snapshot.controllerMode}, coldCache=${snapshot.coldCacheMode})`,
    `Active task: ${snapshot.activeTask?.taskId ?? "none"} (${snapshot.activeTask?.turnIds.length ?? 0} archived turns, Zone 4 pruned prefix=${cursor.activeTaskStartIndex} OpenCode msgs)`,
    `Window & Cache: ~${snapshot.activeTaskEstimatedTokens} working tok (compaction threshold ${snapshot.budget.compactionThreshold}${nudgeSummary}) | ${cacheStatus}`,
    `Living Plan: ${planPreview}`,
    `Pins: ${snapshot.consolidatedPins.length} consolidated (Zone 3), ${snapshot.inPlacePins.length} in-place (Zone 4)`,
    `Lessons: ${snapshot.activeLessons.length} | Task Stubs: ${snapshot.activeStubs.length} | Pending Proposals: ${snapshot.pendingProposals.length}`,
    `Mask Batches: ${snapshot.maskBatchCount} | Compactions: ${snapshot.compactionCount} | Restored Spans: ${snapshot.restoredSpanCount}`,
    `Prefix FP: ${snapshot.lastPrefixFingerprint ? snapshot.lastPrefixFingerprint.slice(0, 12) : "(none)"} | Model: ${snapshot.lastModelId ?? cursor.lastModelId ?? "unknown"}`,
  ];

  if (snapshot.consolidatedPins.length > 0) {
    lines.push("Consolidated Pins (Zone 3):");
    for (const p of snapshot.consolidatedPins) {
      const tag = modelTag(p.authority, INSPECT_MODEL_TAG);
      lines.push(
        `  - ${p.pinId}${tag}: ${renderedPinContent(p.content, p.authority)}`,
      );
    }
  }
  if (snapshot.inPlacePins.length > 0) {
    lines.push(
      "In-Place Mid-Task Pins (Zone 4 — promotes to Zone 3 on /cairn close):",
    );
    for (const p of snapshot.inPlacePins) {
      const tag = modelTag(p.authority, INSPECT_MODEL_TAG);
      lines.push(
        `  - ${p.pinId}${tag}: ${renderedPinContent(p.content, p.authority)}`,
      );
    }
  }
  if (snapshot.activeLessons.length > 0) {
    lines.push("Active Lessons (Zone 3):");
    for (const l of snapshot.activeLessons) {
      lines.push(`  - ${l.lessonId}: ${l.content}`);
    }
  }
  if (snapshot.activeStubs.length > 0) {
    lines.push("Archived Task Stubs:");
    for (const stub of snapshot.activeStubs) {
      const tag = modelTag(stub.authority, ZONE_MODEL_TAG);
      lines.push(
        `  - [${stub.outcome}${tag}] ${toSingleLine(stub.summaryLine)} (${stub.archiveRefs.join(", ")})`,
      );
    }
  }
  if (snapshot.pendingProposals.length > 0) {
    lines.push(
      "Pending Proposals (use /cairn approve <id> or /cairn reject <id>):",
    );
    for (const prop of snapshot.pendingProposals) {
      const suffix =
        prop.payload.kind === "plan"
          ? ` (reason: ${toSingleLine(prop.payload.reason)})`
          : "";
      lines.push(
        `  - ${prop.proposalId} (${prop.kind}): ${toSingleLine(prop.payload.content)}${suffix}`,
      );
    }
  }

  const inherited = formatInheritedParent(opts);
  if (inherited !== null) {
    lines.push(
      "",
      `--- Inherited Parent Context (read-only from "${inherited.inheritedFrom}") ---`,
      inherited.summary,
    );
  }

  return lines.join("\n");
}

/**
 * The inspect report for an OpenCode session (with its inherited parent context), as shown
 * by `cairn_inspect`, `/cairn` and `/cairn inspect`.
 */
export async function renderInspectionReport(
  manager: CairnSessionManager,
  sessionID: string,
): Promise<string> {
  const { snapshot, cursor, inheritedFrom, parentSnapshot } =
    await manager.inspectWithInheritance(sessionID);
  return formatInspection(snapshot, cursor, {
    cacheTTLMs: manager.getDefaultCacheTTLMs(),
    inheritedFrom,
    parentSnapshot,
  });
}
