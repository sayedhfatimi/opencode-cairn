import type { SessionContext } from "@opencode/plugin/promise/session";
import type { ToolEditor } from "@opencode/plugin/promise/tool";
import {
  type ArchiveRef,
  asPinId,
  CAIRN_TOOL_NAMES,
  type ControllerMode,
  formatRestoreToolResult,
  parseArchiveRef,
  type RestoreOptions,
  type SessionInspection,
  type TaskCloseOutcome,
} from "@sayedhfatimi/cairn/core";
import { isModelAuthored, MODEL_AUTHORITY } from "./authority.js";
import { errorMessage } from "./errors.js";
import { renderInspectionReport } from "./inspection-format.js";
import type { CairnSessionManager } from "./session-manager.js";

const DEFAULT_RESTORE_MAX_CHARS = 24_000;
const MODEL_PIN_HYGIENE_THRESHOLD = 3;
const MAX_HYGIENE_PIN_LIST = 10;
const HYGIENE_PIN_PREVIEW_CHARS = 72;

function formatModelPinHygieneHint(snapshot: SessionInspection): string {
  const modelPins = [
    ...snapshot.consolidatedPins,
    ...snapshot.inPlacePins,
  ].filter((p) => isModelAuthored(p.authority));
  if (modelPins.length < MODEL_PIN_HYGIENE_THRESHOLD) {
    return "";
  }
  const shown = modelPins.slice(0, MAX_HYGIENE_PIN_LIST);
  const overflow = modelPins.length - shown.length;
  const lines = shown.map((p) => {
    const compact = p.content.replace(/\s+/g, " ").trim();
    const preview =
      compact.length > HYGIENE_PIN_PREVIEW_CHARS
        ? `${compact.slice(0, HYGIENE_PIN_PREVIEW_CHARS)}...`
        : compact;
    return `  - ${p.pinId}: ${preview}`;
  });
  if (overflow > 0) {
    lines.push(
      `  ... and ${overflow} more (run ${CAIRN_TOOL_NAMES.inspect} for full list)`,
    );
  }
  return `\nActive [MODEL] pins (${modelPins.length}):\n${lines.join("\n")}\nTip: update rolling status/progress pins with ${CAIRN_TOOL_NAMES.supersedePin}(oldPinId, ...) or remove obsolete ones with ${CAIRN_TOOL_NAMES.unpin}(pinId) instead of stacking duplicates.`;
}

export const REVERSIBLE_CAIRN_TOOLS = [
  CAIRN_TOOL_NAMES.closeTask,
  CAIRN_TOOL_NAMES.abandonTask,
] as const;

export const AUTONOMOUS_ONLY_CAIRN_TOOLS = [
  CAIRN_TOOL_NAMES.pin,
  CAIRN_TOOL_NAMES.unpin,
  CAIRN_TOOL_NAMES.supersedePin,
] as const;

export const ALL_CONTROLLER_CAIRN_TOOLS: readonly string[] = [
  ...REVERSIBLE_CAIRN_TOOLS,
  ...AUTONOMOUS_ONLY_CAIRN_TOOLS,
];

/** Returns the autonomous cairn tool names permitted for the given controllerMode. */
export function getAllowedControllerTools(
  mode: ControllerMode,
): readonly string[] {
  if (mode === "autonomous") {
    return ALL_CONTROLLER_CAIRN_TOOLS;
  }
  if (mode === "reversible") {
    return REVERSIBLE_CAIRN_TOOLS;
  }
  return [];
}

function matchesToolName(key: string, toolName: string): boolean {
  return (
    key === toolName ||
    key.endsWith(`:${toolName}`) ||
    key.endsWith(`.${toolName}`) ||
    key.endsWith(`/${toolName}`)
  );
}

/**
 * Strips disallowed controller-tier cairn tools from OpenCode's outbound `event.tools`
 * map so `"human"` mode sends zero extra Zone 1 tool-schema tokens.
 */
export function filterEventToolsForControllerMode(
  eventTools: SessionContext["tools"] | undefined,
  mode: ControllerMode,
): void {
  if (eventTools === undefined || eventTools === null) return;
  const allowed = new Set<string>(getAllowedControllerTools(mode));
  const disallowed = ALL_CONTROLLER_CAIRN_TOOLS.filter(
    (name) => !allowed.has(name),
  );
  if (disallowed.length === 0) return;

  for (const key of Object.keys(eventTools)) {
    if (disallowed.some((name) => matchesToolName(key, name))) {
      delete eventTools[key];
    }
  }
}

interface ToolOutput {
  readonly content: string;
}

function textOutput(content: string): ToolOutput {
  return { content };
}

