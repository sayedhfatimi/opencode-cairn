import {
  APPROVAL_MODES,
  type ApprovalMode,
  type BudgetConfig,
  COLD_CACHE_MODES,
  CONTROLLER_MODES,
  type ColdCacheMode,
  type ControllerMode,
  isOneOf,
  sanitizeBudgetPatch,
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

/**
 * The `defaultContextWindow` rule shared by every entry path (ctx.options, a programmatic
 * override, options handed straight to the session manager): a finite number `> 0`.
 */
export function isValidContextWindow(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** `defaultContextWindow` when it is valid (`isValidContextWindow`), else the default. */
export function resolveDefaultContextWindow(
  options: CairnPluginOptions,
): number {
  return isValidContextWindow(options.defaultContextWindow)
    ? options.defaultContextWindow
    : DEFAULT_CONTEXT_WINDOW;
}

/**
 * The `defaultCacheTTLMs` rule shared by every path that reaches core (ctx.options, a
 * programmatic override, options handed straight to the session manager): only a finite
 * number `> 0` is accepted; 0, negatives, non-finite values and non-numbers are invalid.
 */
export function isValidCacheTTLMs(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * `options` without an invalid `defaultCacheTTLMs`, so the next config layer (else the
 * 5-minute default) applies; returned unchanged when the value is absent or valid.
 */
export function dropInvalidCacheTTL(
  options: CairnPluginOptions,
): CairnPluginOptions {
  if (
    options.defaultCacheTTLMs === undefined ||
    isValidCacheTTLMs(options.defaultCacheTTLMs)
  ) {
    return options;
  }
  const { defaultCacheTTLMs: _invalid, ...rest } = options;
  return rest;
}

/** `defaultCacheTTLMs` when it is valid (`isValidCacheTTLMs`), else the 5-minute default. */
export function resolveDefaultCacheTTLMs(options: CairnPluginOptions): number {
  return isValidCacheTTLMs(options.defaultCacheTTLMs)
    ? options.defaultCacheTTLMs
    : DEFAULT_CACHE_TTL_MS;
}

/** A string with at least one non-whitespace character. */
function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * The `summarizerModel` rule shared by every entry path (ctx.options, a programmatic
 * override, options handed straight to the session manager): a plain object whose
 * `providerID` and `id` are non-blank strings and whose `variant`, when set, is a
 * non-blank string too (OpenCode's model ref types it as an optional string). Other
 * keys are ignored. A valid value is kept unchanged (no trimming).
 */
export function isValidSummarizerModel(
  value: unknown,
): value is NonNullable<CairnPluginOptions["summarizerModel"]> {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return false;
  }
  const { providerID, id, variant } = value as Record<string, unknown>;
  return (
    isNonBlankString(providerID) &&
    isNonBlankString(id) &&
    (variant === undefined || isNonBlankString(variant))
  );
}

/**
 * Plugin options from OpenCode's raw `ctx.options`, with programmatic overrides on top.
 * Both layers go through `parsePluginOptions`, so an invalid override value is dropped and
 * the `opencode.jsonc` value (else the default) applies; a nullish override adds nothing.
 * `budget` merges field by field, as in pi-cairn: each layer's valid fields (core
 * `sanitizeBudgetPatch`), the override's on top; no valid field on either layer gives no
 * `budget` key, so core's defaults apply.
 */
export function resolvePluginOptions(
  raw: unknown,
  override?: CairnPluginOptions,
): CairnPluginOptions {
  const { budget: configBudget, ...config } = parsePluginOptions(raw);
  const { budget: overrideBudget, ...rest } = parsePluginOptions(override);
  const budget: Partial<BudgetConfig> = {
    ...sanitizeBudgetPatch(configBudget),
    ...sanitizeBudgetPatch(overrideBudget),
  };
  return {
    ...config,
    ...rest,
    ...(Object.keys(budget).length > 0 ? { budget } : {}),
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

/** Keys that must be booleans; any other value is dropped so its default applies. */
const BOOLEAN_KEYS: ReadonlyArray<keyof CairnPluginOptions> = [
  "autoMask",
  "setCacheAffinity",
];

/**
 * Plugin options with every invalid or `undefined` value dropped so the next layer (else
 * the default) applies: mode keys must be a known value, `autoMask` and `setCacheAffinity` booleans,
 * `defaultContextWindow` and `defaultCacheTTLMs` a finite number `> 0`, `summarizerModel` a
 * `{ providerID, id, variant? }` model ref (`isValidSummarizerModel`). `budget` is kept
 * as given: `resolvePluginOptions` merges it field by field and the session manager runs
 * it through core `sanitizeBudgetPatch`. Used for `ctx.options`, programmatic overrides
 * and options handed straight to the session manager; a nullish or non-object value
 * gives `{}`.
 */
export function parsePluginOptions(raw: unknown): CairnPluginOptions {
  if (raw === null || raw === undefined || typeof raw !== "object") {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  const sanitized: Record<string, unknown> = { ...obj };
  // An absent value never overrides the layer below: `{ key: undefined }` is dropped.
  for (const key of Object.keys(sanitized)) {
    if (sanitized[key] === undefined) {
      delete sanitized[key];
    }
  }
  for (const [key, allowed] of MODE_KEYS) {
    if (obj[key] !== undefined && !isOneOf(allowed, obj[key])) {
      delete sanitized[key];
    }
  }
  for (const key of BOOLEAN_KEYS) {
    if (obj[key] !== undefined && typeof obj[key] !== "boolean") {
      delete sanitized[key];
    }
  }
  if (
    obj.defaultContextWindow !== undefined &&
    !isValidContextWindow(obj.defaultContextWindow)
  ) {
    delete sanitized.defaultContextWindow;
  }
  if (
    obj.summarizerModel !== undefined &&
    !isValidSummarizerModel(obj.summarizerModel)
  ) {
    delete sanitized.summarizerModel;
  }
  return dropInvalidCacheTTL(sanitized as CairnPluginOptions);
}
