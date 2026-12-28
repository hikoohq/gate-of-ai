import {
  isExecutableGatewayProtocol,
  isProviderUpstreamProtocol,
  isValidHikooId,
  type GatewayRemoteModel,
  type ProviderRegionalEndpoint,
  type ProviderUpstreamProtocol,
} from "@hikoo-core/ai-law-contracts";
import type {
  GatewayAuthMode,
  GatewayEntryKind,
  GatewayGroupStrategy,
  GatewayProtocol,
  GatewayProxyMode,
  ProviderProtocolEndpoint,
} from "@hikoo-core/ai-scroll-spec";
import type { GatewayCachedModels } from "../../src/contract.js";
import {
  GATEWAY_PROTOCOL_ORDER,
  NON_RETRYABLE_STATUS_CODES,
  PROTOCOL_SHORT,
  errorText,
  getProviderEnabledProtocols,
  isOpenRouterOfficialUrl,
  readGatewayEndpoints,
  readGatewayUserTags,
  readGatewayVirtualModels,
  type GatewayListItem,
  type ProviderAdapterInfo,
  type SubscriptionTargetInfo,
} from "./gateway-summary.js";
import { gt, type GateMessageKey } from "./i18n.js";
import { splitProxyUrlCredentials, type EgressPreset, type GatewayVirtualModel } from "./network-types.js";

export * from "./gateway-summary.js";

const LOCALIZED_PRESET_ADAPTER_KEYS: Readonly<Record<string, GateMessageKey>> = {
  "generic-openai": "gate.preset.genericOpenai",
  ollama: "gate.preset.ollama",
  lmstudio: "gate.preset.lmstudio",
  vllm: "gate.preset.vllm",
};

const LOCALIZED_PRESET_REGION_KEYS: Readonly<Record<string, GateMessageKey>> = {
  "dashscope:cn-beijing": "gate.region.dashscope.cnBeijing",
  "dashscope:sg": "gate.region.dashscope.sg",
  "dashscope:us": "gate.region.dashscope.us",
  "dashscope:hk": "gate.region.dashscope.hk",
};

export function formatProviderAdapterDisplayName(
  adapter: Pick<ProviderAdapterInfo, "id" | "name" | "source">,
): string {
  if (adapter.source === "local") return adapter.name;
  const key = LOCALIZED_PRESET_ADAPTER_KEYS[adapter.id];
  return key ? gt(key) : adapter.name;
}

export function formatProviderRegionLabel(
  adapter: Pick<ProviderAdapterInfo, "id" | "source"> | undefined,
  region: Pick<ProviderRegionalEndpoint, "id" | "label">,
): string {
  if (!adapter || adapter.source === "local") return region.label;
  const key = LOCALIZED_PRESET_REGION_KEYS[`${adapter.id}:${region.id}`];
  return key ? gt(key) : region.label;
}

export interface HeaderRow { key: string; value: string }
export interface ModelRow { id: string; requestModel: string; contextLength?: number; maxOutputTokens?: number }

export const CONTEXT_LENGTH_PRESETS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 128_000, label: "128K" },
  { value: 200_000, label: "200K" },
  { value: 256_000, label: "256K" },
  { value: 512_000, label: "512K" },
  { value: 1_000_000, label: "1M" },
];

export type ContextLengthParseResult =
  | { kind: "empty" }
  | { kind: "valid"; value: number }
  | { kind: "invalid" };

export function parseContextLengthInput(raw: string): ContextLengthParseResult {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "empty" };
  if (/^\d+(?:[,_]\d+)*$/.test(trimmed)) {
    const num = Number(trimmed.replace(/[,_]/g, ""));
    return Number.isSafeInteger(num) && num > 0 ? { kind: "valid", value: num } : { kind: "invalid" };
  }
  const compact = /^(\d+(?:\.\d+)?)\s*([km])$/i.exec(trimmed);
  if (compact) {
    const [, digits, unit] = compact;
    const [whole, frac = ""] = digits.split(".");
    const power = unit.toLowerCase() === "m" ? 6 : 3;
    if (frac.length > power) return { kind: "invalid" };
    const scaled = Number(whole + frac.padEnd(power, "0"));
    return Number.isSafeInteger(scaled) && scaled > 0 ? { kind: "valid", value: scaled } : { kind: "invalid" };
  }
  return { kind: "invalid" };
}

export function resolveContextLengthCommit(
  rawText: string,
  confirmedValue?: number,
): { changed: boolean; nextValue?: number } {
  const parsed = parseContextLengthInput(rawText);
  if (parsed.kind === "valid") {
    return { changed: parsed.value !== confirmedValue, nextValue: parsed.value };
  }
  if (parsed.kind === "empty") {
    return { changed: confirmedValue !== undefined, nextValue: undefined };
  }
  return { changed: false, nextValue: confirmedValue };
}

export function positiveSafeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function canonicalModelRow(row: ModelRow): ModelRow {
  const contextLength = positiveSafeInt(row.contextLength);
  const maxOutputTokens = positiveSafeInt(row.maxOutputTokens);
  return {
    id: row.id,
    requestModel: row.requestModel,
    ...(contextLength !== undefined ? { contextLength } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
  };
}

export const UPSTREAM_PROTOCOL_SHORT: Record<ProviderUpstreamProtocol, string> = {
  "openai-chat": "Chat",
  "openai-responses": "Responses",
  "anthropic-messages": "Anthropic",
  "google-gemini": "Gemini",
};

export function resolveRemoteModelDeclaredProtocols(model: Pick<GatewayRemoteModel, "recommendedProtocol" | "supportedProtocols">): ProviderUpstreamProtocol[] {
  const out: ProviderUpstreamProtocol[] = [];
  if (isProviderUpstreamProtocol(model.recommendedProtocol)) {
    out.push(model.recommendedProtocol);
  }
  for (const proto of model.supportedProtocols ?? []) {
    if (isProviderUpstreamProtocol(proto) && !out.includes(proto)) {
      out.push(proto);
    }
  }
  return out;
}

/**
 * Resolves the executable GatewayProtocol list declared by a remote model.
 * - Returns `null` when the model carries no protocol metadata (legacy cache or standard OpenAI catalog),
 *   indicating callers should fall back to the provider's enabled protocols.
 * - Returns `[]` when the model explicitly declares only non-executable native protocols (e.g. `google-gemini`).
 */
export function resolveRemoteModelExecutableProtocols(
  model: Pick<GatewayRemoteModel, "recommendedProtocol" | "supportedProtocols">,
): GatewayProtocol[] | null {
  const declared = resolveRemoteModelDeclaredProtocols(model);
  if (declared.length === 0) return null;
  return declared.filter(isExecutableGatewayProtocol);
}

export function isRemoteModelGeminiOnly(
  model: Pick<GatewayRemoteModel, "recommendedProtocol" | "supportedProtocols">,
): boolean {
  const declared = resolveRemoteModelDeclaredProtocols(model);
  return declared.length > 0 && declared.every((proto) => !isExecutableGatewayProtocol(proto));
}

export function isRemoteModelCompatibleWithProtocol(
  model: Pick<GatewayRemoteModel, "recommendedProtocol" | "supportedProtocols">,
  protocol: GatewayProtocol,
): boolean {
  const executable = resolveRemoteModelExecutableProtocols(model);
  if (executable === null) return true;
  if (executable.length === 0) return false;
  return executable.includes(protocol);
}

export function resolveRemoteModelTargetProtocol(
  model: Pick<GatewayRemoteModel, "recommendedProtocol" | "supportedProtocols">,
  fallbackProtocol: GatewayProtocol,
): GatewayProtocol | null {
  const declared = resolveRemoteModelDeclaredProtocols(model);
  if (declared.length === 0) return fallbackProtocol;
  if (model.recommendedProtocol !== undefined) {
    return isExecutableGatewayProtocol(model.recommendedProtocol) ? model.recommendedProtocol : null;
  }
  const executable = declared.filter(isExecutableGatewayProtocol);
  if (executable.length === 0) return null;
  return executable.includes(fallbackProtocol) ? fallbackProtocol : null;
}

export function findCatalogModelByIdOrRequest(
  mapping: { id: string; requestModel?: string },
  catalog: readonly GatewayRemoteModel[] | undefined,
): GatewayRemoteModel | undefined {
  if (!catalog || catalog.length === 0) return undefined;
  const req = mapping.requestModel?.trim();
  const id = mapping.id.trim();
  if (req) {
    const byReq = catalog.find((m) => m.id === req);
    if (byReq) return byReq;
  }
  if (id && id !== req) {
    return catalog.find((m) => m.id === id);
  }
  return undefined;
}

export function isModelIdBlockedByCatalogForProtocol(
  modelId: string,
  protocol: GatewayProtocol,
  catalog: readonly GatewayRemoteModel[] | undefined,
): boolean {
  const trimmed = modelId.trim();
  if (!trimmed || !catalog || catalog.length === 0) return false;
  const match = catalog.find((m) => m.id === trimmed);
  return Boolean(match && !isRemoteModelCompatibleWithProtocol(match, protocol));
}

export function isCachedModelSafelyRoutable(
  model: Pick<GatewayRemoteModel, "recommendedProtocol" | "supportedProtocols">,
  provider: GatewayListItem,
  groupProtocol?: GatewayProtocol,
): boolean {
  const executable = resolveRemoteModelExecutableProtocols(model);
  if (executable === null) return true;
  if (executable.length === 0) return false;
  const enabledProtos = getProviderEnabledProtocols(provider);
  if (enabledProtos.length === 0) return false;
  if (groupProtocol) {
    const effective = enabledProtos.includes(groupProtocol)
      ? groupProtocol
      : (provider.protocol ?? enabledProtos[0]);
    return executable.includes(effective);
  }
  return enabledProtos.every((proto) => executable.includes(proto));
}

export function normalizeCatalogBaseUrl(
  adapterId: string | undefined,
  upstreamUrl: string | undefined,
): string | null {
  const raw = upstreamUrl?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    const pathname = url.pathname.replace(/\/+$/, "");
    if (adapterId === "opencode-go") {
      const stripped = pathname.replace(
        /\/(?:openai|anthropic)(?:\/v1)?$|\/google(?:\/v1beta|\/v1)?$|\/v1(?:beta)?$/,
        "",
      );
      return `${url.origin}${stripped}`;
    }
    return `${url.origin}${pathname}`;
  } catch {
    return null;
  }
}

export function isLegacyOpenCodeGoModelsCache(
  adapterId: string | null | undefined,
  models: readonly GatewayRemoteModel[],
): boolean {
  if (adapterId !== "opencode-go" || models.length === 0) return false;
  return models.every(
    (m) =>
      !isProviderUpstreamProtocol(m.recommendedProtocol) &&
      !(m.supportedProtocols && m.supportedProtocols.some(isProviderUpstreamProtocol)),
  );
}

function inheritSharedAuthForEnabledProtocol(
  draft: GatewayDraft,
  protocol: GatewayProtocol,
  adapter?: ProviderAdapterInfo,
): GatewayDraft {
  if (draft.entryKind === "group" || draft.authMode !== "api-key") return draft;
  if (!adapter?.sharedAuthHeader) return draft;
  const presetHeader = adapter.defaultAuthHeader?.trim() ?? "";
  if (!presetHeader) return draft;
  if (draft.authHeader.trim() || draft.authPrefix !== "" || draft.authPrefixNone) return draft;
  const protoDefaultHeader = protocol === "anthropic-messages" ? "x-api-key" : "Authorization";
  if (presetHeader.toLowerCase() === protoDefaultHeader.toLowerCase()) return draft;
  const prefix = adapter.defaultAuthPrefix;
  if (prefix === "") {
    return { ...draft, authHeader: presetHeader, authPrefix: "", authPrefixNone: true };
  }
  return {
    ...draft,
    authHeader: presetHeader,
    authPrefix: prefix ?? (presetHeader.toLowerCase() === "authorization" ? "Bearer " : ""),
    authPrefixNone: false,
  };
}

export function ensureProtocolEndpointEnabledForModel(
  draft: GatewayDraft,
  protocol: GatewayProtocol,
  adapter?: ProviderAdapterInfo,
): { draft: GatewayDraft; newlyEnabled: boolean } {
  if (draft.entryKind === "group") return { draft, newlyEnabled: false };
  const cur = draft.endpoints[protocol] ?? createEmptyEndpointDraft(protocol === draft.protocol);
  if (cur.enabled || protocol === draft.protocol) {
    return { draft, newlyEnabled: false };
  }
  let nextUrl = cur.upstreamUrl;
  if (adapter && draft.authMode !== "subscription") {
    if (draft.pendingRegionId === "hk" && needsDashscopeHkWorkspaceId(adapter, "hk")) {
      return { draft, newlyEnabled: false };
    }
    const trimmedCur = nextUrl.trim();
    const shouldSyncOfficial =
      !trimmedCur ||
      (isKnownOfficialAdapterUrl(adapter, trimmedCur) && isKnownOfficialAdapterUrl(adapter, draft.upstreamUrl));
    if (shouldSyncOfficial) {
      const region = matchAdapterRegion(adapter, draft.upstreamUrl);
      const workspaceId = extractDashscopeHkWorkspaceIdFromDraft(draft);
      if (needsDashscopeHkWorkspaceId(adapter, region?.id) && !workspaceId) {
        return { draft, newlyEnabled: false };
      }
      nextUrl = resolveAdapterEndpointUrl(adapter, protocol, region?.id, workspaceId) ?? "";
    }
  }
  const withEndpoint = updateProtocolEndpointDraft(draft, protocol, (ep) => ({
    ...ep,
    enabled: true,
    upstreamUrl: nextUrl,
  }));
  return {
    draft: inheritSharedAuthForEnabledProtocol(withEndpoint, protocol, adapter),
    newlyEnabled: true,
  };
}

export function pickRemoteModelDefaultToDraft(
  draft: GatewayDraft,
  model: GatewayRemoteModel,
  fallbackProtocol: GatewayProtocol,
  adapter?: ProviderAdapterInfo,
): { draft: GatewayDraft; targetProtocol: GatewayProtocol | null; changed: boolean } {
  const modelId = model.id.trim();
  if (!modelId) return { draft, targetProtocol: null, changed: false };
  const targetProtocol = resolveRemoteModelTargetProtocol(model, fallbackProtocol);
  if (!targetProtocol) return { draft, targetProtocol: null, changed: false };
  const ensured = ensureProtocolEndpointEnabledForModel(draft, targetProtocol, adapter);
  const currentDefault = ensured.draft.endpoints[targetProtocol]?.defaultModel ?? "";
  if (!ensured.newlyEnabled && currentDefault === modelId) {
    return { draft: ensured.draft, targetProtocol, changed: false };
  }
  return {
    draft: updateProtocolEndpointDraft(ensured.draft, targetProtocol, (ep) => ({
      ...ep,
      defaultModel: modelId,
    })),
    targetProtocol,
    changed: true,
  };
}