function errorOutput(err: unknown): ToolOutput {
  return { content: `Error: ${errorMessage(err)}` };
}

/** `input[key]` trimmed when it is a string, `""` otherwise. */
function readTrimmedString(input: unknown, key: string): string {
  const value = (input as Readonly<Record<string, unknown>>)[key];
  return typeof value === "string" ? value.trim() : "";
}

/** `input[key]` trimmed when it is a non-blank string, `fallback` otherwise. */
function readTrimmedStringOr(
  input: unknown,
  key: string,
  fallback: string,
): string {
  const value = readTrimmedString(input, key);
  return value.length > 0 ? value : fallback;
}

/** The pin `kind` argument; anything but `"verbatim"` / `"distilled"` means distilled. */
function readPinKind(input: unknown): "verbatim" | "distilled" {
  const kind = (input as { readonly kind?: unknown }).kind;
  return kind === "verbatim" || kind === "distilled" ? kind : "distilled";
}

/** JSON schema of the optional pin `kind` argument (a fresh object per tool). */
function pinKindSchema() {
  return {
    type: "string",
    enum: ["verbatim", "distilled"],
    description: "verbatim or distilled (default distilled).",
  };
}

function isAllowedInMode(mode: ControllerMode, toolName: string): boolean {
  return getAllowedControllerTools(mode).includes(toolName);
}

function autonomousModeRequired(
  toolName: string,
  mode: ControllerMode,
  hint = "",
): ToolOutput {
  return textOutput(
    `Error: ${toolName} requires controllerMode "autonomous" (current: "${mode}").${hint}`,
  );
}

/**
 * Registers `cairn_close_task` / `cairn_abandon_task`: reversible-tier tools that close the
 * active task with a one-line stub as the model (`model_autonomous`) and advance Zone 4.
 */
function addTaskBoundaryTool(
  tools: ToolEditor,
  manager: CairnSessionManager,
  spec: {
    readonly name: (typeof REVERSIBLE_CAIRN_TOOLS)[number];
    readonly description: string;
    readonly stubLineDescription: string;
    readonly outcome: TaskCloseOutcome;
    /** Append the [MODEL] pin hygiene hint when closing in autonomous mode. */
    readonly pinHygieneHint: boolean;
  },
): void {
  tools.add({
    name: spec.name,
    description: spec.description,
    input: {
      type: "object",
      properties: {
        stubLine: {
          type: "string",
          description: spec.stubLineDescription,
        },
      },
      required: ["stubLine"],
      additionalProperties: false,
    },
    execute: async (rawInput, context) => {
      const stubLine = readTrimmedString(rawInput, "stubLine");
      if (stubLine.length === 0) {
        return textOutput("Error: stubLine must be a non-empty string.");
      }
      return manager.runExclusive(context.sessionID, async () => {
        const mode = await manager.getEffectiveControllerMode(
          context.sessionID,
        );
        if (!isAllowedInMode(mode, spec.name)) {
          return textOutput(
            `Error: ${spec.name} is disabled in controllerMode "${mode}". Enable with "/cairn controller reversible" or "/cairn controller autonomous".`,
          );
        }
        try {
          const closed = await manager.closeAndAdvanceTask(context.sessionID, {
            outcome: spec.outcome,
            stubLine,
            actor: MODEL_AUTHORITY,
          });
          let pinHygieneHint = "";
          if (spec.pinHygieneHint && mode === "autonomous") {
            const { snapshot } = await manager.inspect(context.sessionID);
            if (snapshot !== null) {
              pinHygieneHint = formatModelPinHygieneHint(snapshot);
            }
          }
          return textOutput(
            `Task ${spec.outcome} (${closed.stubId}, ref: ${closed.archiveRef}, promoted ${closed.promotedCount} pin(s), pruned ${closed.prunedMessageCount} message(s)). Active task is now ${closed.nextTaskId}.${pinHygieneHint}`,
          );
        } catch (err) {
          return errorOutput(err);
        }
      });
    },
  });
}

/**
 * Registers cairn's model-callable tools on OpenCode's ToolEditor using plain JSON Schema
 * (zero dependency on a specific Effect version).
 *
 * Epistemic authority: the proposal tools only create proposals a human approves with
 * `/cairn approve`. The controller-tier tools act directly as `model_autonomous` and only
 * in the controllerMode that allows them (close/abandon from "reversible", pin/unpin/
 * supersede in "autonomous"); they can never change human-authored pins.
 */
