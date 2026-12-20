import type { ToolEditor } from "@opencode/plugin/promise/tool";
import {
  type ArchiveRef,
  parseArchiveRef,
  type RestoreOptions,
} from "@sayedhfatimi/cairn/core";
import {
  type CairnSessionManager,
  formatInspection,
} from "./session-manager.js";

const DEFAULT_RESTORE_MAX_CHARS = 24_000;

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
    name: "cairn_inspect",
    description:
      "Inspect cairn Living Plan, Pins, Lessons, archived Task Stubs (ArchiveRefs), pending proposals, and Zone 4 working-window / warm-vs-cold cache telemetry. Read-only; writes no project files (safe in plan mode).",
    options: { codemode: { idempotent: true } },
    input: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    execute: async (_input, context) => {
      return manager.runExclusive(context.sessionID, async () => {
        const { snapshot, cursor } = await manager.inspect(context.sessionID);
        return {
          content: formatInspection(snapshot, cursor, {
            cacheTTLMs: manager.getDefaultCacheTTLMs(),
          }),
        };
      });
    },
  });

  tools.add({
    name: "cairn_propose_pin",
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
    name: "cairn_propose_lesson",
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
    name: "cairn_propose_plan_update",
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
    name: "cairn_restore",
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
      return manager.runExclusive(context.sessionID, async () => {
        if (!(await manager.hasActiveState(context.sessionID))) {
          return {
            content:
              "Error: No active cairn session archive exists for this session.",
          };
        }
        const session = await manager.getOrOpen(context.sessionID);
        // Pure read-only archive lookup: tool-result already delivers the restored content
        // at the immutable turn position without duplicating it into moving Zone 4 tail.
        try {
          const resolved = session.readArchive(ref, restoreOptions);
          return {
            content: `Restored ${trimmedRef} (read-only):\n${resolved.content.length > 0 ? resolved.content : "(empty)"}`,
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