export function pickRemoteModelMappingToDraft(
  draft: GatewayDraft,
  model: GatewayRemoteModel,
  fallbackProtocol: GatewayProtocol,
  adapter?: ProviderAdapterInfo,
): {
  draft: GatewayDraft;
  targetProtocol: GatewayProtocol | null;
  newlyEnabled: boolean;
  status: "added" | "updated" | "exists" | "unsupported";
} {
  const modelId = model.id.trim();
  if (!modelId) return { draft, targetProtocol: null, newlyEnabled: false, status: "unsupported" };
  const targetProtocol = resolveRemoteModelTargetProtocol(model, fallbackProtocol);
  if (!targetProtocol) return { draft, targetProtocol: null, newlyEnabled: false, status: "unsupported" };
  const validCtx = positiveSafeInt(model.contextLength);
  const validMaxOut = positiveSafeInt(model.maxOutputTokens);
  const ensured = ensureProtocolEndpointEnabledForModel(draft, targetProtocol, adapter);
  const ep = ensured.draft.endpoints[targetProtocol];
  const existing = ep?.models.find((r) => r.id.trim() === modelId);
  if (existing) {
    const effectiveReq = existing.requestModel.trim() || existing.id.trim();
    const fillCtx = validCtx !== undefined && existing.contextLength === undefined;
    const fillMaxOut = validMaxOut !== undefined && existing.maxOutputTokens === undefined;
    if (effectiveReq === modelId && (fillCtx || fillMaxOut)) {
      return {
        draft: updateProtocolEndpointDraft(ensured.draft, targetProtocol, (cur) => ({
          ...cur,
          models: cur.models.map((r) =>
            r.id.trim() === modelId
              ? canonicalModelRow({
                  ...r,
                  ...(fillCtx ? { contextLength: validCtx } : {}),
                  ...(fillMaxOut ? { maxOutputTokens: validMaxOut } : {}),
                })
              : r,
          ),
        })),
        targetProtocol,
        newlyEnabled: ensured.newlyEnabled,
        status: "updated",
      };
    }
    return { draft: ensured.draft, targetProtocol, newlyEnabled: ensured.newlyEnabled, status: "exists" };
  }
  return {
    draft: updateProtocolEndpointDraft(ensured.draft, targetProtocol, (cur) => ({
      ...cur,
      models: [
        ...cur.models,
        canonicalModelRow({
          id: modelId,
          requestModel: modelId,
          ...(validCtx !== undefined ? { contextLength: validCtx } : {}),
          ...(validMaxOut !== undefined ? { maxOutputTokens: validMaxOut } : {}),
        }),
      ],
    })),
    targetProtocol,
    newlyEnabled: ensured.newlyEnabled,
    status: "added",
  };
}

export interface AutoAssignRemoteModelsResult {
  draft: GatewayDraft;
  changed: boolean;
  addedCount: number;
  updatedCount: number;
  skippedUnsupportedCount: number;
  skippedUnassignedCount: number;
  enabledProtocols: GatewayProtocol[];
  byProtocol: Record<GatewayProtocol, { added: number; updated: number; total: number }>;
}

export function autoAssignRemoteModelsToDraft(
  draft: GatewayDraft,
  models: readonly GatewayRemoteModel[],
  adapter?: ProviderAdapterInfo,
): AutoAssignRemoteModelsResult {
  const byProtocol: Record<GatewayProtocol, { added: number; updated: number; total: number }> = {
    "openai-chat": { added: 0, updated: 0, total: 0 },
    "openai-responses": { added: 0, updated: 0, total: 0 },
    "anthropic-messages": { added: 0, updated: 0, total: 0 },
  };
  let next = draft;
  let addedCount = 0;
  let updatedCount = 0;
  let skippedUnsupportedCount = 0;
  let skippedUnassignedCount = 0;
  const enabledProtocols: GatewayProtocol[] = [];

  if (draft.entryKind === "group") {
    return {
      draft,
      changed: false,
      addedCount,
      updatedCount,
      skippedUnsupportedCount,
      skippedUnassignedCount,
      enabledProtocols,
      byProtocol,
    };
  }

  for (const model of models) {
    const modelId = model.id?.trim();
    if (!modelId) continue;
    const rec = model.recommendedProtocol;
    if (rec === undefined) {
      if (isRemoteModelGeminiOnly(model)) skippedUnsupportedCount += 1;
      else skippedUnassignedCount += 1;
      continue;
    }
    if (!isExecutableGatewayProtocol(rec)) {
      skippedUnsupportedCount += 1;
      continue;
    }
    const ensured = ensureProtocolEndpointEnabledForModel(next, rec, adapter);
    next = ensured.draft;
    if (ensured.newlyEnabled && !enabledProtocols.includes(rec)) {
      enabledProtocols.push(rec);
    }
    const picked = pickRemoteModelMappingToDraft(next, { ...model, id: modelId }, rec, adapter);
    next = picked.draft;
    if (picked.status === "added") {
      addedCount += 1;
      byProtocol[rec].added += 1;
      byProtocol[rec].total += 1;
    } else if (picked.status === "updated") {
      updatedCount += 1;
      byProtocol[rec].updated += 1;
      byProtocol[rec].total += 1;
    }
  }

  const changed = addedCount > 0 || updatedCount > 0 || enabledProtocols.length > 0;
  return {
    draft: next,
    changed,
    addedCount,
    updatedCount,
    skippedUnsupportedCount,
    skippedUnassignedCount,
    enabledProtocols,
    byProtocol,
  };
}

export function updateProtocolModelRowDraft(
  draft: GatewayDraft,
  protocol: GatewayProtocol,
  index: number,
  patch: Partial<ModelRow>,
): GatewayDraft {
  return updateProtocolEndpointDraft(draft, protocol, (ep) => ({
    ...ep,
    models: ep.models.map((row, i) => (i === index ? canonicalModelRow({ ...row, ...patch }) : row)),
  }));
}
export interface RouteRow { gatewayId: string; model: string; enabled: boolean }

export interface ProtocolEndpointDraft {
  enabled: boolean;
  upstreamUrl: string;
  defaultModel: string;
  models: ModelRow[];
  headers: HeaderRow[];
}

export type ProtocolEndpointsDraftMap = Record<GatewayProtocol, ProtocolEndpointDraft>;

export interface VirtualModelDraft {
  id: string;
  displayName: string;
  exposed: boolean;
  strategy: "" | GatewayGroupStrategy;
  routes: RouteRow[];
}

export interface GatewayDraft {
  entryKind: GatewayListItem["entryKind"];
  id: string;
  name: string;
  description: string;
  draftUserTags: string[];
  adapter: string;
  protocol: GatewayProtocol;
  upstreamUrl: string;
  pendingRegionId?: string;
  timeoutMs: string;
  authMode: GatewayAuthMode;
  subscriptionTarget: string;
  apiKey: string;
  apiKeyDestination: string;
  clearApiKey: boolean;
  managementKey: string;
  clearManagementKey: boolean;
  authHeader: string;
  authPrefix: string;
  authPrefixNone: boolean;
  proxyMode: GatewayProxyMode;
  proxyNodeId: string;
  proxyUrl: string;
  proxyUsername: string;
  proxyPassword: string;
  clearProxyAuth: boolean;
  hadExplicitDefaultProxy: boolean;
  headers: HeaderRow[];
  defaultModel: string;
  models: ModelRow[];
  endpoints: ProtocolEndpointsDraftMap;
  strategy: GatewayGroupStrategy;
  routes: RouteRow[];
  virtualModels: VirtualModelDraft[];
  failoverCooldownMs: string;
  failoverMaxAttempts: string;
  failoverRetryableStatuses: string;
}

export interface AutoPresetMeta {
  lastAutoPresetId: string;
  lastAutoPresetName: string;
  lastAutoPresetUrl: string;
  lastAutoPresetHeaders: string;
  authTouchedByUser: boolean;
  generatedHeaderValues: Record<string, string>;
}

export function createInitialAutoPresetMeta(): AutoPresetMeta {
  return {
    lastAutoPresetId: "",
    lastAutoPresetName: "",
    lastAutoPresetUrl: "",
    lastAutoPresetHeaders: "",
    authTouchedByUser: false,
    generatedHeaderValues: {},
  };
}

export type GatewaySection =
  | "connBasic"
  | "connAuth"
  | "proxy"
  | "models"
  | "headers"
  | "tags"
  | "groupBasic"
  | "groupRoutes"
  | "groupFailover";

export const PROVIDER_SECTIONS: readonly GatewaySection[] = [
  "connBasic",
  "connAuth",
  "proxy",
  "models",
  "headers",
  "tags",
];

export const GROUP_SECTIONS: readonly GatewaySection[] = [
  "groupBasic",
  "groupRoutes",
  "groupFailover",
  "tags",
];

function normalizeDraftTagsForCompare(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function createEmptyEndpointDraft(enabled = false): ProtocolEndpointDraft {
  return { enabled, upstreamUrl: "", defaultModel: "", models: [], headers: [] };
}

export function getDraftEnabledProtocols(draft: Pick<GatewayDraft, "entryKind" | "protocol" | "endpoints">): GatewayProtocol[] {
  if (draft.entryKind === "group") return [draft.protocol];
  return [
    draft.protocol,
    ...GATEWAY_PROTOCOL_ORDER.filter((p) => p !== draft.protocol && draft.endpoints[p]?.enabled),
  ];
}

export interface ProviderEndpointUrlValidationError {
  protocol: GatewayProtocol;
  code: "empty" | "invalid_url" | "dashscope_hk_workspace_required" | "dashscope_hk_protocol_mismatch";
  disabled?: boolean;
  message: string;
}

function validateSingleProviderEndpointUrl(
  rawUrl: string | undefined,
  proto: GatewayProtocol,
  options: { required: boolean; disabled?: boolean; checkDashscopeHk?: boolean },
): ProviderEndpointUrlValidationError | null {
  const raw = rawUrl?.trim() ?? "";
  const protoLabel = PROTOCOL_SHORT[proto] ?? proto;
  if (!raw) {
    if (!options.required) return null;
    return {
      protocol: proto,
      code: "empty",
      message: gt("gate.proto.urlRequiredErr", { proto: protoLabel }),
    };
  }
  const makeInvalid = (message: string): ProviderEndpointUrlValidationError => ({
    protocol: proto,
    code: "invalid_url",
    ...(options.disabled ? { disabled: true } : {}),
    message,
  });
  const invalidMsg = options.disabled
    ? gt("gate.proto.disabledUrlInvalidErr", { proto: protoLabel })
    : gt("gate.proto.urlInvalidErr", { proto: protoLabel });
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return makeInvalid(invalidMsg);
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    return makeInvalid(invalidMsg);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return makeInvalid(
      options.disabled ? invalidMsg : gt("gate.proto.urlDisallowedPartsErr", { proto: protoLabel }),
    );
  }
  if (options.checkDashscopeHk && !options.disabled) {
    const host = parsed.hostname.toLowerCase();
    const isMaas = host === DASHSCOPE_HK_MAAS_ROOT || host.endsWith(`.${DASHSCOPE_HK_MAAS_ROOT}`);
    const isLegacyHk = host === DASHSCOPE_HK_LEGACY_HOST;
    if (isMaas) {
      const sub = host === DASHSCOPE_HK_MAAS_ROOT ? "" : host.slice(0, -(DASHSCOPE_HK_MAAS_ROOT.length + 1));
      if (!isValidDashscopeWorkspaceId(sub)) {
        return {
          protocol: proto,
          code: "dashscope_hk_workspace_required",
          message: gt("gate.proto.dashscopeHkWorkspaceErr", { proto: protoLabel }),
        };
      }
    }
    if (isMaas || isLegacyHk) {
      const expectedPath = proto === "anthropic-messages" ? "/apps/anthropic" : "/compatible-mode/v1";
      const path = parsed.pathname.replace(/\/+$/, "");
      const pathOk = path === expectedPath || (proto === "anthropic-messages" && path === `${expectedPath}/v1`);
      if (parsed.protocol !== "https:" || !pathOk) {
        return {
          protocol: proto,
          code: "dashscope_hk_protocol_mismatch",
          message: gt("gate.proto.dashscopeHkProtocolPathErr", { proto: protoLabel, expectedPath }),
        };
      }
    }
  }
  return null;
}

/**
 * Collects per-protocol URL errors for every protocol that will be submitted on save:
 * all enabled protocols (required) plus disabled protocols carrying a non-empty draft URL.
 */
export function collectProviderEndpointUrlErrors(
  draft: Pick<GatewayDraft, "entryKind" | "authMode" | "protocol" | "endpoints"> & {
    adapter?: string;
    pendingRegionId?: string;
  },
): Partial<Record<GatewayProtocol, ProviderEndpointUrlValidationError>> {
  if (draft.entryKind === "group" || draft.entryKind === "external") return {};
  if (draft.authMode === "subscription") return {};
  const errors: Partial<Record<GatewayProtocol, ProviderEndpointUrlValidationError>> = {};
  const enabled = getDraftEnabledProtocols(draft);
  const enabledSet = new Set(enabled);
  const checkDashscopeHk = draft.adapter === undefined || draft.adapter === "dashscope";
  for (const proto of enabled) {
    const err = validateSingleProviderEndpointUrl(draft.endpoints[proto]?.upstreamUrl, proto, {
      required: true,
      checkDashscopeHk,
    });
    if (err) errors[proto] = err;
  }
  for (const proto of GATEWAY_PROTOCOL_ORDER) {
    if (enabledSet.has(proto)) continue;
    const err = validateSingleProviderEndpointUrl(draft.endpoints[proto]?.upstreamUrl, proto, {
      required: false,
      disabled: true,
    });
    if (err) errors[proto] = err;
  }
  return errors;
}

/**
 * Validates every submitted protocol endpoint's upstream URL for non-group, non-subscription
 * providers before submitting a save or test RPC. Checks enabled protocols first (primary first),
 * then disabled protocols that still have a non-empty draft URL.
 */
