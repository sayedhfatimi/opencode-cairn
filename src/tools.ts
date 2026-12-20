import type { ToolEditor } from "@opencode/plugin/promise/tool";
import { type ArchiveRef, parseArchiveRef } from "@sayedhfatimi/cairn/core";
import {
  type CairnSessionManager,
  formatInspection,
} from "./session-manager.js";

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
      "Inspect cairn's current session state: Living Plan, consolidated Zone 3 Pins, in-place Zone 4 Pins, Lessons, archived Task Stubs (with ArchiveRefs), and pending proposals.",
    input: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    execute: async (_input, context) => {
      return manager.runExclusive(context.sessionID, async () => {
        const { snapshot, cursor } = await manager.inspect(context.sessionID);
        return { content: formatInspection(snapshot, cursor) };
      });
    },
  });

  tools.add({
    name: "cairn_propose_pin",
    description:
      "Propose a durable Pin (settled technical decision or constraint) for human approval. Proposals remain derived until the user runs /cairn approve <proposalId>.",
    input: {
      type: "object",
      properties: {
        content: {
          type: "string",
          description: "The concise settled decision or invariant to pin.",
        },
        kind: {
          type: "string",
          enum: ["verbatim", "distilled"],
          description:
            "Whether the pin is verbatim or distilled (defaults to distilled).",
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
      "Propose a durable cross-task Lesson for human approval. Remains derived until approved via /cairn approve <proposalId>.",
    input: {
      type: "object",
      properties: {
        content: {
          type: "string",
          description: "The durable engineering lesson to record.",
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
      "Propose an update to the Zone 2 Living Plan for human approval. Remains derived until approved via /cairn approve <proposalId>.",
    input: {
      type: "object",
      properties: {
        content: {
          type: "string",
          description: "The proposed full Living Plan markdown content.",
        },
        reason: {
          type: "string",
          description: "Short explanation of why the plan should change.",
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
      "Restore verbatim content from a closed task, archived turn, or Stage-1 masked tool output using its ArchiveRef (cairn://<session>/<task>[/<turn>[/<toolCall>]]).",
    input: {
      type: "object",
      properties: {
        archiveRef: {
          type: "string",
          description:
            "The ArchiveRef URI to restore (e.g. cairn://<session>/<task>).",
        },
      },
      required: ["archiveRef"],
      additionalProperties: false,
    },
    execute: async (rawInput, context) => {
      const input = rawInput as { readonly archiveRef?: unknown };
      const trimmedRef =
        typeof input.archiveRef === "string" ? input.archiveRef.trim() : "";
      if (trimmedRef.length === 0) {
        return { content: "Error: archiveRef must be a non-empty URI." };
      }
      const ref = trimmedRef as ArchiveRef;
      parseArchiveRef(ref);
      return manager.runExclusive(context.sessionID, async () => {
        if (!(await manager.hasActiveState(context.sessionID))) {
          return {
            content:
              "Error: No active cairn session archive exists for this session.",
          };
        }
        const session = await manager.getOrOpen(context.sessionID);
        const restoreId = await session.restore(ref);
        const span = session.state.restoredSpans.find(
          (s) => s.restoreId === restoreId,
        );
        return {
          content: `Restored ${trimmedRef} (restoreId=${restoreId}):\n${span?.content ?? "(empty)"}`,
        };
      });
    },
  });
}
