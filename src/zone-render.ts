import type { SessionContext } from "@opencode/plugin/promise/session";
import {
  type CanonicalSessionState,
  PROVISIONAL_MARKER,
  type RequestProjection,
  type SessionSnapshot,
} from "@sayedhfatimi/cairn/core";
import { CAIRN_SYSTEM_METADATA_KEY, type CairnPluginOptions } from "./types.js";

export type SystemPart = SessionContext["system"][number];

/**
 * Renders cairn Zones 2 and 3 into stable SystemPart[] blocks suitable for appending
 * to OpenCode's `event.system`. OpenCode's cache-policy automatically places a cache
 * breakpoint on `system[0]` and `system[last]`, keeping Zones 1–3 cache-warm mid-task.
 */
export function renderCairnSystemParts(
  projection: RequestProjection,
): SystemPart[] {
  const parts: SystemPart[] = [];

  if (projection.zone2LivingPlan !== null) {
    parts.push({
      type: "text",
      text: [
        `## Living Plan (rev ${projection.zone2LivingPlan.revision})`,
        projection.zone2LivingPlan.content,
      ].join("\n"),
      metadata: { [CAIRN_SYSTEM_METADATA_KEY]: 2 },
    });
  }

  const z3 = projection.zone3Survivors;
  if (z3 !== null) {
    const sections: string[] = [];
    if (z3.activePins.length > 0) {
      sections.push(
        "### Active Pins (Authoritative Decisions)",
        ...z3.activePins.map(
          (pin) =>
            `- [${pin.pinId}] (${pin.kind}, ${pin.epistemicStatus}${pin.authority === "model_autonomous" ? ", MODEL" : ""}) ${pin.content}`,
        ),
      );
    }
    if (z3.activeLessons.length > 0) {
      sections.push(
        "### Lessons Learned",
        ...z3.activeLessons.map(
          (lesson) => `- [${lesson.lessonId}] ${lesson.content}`,
        ),
      );
    }
    if (z3.taskStubs.length > 0) {
      sections.push(
        "### Completed / Archived Tasks (Restorable via cairn_restore)",
        ...z3.taskStubs.map(
          (stub) =>
            `- [${stub.outcome}${stub.authority === "model_autonomous" ? ", MODEL" : ""}] ${stub.summaryLine} (ref: ${stub.archiveRefs.join(", ")})`,
        ),
      );
    }
    if (sections.length > 0) {
      parts.push({
        type: "text",
        text: ["## Consolidated Survivors (cairn)", ...sections].join("\n"),
        metadata: { [CAIRN_SYSTEM_METADATA_KEY]: 3 },
      });
    }
  }

  return parts;
}

/**
 * Renders Zones 2–3 from a read-only `SessionSnapshot` without running `prepareRequest()`
 * (used both for blocked-request fallback and for OpenCode's `compaction` hook).
 */
export function renderCairnSystemPartsFromSnapshot(
  snapshot: SessionSnapshot,
  options?: {
    readonly includeInPlacePins?: boolean;
    readonly inheritedFromSessionId?: string | null;
  },
): SystemPart[] {
  const parts: SystemPart[] = [];
  const inheritedLabel =
    options?.inheritedFromSessionId !== undefined &&
    options.inheritedFromSessionId !== null
      ? ` (inherited read-only from parent session ${options.inheritedFromSessionId})`
      : "";

  if (snapshot.livingPlan !== null) {
    parts.push({
      type: "text",
      text: [
        `## Living Plan (rev ${snapshot.livingPlan.revision})${inheritedLabel}`,
        snapshot.livingPlan.content,
      ].join("\n"),
      metadata: { [CAIRN_SYSTEM_METADATA_KEY]: 2 },
    });
  }

  const sections: string[] = [];
  if (snapshot.consolidatedPins.length > 0) {
    sections.push(
      "### Active Pins (Authoritative Decisions)",
      ...snapshot.consolidatedPins.map(
        (pin) =>
          `- [${pin.pinId}] (${pin.kind}, ${pin.epistemicStatus}${pin.authority === "model_autonomous" ? ", MODEL" : ""}) ${pin.content}`,
      ),
    );
  }
  if (options?.includeInPlacePins === true && snapshot.inPlacePins.length > 0) {
    sections.push(
      "### Active Mid-Task Pins (In-Place Authoritative Decisions)",
      ...snapshot.inPlacePins.map(
        (pin) =>
          `- [${pin.pinId}] (${pin.kind}, ${pin.epistemicStatus}${pin.authority === "model_autonomous" ? ", MODEL" : ""}) ${pin.content}`,
      ),
    );
  }
  if (snapshot.activeLessons.length > 0) {
    sections.push(
      "### Lessons Learned",
      ...snapshot.activeLessons.map(
        (lesson) => `- [${lesson.lessonId}] ${lesson.content}`,
      ),
    );
  }
  if (snapshot.activeStubs.length > 0) {
    sections.push(
      "### Completed / Archived Tasks (Restorable via cairn_restore)",
      ...snapshot.activeStubs.map(
        (stub) =>
          `- [${stub.outcome}${stub.authority === "model_autonomous" ? ", MODEL" : ""}] ${stub.summaryLine} (ref: ${stub.archiveRefs.join(", ")})`,
      ),
    );
  }

  if (sections.length > 0) {
    parts.push({
      type: "text",
      text: [
        `## Consolidated Survivors (cairn)${inheritedLabel}`,
        ...sections,
      ].join("\n"),
      metadata: { [CAIRN_SYSTEM_METADATA_KEY]: 3 },
    });
  }

  return parts;
}