export function validateProviderEndpointsForSave(
  draft: Pick<GatewayDraft, "entryKind" | "authMode" | "protocol" | "endpoints"> & {
    adapter?: string;
    pendingRegionId?: string;
  },
): ProviderEndpointUrlValidationError | null {
  if (draft.entryKind === "group" || draft.entryKind === "external") return null;
  if (draft.authMode === "subscription") return null;
  const enabled = getDraftEnabledProtocols(draft);
  const checkDashscopeHk = draft.adapter === undefined || draft.adapter === "dashscope";
  if (checkDashscopeHk && draft.pendingRegionId === "hk") {
    const protoLabel = PROTOCOL_SHORT[draft.protocol] ?? draft.protocol;
    return {
      protocol: draft.protocol,
      code: "dashscope_hk_workspace_required",
      message: gt("gate.proto.dashscopeHkWorkspaceErr", { proto: protoLabel }),
    };
  }
  const errors = collectProviderEndpointUrlErrors(draft);
  for (const proto of enabled) {
    if (errors[proto]) return errors[proto]!;
  }
  for (const proto of GATEWAY_PROTOCOL_ORDER) {
    if (errors[proto]) return errors[proto]!;
  }
  return null;
}

/** Discards a disabled non-primary protocol endpoint draft so it is omitted on save. */
export function discardDisabledEndpointDraft(draft: GatewayDraft, protocol: GatewayProtocol): GatewayDraft {
  if (draft.entryKind === "group" || protocol === draft.protocol) return draft;
  const cur = draft.endpoints[protocol];
  if (!cur || cur.enabled) return draft;
  return {
    ...draft,
    endpoints: {
      ...draft.endpoints,
      [protocol]: createEmptyEndpointDraft(false),
    },
  };
}

/** Keeps the disabled endpoint URL editor mounted while editing even if cleared to empty for refill. */
export function shouldShowDisabledEndpointEditor(params: {
  upstreamUrl: string;
  hasUrlError: boolean;
  keptOpen: boolean;
}): boolean {
  return params.keptOpen || Boolean(params.upstreamUrl.trim()) || params.hasUrlError;
}

export { formatProbeFailureSummary, formatTestResultSummary } from "./probe-summary.js";

export interface GroupRouteValidationError {
  fieldId: string;
  label: string;
  message: string;
  virtualModelIndex?: number;
  routeIndex?: number;
}

/**
 * Validates model-group virtual models and routes before saving so empty routes
 * or missing virtual-model IDs point directly to the exact offending field via PageSaveBar.
 */
export function validateGroupRoutesForSave(
  draft: Pick<GatewayDraft, "entryKind" | "routes" | "virtualModels"> & Partial<Pick<GatewayDraft, "defaultModel">>,
): GroupRouteValidationError[] {
  if (draft.entryKind !== "group") return [];
  const issues: GroupRouteValidationError[] = [];

  if (draft.virtualModels.length > 0) {
    draft.virtualModels.forEach((vm, vmIdx) => {
      const vmLabel = vm.id.trim() || `#${vmIdx + 1}`;
      if (!vm.id.trim()) {
        issues.push({
          fieldId: `gate-group-vm-id-${vmIdx}`,
          label: gt("gate.group.vmIdLabel"),
          message: gt("gate.group.val.emptyVmId", { n: vmIdx + 1 }),
          virtualModelIndex: vmIdx,
        });
      }
      if (vm.exposed !== false && vm.routes.length === 0) {
        issues.push({
          fieldId: `gate-group-vm-routes-${vmIdx}`,
          label: vmLabel,
          message: gt("gate.group.val.emptyVmRoutes", { name: vmLabel }),
          virtualModelIndex: vmIdx,
        });
      } else {
        if (vm.exposed !== false && !vm.routes.some((route) => route.enabled !== false)) {
          issues.push({
            fieldId: `gate-group-vm-routes-${vmIdx}`,
            label: vmLabel,
            message: gt("gate.group.val.exposedVmNoEnabledRoute", { name: vmLabel }),
            virtualModelIndex: vmIdx,
          });
        }
        vm.routes.forEach((route, rIdx) => {
          if (!route.gatewayId.trim()) {
            issues.push({
              fieldId: `gate-group-vm-${vmIdx}-route-${rIdx}-provider`,
              label: `${vmLabel} #${rIdx + 1}`,
              message: gt("gate.group.val.emptyVmRouteProvider", { name: vmLabel, n: rIdx + 1 }),
              virtualModelIndex: vmIdx,
              routeIndex: rIdx,
            });
          }
        });
      }
    });
    const curDefault = (draft.defaultModel ?? "").trim();
    const exposedIds = draft.virtualModels.filter((vm) => vm.exposed && vm.id.trim()).map((vm) => vm.id.trim());
    if (curDefault && exposedIds.length > 0 && !exposedIds.includes(curDefault)) {
      issues.push({
        fieldId: "gate-group-default-model",
        label: gt("gate.group.defModel.label"),
        message: gt("gate.val.defaultModelMissing", { model: curDefault }),
      });
    }
    return issues;
  }

  if (draft.routes.length === 0) {
    issues.push({
      fieldId: "gate-group-routes-card",
      label: gt("gate.group.card2.title"),
      message: gt("gate.group.val.noRoutes"),
    });
    return issues;
  }

  if (!draft.routes.some((route) => route.enabled !== false)) {
    issues.push({
      fieldId: "gate-group-routes-card",
      label: gt("gate.group.card2.title"),
      message: gt("gate.group.val.noEnabledLegacyRoutes"),
    });
  }

  draft.routes.forEach((route, rIdx) => {
    if (!route.gatewayId.trim()) {
      issues.push({
        fieldId: `gate-group-legacy-route-${rIdx}-provider`,
        label: gt("gate.group.route.providerAria", { n: rIdx + 1 }),
        message: gt("gate.group.val.emptyRouteProvider", { n: rIdx + 1 }),
        routeIndex: rIdx,
      });
    }
  });
  return issues;
}

/**
 * Maps structured backend validation errors (`field` / `routeIndex` / `virtualModelIndex`)
 * onto existing ModelGroupForm field IDs so PageSaveBar can expand & focus the exact offending row.
 */
export function parseBackendGroupRouteError(
  error: unknown,
  draft: Pick<GatewayDraft, "entryKind" | "virtualModels">,
): GroupRouteValidationError | null {
  if (!error || typeof error !== "object") return null;
  const details = (error as { details?: Record<string, unknown> }).details;
  const detailCode = details && typeof details === "object" && typeof details.code === "string" ? details.code : undefined;
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof (error as { message?: unknown }).message === "string"
        ? (error as { message: string }).message
        : "";
  const message =
    detailCode === "GATEWAY_GROUP_NO_READY_ROUTE" || detailCode === "GATEWAY_GROUP_INVALID"
      ? errorText(error)
      : rawMessage || errorText(error);
  const field = details && typeof details === "object" && typeof details.field === "string" ? details.field : undefined;

  if (field === "timeoutMs") {
    return draft.entryKind === "group"
      ? { fieldId: "gate-group-timeout", label: gt("gate.group.timeout.labelShort"), message }
      : { fieldId: "gate-provider-timeout", label: gt("gate.conn.timeout.label"), message };
  }
  if (draft.entryKind !== "group") return null;
  if (field === "failover.cooldownMs") {
    return { fieldId: "gate-group-cooldown", label: gt("gate.group.cooldownLabelShort"), message };
  }
  if (field === "failover.maxAttempts") {
    return { fieldId: "gate-group-maxattempts", label: gt("gate.group.maxAttLabelShort"), message };
  }
  if (field === "failover.retryableStatuses") {
    return { fieldId: "gate-group-retrycodes", label: gt("gate.group.retryLabelShort"), message };
  }

  if (!details || typeof details !== "object") return null;
  const vmIdx =
    typeof details.virtualModelIndex === "number" && Number.isInteger(details.virtualModelIndex) && details.virtualModelIndex >= 0
      ? details.virtualModelIndex
      : undefined;
  const rIdx =
    typeof details.routeIndex === "number" && Number.isInteger(details.routeIndex) && details.routeIndex >= 0
      ? details.routeIndex
      : undefined;
  if (!field && vmIdx === undefined && rIdx === undefined) return null;
  if (vmIdx !== undefined) {
    const vmLabel = draft.virtualModels[vmIdx]?.id?.trim() || `#${vmIdx + 1}`;
    if (rIdx !== undefined) {
      return {
        fieldId: `gate-group-vm-${vmIdx}-route-${rIdx}-provider`,
        label: `${vmLabel} #${rIdx + 1}`,
        message,
        virtualModelIndex: vmIdx,
        routeIndex: rIdx,
      };
    }
    return {
      fieldId: field === "routes" ? `gate-group-vm-routes-${vmIdx}` : `gate-group-vm-id-${vmIdx}`,
      label: field === "routes" ? vmLabel : gt("gate.group.vmIdLabel"),
      message,
      virtualModelIndex: vmIdx,
    };
  }
  if (rIdx !== undefined) {
    return {
      fieldId: `gate-group-legacy-route-${rIdx}-provider`,
      label: gt("gate.group.route.providerAria", { n: rIdx + 1 }),
      message,
      routeIndex: rIdx,
    };
  }
  if (field === "routes" || field === "virtualModels" || field === "gatewayId") {
    return {
      fieldId: "gate-group-routes-card",
      label: gt("gate.group.card2.title"),
      message,
    };
  }
  return null;
}

export function syncDraftPrimaryFields(draft: GatewayDraft): GatewayDraft {
  if (draft.entryKind === "group") return draft;
  const primary = draft.endpoints[draft.protocol] ?? createEmptyEndpointDraft(true);
  const ensuredPrimary: ProtocolEndpointDraft = primary.enabled ? primary : { ...primary, enabled: true };
  return {
    ...draft,
    upstreamUrl: ensuredPrimary.upstreamUrl,
    defaultModel: ensuredPrimary.defaultModel,
    models: ensuredPrimary.models,
    endpoints:
      ensuredPrimary === primary
        ? draft.endpoints
        : { ...draft.endpoints, [draft.protocol]: ensuredPrimary },
  };
}

export function updateProtocolEndpointDraft(
  draft: GatewayDraft,
  protocol: GatewayProtocol,
  updater: (ep: ProtocolEndpointDraft) => ProtocolEndpointDraft,
): GatewayDraft {
  const current = draft.endpoints[protocol] ?? createEmptyEndpointDraft(protocol === draft.protocol);
  const updated = updater(current);
  const next: GatewayDraft = {
    ...draft,
    endpoints: { ...draft.endpoints, [protocol]: updated },
  };
  const synced = syncDraftPrimaryFields(next);
  if (synced.pendingRegionId === "hk" && extractDashscopeHkWorkspaceIdFromDraft(synced)) {
    return { ...synced, pendingRegionId: undefined };
  }
  return synced;
}

export function setPrimaryProtocolDraft(draft: GatewayDraft, nextPrimary: GatewayProtocol): GatewayDraft {
  if (draft.entryKind === "group" || nextPrimary === draft.protocol) return draft;
  const target = draft.endpoints[nextPrimary] ?? createEmptyEndpointDraft(true);
  const next: GatewayDraft = {
    ...draft,
    protocol: nextPrimary,
    endpoints: {
      ...draft.endpoints,
      [nextPrimary]: { ...target, enabled: true },
    },
  };
  return syncDraftPrimaryFields(next);
}

export function toggleProtocolEndpointDraft(
  draft: GatewayDraft,
  protocol: GatewayProtocol,
  enabled: boolean,
  adapter?: ProviderAdapterInfo,
): GatewayDraft {
  if (draft.entryKind === "group") return draft;
  if (enabled) {
    const cur = draft.endpoints[protocol] ?? createEmptyEndpointDraft(false);
    let nextUrl = cur.upstreamUrl;
    if (adapter && draft.authMode !== "subscription") {
      const trimmedCur = nextUrl.trim();
      const shouldSyncOfficial =
        !trimmedCur ||
        (isKnownOfficialAdapterUrl(adapter, trimmedCur) && isKnownOfficialAdapterUrl(adapter, draft.upstreamUrl));
      if (shouldSyncOfficial) {
        const region = matchAdapterRegion(adapter, draft.upstreamUrl);
        const workspaceId = extractDashscopeHkWorkspaceIdFromDraft(draft);
        nextUrl = resolveAdapterEndpointUrl(adapter, protocol, region?.id, workspaceId) ?? "";
      }
    }
    const withEndpoint = updateProtocolEndpointDraft(draft, protocol, (ep) => ({
      ...ep,
      enabled: true,
      upstreamUrl: nextUrl,
    }));
    return inheritSharedAuthForEnabledProtocol(withEndpoint, protocol, adapter);
  }
  const enabledList = getDraftEnabledProtocols(draft);
  if (enabledList.length <= 1 && enabledList[0] === protocol) {
    return draft;
  }
  let nextProtocol = draft.protocol;
  if (protocol === draft.protocol) {
    const fallback = enabledList.find((p) => p !== protocol);
    if (!fallback) return draft;
    nextProtocol = fallback;
  }
  const next: GatewayDraft = {
    ...draft,
    protocol: nextProtocol,
    endpoints: {
      ...draft.endpoints,
      [protocol]: { ...(draft.endpoints[protocol] ?? createEmptyEndpointDraft(false)), enabled: false },
    },
  };
  return syncDraftPrimaryFields(next);
}

export function applyRegionToDraft(
  draft: GatewayDraft,
  adapter: ProviderAdapterInfo,
  regionId: string,
  options?: { workspaceId?: string },
): GatewayDraft {
  if (draft.entryKind === "group" || draft.authMode === "subscription") return draft;
  const region = adapter.regionalEndpoints?.find((r) => r.id === regionId);
  if (!region) return draft;
  const needsHkWorkspace = needsDashscopeHkWorkspaceId(adapter, region.id);
  const workspaceId = needsHkWorkspace
    ? (options?.workspaceId !== undefined ? options.workspaceId.trim() : extractDashscopeHkWorkspaceIdFromDraft(draft))
    : undefined;
  if (needsHkWorkspace && (!workspaceId || !isValidDashscopeWorkspaceId(workspaceId))) {
    return draft.pendingRegionId === region.id ? draft : { ...draft, pendingRegionId: region.id };
  }
  const nextEndpoints: ProtocolEndpointsDraftMap = { ...draft.endpoints };
  for (const proto of GATEWAY_PROTOCOL_ORDER) {
    const ep = nextEndpoints[proto];
    if (!ep.enabled && proto !== draft.protocol) continue;
    const curUrl = ep.upstreamUrl.trim();
    if (!curUrl || isKnownOfficialAdapterUrl(adapter, curUrl)) {
      const resolved = resolveAdapterEndpointUrl(adapter, proto, region.id, workspaceId);
      if (resolved) {
        nextEndpoints[proto] = { ...ep, upstreamUrl: resolved };
      }
    }
  }
  return syncDraftPrimaryFields({ ...draft, pendingRegionId: undefined, endpoints: nextEndpoints });
}

