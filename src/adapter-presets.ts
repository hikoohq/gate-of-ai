export {
  BUILTIN_ADAPTERS, BUILTIN_BY_ID, BUILTIN_EGRESS_PRESETS, builtinAdapterFor, defaultAdapterIdForProtocol,
} from "./provider-adapters/index.js";
export { anthropicBase } from "./provider-adapters/base.js";
export { normalizeRemoteModels, parseAnthropicModels, parseOpenAiStyleModels } from "./provider-adapters/catalog-parse.js";