/**
 * Builds an optional Zone 4 context envelope for mid-task in-place Pins, restored archive
 * spans, provisional proposals, and non-blocking advisories without mutating Zones 1–3.
 */
export function buildZone4Envelope(
  projection: RequestProjection | null,
  state: CanonicalSessionState,
  advisories: readonly string[],
  suppressedRestoreIds: ReadonlySet<string>,
): string | null {
  const lines: string[] = [];
  const emittedRestoreRefs = new Set<string>();

  if (projection !== null) {
    for (const entry of projection.zone4WorkingMaterial) {
      if (entry.kind === "in_place_pin") {
        const authTag = entry.authority === "model_autonomous" ? ", MODEL" : "";
        lines.push(
          `[ACTIVE PIN (in-place, ${entry.pinId}, ${entry.pinKind}${authTag})]: ${entry.content}`,
        );
      } else if (entry.kind === "restored_span") {
        if (
          suppressedRestoreIds.has(entry.restoreId) ||
          emittedRestoreRefs.has(entry.archiveRef)
        ) {
          continue;
        }
        emittedRestoreRefs.add(entry.archiveRef);
        lines.push(`[RESTORED ARCHIVE ${entry.archiveRef}]:`, entry.content);
      } else if (entry.kind === "provisional_proposal") {
        lines.push(
          `${entry.marker} (${entry.proposalId}, ${entry.proposalKind}): ${entry.content}`,
        );
      }
    }
  } else if (state.activeTaskId !== null) {
    // Fallback when prepareRequest returned blocked: preserve in-place pins,
    // restored spans, and provisional proposals (when in provisional mode).
    for (const pin of state.pins.values()) {
      if (
        pin.status === "active" &&
        pin.placement === "in-place" &&
        pin.createdTaskId === state.activeTaskId
      ) {
        const authTag = pin.authority === "model_autonomous" ? ", MODEL" : "";
        lines.push(
          `[ACTIVE PIN (in-place, ${pin.pinId}, ${pin.kind}${authTag})]: ${pin.content}`,
        );
      }
    }
    for (let i = state.restoredSpans.length - 1; i >= 0; i -= 1) {
      const span = state.restoredSpans[i];
      if (
        span !== undefined &&
        span.taskId === state.activeTaskId &&
        !suppressedRestoreIds.has(span.restoreId) &&
        !emittedRestoreRefs.has(span.archiveRef)
      ) {
        emittedRestoreRefs.add(span.archiveRef);
        lines.push(`[RESTORED ARCHIVE ${span.archiveRef}]:`, span.content);
      }
    }
    if (state.approvalMode === "provisional") {
      for (const prop of state.proposals.values()) {
        if (prop.status === "proposed") {
          lines.push(
            `${PROVISIONAL_MARKER} (${prop.proposalId}, ${prop.kind}): ${prop.payload.content}`,
          );
        }
      }
    }
  }

  for (const note of advisories) {
    lines.push(`[cairn advisory]: ${note}`);
  }

  if (lines.length === 0) return null;
  return ["<cairn_working_context>", ...lines, "</cairn_working_context>"].join(
    "\n",
  );
}

export function resolveZone23Placement(
  providerID: string,
  configured: CairnPluginOptions["zone23Placement"],
): "system" | "leading-message" {
  if (configured === "system" || configured === "leading-message") {
    return configured;
  }
  // Gemini's implicit cache invalidates systemInstruction when any part mutates; keeping
  // event.system immutable preserves 100% Zone 1 cache hits across /cairn close boundaries.
  if (providerID === "google" || providerID === "google-vertex") {
    return "leading-message";
  }
  return "system";
}
