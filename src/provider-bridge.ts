import type {
  CompactSpanInput,
  CompactSpanResult,
  ConsolidationDraft,
  ConsolidationDraftInput,
  DistillPinInput,
  DistillPinResult,
  ProviderAdapter,
  ProviderCapabilities,
  RequestProjection,
  SummarizationPort,
} from "@sayedhfatimi/cairn/core";

export interface OpenCodeProviderAdapterOptions {
  readonly modelId: string;
  readonly maxContextWindow?: number;
  readonly cacheTTLMs?: number;
  readonly supportsExplicitCacheBreakpoints?: boolean;
  readonly cacheWriteToReadRatio?: number;
}

/**
 * Infers provider cache-write to cache-read pricing ratio so voluntary Stage-1 masking
 * avoids mid-task prefix cache busts that cannot amortize.
 */
export function inferCacheWriteToReadRatio(modelId: string): number {
  // Claude 5.x (Anthropic, Vertex AI @date, Bedrock :0, reversed): 25:1 ($2.50/M write vs $0.10/M read)
  if (
    /claude-(?:(?:sonnet|opus|haiku|fable)-5|5(?:[.-]\d+)?-(?:sonnet|opus|haiku|fable))(?:[.\-:@]|$)/i.test(
      modelId,
    )
  ) {
    return 25;
  }
  // Claude 4.x / 3.x: 12.5:1 (1.25x base write vs 0.10x base read)
  if (/(?:^anthropic\/|claude-)/i.test(modelId)) {
    return 12.5;
  }
  // OpenAI GPT-5 / o3 / o4 (90% cached discount -> 10:1) and Gemini Flash (90% discount -> 10:1)
  if (
    /(?:^|\/)(?:gpt-5|o3|o4)(?:[.\-:@]|$)/i.test(modelId) ||
    /gemini-[^/]*flash/i.test(modelId)
  ) {
    return 10;
  }
  // OpenAI GPT-4o (50% cached discount -> 2:1)
  if (/(?:^|\/)gpt-4o(?:[.\-:@]|$)/i.test(modelId)) {
    return 2;
  }
  // Default (GPT-4.1 / Gemini Pro: 75% cached discount -> 4:1)
  return 4;
}

/**
 * Lightweight ProviderAdapter bridging OpenCode's active model metadata into cairn's
 * ContextSession. OpenCode handles final wire serialization; cairn produces the
 * 4-zone RequestProjection that projector.ts applies onto OpenCode's system/messages.
 */
export class OpenCodeProviderAdapter
  implements ProviderAdapter<RequestProjection>
{
  readonly id = "opencode";
  readonly modelId: string;
  readonly capabilities: ProviderCapabilities;

  constructor(options: OpenCodeProviderAdapterOptions) {
    this.modelId = options.modelId;
    this.capabilities = {
      maxContextWindow: options.maxContextWindow ?? 200_000,
      cacheTTLMs: options.cacheTTLMs ?? 5 * 60 * 1_000,
      supportsExplicitCacheBreakpoints:
        options.supportsExplicitCacheBreakpoints ?? true,
      cacheWriteToReadRatio:
        options.cacheWriteToReadRatio ??
        inferCacheWriteToReadRatio(options.modelId),
    };
  }

  countTokens(text: string): number {
    return Math.max(1, Math.ceil(text.length / 4));
  }

  serialize(projection: RequestProjection): RequestProjection {
    return projection;
  }
}

export type TextGenerator = (input: {
  readonly prompt: string;
  readonly system?: string;
}) => Promise<string>;

/**
 * SummarizationPort backed by OpenCode's stateless text generation API when available,
 * with a clean deterministic fallback so Stage-2 compaction and pin consolidation never crash.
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
      content: trimmed.length > 240 ? `${trimmed.slice(0, 237)}...` : trimmed,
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