export function isGatewaySectionDirty(
  section: GatewaySection,
  draft: GatewayDraft,
  base: GatewayDraft,
): boolean {
  switch (section) {
    case "connBasic":
      return (
        draft.name !== base.name ||
        draft.description !== base.description ||
        draft.adapter !== base.adapter ||
        draft.timeoutMs !== base.timeoutMs ||
        (draft.authMode === "subscription" &&
          (draft.protocol !== base.protocol || draft.upstreamUrl !== base.upstreamUrl))
      );
    case "connAuth":
      return (
        draft.authMode !== base.authMode ||
        draft.subscriptionTarget !== base.subscriptionTarget ||
        Boolean(draft.apiKey) ||
        draft.clearApiKey !== base.clearApiKey ||
        Boolean(draft.managementKey) ||
        draft.clearManagementKey !== base.clearManagementKey ||
        draft.authHeader !== base.authHeader ||
        draft.authPrefix !== base.authPrefix ||
        draft.authPrefixNone !== base.authPrefixNone
      );
    case "proxy":
      return (
        draft.proxyMode !== base.proxyMode ||
        draft.proxyNodeId !== base.proxyNodeId ||
        draft.proxyUrl !== base.proxyUrl ||
        Boolean(draft.proxyUsername) ||
        Boolean(draft.proxyPassword) ||
        draft.clearProxyAuth !== base.clearProxyAuth
      );
    case "models":
      return (
        draft.protocol !== base.protocol ||
        draft.upstreamUrl !== base.upstreamUrl ||
        draft.pendingRegionId !== base.pendingRegionId ||
        draft.defaultModel !== base.defaultModel ||
        JSON.stringify(draft.models) !== JSON.stringify(base.models) ||
        JSON.stringify(draft.endpoints) !== JSON.stringify(base.endpoints)
      );
    case "headers":
      return JSON.stringify(draft.headers) !== JSON.stringify(base.headers);
    case "tags": {
      const a = normalizeDraftTagsForCompare(draft.draftUserTags);
      const b = normalizeDraftTagsForCompare(base.draftUserTags);
      return a.length !== b.length || a.some((tag, index) => tag !== b[index]);
    }
    case "groupBasic":
      return (
        draft.name !== base.name ||
        draft.description !== base.description ||
        draft.strategy !== base.strategy ||
        draft.defaultModel !== base.defaultModel ||
        draft.timeoutMs !== base.timeoutMs
      );
    case "groupRoutes":
      return (
        JSON.stringify(draft.virtualModels) !== JSON.stringify(base.virtualModels) ||
        JSON.stringify(draft.routes) !== JSON.stringify(base.routes)
      );
    case "groupFailover":
      return (
        draft.failoverCooldownMs !== base.failoverCooldownMs ||
        draft.failoverMaxAttempts !== base.failoverMaxAttempts ||
        draft.failoverRetryableStatuses !== base.failoverRetryableStatuses
      );
  }
}

export function isGatewaySectionEqual(
  section: GatewaySection,
  a: GatewayDraft,
  b: GatewayDraft,
): boolean {
  switch (section) {
    case "connAuth":
      return (
        a.authMode === b.authMode &&
        a.subscriptionTarget === b.subscriptionTarget &&
        a.apiKey === b.apiKey &&
        a.clearApiKey === b.clearApiKey &&
        a.managementKey === b.managementKey &&
        a.clearManagementKey === b.clearManagementKey &&
        a.authHeader === b.authHeader &&
        a.authPrefix === b.authPrefix &&
        a.authPrefixNone === b.authPrefixNone
      );
    case "proxy":
      return (
        a.proxyMode === b.proxyMode &&
        a.proxyNodeId === b.proxyNodeId &&
        a.proxyUrl === b.proxyUrl &&
        a.proxyUsername === b.proxyUsername &&
        a.proxyPassword === b.proxyPassword &&
        a.clearProxyAuth === b.clearProxyAuth
      );
    default:
      return !isGatewaySectionDirty(section, a, b);
  }
}

export function copyGatewaySection(
  target: GatewayDraft,
  source: GatewayDraft,
  section: GatewaySection,
): GatewayDraft {
  switch (section) {
    case "connBasic":
      return syncDraftPrimaryFields({
        ...target,
        name: source.name,
        description: source.description,
        adapter: source.adapter,
        timeoutMs: source.timeoutMs,
        ...(source.authMode === "subscription"
          ? {
              protocol: source.protocol,
              upstreamUrl: source.upstreamUrl,
              endpoints: source.endpoints,
            }
          : {}),
      });
    case "connAuth": {
      const subChanged =
        source.authMode === "subscription" &&
        (target.authMode !== "subscription" || target.subscriptionTarget !== source.subscriptionTarget);
      return syncDraftPrimaryFields({
        ...target,
        authMode: source.authMode,
        subscriptionTarget: source.subscriptionTarget,
        apiKey: source.apiKey,
        apiKeyDestination: source.apiKeyDestination,
        clearApiKey: source.clearApiKey,
        managementKey: source.managementKey,
        clearManagementKey: source.clearManagementKey,
        authHeader: source.authHeader,
        authPrefix: source.authPrefix,
        authPrefixNone: source.authPrefixNone,
        ...(subChanged
          ? {
              adapter: source.adapter,
              upstreamUrl: source.upstreamUrl,
              protocol: source.protocol,
              endpoints: source.endpoints,
            }
          : {}),
      });
    }
    case "proxy":
      return {
        ...target,
        proxyMode: source.proxyMode,
        proxyNodeId: source.proxyNodeId,
        proxyUrl: source.proxyUrl,
        proxyUsername: source.proxyUsername,
        proxyPassword: source.proxyPassword,
        clearProxyAuth: source.clearProxyAuth,
        hadExplicitDefaultProxy: source.hadExplicitDefaultProxy,
      };
    case "models":
      return syncDraftPrimaryFields({
        ...target,
        protocol: source.protocol,
        upstreamUrl: source.upstreamUrl,
        pendingRegionId: source.pendingRegionId,
        defaultModel: source.defaultModel,
        models: source.models,
        endpoints: source.endpoints,
      });
    case "headers":
      return {
        ...target,
        headers: source.headers,
      };
    case "tags":
      return {
        ...target,
        draftUserTags: [...source.draftUserTags],
      };
    case "groupBasic":
      return {
        ...target,
        name: source.name,
        description: source.description,
        strategy: source.strategy,
        defaultModel: source.defaultModel,
        timeoutMs: source.timeoutMs,
      };
    case "groupRoutes":
      return {
        ...target,
        virtualModels: source.virtualModels,
        routes: source.routes,
      };
    case "groupFailover":
      return {
        ...target,
        failoverCooldownMs: source.failoverCooldownMs,
        failoverMaxAttempts: source.failoverMaxAttempts,
        failoverRetryableStatuses: source.failoverRetryableStatuses,
      };
  }
}

function normalizeUrlForCompare(raw: string): string {
  const trimmed = raw.trim();
  try { return new URL(trimmed).href.replace(/\/+$/, ""); }
  catch { return trimmed.replace(/\/+$/, ""); }
}

