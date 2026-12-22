import {
  APPROVAL_MODES,
  type ApprovalMode,
  COLD_CACHE_MODES,
  CONTROLLER_MODES,
  type ColdCacheMode,
  type ControllerMode,
  isOneOf,
} from "@sayedhfatimi/cairn/core";
import {
  type CairnPluginOptions,
  INHERIT_PARENT_CONTEXT_MODES,
  ZONE23_PLACEMENTS,
} from "./types.js";

/** Context window used when OpenCode's model catalog has none (`defaultContextWindow`). */
export const DEFAULT_CONTEXT_WINDOW = 200_000;

/** Provider prompt-cache TTL used unless `defaultCacheTTLMs` is set: 5 minutes. */
export const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1_000;

/** Events between cairn snapshot checkpoints (pi-cairn uses 10; kept as is, see tracker B7). */
export const SNAPSHOT_INTERVAL_EVENTS = 25;

/** Session defaults applied when the plugin options leave a mode unset. */
export const DEFAULT_APPROVAL_MODE: ApprovalMode = "strict";
export const DEFAULT_CONTROLLER_MODE: ControllerMode = "autonomous";
export const DEFAULT_COLD_CACHE_MODE: ColdCacheMode = "advisory";

/** Live ContextSession handles (and observed transcripts) kept in memory per plugin. */
export const DEFAULT_MAX_CACHED_SESSIONS = 64;

/** `defaultContextWindow` when it is a positive finite number, else the default. */
export function resolveDefaultContextWindow(
  options: CairnPluginOptions,
): number {
  return typeof options.defaultContextWindow === "number" &&
    Number.isFinite(options.defaultContextWindow) &&
    options.defaultContextWindow > 0
    ? options.defaultContextWindow
    : DEFAULT_CONTEXT_WINDOW;
}

/**
 * `defaultCacheTTLMs` when it is a finite number `> 0`, else the default (0, negatives,
 * non-finite values and non-numbers all fall back to 5 minutes, as in pi-cairn).
 */
export function resolveDefaultCacheTTLMs(options: CairnPluginOptions): number {
  return typeof options.defaultCacheTTLMs === "number" &&
    Number.isFinite(options.defaultCacheTTLMs) &&
    options.defaultCacheTTLMs > 0
    ? options.defaultCacheTTLMs
    : DEFAULT_CACHE_TTL_MS;
}

/** Plugin options from OpenCode's raw `ctx.options`, with programmatic overrides on top. */
export function resolvePluginOptions(
  raw: unknown,
  override?: CairnPluginOptions,
): CairnPluginOptions {
  return {
    ...parsePluginOptions(raw),
    ...override,
  };
}

/** Mode keys checked against their allowed values; an invalid value is dropped so its default applies. */
const MODE_KEYS: ReadonlyArray<
  readonly [keyof CairnPluginOptions, readonly string[]]
> = [
  ["approvalMode", APPROVAL_MODES],
  ["controllerMode", CONTROLLER_MODES],
  ["coldCacheMode", COLD_CACHE_MODES],
  ["inheritParentContext", INHERIT_PARENT_CONTEXT_MODES],
  ["zone23Placement", ZONE23_PLACEMENTS],
];

export function parsePluginOptions(raw: unknown): CairnPluginOptions {
  if (raw === null || raw === undefined || typeof raw !== "object") {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  const sanitized: Record<string, unknown> = { ...obj };
  for (const [key, allowed] of MODE_KEYS) {
    if (obj[key] !== undefined && !isOneOf(allowed, obj[key])) {
      delete sanitized[key];
    }
  }
  return sanitized as CairnPluginOptions;
}
