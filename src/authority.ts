import type { EpistemicAuthority } from "@sayedhfatimi/cairn/core";

/** Authority recorded for everything the model writes through the controller tools. */
export const MODEL_AUTHORITY = "model_autonomous" satisfies EpistemicAuthority;

/** Model tag inside Zone 2–4 lines (`(kind, status, MODEL)`, `[completed, MODEL]`). */
export const ZONE_MODEL_TAG = ", MODEL";

/** Model tag after an id in inspect and tool output (`pin-1 [MODEL]`). */
export const INSPECT_MODEL_TAG = " [MODEL]";

export function isModelAuthored(
  authority: EpistemicAuthority | undefined,
): boolean {
  return authority === MODEL_AUTHORITY;
}

/** `tag` for model-authored items, `""` otherwise. */
export function modelTag(
  authority: EpistemicAuthority | undefined,
  tag: string,
): string {
  return isModelAuthored(authority) ? tag : "";
}