export function normalizeProxyUrlForCompare(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    return `${u.protocol}//${u.host}`;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

function effectiveAuthCompare(
  protocol: GatewayProtocol,
  authMode: GatewayAuthMode,
  subscriptionTarget: string,
  authHeader: string,
  authPrefix: string,
  authPrefixNone: boolean,
) {
  if (authMode === "none") return { authMode: "none" as const };
  if (authMode === "subscription") {
    return { authMode: "subscription" as const, subscriptionTarget: subscriptionTarget.trim() };
  }
  const header = authHeader.trim() || (protocol === "anthropic-messages" ? "x-api-key" : "Authorization");
  const prefix = authPrefixNone
    ? ""
    : authPrefix !== ""
      ? authPrefix
      : header.toLowerCase() === "authorization"
        ? "Bearer "
        : "";
  return { authMode: "api-key" as const, authHeader: header.toLowerCase(), authPrefix: prefix };
}

function draftProxyForCompare(draft: GatewayDraft) {
  if (draft.proxyMode === "custom") return { mode: "custom", url: normalizeProxyUrlForCompare(draft.proxyUrl) };
  if (draft.proxyMode === "node") return { mode: "node", nodeId: draft.proxyNodeId.trim() };
  if (draft.proxyMode === "direct") return { mode: "direct" };
  return draft.hadExplicitDefaultProxy ? { mode: "default" } : undefined;
}

function savedProxyForCompare(gw: GatewayListItem) {
  if (!gw.proxy) return undefined;
  if (gw.proxy.mode === "custom") return { mode: "custom", url: normalizeProxyUrlForCompare(gw.proxy.url ?? "") };
  if (gw.proxy.mode === "node") return { mode: "node", nodeId: gw.proxy.nodeId ?? "" };
  return { mode: gw.proxy.mode };
}

function normalizeHeaderRowsForCompare(rows: readonly HeaderRow[]): Array<[string, string]> {
  const map: Record<string, string> = {};
  for (const row of rows) {
    const k = row.key.trim().toLowerCase();
    if (k) map[k] = row.value;
  }
  return Object.keys(map).sort().map((k) => [k, map[k]]);
}

function normalizeHeaderRecordForCompare(record?: Record<string, string>): Array<[string, string]> {
  const map: Record<string, string> = {};
  for (const [k, v] of Object.entries(record ?? {})) {
    const key = k.trim().toLowerCase();
    if (key) map[key] = v;
  }
  return Object.keys(map).sort().map((k) => [k, map[k]]);
}

function resolveEffectiveDraft(draft: GatewayDraft): GatewayDraft {
  if (draft.entryKind === "group") return draft;
  const primary = draft.endpoints[draft.protocol] ?? createEmptyEndpointDraft(true);
  const syncedPrimary: ProtocolEndpointDraft = {
    ...primary,
    enabled: true,
    upstreamUrl: draft.upstreamUrl,
    defaultModel: draft.defaultModel,
    models: draft.models,
  };
  return {
    ...draft,
    endpoints: { ...draft.endpoints, [draft.protocol]: syncedPrimary },
  };
}
function serializeDraftEndpointsForSignature(draft: GatewayDraft) {
  const entries: Array<{
    protocol: GatewayProtocol;
    enabled: boolean;
    url: string;
    headers: Array<[string, string]>;
  }> = [];
  for (const proto of GATEWAY_PROTOCOL_ORDER) {
    const ep = draft.endpoints[proto];
    if (!ep) continue;
    const isPrimary = proto === draft.protocol;
    const url = normalizeUrlForCompare(isPrimary ? draft.upstreamUrl : ep.upstreamUrl);
    const headers = normalizeHeaderRowsForCompare(ep.headers);
    if (isPrimary) {
      if (headers.length > 0) entries.push({ protocol: proto, enabled: true, url, headers });
    } else if (ep.enabled || url) {
      entries.push({ protocol: proto, enabled: ep.enabled, url, headers });
    }
  }
  return entries.length > 0 ? entries : undefined;
}

function serializeSavedEndpointsForSignature(gw: GatewayListItem) {
  const raw = readGatewayEndpoints(gw);
  if (!raw) return undefined;
  const entries: Array<{
    protocol: GatewayProtocol;
    enabled: boolean;
    url: string;
    headers: Array<[string, string]>;
  }> = [];
  for (const proto of GATEWAY_PROTOCOL_ORDER) {
    const ep = raw[proto];
    if (!ep) continue;
    const isPrimary = proto === gw.protocol;
    const url = normalizeUrlForCompare(ep.upstreamUrl ?? (isPrimary ? (gw.upstreamUrl ?? "") : ""));
    const headers = normalizeHeaderRecordForCompare(ep.headers);
    if (isPrimary) {
      if (headers.length > 0) entries.push({ protocol: proto, enabled: true, url, headers });
    } else {
      entries.push({ protocol: proto, enabled: ep.enabled !== false, url, headers });
    }
  }
  return entries.length > 0 ? entries : undefined;
}

export function draftDestinationSignature(draft: GatewayDraft): string {
  if (draft.entryKind === "group") {
    const virtualModels = draft.virtualModels.map((vm) => ({
      id: vm.id.trim(),
      exposed: vm.exposed,
      strategy: vm.strategy,
      routes: vm.routes.map((r) => ({ gatewayId: r.gatewayId.trim(), model: r.model.trim(), enabled: r.enabled })),
    }));
    return JSON.stringify({
      entryKind: "group",
      routes: virtualModels.length > 0
        ? []
        : draft.routes.map((r) => ({ gatewayId: r.gatewayId.trim(), model: r.model.trim(), enabled: r.enabled })),
      virtualModels,
    });
  }
  const synced = resolveEffectiveDraft(draft);
  const auth = effectiveAuthCompare(
    synced.protocol,
    synced.authMode,
    synced.subscriptionTarget,
    synced.authHeader,
    synced.authPrefix,
    synced.authPrefixNone,
  );
  const sortedHeaders = normalizeHeaderRowsForCompare(synced.headers);
  const endpoints = serializeDraftEndpointsForSignature(synced);
  return JSON.stringify({
    url: normalizeUrlForCompare(synced.upstreamUrl),
    protocol: synced.protocol,
    auth,
    headers: sortedHeaders,
    proxy: draftProxyForCompare(synced),
    ...(endpoints ? { endpoints } : {}),
  });
}

export function draftEndpointDestinationSignature(
  draft: GatewayDraft,
  protocol: GatewayProtocol,
): string {
  if (draft.entryKind === "group") return draftDestinationSignature(draft);
  const synced = resolveEffectiveDraft(draft);
  const ep = synced.endpoints[protocol];
  const isPrimary = protocol === synced.protocol;
  const auth = effectiveAuthCompare(
    protocol,
    synced.authMode,
    synced.subscriptionTarget,
    synced.authHeader,
    synced.authPrefix,
    synced.authPrefixNone,
  );
  return JSON.stringify({
    url: normalizeUrlForCompare(isPrimary ? synced.upstreamUrl : (ep?.upstreamUrl ?? "")),
    protocol,
    auth,
    headers: normalizeHeaderRowsForCompare(synced.headers),
    endpointHeaders: normalizeHeaderRowsForCompare(ep?.headers ?? []),
    proxy: draftProxyForCompare(synced),
  });
}

export function savedEndpointDestinationSignature(
  gw: GatewayListItem,
  protocol: GatewayProtocol,
): string {
  if (gw.entryKind === "group") return savedDestinationSignature(gw);
  const raw = readGatewayEndpoints(gw);
  const ep = raw?.[protocol];
  const isPrimary = protocol === gw.protocol;
  const auth = effectiveAuthCompare(
    protocol,
    gw.authMode,
    gw.subscriptionTarget ?? "",
    gw.authHeader ?? "",
    gw.authPrefix ?? "",
    gw.authPrefix === "",
  );
  return JSON.stringify({
    url: normalizeUrlForCompare(ep?.upstreamUrl ?? (isPrimary ? (gw.upstreamUrl ?? "") : "")),
    protocol,
    auth,
    headers: normalizeHeaderRecordForCompare(gw.headers),
    endpointHeaders: normalizeHeaderRecordForCompare(ep?.headers),
    proxy: savedProxyForCompare(gw),
  });
}

export function canShareCatalogAcrossProtocols(
  gw: GatewayListItem,
  protoA: GatewayProtocol,
  protoB: GatewayProtocol,
): boolean {
  if (protoA === protoB) return true;
  if (gw.adapter !== "opencode-go") return false;
  const endpoints = readGatewayEndpoints(gw);
  const urlA = endpoints?.[protoA]?.upstreamUrl ?? (protoA === gw.protocol ? gw.upstreamUrl : undefined);
  const urlB = endpoints?.[protoB]?.upstreamUrl ?? (protoB === gw.protocol ? gw.upstreamUrl : undefined);
  const baseA = normalizeCatalogBaseUrl(gw.adapter, urlA);
  const baseB = normalizeCatalogBaseUrl(gw.adapter, urlB);
  if (!baseA || baseA !== baseB) return false;
  const authA = effectiveAuthCompare(
    protoA,
    gw.authMode,
    gw.subscriptionTarget ?? "",
    gw.authHeader ?? "",
    gw.authPrefix ?? "",
    gw.authPrefix === "",
  );
  const authB = effectiveAuthCompare(
    protoB,
    gw.authMode,
    gw.subscriptionTarget ?? "",
    gw.authHeader ?? "",
    gw.authPrefix ?? "",
    gw.authPrefix === "",
  );
  if (JSON.stringify(authA) !== JSON.stringify(authB)) return false;
  const mergedHeaders = (proto: GatewayProtocol) => {
    const merged: Record<string, string> = {};
    for (const [k, v] of Object.entries(gw.headers ?? {})) merged[k.toLowerCase()] = v;
    for (const [k, v] of Object.entries(endpoints?.[proto]?.headers ?? {})) merged[k.toLowerCase()] = v;
    return JSON.stringify(Object.entries(merged).sort((a, b) => a[0].localeCompare(b[0])));
  };
  return mergedHeaders(protoA) === mergedHeaders(protoB);
}

export function resolveProtocolCachedModels(
  selected: GatewayListItem | undefined,
  protocol: GatewayProtocol,
): GatewayCachedModels | undefined {
  if (!selected || selected.entryKind === "group") return undefined;
  const direct =
    selected.cachedModelsByProtocol?.[protocol] ??
    (protocol === selected.protocol ? selected.cachedModels : undefined);
  let best: GatewayCachedModels | undefined =
    direct && (!selected.adapter || !direct.adapterId || direct.adapterId === selected.adapter)
      ? direct
      : undefined;

  const candidates: Array<{ proto: GatewayProtocol; cache: GatewayCachedModels }> = [];
  if (selected.cachedModels && selected.protocol) {
    candidates.push({ proto: selected.protocol, cache: selected.cachedModels });
  }
  if (selected.cachedModelsByProtocol) {
    for (const proto of GATEWAY_PROTOCOL_ORDER) {
      const c = selected.cachedModelsByProtocol[proto];
      if (c) candidates.push({ proto, cache: c });
    }
  }
  for (const { proto, cache } of candidates) {
    if (selected.adapter && cache.adapterId && cache.adapterId !== selected.adapter) continue;
    if (proto === protocol) {
      if (!best || cache.fetchedAt > best.fetchedAt) best = cache;
      continue;
    }
    if (!canShareCatalogAcrossProtocols(selected, proto, protocol)) continue;
    if (!best || cache.fetchedAt > best.fetchedAt) best = cache;
  }
  return best;
}

export function collectProviderCachedModels(
  provider: GatewayListItem | undefined,
): GatewayRemoteModel[] | undefined {
  if (!provider || provider.entryKind === "group") return undefined;
  const primaryProto: GatewayProtocol = provider.protocol ?? "openai-chat";
  const resolvedPrimary = resolveProtocolCachedModels(provider, primaryProto);
  if (resolvedPrimary?.models) return resolvedPrimary.models;
  const byProto = provider.cachedModelsByProtocol;
  if (!byProto) return provider.cachedModels?.models;
  const enabled = getProviderEnabledProtocols(provider);
  let best: GatewayCachedModels | undefined;
  for (const proto of enabled) {
    const candidate = byProto[proto];
    if (candidate && (!best || candidate.fetchedAt > best.fetchedAt)) {
      best = candidate;
    }
  }
  if (best) return best.models;
  for (const proto of GATEWAY_PROTOCOL_ORDER) {
    const candidate = byProto[proto];
    if (candidate && (!best || candidate.fetchedAt > best.fetchedAt)) {
      best = candidate;
    }
  }
  return best?.models ?? provider.cachedModels?.models;
}

export function savedDestinationSignature(gw: GatewayListItem): string {
  if (gw.entryKind === "group") {
    const vms = readGatewayVirtualModels(gw);
    return JSON.stringify({
      entryKind: "group",
      routes: vms.length > 0
        ? []
        : (gw.routes ?? []).map((r) => ({ gatewayId: r.gatewayId, model: r.model ?? "", enabled: r.enabled !== false })),
      virtualModels: vms.map((vm) => ({
        id: vm.id,
        exposed: vm.exposed !== false,
        strategy: vm.strategy ?? "",
        routes: (vm.routes ?? []).map((r) => ({ gatewayId: r.gatewayId, model: r.model ?? "", enabled: r.enabled !== false })),
      })),
    });
  }
  const auth = effectiveAuthCompare(
    gw.protocol ?? "openai-chat",
    gw.authMode,
    gw.subscriptionTarget ?? "",
    gw.authHeader ?? "",
    gw.authPrefix ?? "",
    gw.authPrefix === "",
  );
  const sortedHeaders = normalizeHeaderRecordForCompare(gw.headers);
  const endpoints = serializeSavedEndpointsForSignature(gw);
  return JSON.stringify({
    url: normalizeUrlForCompare(gw.upstreamUrl ?? ""),
    protocol: gw.protocol,
    auth,
    headers: sortedHeaders,
    proxy: savedProxyForCompare(gw),
    ...(endpoints ? { endpoints } : {}),
  });
}

function toVirtualModelDrafts(vms: readonly GatewayVirtualModel[]): VirtualModelDraft[] {
  return vms.map((vm) => ({
    id: vm.id ?? "",
    displayName: vm.displayName ?? "",
    exposed: vm.exposed !== false,
    strategy: vm.strategy ?? "",
    routes: (vm.routes ?? []).map((r) => ({
      gatewayId: r.gatewayId,
      model: r.model ?? "",
      enabled: r.enabled !== false,
    })),
  }));
}

function buildEndpointsDraftFromGateway(gw?: GatewayListItem): ProtocolEndpointsDraftMap {
  const primaryProto: GatewayProtocol = gw?.protocol ?? "openai-chat";
  const rawEndpoints = readGatewayEndpoints(gw);
  const map = {} as ProtocolEndpointsDraftMap;
  for (const proto of GATEWAY_PROTOCOL_ORDER) {
    const ep = rawEndpoints?.[proto];
    if (proto === primaryProto) {
      map[proto] = {
        enabled: true,
        upstreamUrl: ep?.upstreamUrl ?? gw?.upstreamUrl ?? "",
        defaultModel: ep?.defaultModel ?? gw?.defaultModel ?? "",
        models: (ep?.models ?? gw?.models ?? []).map((m) =>
          canonicalModelRow({
            id: m.id,
            requestModel: m.requestModel ?? "",
            contextLength: (m as { contextLength?: number }).contextLength,
            maxOutputTokens: (m as { maxOutputTokens?: number }).maxOutputTokens,
          }),
        ),
        headers: Object.entries(ep?.headers ?? {}).map(([key, value]) => ({ key, value })),
      };
    } else if (ep) {
      map[proto] = {
        enabled: ep.enabled !== false,
        upstreamUrl: ep.upstreamUrl ?? "",
        defaultModel: ep.defaultModel ?? "",
        models: (ep.models ?? []).map((m) =>
          canonicalModelRow({
            id: m.id,
            requestModel: m.requestModel ?? "",
            contextLength: (m as { contextLength?: number }).contextLength,
            maxOutputTokens: (m as { maxOutputTokens?: number }).maxOutputTokens,
          }),
        ),
        headers: Object.entries(ep.headers ?? {}).map(([key, value]) => ({ key, value })),
      };
    } else {
      map[proto] = createEmptyEndpointDraft(false);
    }
  }
  return map;
}

export function createDraftFromGateway(
  gw?: GatewayListItem,
  defaultEntryKind: GatewayListItem["entryKind"] = "provider",
): GatewayDraft {
  const entryKind: GatewayListItem["entryKind"] = gw?.entryKind ?? defaultEntryKind;
  const retryable = (gw?.failover?.retryableStatuses ?? []).filter((c) => !NON_RETRYABLE_STATUS_CODES.has(c));
  const vms = toVirtualModelDrafts(readGatewayVirtualModels(gw));
  const endpoints = buildEndpointsDraftFromGateway(gw);
  const primaryProto: GatewayProtocol = gw?.protocol ?? "openai-chat";
  const primaryEp = endpoints[primaryProto];
  return {
    entryKind,
    id: gw?.id ?? "",
    name: gw?.name ?? "",
    description: gw?.description ?? "",
    draftUserTags: readGatewayUserTags(gw),
    adapter: gw?.adapter ?? "",
    protocol: primaryProto,
    upstreamUrl: entryKind === "group" ? "" : primaryEp.upstreamUrl,
    timeoutMs: gw?.timeoutMs !== undefined ? String(gw.timeoutMs) : entryKind === "group" ? "" : "120000",
    authMode: gw?.authMode ?? "api-key",
    subscriptionTarget: gw?.subscriptionTarget ?? "",
    apiKey: "",
    apiKeyDestination: "",
    clearApiKey: false,
    managementKey: "",
    clearManagementKey: false,
    authHeader: gw?.authHeader ?? "",
    authPrefix: gw?.authPrefix ?? "",
    authPrefixNone: gw?.authPrefix === "",
    proxyMode: gw?.proxy?.mode ?? "default",
    proxyNodeId: gw?.proxy?.nodeId ?? "",
    proxyUrl: gw?.proxy?.url ?? "",
    proxyUsername: "",
    proxyPassword: "",
    clearProxyAuth: false,
    hadExplicitDefaultProxy: gw?.proxy?.mode === "default",
    headers: Object.entries(gw?.headers ?? {}).map(([key, value]) => ({ key, value })),
    defaultModel: entryKind === "group" ? (gw?.defaultModel ?? "") : primaryEp.defaultModel,
    models: entryKind === "group" ? [] : primaryEp.models,
    endpoints,
    strategy: gw?.strategy ?? "priority",
    routes: (gw?.routes ?? []).map((r) => ({ gatewayId: r.gatewayId, model: r.model ?? "", enabled: r.enabled !== false })),
    virtualModels: vms,
    failoverCooldownMs: gw?.failover?.cooldownMs !== undefined ? String(gw.failover.cooldownMs) : "",
    failoverMaxAttempts: gw?.failover?.maxAttempts !== undefined ? String(gw.failover.maxAttempts) : "",
    failoverRetryableStatuses: retryable.length ? retryable.join(", ") : "",
  };
}

const AUTO_SESSION_HEADER_NAME = "x-opencode-session";

export function draftKeyDestination(
  draft: Pick<
    GatewayDraft,
    | "adapter"
    | "upstreamUrl"
    | "protocol"
    | "authMode"
    | "subscriptionTarget"
    | "authHeader"
    | "authPrefix"
    | "authPrefixNone"
    | "headers"
    | "endpoints"
    | "proxyMode"
    | "proxyNodeId"
    | "proxyUrl"
  >,
): string {
  const normalizedHeaders = draft.headers
    .map((row) => [row.key.trim().toLowerCase(), row.value] as const)
    .filter(([k, v]) => Boolean(k || v.trim()))
    .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  const extraEndpoints = GATEWAY_PROTOCOL_ORDER.flatMap((proto) => {
    const ep = draft.endpoints?.[proto];
    if (!ep) return [];
    const epHeaders = ep.headers
      .map((row) => [row.key.trim().toLowerCase(), row.value] as const)
      .filter(([k, v]) => Boolean(k || v.trim()))
      .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    if (proto === draft.protocol && epHeaders.length === 0) return [];
    if (proto !== draft.protocol && !ep.enabled && !ep.upstreamUrl.trim()) return [];
    return [{ protocol: proto, enabled: ep.enabled, upstreamUrl: ep.upstreamUrl.trim(), headers: epHeaders }];
  });
  return JSON.stringify({
    adapter: draft.adapter.trim(),
    upstreamUrl: draft.upstreamUrl.trim(),
    protocol: draft.protocol,
    authMode: draft.authMode,
    subscriptionTarget: draft.subscriptionTarget.trim(),
    authHeader: draft.authHeader.trim().toLowerCase(),
    authPrefix: draft.authPrefixNone ? "" : draft.authPrefix,
    authPrefixNone: draft.authPrefixNone,
    headers: normalizedHeaders,
    ...(extraEndpoints.length > 0 ? { endpoints: extraEndpoints } : {}),
    proxyMode: draft.proxyMode,
    proxyNodeId: draft.proxyMode === "node" ? draft.proxyNodeId.trim() : "",
    proxyUrl: draft.proxyMode === "custom" ? draft.proxyUrl.trim() : "",
  });
}

export function reconcileDraftApiKeyDestination(
  prev: GatewayDraft,
  next: GatewayDraft,
  options?: { forceClearOnAdapterChange?: boolean },
): { draft: GatewayDraft; clearedApiKey: boolean } {
  const prevDest = draftKeyDestination(prev);
  const nextDest = draftKeyDestination(next);
  const enabledUrls = GATEWAY_PROTOCOL_ORDER.filter((p) => p !== next.protocol && next.endpoints?.[p]?.enabled)
    .map((p) => next.endpoints[p].upstreamUrl);
  const canKeepMgmt = isOpenRouterOfficialUrl(next.adapter, next.authMode, next.upstreamUrl, enabledUrls);
  const normalizedNext =
    !canKeepMgmt && (next.managementKey || next.clearManagementKey)
      ? { ...next, managementKey: "", clearManagementKey: false }
      : next;

  if (normalizedNext.apiKey !== prev.apiKey) {
    return {
      draft: {
        ...normalizedNext,
        apiKeyDestination: normalizedNext.apiKey && normalizedNext.authMode === "api-key" ? nextDest : "",
      },
      clearedApiKey: false,
    };
  }

  if (!normalizedNext.apiKey) {
    return {
      draft: normalizedNext.apiKeyDestination ? { ...normalizedNext, apiKeyDestination: "" } : normalizedNext,
      clearedApiKey: false,
    };
  }

  const adapterSwitched = Boolean(options?.forceClearOnAdapterChange && prev.adapter.trim() !== normalizedNext.adapter.trim());
  const destinationChanged =
    normalizedNext.authMode !== "api-key" ||
    prevDest !== nextDest ||
    normalizedNext.apiKeyDestination !== nextDest ||
    adapterSwitched;

  if (destinationChanged) {
    return {
      draft: {
        ...normalizedNext,
        apiKey: "",
        apiKeyDestination: "",
      },
      clearedApiKey: true,
    };
  }

  return { draft: normalizedNext, clearedApiKey: false };
}

function isPlaceholderHeaderValue(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (/^<[^>]+>$/.test(trimmed) || /^\{\{[^}]+\}\}$/.test(trimmed)) return true;
  return /^(auto|placeholder|replace[-_]?me|session[-_]?id|your[-_])/i.test(trimmed);
}

