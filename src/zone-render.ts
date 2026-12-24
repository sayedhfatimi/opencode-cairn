import type {
  SessionContext,
  SessionRequestMessage,
} from "@opencode/plugin/promise/session";
import {
  type CanonicalSessionState,
  type EpistemicAuthority,
  fenceLines,
  PROVISIONAL_MARKER,
  type RequestProjection,
  type SessionInspection,
  toSingleLine,
} from "@sayedhfatimi/cairn/core";
import { isModelAuthored, modelTag, ZONE_MODEL_TAG } from "./authority.js";
import { prependTextPart, syntheticUserMessage } from "./opencode-messages.js";
import { CAIRN_SYSTEM_METADATA_KEY, type CairnPluginOptions } from "./types.js";

export type SystemPart = SessionContext["system"][number];

interface Zone3PinLike {
  readonly pinId: string;
  readonly kind: string;
  readonly epistemicStatus: string;
  readonly authority?: EpistemicAuthority;
  readonly content: string;
}

interface Zone3LessonLike {
  readonly lessonId: string;
  readonly content: string;
}

interface Zone3StubLike {
  readonly outcome: string;
  readonly authority?: EpistemicAuthority;
  readonly summaryLine: string;
  readonly archiveRefs: readonly string[];
}

/**
 * Pin content as rendered (core's rule): model-authored content on one line, so a newline
 * in it cannot forge another line such as a human pin; human content as written.
 */
export function renderedPinContent(
  content: string,
  authority: EpistemicAuthority | undefined,
): string {
  return isModelAuthored(authority) ? toSingleLine(content) : content;
}

function pinLine(pin: Zone3PinLike): string {
  return `- [${pin.pinId}] (${pin.kind}, ${pin.epistemicStatus}${modelTag(pin.authority, ZONE_MODEL_TAG)}) ${renderedPinContent(pin.content, pin.authority)}`;
}

function lessonLine(lesson: Zone3LessonLike): string {
  return `- [${lesson.lessonId}] ${lesson.content}`;
}

function stubLine(stub: Zone3StubLike): string {
  return `- [${stub.outcome}${modelTag(stub.authority, ZONE_MODEL_TAG)}] ${toSingleLine(stub.summaryLine)} (ref: ${stub.archiveRefs.join(", ")})`;
}

/** Zone 2 and Zone 3 `event.system` parts; empty sections (and an empty Zone 3) are omitted. */
function buildZone23Parts(input: {
  readonly livingPlan: {
    readonly revision: number;
    readonly content: string;
  } | null;
  readonly pins: readonly Zone3PinLike[];
  readonly inPlacePins: readonly Zone3PinLike[];
  readonly lessons: readonly Zone3LessonLike[];
  readonly stubs: readonly Zone3StubLike[];
  /** Appended to both zone headings (inherited parent context), `""` otherwise. */
  readonly headingSuffix: string;
}): SystemPart[] {
  const parts: SystemPart[] = [];

  if (input.livingPlan !== null) {
    parts.push({
      type: "text",
      text: [
        `## Living Plan (rev ${input.livingPlan.revision})${input.headingSuffix}`,
        input.livingPlan.content,
      ].join("\n"),
      metadata: { [CAIRN_SYSTEM_METADATA_KEY]: 2 },
    });
  }

  const sections: string[] = [];
  if (input.pins.length > 0) {
    sections.push(
      "### Active Pins (Authoritative Decisions)",
      ...input.pins.map(pinLine),
    );
  }
  if (input.inPlacePins.length > 0) {
    sections.push(
      "### Active Mid-Task Pins (In-Place Authoritative Decisions)",
      ...input.inPlacePins.map(pinLine),
    );
  }
  if (input.lessons.length > 0) {
    sections.push("### Lessons Learned", ...input.lessons.map(lessonLine));
  }
  if (input.stubs.length > 0) {
    sections.push(
      "### Completed / Archived Tasks (Restorable via cairn_restore)",
      ...input.stubs.map(stubLine),
    );
  }

  if (sections.length > 0) {
    parts.push({
      type: "text",
      text: [
        `## Consolidated Survivors (cairn)${input.headingSuffix}`,
        ...sections,
      ].join("\n"),
      metadata: { [CAIRN_SYSTEM_METADATA_KEY]: 3 },
    });
  }

  return parts;
}

/**
 * Renders cairn Zones 2 and 3 into stable SystemPart[] blocks suitable for appending
 * to OpenCode's `event.system`. OpenCode's cache-policy automatically places a cache
 * breakpoint on `system[0]` and `system[last]`, keeping Zones 1–3 cache-warm mid-task.
 */
export function renderCairnSystemParts(
  projection: RequestProjection,
): SystemPart[] {
  const z3 = projection.zone3Survivors;
  return buildZone23Parts({
    livingPlan: projection.zone2LivingPlan,
    pins: z3?.activePins ?? [],
    inPlacePins: [],
    lessons: z3?.activeLessons ?? [],
    stubs: z3?.taskStubs ?? [],
    headingSuffix: "",
  });
}

/**
 * Renders Zones 2–3 from a read-only `SessionInspection` without running `prepareRequest()`
 * (used both for blocked-request fallback and for OpenCode's `compaction` hook).
 */
