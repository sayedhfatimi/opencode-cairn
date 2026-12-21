import { createCairnPlugin } from "./plugin.js";

export { executeCairnCommand } from "./commands.js";
export { formatInspection } from "./inspection-format.js";
export {
  classifyOpenCodeSyntheticTurn,
  convertOpenCodeMessagesToTurns,
  isCairnControlMessage,
  snapToAtomicBoundary,
} from "./opencode-messages.js";
export { type CreateCairnPluginOptions, createCairnPlugin } from "./plugin.js";
export {
  type ProjectContextResult,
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
  type ParentSessionResolver,
  type SessionManagerOptions,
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
  OpenCodeSessionCursor,
  StorageLike,
} from "./types.js";
export {
  CAIRN_CONTROL_METADATA_KEY,
  CAIRN_SYSTEM_METADATA_KEY,
} from "./types.js";
export { renderCairnSystemParts } from "./zone-render.js";

export default createCairnPlugin();
