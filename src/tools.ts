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
  type SessionSnapshot,
} from "@sayedhfatimi/cairn/core";
import { isModelAuthored, MODEL_AUTHORITY } from "./authority.js";
import { formatInspection } from "./inspection-format.js";
import type { CairnSessionManager } from "./session-manager.js";

const DEFAULT_RESTORE_MAX_CHARS = 24_000;
const MODEL_PIN_HYGIENE_THRESHOLD = 3;
const MAX_HYGIENE_PIN_LIST = 10;
const HYGIENE_PIN_PREVIEW_CHARS = 72;

function formatModelPinHygieneHint(snapshot: SessionSnapshot): string {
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
    lines.push(`  ... and ${overflow} more (run cairn_inspect for full list)`);
  }
  return `\nActive [MODEL] pins (${modelPins.length}):\n${lines.join("\n")}\nTip: update rolling status/progress pins with cairn_supersede_pin(oldPinId, ...) or remove obsolete ones with cairn_unpin(pinId) instead of stacking duplicates.`;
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

/**
 * Registers cairn's model-callable tools on OpenCode's ToolEditor using plain JSON Schema
 * (zero dependency on a specific Effect version).
 *
 * Epistemic authority invariant: every write tool callable by the model creates a
 * `derived` proposal (never silently promoting to authoritative Zone 2/3 state).
 * Only human /cairn commands (or explicit approval) promote proposals.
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
    execute: async (_input, context) => {
      const { snapshot, cursor, inheritedFrom, parentSnapshot } =
        await manager.inspectWithInheritance(context.sessionID);
      return {
        content: formatInspection(snapshot, cursor, {
          cacheTTLMs: manager.getDefaultCacheTTLMs(),
          inheritedFrom,
          parentSnapshot,
        }),
      };
    },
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
        kind: {
          type: "string",
          enum: ["verbatim", "distilled"],
          description: "verbatim or distilled (default distilled).",
        },
      },
      required: ["content"],
      additionalProperties: false,
    },
    execute: async (rawInput, context) => {
      const input = rawInput as {
        readonly content?: unknown;
        readonly kind?: unknown;
      };
      const content =
        typeof input.content === "string" ? input.content.trim() : "";
      if (content.length === 0) {
        return { content: "Error: Pin content must be a non-empty string." };
      }
      const kind =
        input.kind === "verbatim" || input.kind === "distilled"
          ? input.kind
          : "distilled";
      return manager.runExclusive(context.sessionID, async () => {
        const session = await manager.getOrOpen(context.sessionID);
        const proposalId = await session.proposePin({ kind, content });
        return {
          content: `Proposed Pin (${proposalId}, status=pending). Ask the user to run "/cairn approve ${proposalId}" to promote it.`,
        };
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
      const input = rawInput as { readonly content?: unknown };
      const content =
        typeof input.content === "string" ? input.content.trim() : "";
      if (content.length === 0) {
        return {
          content: "Error: Lesson content must be a non-empty string.",
        };
      }
      return manager.runExclusive(context.sessionID, async () => {
        const session = await manager.getOrOpen(context.sessionID);
        const proposalId = await session.proposeLesson(content);
        return {
          content: `Proposed Lesson (${proposalId}, status=pending). Ask the user to run "/cairn approve ${proposalId}" to accept it.`,
        };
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
      const input = rawInput as {
        readonly content?: unknown;
        readonly reason?: unknown;
      };
      const content =
        typeof input.content === "string" ? input.content.trim() : "";
      const reason =
        typeof input.reason === "string" ? input.reason.trim() : "";
      if (content.length === 0 || reason.length === 0) {
        return {
          content:
            "Error: Plan update content and reason must both be non-empty strings.",
        };
      }
      return manager.runExclusive(context.sessionID, async () => {
        const session = await manager.getOrOpen(context.sessionID);
        const proposalId = await session.proposePlanUpdate(content, reason);
        return {
          content: `Proposed Living Plan update (${proposalId}, status=pending). Ask the user to run "/cairn approve ${proposalId}" to promote it.`,
        };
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
        readonly archiveRef?: unknown;
        readonly query?: unknown;
        readonly contextLines?: unknown;
        readonly includeToolOutputs?: unknown;
        readonly maxChars?: unknown;
      };
      const trimmedRef =
        typeof input.archiveRef === "string" ? input.archiveRef.trim() : "";
      if (trimmedRef.length === 0) {
        return {
          content:
            "Error: archiveRef must be a non-empty cairn:// URI. Tip: pass { archiveRef, query: 'term1|term2' } for compact surgical lookup.",
        };
      }
      const ref = trimmedRef as ArchiveRef;
      try {
        parseArchiveRef(ref);
      } catch (err) {
        return {
          content: `Error: ${err instanceof Error ? err.message : String(err)}`,
        };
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
        return {
          content: formatRestoreToolResult(trimmedRef, resolved.content),
        };
      } catch (err) {
        return {
          content: `Error: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  });

  // --- Reversible-tier tools (filtered out of event.tools in "human" mode) ---

  tools.add({
    name: CAIRN_TOOL_NAMES.closeTask,
    description:
      "Close and archive a completed task or sub-phase with a concise one-line stub, promoting any active in-place Pins to Zone 3 and pruning Zone 4 working context losslessly (restorable via cairn_restore). Safe mid-turn during long single-prompt investigations or subagents — you stay in the same turn with a clean window. Requires controllerMode 'reversible' or 'autonomous'. Writes no project files.",
    input: {
      type: "object",
      properties: {
        stubLine: {
          type: "string",
          description:
            "Concise one-line summary of the completed task (decisions, files, key outcomes).",
        },
      },
      required: ["stubLine"],
      additionalProperties: false,
    },
    execute: async (rawInput, context) => {
      const input = rawInput as { readonly stubLine?: unknown };
      const stubLine =
        typeof input.stubLine === "string" ? input.stubLine.trim() : "";
      if (stubLine.length === 0) {
        return {
          content: "Error: stubLine must be a non-empty string.",
        };
      }
      return manager.runExclusive(context.sessionID, async () => {
        const mode = await manager.getEffectiveControllerMode(
          context.sessionID,
        );
        if (mode !== "reversible" && mode !== "autonomous") {
          return {
            content: `Error: cairn_close_task is disabled in controllerMode "${mode}". Enable with "/cairn controller reversible" or "/cairn controller autonomous".`,
          };
        }
        try {
          const closed = await manager.closeAndAdvanceTask(context.sessionID, {
            outcome: "completed",
            stubLine,
            actor: MODEL_AUTHORITY,
          });
          let pinHygieneHint = "";
          if (mode === "autonomous") {
            const { snapshot } = await manager.inspect(context.sessionID);
            if (snapshot !== null) {
              pinHygieneHint = formatModelPinHygieneHint(snapshot);
            }
          }
          return {
            content: `Task completed (${closed.stubId}, ref: ${closed.archiveRef}, promoted ${closed.promotedCount} pin(s), pruned ${closed.prunedMessageCount} message(s)). Active task is now ${closed.nextTaskId}.${pinHygieneHint}`,
          };
        } catch (err) {
          return {
            content: `Error: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      });
    },
  });

  tools.add({
    name: CAIRN_TOOL_NAMES.abandonTask,
    description:
      "Abandon the current dead-end task with a concise one-line stub, archiving its transcript losslessly and resetting Zone 4. Requires controllerMode 'reversible' or 'autonomous'. Writes no project files.",
    input: {
      type: "object",
      properties: {
        stubLine: {
          type: "string",
          description:
            "Concise one-line summary of why the task was abandoned.",
        },
      },
      required: ["stubLine"],
      additionalProperties: false,
    },
    execute: async (rawInput, context) => {
      const input = rawInput as { readonly stubLine?: unknown };
      const stubLine =
        typeof input.stubLine === "string" ? input.stubLine.trim() : "";
      if (stubLine.length === 0) {
        return {
          content: "Error: stubLine must be a non-empty string.",
        };
      }
      return manager.runExclusive(context.sessionID, async () => {
        const mode = await manager.getEffectiveControllerMode(
          context.sessionID,
        );
        if (mode !== "reversible" && mode !== "autonomous") {
          return {
            content: `Error: cairn_abandon_task is disabled in controllerMode "${mode}". Enable with "/cairn controller reversible" or "/cairn controller autonomous".`,
          };
        }
        try {
          const closed = await manager.closeAndAdvanceTask(context.sessionID, {
            outcome: "abandoned",
            stubLine,
            actor: MODEL_AUTHORITY,
          });
          return {
            content: `Task abandoned (${closed.stubId}, ref: ${closed.archiveRef}, promoted ${closed.promotedCount} pin(s), pruned ${closed.prunedMessageCount} message(s)). Active task is now ${closed.nextTaskId}.`,
          };
        } catch (err) {
          return {
            content: `Error: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      });
    },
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
        kind: {
          type: "string",
          enum: ["verbatim", "distilled"],
          description: "verbatim or distilled (default distilled).",
        },
      },
      required: ["content"],
      additionalProperties: false,
    },
    execute: async (rawInput, context) => {
      const input = rawInput as {
        readonly content?: unknown;
        readonly kind?: unknown;
      };
      const content =
        typeof input.content === "string" ? input.content.trim() : "";
      if (content.length === 0) {
        return { content: "Error: Pin content must be a non-empty string." };
      }
      const kind =
        input.kind === "verbatim" || input.kind === "distilled"
          ? input.kind
          : "distilled";
      return manager.runExclusive(context.sessionID, async () => {
        const mode = await manager.getEffectiveControllerMode(
          context.sessionID,
        );
        if (mode !== "autonomous") {
          return {
            content: `Error: cairn_pin requires controllerMode "autonomous" (current: "${mode}"). Enable with "/cairn controller autonomous" or use cairn_propose_pin.`,
          };
        }
        try {
          const session = await manager.getOrOpen(context.sessionID);
          const pinId = await session.pin({
            kind,
            content,
            actor: MODEL_AUTHORITY,
          });
          const pinHygieneHint = formatModelPinHygieneHint(session.inspect());
          return {
            content: `Pinned ${pinId} [MODEL] in-place (Zone 4 — promotes to Zone 3 on cairn_close_task).${pinHygieneHint}`,
          };
        } catch (err) {
          return {
            content: `Error: ${err instanceof Error ? err.message : String(err)}`,
          };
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
      const input = rawInput as {
        readonly pinId?: unknown;
        readonly reason?: unknown;
      };
      const pinId = typeof input.pinId === "string" ? input.pinId.trim() : "";
      if (pinId.length === 0) {
        return { content: "Error: pinId must be a non-empty string." };
      }
      const reason =
        typeof input.reason === "string" && input.reason.trim().length > 0
          ? input.reason.trim()
          : "Unpinned via cairn_unpin";
      return manager.runExclusive(context.sessionID, async () => {
        const mode = await manager.getEffectiveControllerMode(
          context.sessionID,
        );
        if (mode !== "autonomous") {
          return {
            content: `Error: cairn_unpin requires controllerMode "autonomous" (current: "${mode}").`,
          };
        }
        if (!(await manager.hasActiveState(context.sessionID))) {
          return {
            content: "Error: No active cairn session to unpin from.",
          };
        }
        try {
          const session = await manager.getOrOpen(context.sessionID);
          await session.unpin(asPinId(pinId), reason, {
            actor: MODEL_AUTHORITY,
          });
          return { content: `Unpinned [MODEL] Pin ${pinId}.` };
        } catch (err) {
          return {
            content: `Error: ${err instanceof Error ? err.message : String(err)}`,
          };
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
        kind: {
          type: "string",
          enum: ["verbatim", "distilled"],
          description: "verbatim or distilled (default distilled).",
        },
        reason: {
          type: "string",
          description: "Short reason for superseding.",
        },
      },
      required: ["oldPinId", "content"],
      additionalProperties: false,
    },
    execute: async (rawInput, context) => {
      const input = rawInput as {
        readonly oldPinId?: unknown;
        readonly content?: unknown;
        readonly kind?: unknown;
        readonly reason?: unknown;
      };
      const oldPinId =
        typeof input.oldPinId === "string" ? input.oldPinId.trim() : "";
      const content =
        typeof input.content === "string" ? input.content.trim() : "";
      if (oldPinId.length === 0 || content.length === 0) {
        return {
          content:
            "Error: oldPinId and content must both be non-empty strings.",
        };
      }
      const kind =
        input.kind === "verbatim" || input.kind === "distilled"
          ? input.kind
          : "distilled";
      const reason =
        typeof input.reason === "string" && input.reason.trim().length > 0
          ? input.reason.trim()
          : "Superseded via cairn_supersede_pin";
      return manager.runExclusive(context.sessionID, async () => {
        const mode = await manager.getEffectiveControllerMode(
          context.sessionID,
        );
        if (mode !== "autonomous") {
          return {
            content: `Error: cairn_supersede_pin requires controllerMode "autonomous" (current: "${mode}").`,
          };
        }
        if (!(await manager.hasActiveState(context.sessionID))) {
          return {
            content: "Error: No active cairn session to supersede a pin in.",
          };
        }
        try {
          const session = await manager.getOrOpen(context.sessionID);
          const newPinId = await session.supersedePin(asPinId(oldPinId), {
            kind,
            content,
            reason,
            actor: MODEL_AUTHORITY,
          });
          return {
            content: `Superseded [MODEL] Pin ${oldPinId} with ${newPinId} [MODEL].`,
          };
        } catch (err) {
          return {
            content: `Error: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      });
    },
  });
}