export function renderCairnSystemPartsFromSnapshot(
  snapshot: SessionInspection,
  options?: {
    readonly includeInPlacePins?: boolean;
    readonly inheritedFromSessionId?: string | null;
  },
): SystemPart[] {
  return buildZone23Parts({
    livingPlan: snapshot.livingPlan,
    pins: snapshot.consolidatedPins,
    inPlacePins:
      options?.includeInPlacePins === true ? snapshot.inPlacePins : [],
    lessons: snapshot.activeLessons,
    stubs: snapshot.activeStubs,
    headingSuffix:
      options?.inheritedFromSessionId !== undefined &&
      options.inheritedFromSessionId !== null
        ? ` (inherited read-only from parent session ${options.inheritedFromSessionId})`
        : "",
  });
}

/** True when a snapshot has anything Zones 2–3 would render (plan, pins, lessons or stubs). */
export function hasZone23Content(snapshot: SessionInspection): boolean {
  return (
    snapshot.livingPlan !== null ||
    snapshot.consolidatedPins.length > 0 ||
    snapshot.inPlacePins.length > 0 ||
    snapshot.activeLessons.length > 0 ||
    snapshot.activeStubs.length > 0
  );
}

function inPlacePinLine(
  pinId: string,
  pinKind: string,
  authority: EpistemicAuthority | undefined,
  content: string,
): string {
  return `[ACTIVE PIN (in-place, ${pinId}, ${pinKind}${modelTag(authority, ZONE_MODEL_TAG)})]: ${renderedPinContent(content, authority)}`;
}

/** The header line before a restored span's content in the Zone 4 envelope. */
function restoredArchiveHeader(archiveRef: string): string {
  return `[RESTORED ARCHIVE ${archiveRef}]:`;
}

/**
 * Builds an optional Zone 4 context envelope for mid-task in-place Pins, restored archive
 * spans, provisional proposals, and non-blocking advisories without mutating Zones 1–3.
 * A restored span's content is the lossless archive (tool output, model replies), so it is
 * fenced (R6-02): every line written as `"| " + line` (core's `fenceLines`, which breaks
 * lines where core's `toSingleLine` does), so it cannot forge a cairn line or close the
 * envelope.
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
        lines.push(
          inPlacePinLine(
            entry.pinId,
            entry.pinKind,
            entry.authority,
            entry.content,
          ),
        );
      } else if (entry.kind === "restored_span") {
        if (
          suppressedRestoreIds.has(entry.restoreId) ||
          emittedRestoreRefs.has(entry.archiveRef)
        ) {
          continue;
        }
        emittedRestoreRefs.add(entry.archiveRef);
        lines.push(
          restoredArchiveHeader(entry.archiveRef),
          fenceLines(entry.content),
        );
      } else if (entry.kind === "provisional_proposal") {
        lines.push(
          `${entry.marker} (${entry.proposalId}, ${entry.proposalKind}): ${toSingleLine(entry.content)}`,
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
        lines.push(
          inPlacePinLine(pin.pinId, pin.kind, pin.authority, pin.content),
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
        lines.push(
          restoredArchiveHeader(span.archiveRef),
          fenceLines(span.content),
        );
      }
    }
    if (state.approvalMode === "provisional") {
      for (const prop of state.proposals.values()) {
        if (prop.status === "proposed") {
          lines.push(
            `${PROVISIONAL_MARKER} (${prop.proposalId}, ${prop.kind}): ${toSingleLine(prop.payload.content)}`,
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

/** `event.system` without parts cairn added on an earlier hook (tagged with the metadata key). */
export function withoutCairnSystemParts(
  system: readonly SystemPart[],
): SystemPart[] {
  return system.filter(
    (part) => part.metadata?.[CAIRN_SYSTEM_METADATA_KEY] === undefined,
  );
}

/**
 * Places Zones 2–3 in a leading `<cairn_session_context>` block: prepended to the first
 * message when it is a `user` message, otherwise as a new leading `user` message.
 */
export function withLeadingZone23Block(
  messages: readonly SessionRequestMessage[],
  parts: readonly SystemPart[],
): SessionRequestMessage[] {
  const zone23Block = [
    "<cairn_session_context>",
    ...parts.map((p) => p.text),
    "</cairn_session_context>",
  ].join("\n\n");
  const first = messages[0];
  if (first !== undefined && first.role === "user") {
    return [prependTextPart(first, zone23Block), ...messages.slice(1)];
  }
  return [syntheticUserMessage(zone23Block), ...messages];
}

/**
 * Places the Zone 4 envelope in the trailing `user` message (prepended, so no two `user`
 * messages are consecutive), or appends it as a new `user` message.
 */
export function withZone4Envelope(
  messages: readonly SessionRequestMessage[],
  envelope: string,
): SessionRequestMessage[] {
  const lastIdx = messages.length - 1;
  const last = lastIdx >= 0 ? messages[lastIdx] : undefined;
  if (last !== undefined && last.role === "user") {
    return [...messages.slice(0, lastIdx), prependTextPart(last, envelope)];
  }
  return [...messages, syntheticUserMessage(envelope)];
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
