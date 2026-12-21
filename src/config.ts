import {
  type ApprovalMode,
  CONTROLLER_MODES,
  type ColdCacheMode,
  type ControllerMode,
  isOneOf,
} from "@sayedhfatimi/cairn/core";
import {
  type CairnPluginOptions,
  INHERIT_PARENT_CONTEXT_MODES,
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

/** `defaultCacheTTLMs` when it is a finite number `>= 0`, else the default. */
export function resolveDefaultCacheTTLMs(options: CairnPluginOptions): number {
  return typeof options.defaultCacheTTLMs === "number" &&
    Number.isFinite(options.defaultCacheTTLMs) &&
    options.defaultCacheTTLMs >= 0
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

export function parsePluginOptions(raw: unknown): CairnPluginOptions {
  if (raw === null || raw === undefined || typeof raw !== "object") {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  const sanitized: Record<string, unknown> = { ...obj };
  if (
    obj.controllerMode !== undefined &&
    !isOneOf(CONTROLLER_MODES, obj.controllerMode)
  ) {
    delete sanitized.controllerMode;
  }
  if (
    obj.inheritParentContext !== undefined &&
    !isOneOf(INHERIT_PARENT_CONTEXT_MODES, obj.inheritParentContext)
  ) {
    delete sanitized.inheritParentContext;
  }
  return sanitized as CairnPluginOptions;
}