export function generateStableSessionHeaderValue(): string {
  const cryptoApi = typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (cryptoApi && typeof cryptoApi.randomUUID === "function") {
    return cryptoApi.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
    cryptoApi.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function buildUniqueGatewayId(
  sourceId: string,
  fallback: string,
  existingIds?: ReadonlySet<string>,
  suffix = "",
): string {
  const stem = sourceId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "") || fallback;
  const withSuffix = (ending: string) => stem.slice(0, 64 - ending.length).replace(/-+$/, "") + ending;
  const base = withSuffix(suffix);
  const validBase = isValidHikooId(base);
  if (validBase && !existingIds?.has(base)) return base;

  for (let n = validBase ? 2 : 1; ; n += 1) {
    const candidate = withSuffix(`${suffix}-${n}`);
    if (!existingIds?.has(candidate)) return candidate;
  }
}

export function buildUniquePresetGatewayId(presetId: string, existingIds?: ReadonlySet<string>): string {
  return buildUniqueGatewayId(presetId, "provider", existingIds);
}

function resolvePresetHeaders(
  preset: ProviderAdapterInfo,
  generatedValues: Record<string, string>,
): { headers: HeaderRow[]; generatedValues: Record<string, string> } {
  const nextGenerated = { ...generatedValues };
  const rawEntries = Object.entries(preset.defaultHeaders ?? {});
  const seenKeys = new Set<string>();
  const headers: HeaderRow[] = [];

  for (const [key, rawValue] of rawEntries) {
    const lower = key.trim().toLowerCase();
    seenKeys.add(lower);
    if (lower === AUTO_SESSION_HEADER_NAME && isPlaceholderHeaderValue(rawValue)) {
      if (!nextGenerated[lower]) nextGenerated[lower] = generateStableSessionHeaderValue();
      headers.push({ key, value: nextGenerated[lower] });
    } else {
      headers.push({ key, value: rawValue });
    }
  }

  if (preset.id.toLowerCase().includes("opencode") && !seenKeys.has(AUTO_SESSION_HEADER_NAME)) {
    if (!nextGenerated[AUTO_SESSION_HEADER_NAME]) {
      nextGenerated[AUTO_SESSION_HEADER_NAME] = generateStableSessionHeaderValue();
    }
    headers.push({ key: AUTO_SESSION_HEADER_NAME, value: nextGenerated[AUTO_SESSION_HEADER_NAME] });
  }

  return { headers, generatedValues: nextGenerated };
}

const DASHSCOPE_HK_MAAS_ROOT = "cn-hongkong.maas.aliyuncs.com";
const DASHSCOPE_HK_LEGACY_HOST = "cn-hongkong.dashscope.aliyuncs.com";
const DASHSCOPE_WORKSPACE_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export function isValidDashscopeWorkspaceId(raw: string): boolean {
  return DASHSCOPE_WORKSPACE_ID_RE.test(raw.trim());
}

export function needsDashscopeHkWorkspaceId(
  adapter: Pick<ProviderAdapterInfo, "id"> | undefined,
  regionId?: string,
): boolean {
  return adapter?.id === "dashscope" && regionId === "hk";
}

export function extractDashscopeHkWorkspaceId(url?: string): string | undefined {
  const raw = url?.trim();
  if (!raw) return undefined;
  try {
    const host = new URL(raw).hostname.toLowerCase();
    if (!host.endsWith(`.${DASHSCOPE_HK_MAAS_ROOT}`)) return undefined;
    const sub = host.slice(0, -(DASHSCOPE_HK_MAAS_ROOT.length + 1));
    return isValidDashscopeWorkspaceId(sub) ? sub : undefined;
  } catch {
    return undefined;
  }
}

export function extractDashscopeHkWorkspaceIdFromDraft(
  draft: Pick<GatewayDraft, "protocol" | "upstreamUrl" | "endpoints">,
): string | undefined {
  const fromPrimary = extractDashscopeHkWorkspaceId(draft.upstreamUrl);
  if (fromPrimary) return fromPrimary;
  for (const proto of GATEWAY_PROTOCOL_ORDER) {
    const ep = draft.endpoints[proto];
    if (!ep?.enabled && proto !== draft.protocol) continue;
    const found = extractDashscopeHkWorkspaceId(ep?.upstreamUrl);
    if (found) return found;
  }
  return undefined;
}

export function isDashscopeHkMaasUrl(url?: string): boolean {
  const raw = url?.trim();
  if (!raw) return false;
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return host === DASHSCOPE_HK_MAAS_ROOT || host.endsWith(`.${DASHSCOPE_HK_MAAS_ROOT}`);
  } catch {
    return false;
  }
}

export function buildDashscopeHkEndpointUrl(
  protocol: GatewayProtocol,
  workspaceId: string,
): string | undefined {
  const ws = workspaceId.trim().toLowerCase();
  if (!isValidDashscopeWorkspaceId(ws)) return undefined;
  const suffix = protocol === "anthropic-messages" ? "/apps/anthropic" : "/compatible-mode/v1";
  return `https://${ws}.${DASHSCOPE_HK_MAAS_ROOT}${suffix}`;
}

function normalizeEndpointUrl(url?: string): string {
  return (url ?? "").trim().replace(/\/+$/, "");
}

export function resolveAdapterEndpointUrl(
  adapter: ProviderAdapterInfo,
  protocol: GatewayProtocol,
  regionId?: string,
  workspaceId?: string,
): string | undefined {
  if (needsDashscopeHkWorkspaceId(adapter, regionId)) {
    return workspaceId ? buildDashscopeHkEndpointUrl(protocol, workspaceId) : undefined;
  }
  if (regionId && adapter.regionalEndpoints?.length) {
    const region = adapter.regionalEndpoints.find((item) => item.id === regionId);
    if (region) {
      return region.protocolUpstreamUrls?.[protocol] ?? region.upstreamUrl;
    }
  }
  return adapter.protocolUpstreamUrls?.[protocol] ?? adapter.defaultUpstreamUrl;
}

export function resolveAdapterConsoleUrl(
  adapter: ProviderAdapterInfo | undefined,
  upstreamUrl?: string,
): string | undefined {
  if (!adapter) return undefined;
  const raw = upstreamUrl?.trim();
  if (raw) {
    try {
      const host = new URL(raw).hostname.toLowerCase();
      if (adapter.id === "minimax" && (host === "api.minimaxi.com" || host === "www.minimaxi.com")) {
        return "https://platform.minimaxi.com/user-center/payment/balance";
      }
      if (adapter.id === "bigmodel" && host === "api.z.ai") return "https://z.ai/manage-apikey/billing";
      if (adapter.id === "moonshot" && host.endsWith(".moonshot.ai")) return "https://platform.moonshot.ai/console/account";
      if (adapter.id === "stepfun" && host.endsWith(".stepfun.ai")) return "https://platform.stepfun.ai";
      if (adapter.id === "siliconflow" && (host === "api.siliconflow.com" || host === "api.ap.siliconflow.com")) {
        return "https://cloud.siliconflow.com";
      }
      if (adapter.id === "volcengine-ark" && host.endsWith(".bytepluses.com")) return "https://console.byteplus.com/ark";
      if (adapter.id === "dashscope" && (host === "dashscope-intl.aliyuncs.com" || host === "dashscope-us.aliyuncs.com")) {
        return "https://modelstudio.console.alibabacloud.com";
      }
    } catch {
      // ignore invalid draft URL while typing
    }
  }
  return adapter.consoleUrl;
}

export function matchAdapterRegion(
  adapter: ProviderAdapterInfo | undefined,
  upstreamUrl: string,
): ProviderRegionalEndpoint | undefined {
  const normalized = normalizeEndpointUrl(upstreamUrl);
  if (!adapter?.regionalEndpoints?.length || !normalized) return undefined;
  const exact = adapter.regionalEndpoints.find((region) => {
    if (normalizeEndpointUrl(region.upstreamUrl) === normalized) return true;
    return Object.values(region.protocolUpstreamUrls ?? {}).some(
      (url) => normalizeEndpointUrl(url) === normalized,
    );
  });
  if (exact) return exact;
  if (adapter.id === "dashscope") {
    try {
      const host = new URL(normalized).hostname.toLowerCase();
      if (
        host === DASHSCOPE_HK_MAAS_ROOT ||
        host.endsWith(`.${DASHSCOPE_HK_MAAS_ROOT}`) ||
        host === DASHSCOPE_HK_LEGACY_HOST
      ) {
        return adapter.regionalEndpoints.find((region) => region.id === "hk");
      }
    } catch {
      // ignore invalid draft URL while typing
    }
  }
  return undefined;
}

export function isKnownOfficialAdapterUrl(
  adapter: ProviderAdapterInfo | undefined,
  upstreamUrl: string,
): boolean {
  const normalized = normalizeEndpointUrl(upstreamUrl);
  if (!adapter || !normalized) return false;
  if (normalizeEndpointUrl(adapter.defaultUpstreamUrl) === normalized) return true;
  if (Object.values(adapter.protocolUpstreamUrls ?? {}).some((url) => normalizeEndpointUrl(url) === normalized)) {
    return true;
  }
  return Boolean(matchAdapterRegion(adapter, normalized));
}

export function resolveProtocolSwitchDraft(
  prev: GatewayDraft,
  nextProtocol: GatewayProtocol,
  adapter?: ProviderAdapterInfo,
): GatewayDraft {
  const curUrl = prev.upstreamUrl.trim();
  const nextEp = prev.endpoints[nextProtocol] ?? createEmptyEndpointDraft(true);
  let resolvedUrl = nextEp.upstreamUrl;
  if (adapter && prev.authMode !== "subscription" && (!resolvedUrl.trim() || isKnownOfficialAdapterUrl(adapter, resolvedUrl))) {
    const region = matchAdapterRegion(adapter, curUrl);
    const workspaceId = extractDashscopeHkWorkspaceIdFromDraft(prev);
    resolvedUrl = resolveAdapterEndpointUrl(adapter, nextProtocol, region?.id, workspaceId) ?? resolvedUrl;
  }
  return syncDraftPrimaryFields({
    ...prev,
    protocol: nextProtocol,
    endpoints: {
      ...prev.endpoints,
      [nextProtocol]: { ...nextEp, enabled: true, upstreamUrl: resolvedUrl },
    },
  });
}

