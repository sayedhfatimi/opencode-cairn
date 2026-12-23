import {
  type CompactSpanInput,
  type CompactSpanResult,
  type ConsolidationDraft,
  type ConsolidationDraftInput,
  type DistillPinInput,
  type DistillPinResult,
  ProjectionPassthroughAdapter,
  type SummarizationPort,
} from "@sayedhfatimi/cairn/core";

export interface OpenCodeProviderAdapterOptions {
  readonly modelId: string;
  readonly maxContextWindow?: number;
  readonly cacheTTLMs?: number;
  readonly supportsExplicitCacheBreakpoints?: boolean;
  readonly cacheWriteToReadRatio?: number;
}

/** Multi-vendor cache-write to cache-read pricing ratio (now provided by cairn core). */
export { inferCacheWriteToReadRatio } from "@sayedhfatimi/cairn/core";

/**
 * Lightweight ProviderAdapter bridging OpenCode's active model metadata into cairn's
 * ContextSession. OpenCode handles final wire serialization; cairn produces the
 * 4-zone RequestProjection that projector.ts applies onto OpenCode's system/messages.
 */
export class OpenCodeProviderAdapter extends ProjectionPassthroughAdapter<"opencode"> {
  constructor(options: OpenCodeProviderAdapterOptions) {
    // Read each option once through [[Get]] (inherited properties and getters
    // included, as before), not via an own-property spread.
    const {
      modelId,
      maxContextWindow,
      cacheTTLMs,
      supportsExplicitCacheBreakpoints,
      cacheWriteToReadRatio,
    } = options;
    super({
      id: "opencode",
      modelId,
      ...(maxContextWindow !== undefined ? { maxContextWindow } : {}),
      ...(cacheTTLMs !== undefined ? { cacheTTLMs } : {}),
      ...(supportsExplicitCacheBreakpoints !== undefined
        ? { supportsExplicitCacheBreakpoints }
        : {}),
      ...(cacheWriteToReadRatio !== undefined ? { cacheWriteToReadRatio } : {}),
    });
  }
}

/** Longest deterministic distill fallback (source text cut with "..." beyond it). */
const DISTILL_FALLBACK_MAX_CHARS = 240;
const ELLIPSIS = "...";

export type TextGenerator = (input: {
  readonly prompt: string;
  readonly system?: string;
}) => Promise<string>;

/**
 * SummarizationPort backed by OpenCode's stateless text generation API when available,
 * with a clean deterministic fallback so Stage-2 compaction and pin consolidation never crash.
 * The plugin does not call this summarizer today: it never runs Stage-2 compaction, pin
 * distillation or pin consolidation, so only code that drives those core operations reaches it.
 */
export class OpenCodeSummarizer implements SummarizationPort {
  private readonly generateText: TextGenerator | undefined;

  constructor(generateText?: TextGenerator) {
    this.generateText = generateText;
  }

  async compactSpan(input: CompactSpanInput): Promise<CompactSpanResult> {
    if (this.generateText !== undefined) {
      try {
        const prompt = [
          `Summarize the following ${input.turns.length} archived turns concisely for an ongoing coding task${input.targetMaxTokens ? ` (target <= ${input.targetMaxTokens} tokens)` : ""}.`,
          "Preserve file paths, concrete decisions, errors encountered, and unresolved questions. Never invent facts.",
          "",
          JSON.stringify(input.turns),
        ].join("\n");
        const summary = (
          await this.generateText({
            system: "You are a precise technical context compactor.",
            prompt,
          })
        ).trim();
        if (summary.length > 0) {
          return { summary };
        }
      } catch {
        // Fall through to deterministic compaction summary.
      }
    }
    return {
      summary: `[Compacted ${input.turnIds.length} turns (${input.turnIds[0] ?? "?"}..${input.turnIds[input.turnIds.length - 1] ?? "?"}) — full history restorable via cairn_restore]`,
    };
  }

  async distillPin(input: DistillPinInput): Promise<DistillPinResult> {
    if (this.generateText !== undefined) {
      try {
        const prompt = [
          "Distill the following engineering decision into one concise, authoritative constraint sentence.",
          ...(input.guidance ? [`Guidance: ${input.guidance}`] : []),
          "",
          input.sourceText,
        ].join("\n");
        const content = (
          await this.generateText({
            system:
              "You distill technical decisions into crisp, lossless invariants.",
            prompt,
          })
        ).trim();
        if (content.length > 0) {
          return { content };
        }
      } catch {
        // Fall through to deterministic distillation.
      }
    }
    const trimmed = input.sourceText.trim();
    return {
      content:
        trimmed.length > DISTILL_FALLBACK_MAX_CHARS
          ? `${trimmed.slice(0, DISTILL_FALLBACK_MAX_CHARS - ELLIPSIS.length)}${ELLIPSIS}`
          : trimmed,
    };
  }

  async draftConsolidation(
    input: ConsolidationDraftInput,
  ): Promise<ConsolidationDraft> {
    const allIds = input.activePins.map((p) => p.pinId);
    if (this.generateText !== undefined && input.activePins.length > 0) {
      try {
        const pinLines = input.activePins.map(
          (p, idx) => `${idx + 1}. [${p.pinId}] ${p.content}`,
        );
        const prompt = [
          `Merge the following ${input.activePins.length} settled pins into a concise, non-redundant set of distilled invariants.`,
          "Return one invariant per line starting with '- '. Preserve every hard technical constraint.",
          "",
          ...pinLines,
        ].join("\n");
        const text = (
          await this.generateText({
            system:
              "You consolidate technical invariants without dropping constraints.",
            prompt,
          })
        ).trim();
        const lines = text
          .split("\n")
          .map((line) => line.replace(/^[-*]\s*/, "").trim())
          .filter((line) => line.length > 0);
        if (lines.length > 0) {
          return {
            mergedPins: lines.map((content) => ({
              content,
              mergedFrom: allIds,
            })),
            rationale: `Consolidated ${input.activePins.length} pins into ${lines.length} distilled invariants`,
          };
        }
      } catch {
        // Fall through to deterministic merge draft.
      }
    }
    return {
      mergedPins: [
        {
          content: input.activePins.map((p) => p.content).join(" | "),
          mergedFrom: allIds,
        },
      ],
      rationale: `Merged ${input.activePins.length} active pins into 1 distilled pin`,
    };
  }
}
