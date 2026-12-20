import { createCairnPlugin } from "./plugin.js";

export { executeCairnCommand } from "./commands.js";
export { type CreateCairnPluginOptions, createCairnPlugin } from "./plugin.js";
export {
  CAIRN_CONTROL_METADATA_KEY,
  CAIRN_SYSTEM_METADATA_KEY,
  convertOpenCodeMessagesToTurns,
  isCairnControlMessage,
  type ProjectContextResult,
  projectOpenCodeContext,
  renderCairnSystemParts,
  snapToAtomicBoundary,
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
  formatInspection,
  type SessionManagerOptions,
} from "./session-manager.js";
export { OpenCodeStorageSessionStore } from "./storage-store.js";
export { registerCairnTools } from "./tools.js";
export type {
  CairnControlMetadata,
  CairnPluginOptions,
  OpenCodeSessionCursor,
  StorageLike,
} from "./types.js";

export default createCairnPlugin();