export function applyAdapterPresetToDraft(
  draft: GatewayDraft,
  preset: ProviderAdapterInfo,
  meta: AutoPresetMeta,
  options?: { existingIds?: ReadonlySet<string>; fromPresetWall?: boolean },
): { draft: GatewayDraft; meta: AutoPresetMeta } {
  const fromPresetWall = Boolean(options?.fromPresetWall);
  const next: GatewayDraft = {
    ...draft,
    pendingRegionId: undefined,
    endpoints: {
      "openai-chat": { ...draft.endpoints["openai-chat"] },
      "openai-responses": { ...draft.endpoints["openai-responses"] },
      "anthropic-messages": { ...draft.endpoints["anthropic-messages"] },
    },
  };
  const nextMeta: AutoPresetMeta = {
    ...meta,
    generatedHeaderValues: { ...meta.generatedHeaderValues },
  };
  const defaultEnabled =
    preset.defaultEnabledProtocols && preset.defaultEnabledProtocols.length > 0
      ? preset.defaultEnabledProtocols
      : preset.supportedProtocols.length > 0
        ? [preset.supportedProtocols[0]]
        : [next.protocol];

  if (fromPresetWall) {
    next.adapter = preset.id;
    if (next.authMode === "subscription") {
      next.authMode = preset.defaultAuthMode ?? "api-key";
      next.subscriptionTarget = "";
    }
    next.protocol = defaultEnabled[0];
    const curId = next.id.trim();
    if (!curId || curId === nextMeta.lastAutoPresetId) {
      const nextId = buildUniquePresetGatewayId(preset.id, options?.existingIds);
      next.id = nextId;
      nextMeta.lastAutoPresetId = nextId;
    }
    const curName = next.name.trim();
    if (!curName || curName === nextMeta.lastAutoPresetName) {
      next.name = preset.name;
      nextMeta.lastAutoPresetName = preset.name;
    }
    const enabledSet = new Set(defaultEnabled);
    for (const proto of GATEWAY_PROTOCOL_ORDER) {
      if (enabledSet.has(proto)) {
        const url = resolveAdapterEndpointUrl(preset, proto) ?? "";
        next.endpoints[proto] = {
          ...createEmptyEndpointDraft(true),
          upstreamUrl: url,
        };
      } else {
        next.endpoints[proto] = createEmptyEndpointDraft(false);
      }
    }
    next.upstreamUrl = next.endpoints[next.protocol].upstreamUrl;
    nextMeta.lastAutoPresetUrl = next.upstreamUrl;
  } else {
    if (preset.supportedProtocols.length && !preset.supportedProtocols.includes(next.protocol)) {
      next.protocol = preset.supportedProtocols[0];
    }
    const curUrl = next.upstreamUrl.trim();
    const targetUrl = resolveAdapterEndpointUrl(preset, next.protocol);
    if (targetUrl && (!curUrl || curUrl === nextMeta.lastAutoPresetUrl)) {
      next.upstreamUrl = targetUrl;
      next.endpoints[next.protocol] = {
        ...next.endpoints[next.protocol],
        enabled: true,
        upstreamUrl: targetUrl,
      };
      nextMeta.lastAutoPresetUrl = targetUrl;
    }
    if (preset.defaultEnabledProtocols && preset.defaultEnabledProtocols.length > 1) {
      const hadOnlyPrimary = GATEWAY_PROTOCOL_ORDER.every(
        (p) => p === next.protocol || (!next.endpoints[p].enabled && !next.endpoints[p].upstreamUrl.trim()),
      );
      if (hadOnlyPrimary) {
        for (const proto of preset.defaultEnabledProtocols) {
          if (proto === next.protocol) continue;
          const url = resolveAdapterEndpointUrl(preset, proto);
          if (url) {
            next.endpoints[proto] = {
              ...next.endpoints[proto],
              enabled: true,
              upstreamUrl: url,
            };
          }
        }
      }
    }
  }

  if (fromPresetWall || !nextMeta.authTouchedByUser) {
    if (fromPresetWall) nextMeta.authTouchedByUser = false;
    next.authMode = preset.defaultAuthMode ?? "api-key";
    if (next.authMode === "none") {
      next.apiKey = "";
      next.clearApiKey = false;
    }
    const protoDefaultHeader = next.protocol === "anthropic-messages" ? "x-api-key" : "Authorization";
    const presetHeader = preset.defaultAuthHeader?.trim() ?? "";
    const preserveSharedAuth = Boolean(preset.sharedAuthHeader && presetHeader);
    const inheritsOpenAiDefaultAuth =
      !preserveSharedAuth &&
      next.protocol === "anthropic-messages" &&
      preset.supportedProtocols[0] !== "anthropic-messages" &&
      presetHeader.toLowerCase() === "authorization" &&
      (preset.defaultAuthPrefix === undefined || preset.defaultAuthPrefix === "Bearer ");
    next.authHeader =
      preserveSharedAuth ||
      (!inheritsOpenAiDefaultAuth && presetHeader && presetHeader.toLowerCase() !== protoDefaultHeader.toLowerCase())
        ? presetHeader
        : "";
    const effHeaderLower = (next.authHeader || protoDefaultHeader).toLowerCase();
    const effDefaultPrefix = effHeaderLower === "authorization" ? "Bearer " : "";
    if (!inheritsOpenAiDefaultAuth && preset.defaultAuthPrefix === "" && effHeaderLower === "authorization") {
      next.authPrefixNone = true;
      next.authPrefix = "";
    } else if (
      preserveSharedAuth &&
      preset.defaultAuthPrefix !== undefined &&
      preset.defaultAuthPrefix !== ""
    ) {
      next.authPrefixNone = false;
      next.authPrefix = preset.defaultAuthPrefix;
    } else if (!inheritsOpenAiDefaultAuth && preset.defaultAuthPrefix !== undefined && preset.defaultAuthPrefix !== effDefaultPrefix) {
      next.authPrefixNone = false;
      next.authPrefix = preset.defaultAuthPrefix;
    } else {
      next.authPrefixNone = false;
      next.authPrefix = "";
    }
  }

  const currentHeadersSig = JSON.stringify(next.headers);
  if (fromPresetWall || next.headers.length === 0 || currentHeadersSig === nextMeta.lastAutoPresetHeaders) {
    const resolved = resolvePresetHeaders(preset, nextMeta.generatedHeaderValues);
    next.headers = resolved.headers;
    nextMeta.generatedHeaderValues = resolved.generatedValues;
    nextMeta.lastAutoPresetHeaders = JSON.stringify(next.headers);
  }
  const reconciled = reconcileDraftApiKeyDestination(draft, syncDraftPrimaryFields(next), {
    forceClearOnAdapterChange: true,
  });
  return { draft: reconciled.draft, meta: nextMeta };
}

export type ProviderAuthPresetProfile =
  | "subscription"
  | "official-cloud"
  | "local-no-key"
  | "generic-custom";

/**
 * Classifies how Card 2 auth fields should be converged for a provider draft:
 * - `subscription`: Subscription OAuth panel directly (no API/No-Key radios).
 * - `official-cloud`: Direct API Key input + collapsible custom auth header/prefix.
 * - `local-no-key`: Default keyless with optional opt-in API Key toggle (e.g. Ollama / LM Studio / vLLM).
 * - `generic-custom`: Full API Key / No-Key toggle + visible custom auth header/prefix (generic-* or local custom adapter).
 */
export function classifyProviderAuthProfile(
  draft: Pick<GatewayDraft, "authMode" | "adapter">,
  adapter?: Pick<ProviderAdapterInfo, "id" | "source" | "defaultAuthMode">,
): ProviderAuthPresetProfile {
  if (draft.authMode === "subscription") return "subscription";
  if (!adapter || adapter.source === "local" || adapter.id.startsWith("generic-")) {
    return "generic-custom";
  }
  if (adapter.defaultAuthMode === "none") {
    return "local-no-key";
  }
  return "official-cloud";
}

export function hasCustomAuthHeaderConfig(
  draft: Pick<GatewayDraft, "authHeader" | "authPrefix" | "authPrefixNone">,
): boolean {
  return Boolean(draft.authHeader.trim() || draft.authPrefix.trim() || draft.authPrefixNone);
}

/**
 * Applies a top-level Subscription OAuth target to the draft cleanly without silently clobbering
 * user-edited id/name, and keeps auto-preset tracking aligned with `applyAdapterPresetToDraft`.
 */
export function applySubscriptionTargetToDraft(
  draft: GatewayDraft,
  target: Pick<SubscriptionTargetInfo, "targetId" | "displayName" | "baseUrl" | "protocols">,
  meta: AutoPresetMeta,
  options?: { existingIds?: ReadonlySet<string>; fromPresetWall?: boolean },
): { draft: GatewayDraft; meta: AutoPresetMeta } {
  const fromPresetWall = Boolean(options?.fromPresetWall);
  const nextMeta: AutoPresetMeta = {
    ...meta,
    generatedHeaderValues: { ...meta.generatedHeaderValues },
  };
  const nextProtocol = target.protocols.includes(draft.protocol)
    ? draft.protocol
    : (target.protocols[0] ?? draft.protocol);
  const nextUrl = target.baseUrl;

  let nextId = draft.id;
  let nextName = draft.name;
  if (fromPresetWall) {
    const curId = draft.id.trim();
    if (!curId || curId === nextMeta.lastAutoPresetId) {
      const targetStem = target.targetId.replace(/-cli$/i, "");
      const generatedId = buildUniqueGatewayId(targetStem, "provider", options?.existingIds, "-sub");
      nextId = generatedId;
      nextMeta.lastAutoPresetId = generatedId;
    }
    const curName = draft.name.trim();
    if (!curName || curName === nextMeta.lastAutoPresetName) {
      nextName = target.displayName;
      nextMeta.lastAutoPresetName = target.displayName;
    }
  }

  const nextEndpoints: ProtocolEndpointsDraftMap = {
    "openai-chat": createEmptyEndpointDraft(false),
    "openai-responses": createEmptyEndpointDraft(false),
    "anthropic-messages": createEmptyEndpointDraft(false),
  };
  nextEndpoints[nextProtocol] = {
    ...(draft.endpoints[nextProtocol] ?? createEmptyEndpointDraft(true)),
    enabled: true,
    upstreamUrl: nextUrl,
  };
  nextMeta.lastAutoPresetUrl = nextUrl;

  const updated = syncDraftPrimaryFields({
    ...draft,
    id: nextId,
    name: nextName,
    authMode: "subscription",
    subscriptionTarget: target.targetId,
    adapter: "",
    pendingRegionId: undefined,
    apiKey: "",
    clearApiKey: false,
    authHeader: "",
    authPrefix: "",
    authPrefixNone: false,
    protocol: nextProtocol,
    upstreamUrl: nextUrl,
    endpoints: nextEndpoints,
  });

  const reconciled = reconcileDraftApiKeyDestination(draft, updated, {
    forceClearOnAdapterChange: true,
  });
  return { draft: reconciled.draft, meta: nextMeta };
}

export interface SubscriptionLinkSnapshot {
  gatewayId: string;
  prev: {
    adapter: string;
    authMode: GatewayDraft["authMode"];
    upstreamUrl: string;
    protocol: GatewayProtocol;
    endpoints: GatewayDraft["endpoints"];
    authHeader: string;
    authPrefix: string;
    authPrefixNone: boolean;
    headers: GatewayDraft["headers"];
    id: string;
    name: string;
    presetMeta: AutoPresetMeta;
  };
  linked: {
    adapter: string;
    upstreamUrl: string;
    protocol: GatewayProtocol;
    id: string;
    name: string;
  };
}

export function resolveSubscriptionLinkTransition(params: {
  subLink: "enter" | "leave";
  gatewayId: string;
  prev: GatewayDraft;
  rawNext: GatewayDraft;
  prevPresetMeta: AutoPresetMeta;
  currentPresetMeta: AutoPresetMeta;
  snapshot: SubscriptionLinkSnapshot | null;
}): {
  draft: GatewayDraft;
  presetMeta: AutoPresetMeta;
  snapshot: SubscriptionLinkSnapshot | null;
} {
  const { subLink, gatewayId, prev, rawNext, prevPresetMeta, currentPresetMeta, snapshot } = params;
  if (subLink === "enter") {
    if (prev.authMode !== "subscription" || !snapshot || snapshot.gatewayId !== gatewayId) {
      return {
        draft: rawNext,
        presetMeta: currentPresetMeta,
        snapshot: {
          gatewayId,
          prev: {
            adapter: prev.adapter,
            authMode: prev.authMode,
            upstreamUrl: prev.upstreamUrl,
            protocol: prev.protocol,
            endpoints: prev.endpoints,
            authHeader: prev.authHeader,
            authPrefix: prev.authPrefix,
            authPrefixNone: prev.authPrefixNone,
            headers: prev.headers,
            id: prev.id,
            name: prev.name,
            presetMeta: {
              ...prevPresetMeta,
              generatedHeaderValues: { ...prevPresetMeta.generatedHeaderValues },
            },
          },
          linked: {
            adapter: rawNext.adapter,
            upstreamUrl: rawNext.upstreamUrl,
            protocol: rawNext.protocol,
            id: rawNext.id,
            name: rawNext.name,
          },
        },
      };
    }
    return {
      draft: rawNext,
      presetMeta: currentPresetMeta,
      snapshot: {
        gatewayId,
        prev: snapshot.prev,
        linked: {
          adapter: rawNext.adapter,
          upstreamUrl: rawNext.upstreamUrl,
          protocol:
            prev.protocol === snapshot.linked.protocol || rawNext.protocol !== prev.protocol
              ? rawNext.protocol
              : snapshot.linked.protocol,
          id: rawNext.id,
          name: rawNext.name,
        },
      },
    };
  }

  if (prev.authMode !== "subscription" || !snapshot || snapshot.gatewayId !== gatewayId) {
    return { draft: rawNext, presetMeta: currentPresetMeta, snapshot: null };
  }

  const restoredProto = prev.protocol === snapshot.linked.protocol ? snapshot.prev.protocol : rawNext.protocol;
  const restoredUrl = prev.upstreamUrl === snapshot.linked.upstreamUrl ? snapshot.prev.upstreamUrl : rawNext.upstreamUrl;
  const restoredAuthMode =
    snapshot.prev.authMode === "subscription"
      ? rawNext.authMode === "subscription"
        ? "api-key"
        : rawNext.authMode
      : snapshot.prev.authMode;
  const restoreId = prev.id === snapshot.linked.id;
  const restoreName = prev.name === snapshot.linked.name;
  const restoredPresetMeta: AutoPresetMeta = {
    ...snapshot.prev.presetMeta,
    generatedHeaderValues: { ...snapshot.prev.presetMeta.generatedHeaderValues },
    lastAutoPresetId: restoreId ? snapshot.prev.presetMeta.lastAutoPresetId : currentPresetMeta.lastAutoPresetId,
    lastAutoPresetName: restoreName ? snapshot.prev.presetMeta.lastAutoPresetName : currentPresetMeta.lastAutoPresetName,
  };
  const nextDraft = syncDraftPrimaryFields({
    ...rawNext,
    adapter: prev.adapter === snapshot.linked.adapter ? snapshot.prev.adapter : rawNext.adapter,
    authMode: restoredAuthMode,
    upstreamUrl: restoredUrl,
    protocol: restoredProto,
    endpoints: prev.upstreamUrl === snapshot.linked.upstreamUrl ? snapshot.prev.endpoints : rawNext.endpoints,
    authHeader: snapshot.prev.authHeader,
    authPrefix: snapshot.prev.authPrefix,
    authPrefixNone: snapshot.prev.authPrefixNone,
    headers: snapshot.prev.headers,
    id: restoreId ? snapshot.prev.id : rawNext.id,
    name: restoreName ? snapshot.prev.name : rawNext.name,
  });
  return { draft: nextDraft, presetMeta: restoredPresetMeta, snapshot: null };
}

export function findDisallowedRetryCodes(raw: string): number[] {
  return raw
    .split(/[\s,，]+/)
    .filter(Boolean)
    .map((part) => Number(part))
    .filter((code) => NON_RETRYABLE_STATUS_CODES.has(code));
}

const PROVIDER_ONLY_KEYS = ["upstreamUrl", "authMode", "subscriptionTarget", "authHeader", "authPrefix", "headers", "models", "endpoints", "adapter", "proxy"];
const GROUP_ONLY_KEYS = ["routes", "virtualModels", "strategy", "failover"];

function serializeHeaderRows(rows: readonly HeaderRow[]): Record<string, string> | undefined {
  const headers: Record<string, string> = {};
  for (const row of rows) {
    const k = row.key.trim();
    if (!k && !row.value.trim()) continue;
    headers[k] = row.value;
  }
  return Object.keys(headers).length ? headers : undefined;
}

export function suggestDerivedGroupId(providerId: string, existingIds: ReadonlySet<string>): string {
  return buildUniqueGatewayId(providerId, "model", existingIds, "-group");
}

export function createDerivedGroupDraftFromProvider(
  provider: GatewayListItem,
  existingIds: ReadonlySet<string>,
  nameSuffix = "模型组",
): GatewayDraft {
  const base = createDraftFromGateway(undefined, "group");
  const id = suggestDerivedGroupId(provider.id, existingIds);
  return {
    ...base,
    id,
    name: `${provider.name || provider.id} ${nameSuffix}`.trim(),
    description: provider.description ?? "",
    defaultModel: provider.defaultModel ?? "",
    timeoutMs: provider.timeoutMs !== undefined ? String(provider.timeoutMs) : "",
    routes: [{ gatewayId: provider.id, model: "", enabled: true }],
    virtualModels: [],
  };
}