export function registerCairnTools(
  tools: ToolEditor,
  manager: CairnSessionManager,
): void {
  tools.add({
    name: CAIRN_TOOL_NAMES.inspect,
    description:
      "Inspect cairn Living Plan, Pins, Lessons, archived Task Stubs (ArchiveRefs), pending proposals, and Zone 4 working-window / warm-vs-cold cache telemetry. Read-only; writes no project files (safe in plan mode).",
    options: { codemode: { idempotent: true } },
    input: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    execute: async (_input, context) =>
      textOutput(await renderInspectionReport(manager, context.sessionID)),
  });

  tools.add({
    name: CAIRN_TOOL_NAMES.proposePin,
    description:
      "Propose a durable Pin (settled decision, contract, or invariant) for /cairn approve. Modifies session context only; writes no project files (safe in plan mode).",
    input: {
      type: "object",
      properties: {
        content: {
          type: "string",
          description: "Concise settled decision, contract, or invariant.",
        },
        kind: pinKindSchema(),
      },
      required: ["content"],
      additionalProperties: false,
    },
    execute: async (rawInput, context) => {
      const content = readTrimmedString(rawInput, "content");
      if (content.length === 0) {
        return textOutput("Error: Pin content must be a non-empty string.");
      }
      const kind = readPinKind(rawInput);
      return manager.runExclusive(context.sessionID, async () => {
        const session = await manager.getOrOpen(context.sessionID);
        const proposalId = await session.proposePin({ kind, content });
        return textOutput(
          `Proposed Pin (${proposalId}, status=pending). Ask the user to run "/cairn approve ${proposalId}" to promote it.`,
        );
      });
    },
  });

  tools.add({
    name: CAIRN_TOOL_NAMES.proposeLesson,
    description:
      "Propose a durable cross-task Lesson for /cairn approve. Modifies session context only; writes no project files (safe in plan mode).",
    input: {
      type: "object",
      properties: {
        content: {
          type: "string",
          description: "Durable engineering lesson.",
        },
      },
      required: ["content"],
      additionalProperties: false,
    },
    execute: async (rawInput, context) => {
      const content = readTrimmedString(rawInput, "content");
      if (content.length === 0) {
        return textOutput("Error: Lesson content must be a non-empty string.");
      }
      return manager.runExclusive(context.sessionID, async () => {
        const session = await manager.getOrOpen(context.sessionID);
        const proposalId = await session.proposeLesson(content);
        return textOutput(
          `Proposed Lesson (${proposalId}, status=pending). Ask the user to run "/cairn approve ${proposalId}" to accept it.`,
        );
      });
    },
  });

  tools.add({
    name: CAIRN_TOOL_NAMES.proposePlanUpdate,
    description:
      "Propose a Zone 2 Living Plan update for /cairn approve. Modifies session context only; writes no project files (safe in plan mode).",
    input: {
      type: "object",
      properties: {
        content: {
          type: "string",
          description: "Proposed full Living Plan markdown.",
        },
        reason: {
          type: "string",
          description: "Short reason for the update.",
        },
      },
      required: ["content", "reason"],
      additionalProperties: false,
    },
    execute: async (rawInput, context) => {
      const content = readTrimmedString(rawInput, "content");
      const reason = readTrimmedString(rawInput, "reason");
      if (content.length === 0 || reason.length === 0) {
        return textOutput(
          "Error: Plan update content and reason must both be non-empty strings.",
        );
      }
      return manager.runExclusive(context.sessionID, async () => {
        const session = await manager.getOrOpen(context.sessionID);
        const proposalId = await session.proposePlanUpdate(content, reason);
        return textOutput(
          `Proposed Living Plan update (${proposalId}, status=pending). Ask the user to run "/cairn approve ${proposalId}" to promote it.`,
        );
      });
    },
  });

  tools.add({
    name: CAIRN_TOOL_NAMES.restore,
    description:
      "Read-only lookup of archived content by ArchiveRef (cairn://<session>/<task>[/<turn>[/<toolCall>]]). ALWAYS pass `query` (e.g. 'term1|term2') or `includeToolOutputs: false` when searching archived tasks for specific values, IDs, or log lines instead of dumping large archives verbatim. Writes no project files (safe in plan mode).",
    options: { codemode: { idempotent: true } },
    input: {
      type: "object",
      properties: {
        archiveRef: {
          type: "string",
          description: "ArchiveRef URI (e.g. cairn://<session>/<task>).",
        },
        query: {
          type: "string",
          description:
            "Case-insensitive filter (substring or `|`-separated OR terms) returning only matching lines + context.",
        },
        contextLines: {
          type: "number",
          description: "Context lines around each query match (default 2).",
        },
        includeToolOutputs: {
          type: "boolean",
          description:
            "Include raw tool outputs (default true; set false for compact prompts/replies).",
        },
        maxChars: {
          type: "number",
          description:
            "Max characters to return (default 24000; prefer `query` over raising maxChars).",
        },
      },
      required: ["archiveRef"],
      additionalProperties: false,
    },
    execute: async (rawInput, context) => {
      const input = rawInput as {
        readonly query?: unknown;
        readonly contextLines?: unknown;
        readonly includeToolOutputs?: unknown;
        readonly maxChars?: unknown;
      };
      const trimmedRef = readTrimmedString(rawInput, "archiveRef");
      if (trimmedRef.length === 0) {
        return textOutput(
          "Error: archiveRef must be a non-empty cairn:// URI. Tip: pass { archiveRef, query: 'term1|term2' } for compact surgical lookup.",
        );
      }
      const ref = trimmedRef as ArchiveRef;
      try {
        parseArchiveRef(ref);
      } catch (err) {
        return errorOutput(err);
      }
      const restoreOptions: RestoreOptions = {
        ...(typeof input.query === "string" && input.query.trim().length > 0
          ? { query: input.query.trim() }
          : {}),
        ...(typeof input.contextLines === "number" &&
        Number.isFinite(input.contextLines)
          ? { contextLines: input.contextLines }
          : {}),
        ...(typeof input.includeToolOutputs === "boolean"
          ? { includeToolOutputs: input.includeToolOutputs }
          : {}),
        maxChars:
          typeof input.maxChars === "number" &&
          Number.isFinite(input.maxChars) &&
          input.maxChars > 0
            ? input.maxChars
            : DEFAULT_RESTORE_MAX_CHARS,
      };
      // Pure read-only archive lookup (manages per-session locking internally to avoid
      // nested child->parent lock acquisition across ancestor sessions).
      try {
        const resolved = await manager.readArchiveWithInheritance(
          context.sessionID,
          ref,
          restoreOptions,
        );
        return textOutput(
          formatRestoreToolResult(trimmedRef, resolved.content),
        );
      } catch (err) {
        return errorOutput(err);
      }
    },
  });

  // --- Reversible-tier tools (filtered out of event.tools in "human" mode) ---

  addTaskBoundaryTool(tools, manager, {
    name: CAIRN_TOOL_NAMES.closeTask,
    description:
      "Close and archive a completed task or sub-phase with a concise one-line stub, promoting any active in-place Pins to Zone 3 and pruning Zone 4 working context losslessly (restorable via cairn_restore). Safe mid-turn during long single-prompt investigations or subagents — you stay in the same turn with a clean window. Requires controllerMode 'reversible' or 'autonomous'. Writes no project files.",
    stubLineDescription:
      "Concise one-line summary of the completed task (decisions, files, key outcomes).",
    outcome: "completed",
    pinHygieneHint: true,
  });

  addTaskBoundaryTool(tools, manager, {
    name: CAIRN_TOOL_NAMES.abandonTask,
    description:
      "Abandon the current dead-end task with a concise one-line stub, archiving its transcript losslessly and resetting Zone 4. Requires controllerMode 'reversible' or 'autonomous'. Writes no project files.",
    stubLineDescription:
      "Concise one-line summary of why the task was abandoned.",
    outcome: "abandoned",
    pinHygieneHint: false,
  });

  // --- Autonomous-tier tools (filtered out of event.tools unless "autonomous") ---

  tools.add({
    name: CAIRN_TOOL_NAMES.pin,
    description:
      "Create an in-place [MODEL] Pin (settled finding, contract, or invariant) that stays in Zone 4 with zero prefix invalidation and promotes to Zone 3 on cairn_close_task. For rolling status or progress updates, prefer cairn_supersede_pin(oldPinId, ...) instead of stacking duplicate pins. Requires controllerMode 'autonomous'. Cannot mutate human Pins. Writes no project files.",
    input: {
      type: "object",
      properties: {
        content: {
          type: "string",
          description: "Concise settled decision, contract, or key finding.",
        },
        kind: pinKindSchema(),
      },
      required: ["content"],
      additionalProperties: false,
    },
    execute: async (rawInput, context) => {
      const content = readTrimmedString(rawInput, "content");
      if (content.length === 0) {
        return textOutput("Error: Pin content must be a non-empty string.");
      }
      const kind = readPinKind(rawInput);
      return manager.runExclusive(context.sessionID, async () => {
        const mode = await manager.getEffectiveControllerMode(
          context.sessionID,
        );
        if (!isAllowedInMode(mode, CAIRN_TOOL_NAMES.pin)) {
          return autonomousModeRequired(
            CAIRN_TOOL_NAMES.pin,
            mode,
            ` Enable with "/cairn controller autonomous" or use ${CAIRN_TOOL_NAMES.proposePin}.`,
          );
        }
        try {
          const session = await manager.getOrOpen(context.sessionID);
          const pinId = await session.pin({
            kind,
            content,
            actor: MODEL_AUTHORITY,
          });
          const pinHygieneHint = formatModelPinHygieneHint(session.inspect());
          return textOutput(
            `Pinned ${pinId} [MODEL] in-place (Zone 4 — promotes to Zone 3 on ${CAIRN_TOOL_NAMES.closeTask}).${pinHygieneHint}`,
          );
        } catch (err) {
          return errorOutput(err);
        }
      });
    },
  });

  tools.add({
    name: CAIRN_TOOL_NAMES.unpin,
    description:
      "Unpin an existing [MODEL] Pin by pinId. Strictly cannot unpin human-authored Pins. Requires controllerMode 'autonomous'. Writes no project files.",
    input: {
      type: "object",
      properties: {
        pinId: {
          type: "string",
          description: "ID of the [MODEL] Pin to unpin.",
        },
        reason: {
          type: "string",
          description: "Short reason for unpinning.",
        },
      },
      required: ["pinId"],
      additionalProperties: false,
    },
    execute: async (rawInput, context) => {
      const pinId = readTrimmedString(rawInput, "pinId");
      if (pinId.length === 0) {
        return textOutput("Error: pinId must be a non-empty string.");
      }
      const reason = readTrimmedStringOr(
        rawInput,
        "reason",
        `Unpinned via ${CAIRN_TOOL_NAMES.unpin}`,
      );
      return manager.runExclusive(context.sessionID, async () => {
        const mode = await manager.getEffectiveControllerMode(
          context.sessionID,
        );
        if (!isAllowedInMode(mode, CAIRN_TOOL_NAMES.unpin)) {
          return autonomousModeRequired(CAIRN_TOOL_NAMES.unpin, mode);
        }
        if (!(await manager.hasActiveState(context.sessionID))) {
          return textOutput("Error: No active cairn session to unpin from.");
        }
        try {
          const session = await manager.getOrOpen(context.sessionID);
          await session.unpin(asPinId(pinId), reason, {
            actor: MODEL_AUTHORITY,
          });
          return textOutput(`Unpinned [MODEL] Pin ${pinId}.`);
        } catch (err) {
          return errorOutput(err);
        }
      });
    },
  });

  tools.add({
    name: CAIRN_TOOL_NAMES.supersedePin,
    description:
      "Replace an existing [MODEL] Pin with updated content. Strictly cannot supersede human-authored Pins. Requires controllerMode 'autonomous'. Writes no project files.",
    input: {
      type: "object",
      properties: {
        oldPinId: {
          type: "string",
          description: "ID of the [MODEL] Pin to supersede.",
        },
        content: {
          type: "string",
          description: "Updated Pin content.",
        },
        kind: pinKindSchema(),
        reason: {
          type: "string",
          description: "Short reason for superseding.",
        },
      },
      required: ["oldPinId", "content"],
      additionalProperties: false,
    },
    execute: async (rawInput, context) => {
      const oldPinId = readTrimmedString(rawInput, "oldPinId");
      const content = readTrimmedString(rawInput, "content");
      if (oldPinId.length === 0 || content.length === 0) {
        return textOutput(
          "Error: oldPinId and content must both be non-empty strings.",
        );
      }
      const kind = readPinKind(rawInput);
      const reason = readTrimmedStringOr(
        rawInput,
        "reason",
        `Superseded via ${CAIRN_TOOL_NAMES.supersedePin}`,
      );
      return manager.runExclusive(context.sessionID, async () => {
        const mode = await manager.getEffectiveControllerMode(
          context.sessionID,
        );
        if (!isAllowedInMode(mode, CAIRN_TOOL_NAMES.supersedePin)) {
          return autonomousModeRequired(CAIRN_TOOL_NAMES.supersedePin, mode);
        }
        if (!(await manager.hasActiveState(context.sessionID))) {
          return textOutput(
            "Error: No active cairn session to supersede a pin in.",
          );
        }
        try {
          const session = await manager.getOrOpen(context.sessionID);
          const newPinId = await session.supersedePin(asPinId(oldPinId), {
            kind,
            content,
            reason,
            actor: MODEL_AUTHORITY,
          });
          return textOutput(
            `Superseded [MODEL] Pin ${oldPinId} with ${newPinId} [MODEL].`,
          );
        } catch (err) {
          return errorOutput(err);
        }
      });
    },
  });
}
