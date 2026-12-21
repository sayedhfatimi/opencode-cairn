import { createCairnPlugin } from "./plugin.js";

export { executeCairnCommand } from "./commands.js";
export {
  type FormatInspectionOptions,
  formatInspection,
} from "./inspection-format.js";
export {
  classifyOpenCodeSyntheticTurn,
  convertOpenCodeMessagesToTurns,
  isCairnControlMessage,
  snapToAtomicBoundary,
} from "./opencode-messages.js";
export { type CreateCairnPluginOptions, createCairnPlugin } from "./plugin.js";
export {
  type ProjectContextParams,
  type ProjectContextResult,
  type ProjectInheritedParentContextParams,
  projectInheritedParentContext,
  projectOpenCodeContext,
} from "./projector.js";
export {
  inferCacheWriteToReadRatio,
  OpenCodeProviderAdapter,
  type OpenCodeProviderAdapterOptions,
  OpenCodeSummarizer,
  type TextGenerator,
} from "./provider-bridge.js";
export {
  CairnSessionManager,
  type CloseAndAdvanceTaskParams,
  type CloseAndAdvanceTaskResult,
  type InheritedSessionInspection,
  type OpenCodeInspection,
  type ParentSessionResolver,
  type SessionManagerOptions,
  type TrailingAssistantFetcher,
} from "./session-manager.js";
export { OpenCodeStorageSessionStore } from "./storage-store.js";
export {
  ALL_CONTROLLER_CAIRN_TOOLS,
  AUTONOMOUS_ONLY_CAIRN_TOOLS,
  filterEventToolsForControllerMode,
  getAllowedControllerTools,
  REVERSIBLE_CAIRN_TOOLS,
  registerCairnTools,
} from "./tools.js";
export type {
  CairnControlMetadata,
  CairnPluginOptions,
  InheritedParentContext,
  InheritParentContextMode,
  OpenCodeSessionCursor,
  StorageLike,
} from "./types.js";
export {
  CAIRN_CONTROL_METADATA_KEY,
  CAIRN_SYSTEM_METADATA_KEY,
  INHERIT_PARENT_CONTEXT_MODES,
} from "./types.js";
export { renderCairnSystemParts, type SystemPart } from "./zone-render.js";

export default createCairnPlugin();