function serializeModelRows(
  rows: readonly ModelRow[],
): Array<{ id: string; requestModel?: string; contextLength?: number; maxOutputTokens?: number }> | undefined {
  const models = rows
    .filter((r) => r.id.trim() || r.requestModel.trim())
    .map((r) => {
      const contextLength = positiveSafeInt(r.contextLength);
      const maxOutputTokens = positiveSafeInt(r.maxOutputTokens);
      return {
        id: r.id.trim(),
        ...(r.requestModel.trim() ? { requestModel: r.requestModel.trim() } : {}),
        ...(contextLength !== undefined ? { contextLength } : {}),
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      };
    });
  return models.length ? models : undefined;
}

export function buildGatewayPayload(
  rawDraft: GatewayDraft,
  selected: GatewayListItem | undefined,
): {
  id: string;
  document: Record<string, unknown>;
  apiKey?: string;
  clearApiKey?: boolean;
  managementKey?: string;
  clearManagementKey?: boolean;
  proxyUsername?: string;
  proxyPassword?: string;
  clearProxyAuth?: boolean;
} {
  const draft = resolveEffectiveDraft(rawDraft);
  const id = draft.id.trim();
  const name = draft.name.trim();
  const description = draft.description.trim();
  const timeoutRaw = draft.timeoutMs.trim();
  const defaultModel = draft.defaultModel.trim();

  const doc: Record<string, unknown> = {
    ...(selected?.document ?? { specVersion: "1" }),
    specVersion: "1",
    protocol: draft.protocol,
  };
  if (name) doc.name = name; else delete doc.name;
  if (description) doc.description = description; else delete doc.description;
  delete doc.categories;
  delete doc.localCategories;
  delete doc.userTags;
  if (defaultModel) doc.defaultModel = defaultModel; else delete doc.defaultModel;
  if (timeoutRaw) doc.timeoutMs = Number(timeoutRaw); else delete doc.timeoutMs;

  if (draft.entryKind === "group") {
    for (const key of PROVIDER_ONLY_KEYS) delete doc[key];
    delete doc.protocol;
    doc.entryKind = "group";
    doc.strategy = draft.strategy;

    const cleanVms = draft.virtualModels
      .filter((vm) => vm.id.trim() || vm.routes.some((r) => r.gatewayId.trim()))
      .map((vm) => ({
        id: vm.id.trim(),
        ...(vm.displayName.trim() ? { displayName: vm.displayName.trim() } : {}),
        ...(vm.exposed ? {} : { exposed: false }),
        ...(vm.strategy ? { strategy: vm.strategy } : {}),
        routes: vm.routes
          .filter((r) => r.gatewayId.trim())
          .map((r) => ({
            gatewayId: r.gatewayId.trim(),
            ...(r.model.trim() ? { model: r.model.trim() } : {}),
            ...(r.enabled ? {} : { enabled: false }),
          })),
      }));

    if (cleanVms.length > 0) {
      doc.virtualModels = cleanVms;
      delete doc.routes;
    } else {
      delete doc.virtualModels;
      doc.routes = draft.routes
        .filter((r) => r.gatewayId.trim())
        .map((r) => ({
          gatewayId: r.gatewayId.trim(),
          ...(r.model.trim() ? { model: r.model.trim() } : {}),
          ...(r.enabled ? {} : { enabled: false }),
        }));
    }

    const failover: Record<string, unknown> = {};
    if (draft.failoverCooldownMs.trim()) failover.cooldownMs = Number(draft.failoverCooldownMs.trim());
    if (draft.failoverMaxAttempts.trim()) failover.maxAttempts = Number(draft.failoverMaxAttempts.trim());
    const statusRaw = draft.failoverRetryableStatuses.trim();
    if (statusRaw) {
      const filtered = statusRaw
        .split(/[\s,，]+/)
        .filter(Boolean)
        .map((part) => Number(part))
        .filter((code) => !NON_RETRYABLE_STATUS_CODES.has(code));
      if (filtered.length > 0) failover.retryableStatuses = filtered;
    }
    if (Object.keys(failover).length > 0) doc.failover = failover;
    else delete doc.failover;

    return { id, document: doc, clearApiKey: true };
  }

  for (const key of GROUP_ONLY_KEYS) delete doc[key];
  delete doc.entryKind;
  doc.upstreamUrl = draft.upstreamUrl.trim();
  doc.authMode = draft.authMode;
  if (draft.authMode === "subscription") {
    const target = draft.subscriptionTarget.trim();
    if (target) doc.subscriptionTarget = target; else delete doc.subscriptionTarget;
    delete doc.adapter;
  } else {
    delete doc.subscriptionTarget;
    if (draft.adapter) doc.adapter = draft.adapter; else delete doc.adapter;
  }

  const customProxySplit =
    draft.proxyMode === "custom" ? splitProxyUrlCredentials(draft.proxyUrl) : null;
  const customProxyHasUrlCreds = Boolean(customProxySplit && (customProxySplit.username || customProxySplit.password));

  if (draft.proxyMode === "node" && draft.proxyNodeId.trim()) {
    doc.proxy = { mode: "node", nodeId: draft.proxyNodeId.trim() };
  } else if (draft.proxyMode === "custom") {
    doc.proxy = { mode: "custom", url: customProxyHasUrlCreds ? customProxySplit!.cleanUrl : draft.proxyUrl.trim() };
  } else if (draft.proxyMode === "direct") {
    doc.proxy = { mode: "direct" };
  } else if (draft.hadExplicitDefaultProxy) {
    doc.proxy = { mode: "default" };
  } else {
    delete doc.proxy;
  }

  const authHeader = draft.authHeader.trim();
  if (draft.authMode === "api-key" && authHeader) doc.authHeader = authHeader; else delete doc.authHeader;
  if (draft.authMode === "api-key" && draft.authPrefixNone) doc.authPrefix = "";
  else if (draft.authMode === "api-key" && draft.authPrefix !== "") doc.authPrefix = draft.authPrefix;
  else delete doc.authPrefix;

  const headers = serializeHeaderRows(draft.headers);
  if (headers) doc.headers = headers; else delete doc.headers;

  const models = serializeModelRows(draft.models);
  if (models) doc.models = models; else delete doc.models;

  if (draft.authMode === "subscription") {
    delete doc.endpoints;
  } else {
    const endpointsDoc: Partial<Record<GatewayProtocol, ProviderProtocolEndpoint>> = {};
    let hasExtraEndpoint = false;
    for (const proto of GATEWAY_PROTOCOL_ORDER) {
      if (proto === draft.protocol) continue;
      const ep = draft.endpoints[proto];
      if (!ep) continue;
      const epUrl = ep.upstreamUrl.trim();
      if (!ep.enabled && !epUrl) continue;
      const epDefault = ep.defaultModel.trim();
      const epModels = serializeModelRows(ep.models);
      const epHeaders = serializeHeaderRows(ep.headers);
      endpointsDoc[proto] = {
        upstreamUrl: epUrl,
        ...(ep.enabled ? {} : { enabled: false }),
        ...(epDefault ? { defaultModel: epDefault } : {}),
        ...(epModels ? { models: epModels } : {}),
        ...(epHeaders ? { headers: epHeaders } : {}),
      };
      hasExtraEndpoint = true;
    }
    const primaryEpHeaders = serializeHeaderRows(draft.endpoints[draft.protocol]?.headers ?? []);
    if (hasExtraEndpoint || primaryEpHeaders) {
      endpointsDoc[draft.protocol] = {
        upstreamUrl: draft.upstreamUrl.trim(),
        ...(defaultModel ? { defaultModel } : {}),
        ...(models ? { models } : {}),
        ...(primaryEpHeaders ? { headers: primaryEpHeaders } : {}),
      };
      doc.endpoints = endpointsDoc;
    } else {
      delete doc.endpoints;
    }
  }

  const isCustomProxy = draft.proxyMode === "custom";
  const effectiveProxyUsername = customProxyHasUrlCreds
    ? (customProxySplit?.username ?? "")
    : draft.proxyUsername;
  const effectiveProxyPassword = customProxyHasUrlCreds
    ? (customProxySplit?.password ?? "")
    : draft.proxyPassword;
  const effectiveClearProxyAuth = customProxyHasUrlCreds ? false : draft.clearProxyAuth;
  const allowDraftApiKey =
    draft.authMode === "api-key" &&
    Boolean(draft.apiKey) &&
    draft.apiKeyDestination === draftKeyDestination(draft);
  const enabledExtraUrls = GATEWAY_PROTOCOL_ORDER.filter((p) => p !== draft.protocol && draft.endpoints[p]?.enabled)
    .map((p) => draft.endpoints[p].upstreamUrl);
  const canUseOpenRouterMgmt = isOpenRouterOfficialUrl(draft.adapter, draft.authMode, draft.upstreamUrl, enabledExtraUrls);
  const trimmedMgmtKey = draft.managementKey.trim();
  return {
    id,
    document: doc,
    ...(allowDraftApiKey ? { apiKey: draft.apiKey } : {}),
    ...(draft.clearApiKey ? { clearApiKey: true } : {}),
    ...(canUseOpenRouterMgmt && trimmedMgmtKey && !draft.clearManagementKey ? { managementKey: trimmedMgmtKey } : {}),
    ...(canUseOpenRouterMgmt && draft.clearManagementKey ? { clearManagementKey: true } : {}),
    ...(isCustomProxy && effectiveProxyUsername ? { proxyUsername: effectiveProxyUsername } : {}),
    ...(isCustomProxy && effectiveProxyPassword ? { proxyPassword: effectiveProxyPassword } : {}),
    ...(isCustomProxy && effectiveClearProxyAuth ? { clearProxyAuth: true } : {}),
  };
}

export const EMPTY_GATEWAY_SECTION_DIRTY: Record<GatewaySection, boolean> = {
  connBasic: false,
  connAuth: false,
  proxy: false,
  models: false,
  headers: false,
  tags: false,
  groupBasic: false,
  groupRoutes: false,
  groupFailover: false,
};

export function isGatewayDraftEqual(a: GatewayDraft, b: GatewayDraft): boolean {
  if (a.entryKind !== b.entryKind || a.id !== b.id) return false;
  const sections = a.entryKind === "group" ? GROUP_SECTIONS : PROVIDER_SECTIONS;
  return sections.every((s) => isGatewaySectionEqual(s, a, b));
}

export interface GatewaySaveLockScope {
  readonly creating: boolean;
  readonly createSeq: number;
  readonly editorGen: number;
  readonly gatewayId: string | undefined;
}

/** Returns true while an in-flight save/refresh owns the currently active editor scope. */
export function isGatewaySaveMutationLocked(
  savingScope: GatewaySaveLockScope | null,
  currentScope: GatewaySaveLockScope,
): boolean {
  if (!savingScope) return false;
  if (savingScope.creating) {
    return currentScope.creating && savingScope.createSeq === currentScope.createSeq;
  }
  return (
    !currentScope.creating &&
    savingScope.editorGen === currentScope.editorGen &&
    savingScope.gatewayId === currentScope.gatewayId
  );
}

export function computeGatewaySectionDirty(
  creating: boolean,
  draft: GatewayDraft,
  baselineDraft: GatewayDraft | null,
): Record<GatewaySection, boolean> {
  if (creating || !baselineDraft) return EMPTY_GATEWAY_SECTION_DIRTY;
  return {
    connBasic: isGatewaySectionDirty("connBasic", draft, baselineDraft),
    connAuth: isGatewaySectionDirty("connAuth", draft, baselineDraft),
    proxy: isGatewaySectionDirty("proxy", draft, baselineDraft),
    models: isGatewaySectionDirty("models", draft, baselineDraft),
    headers: isGatewaySectionDirty("headers", draft, baselineDraft),
    tags: isGatewaySectionDirty("tags", draft, baselineDraft),
    groupBasic: isGatewaySectionDirty("groupBasic", draft, baselineDraft),
    groupRoutes: isGatewaySectionDirty("groupRoutes", draft, baselineDraft),
    groupFailover: isGatewaySectionDirty("groupFailover", draft, baselineDraft),
  };
}

export function mergeGatewayPreservingCache(
  current: GatewayListItem | undefined,
  updated: GatewayListItem,
): GatewayListItem {
  if (!current) return updated;
  return {
    ...updated,
    ...(current.cachedModels && updated.cachedModelsMeta?.fetchedAt === current.cachedModels.fetchedAt
      ? { cachedModels: current.cachedModels }
      : {}),
  };
}

export function mergeSavedGatewayWithCache(
  saved: GatewayListItem,
  prevSelected: GatewayListItem,
): GatewayListItem {
  return {
    ...saved,
    ...(prevSelected.cachedModels && !saved.cachedModels && saved.cachedModelsMeta?.fetchedAt === prevSelected.cachedModels.fetchedAt
      ? { cachedModels: prevSelected.cachedModels }
      : {}),
    ...(prevSelected.cachedModelsByProtocol && !saved.cachedModelsByProtocol && saved.cachedModelsMeta?.fetchedAt === prevSelected.cachedModelsMeta?.fetchedAt
      ? { cachedModelsByProtocol: prevSelected.cachedModelsByProtocol }
      : {}),
  };
}

export function buildFallbackEgressPresets(): EgressPreset[] {
  return [
    { categoryId: "openai", label: "OpenAI", domains: ["api.openai.com", "auth.openai.com", "chatgpt.com", "*.oaistatic.com"] },
    { categoryId: "anthropic", label: "Anthropic", domains: ["api.anthropic.com", "claude.ai", "console.anthropic.com"] },
    { categoryId: "openrouter", label: "OpenRouter", domains: ["openrouter.ai", "*.openrouter.ai"] },
    { categoryId: "deepseek", label: "DeepSeek", domains: ["api.deepseek.com", "platform.deepseek.com"] },
    { categoryId: "google-gemini", label: "Google Gemini", domains: ["generativelanguage.googleapis.com", "aistudio.google.com"] },
    { categoryId: "ollama", label: gt("gate.preset.ollama"), domains: ["127.0.0.1", "localhost"], defaultRoute: "direct" },
    { categoryId: "channel-telegram", label: gt("gate.preset.telegram"), domains: ["api.telegram.org"] },
    { categoryId: "channel-whatsapp", label: gt("gate.preset.whatsapp"), domains: ["*.whatsapp.net", "*.whatsapp.com"] },
    { categoryId: "channel-line", label: gt("gate.preset.line"), domains: ["api.line.me", "api-data.line.me"] },
    { categoryId: "channel-lark", label: gt("gate.preset.lark"), domains: ["*.feishu.cn", "*.larksuite.com"] },
    { categoryId: "channel-wechat", label: gt("gate.preset.wechat"), domains: ["ilinkai.weixin.qq.com", "*.weixin.qq.com"] },
  ];
}
