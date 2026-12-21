import { CONTROLLER_MODES, isOneOf } from "@sayedhfatimi/cairn/core";
import {
  type CairnPluginOptions,
  INHERIT_PARENT_CONTEXT_MODES,
} from "./types.js";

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
