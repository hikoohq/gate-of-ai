import type { MarketProvenance } from "@hikoo-core/ai-law-contracts";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import type {
  GatewayGroupRoute,
  GatewayGroupStrategy,
  GatewayProtocol,
  GatewayProxyMode,
  GatewayProxyPolicy,
  GatewayVirtualModel,
  ProviderProtocolEndpoint,
} from "@hikoo-core/ai-scroll-spec";
import {
  GATEWAY_PROTOCOL_ORDER,
  collectProviderCatalogModelsUi,
  extractMarketCategories,
  formatGatewayProtocolsShort,
  formatMarketSourceLabel,
  formatVortexError,
  getGatewayNativeProtocolsUi,
  type ProviderCatalogModelSummary,
  type StatusTone,
  type VortexErrorOverrides,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  clearExpiredPeriodicQuota,
  clearExpiredRateLimitQuota,
  isExpiredPeriodicExhaustion,
  isExpiredRateLimitSnapshot,
  isOutageCooldownHealth,
  isProviderHardExhausted,
  isProviderRateLimited,
  resolveGroupDisplayTone,
} from "./quota-presentation.js";
import type {
  GatewayCachedModels,
  GatewayDestinationChangedField,
  GatewayDestinationSummarySide,
  GatewayKeyDestinationChangedDetails,
  GatewayListItem as ContractGatewayListItem,
  GatewayMergeCandidateGroup,
  GatewayMergePlan,
  GatewayMergeResult,
  GatewayProtocolTestResult,
  GatewayRuntimeStatus,
  LocalAdapterDocument,
  LocalAdapterGatewayRef,
  LocalAdapterIssue,
  LocalAdapterModelsConfig,
  LocalAdapterQuotaQueryConfig,
  LocalAdapterRecord,
  ProviderAdapterInfo,
  ProviderAdapterSource,
  SubscriptionTargetInfo,
} from "../../src/contract.js";
import { gt } from "./i18n.js";
import type { NetworkRoutingConfig, ProxyNode } from "./network-types.js";
import { egressPreviewRuleText, proxyNodeLabel, resolveEgressPreview } from "./network-types.js";

export type GatewayListItem = Omit<ContractGatewayListItem, "entryKind"> & {
  entryKind: ContractGatewayListItem["entryKind"] | "external";
  endpoint?: string;
  apiKeySecretRef?: string;
  cachedModelsByProtocol?: Partial<Record<GatewayProtocol, GatewayCachedModels>>;
};

export function isExternalGatewayItem(gw?: Pick<GatewayListItem, "entryKind"> | null): boolean {
  return gw?.entryKind === "external";
}

/** First trimmed non-empty string, else empty string. */
function nonEmptyName(name: string | null | undefined): string {
  return typeof name === "string" ? name.trim() : "";
}

/**
 * Formats an option label without appending raw IDs unless the caller supplies an explicit
 * disambiguator (e.g. a short ID suffix for duplicate display names).
 */
export function formatOptionLabel(
  name: string | null | undefined,
  fallback: string,
  disambiguator?: string | null,
): string {
  const base = nonEmptyName(name) || fallback;
  const extra = typeof disambiguator === "string" ? disambiguator.trim() : "";
  return extra && extra !== base ? `${base} (${extra})` : base;
}

/** Single-value readable name with an explicit fallback (never a raw machine ID). */
export function resolveReadableName(name: string | null | undefined, fallback: string): string {
  return nonEmptyName(name) || fallback;
}

/** Shortens a machine gateway ID for secondary/fallback display (first 8 chars). */
export function shortGatewayId(id: string | null | undefined): string {
  const raw = typeof id === "string" ? id.trim() : "";
  if (!raw) return "";
  return raw.length <= 10 ? raw : raw.slice(0, 8);
}

/** Returns the host portion (host[:port]) of an upstream URL for readable summaries. */
export function shortUpstreamHost(url?: string): string {
  const raw = url?.trim();
  if (!raw) return "";
  try {
    return new URL(raw).host;
  } catch {
    return raw;
  }
}

/**
 * Formats a gateway label for cards/dropdowns: uses its display name, appends a short ID
 * suffix only when asked (`disambiguate`, e.g. duplicate names), and never falls back to a bare raw ID.
 */
export function formatGatewayOptionLabel(
  gw: { id: string; name?: string | null },
  disambiguate = false,
): string {
  const unnamed = gt("gate.common.unnamedGateway");
  const hasName = Boolean(resolveReadableName(gw.name, ""));
  const short = shortGatewayId(gw.id);
  if (!hasName) return short ? `${unnamed} · ${short}` : unnamed;
  return formatOptionLabel(gw.name, unnamed, disambiguate ? short : null);
}

/** Human-readable gateway/provider/group label, falling back to "未命名网关 · <short id>". */
export function gatewayDisplayName(gw: { id: string; name?: string | null }): string {
  return formatGatewayOptionLabel(gw, false);
}

/** True when another gateway in the list shares the same non-empty display name. */
export function gatewayNameIsDuplicate(
  gateways: readonly { id: string; name?: string | null }[],
  gw: { id: string; name?: string | null },
): boolean {
  const name = resolveReadableName(gw.name, "");
  if (!name) return false;
  return gateways.some((other) => other.id !== gw.id && resolveReadableName(other.name, "") === name);
}

export function gatewayEndpointUrl(
  gw?: Pick<GatewayListItem, "endpoint" | "upstreamUrl" | "document"> | null,
): string {
  if (!gw) return "";
  if (typeof gw.endpoint === "string" && gw.endpoint.trim()) return gw.endpoint.trim();
  const docEndpoint = gw.document?.endpoint;
  if (typeof docEndpoint === "string" && docEndpoint.trim()) return docEndpoint.trim();
  return gw.upstreamUrl?.trim() ?? "";
}

export function gatewaySecretRef(
  gw?: Pick<GatewayListItem, "apiKeySecretRef" | "document"> | null,
): string | undefined {
  if (!gw) return undefined;
  if (typeof gw.apiKeySecretRef === "string" && gw.apiKeySecretRef.trim()) return gw.apiKeySecretRef.trim();
  const rawApiKey = gw.document?.apiKey;
  if (rawApiKey && typeof rawApiKey === "object" && !Array.isArray(rawApiKey)) {
    const ref = (rawApiKey as Record<string, unknown>).$secret;
    if (typeof ref === "string" && ref.trim()) return ref.trim();
  }
  return undefined;
}

export type GatewayMergeCommitResult = GatewayMergeResult;

export interface GatewayMergePreviewResponse {
  candidates: GatewayMergeCandidateGroup[];
  plan?: GatewayMergePlan;
}

export { GATEWAY_PROTOCOL_ORDER, formatGatewayProtocolsShort };

export type {
  GatewayDestinationChangedField,
  GatewayDestinationSummarySide,
  GatewayKeyDestinationChangedDetails,
  GatewayMergeCandidateGroup,
  GatewayMergePlan,
  GatewayMergeResult,
  GatewayProtocolTestResult,
  GatewayProxyMode,
  GatewayProxyPolicy,
  LocalAdapterDocument,
  LocalAdapterGatewayRef,
  LocalAdapterIssue,
  LocalAdapterModelsConfig,
  LocalAdapterQuotaQueryConfig,
  LocalAdapterRecord,
  MarketProvenance,
  ProviderAdapterInfo,
  ProviderAdapterSource,
  SubscriptionTargetInfo,
};

export type GateFilter = "all" | "provider" | "group" | "attention";

export function isProviderCredentialReady(gw: GatewayListItem): boolean {
  if (gw.entryKind === "external") return false;
  if (gw.configConfirmed === false) return false;
  if (gw.authMode === "none") return true;
  if (gw.authMode === "subscription") return gw.subscriptionAuthorized;
  return gw.apiKeyConfigured;
}

export function routeSupportsModelUi(
  route: { model?: string },
  gw: GatewayListItem,
  effectiveModel?: string,
): boolean {
  const targetModel = effectiveModel?.trim();
  if (!targetModel || route.model?.trim()) return true;
  const catalog = collectProviderCatalogModels(gw);
  if (catalog.length === 0) return true;
  return catalog.some((m) => m.id === targetModel) || gw.defaultModel === targetModel;
}

export interface GatewaysListResponse {
  gateways: GatewayListItem[];
  issues: Array<{ kind: string; id: string; path: string; message: string }>;
  proxy: GatewayRuntimeStatus;
  nodeTags?: Record<string, string[]>;
}

export interface GroupRouteSummary {
  totalCount: number;
  enabledCount: number;
  readyCount: number;
  rateLimitedCount: number;
  cooldownCount: number;
  exhaustedCount: number;
  unreadyCount: number;
  virtualModelCount: number;
  exposedModelCount: number;
  exposedWithoutRouteCount: number;
}

export interface GatewayModelInUseReference {
  readonly modelId: string;
  readonly identityId: string;
  readonly name: string;
}

export function parseGatewayModelInUseReferences(error: unknown): GatewayModelInUseReference[] {
  const details = (error as { details?: Record<string, unknown> } | null)?.details;
  if (!details || typeof details !== "object" || details.code !== "GATEWAY_IN_USE") return [];
  const raw = details.references;
  if (!Array.isArray(raw)) return [];
  const out: GatewayModelInUseReference[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const modelId = typeof rec.modelId === "string" ? rec.modelId.trim() : "";
    const identityId = typeof rec.identityId === "string" ? rec.identityId.trim() : "";
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : identityId;
    if (modelId && (identityId || name)) {
      out.push({ modelId, identityId: identityId || name, name });
    }
  }
  return out;
}

export const NON_RETRYABLE_STATUS_CODES: ReadonlySet<number> = new Set([400, 401, 403, 404, 413, 422]);

export const PROTOCOL_OPTIONS: ReadonlyArray<{ value: GatewayProtocol; label: string }> = [
  { value: "openai-chat", label: "OpenAI Chat Completions (/v1/chat/completions)" },
  { value: "openai-responses", label: "OpenAI Responses (/v1/responses)" },
  { value: "anthropic-messages", label: "Anthropic Messages (/v1/messages)" },
];

export function getStrategyOptions(): ReadonlyArray<{ value: GatewayGroupStrategy; label: string }> {
  return [
    { value: "priority", label: gt("gate.strategy.priority") },
    { value: "round-robin", label: gt("gate.strategy.roundRobin") },
    { value: "smart-reset", label: gt("gate.strategy.smartReset") },
  ];
}

export function readGatewayEndpoints(
  gw?: { endpoints?: Partial<Record<GatewayProtocol, ProviderProtocolEndpoint>>; document?: Record<string, unknown> },
): Partial<Record<GatewayProtocol, ProviderProtocolEndpoint>> | undefined {
  if (!gw) return undefined;
  if (gw.endpoints && typeof gw.endpoints === "object") return gw.endpoints;
  const raw = gw.document?.endpoints;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Partial<Record<GatewayProtocol, ProviderProtocolEndpoint>>;
  }
  return undefined;
}

export function getProviderEnabledProtocols(
  gw?: {
    entryKind?: string;
    protocol?: GatewayProtocol;
    endpoints?: Partial<Record<GatewayProtocol, ProviderProtocolEndpoint>>;
    document?: Record<string, unknown>;
  },
): GatewayProtocol[] {
  if (!gw) return [];
  if (gw.entryKind === "external") return gw.protocol ? [gw.protocol] : [];
  if (gw.entryKind === "group") return [];
  const endpoints = readGatewayEndpoints(gw);
  return getGatewayNativeProtocolsUi({
    entryKind: "provider",
    protocol: gw.protocol,
    ...(endpoints ? { endpoints } : {}),
  });
}

export function collectGroupNativeProtocols(
  gw: GatewayListItem,
  allGateways: readonly GatewayListItem[],
): GatewayProtocol[] {
  if (gw.entryKind !== "group") return getProviderEnabledProtocols(gw);
  const byId = new Map(allGateways.map((item) => [item.id, item]));
  const routes = collectAllGroupRoutes(gw);
  const out: GatewayProtocol[] = [];
  for (const route of routes) {
    if (route.enabled === false) continue;
    const target = byId.get(route.gatewayId);
    if (!target || target.entryKind === "group" || target.entryKind === "external") continue;
    for (const p of getProviderEnabledProtocols(target)) {
      if (!out.includes(p)) out.push(p);
    }
  }
  return out;
}

export type EffectiveGroupModelSummary = ProviderCatalogModelSummary;

export interface ProviderCatalogSource {
  entryKind?: string;
  protocol?: GatewayProtocol;
  defaultModel?: string;
  models?: ReadonlyArray<{ id: string; requestModel?: string; contextLength?: number; maxOutputTokens?: number }>;
  endpoints?: Partial<Record<GatewayProtocol, ProviderProtocolEndpoint>>;
  document?: Record<string, unknown>;
}

export function collectProviderCatalogModels(gw: ProviderCatalogSource): ProviderCatalogModelSummary[] {
  const endpoints = readGatewayEndpoints(gw);
  return collectProviderCatalogModelsUi({
    entryKind: gw.entryKind,
    protocol: gw.protocol,
    defaultModel: gw.defaultModel,
    models: gw.models,
    ...(endpoints ? { endpoints } : {}),
  });
}

export function resolveProviderRouteProtocol(
  gw: Pick<GatewayListItem, "entryKind" | "protocol" | "defaultModel" | "models" | "endpoints" | "document">,
  preferredProtocol?: GatewayProtocol,
  model?: string,
): GatewayProtocol {
  const enabled = getProviderEnabledProtocols(gw);
  if (enabled.length === 0) return gw.protocol ?? "openai-chat";
  const trimmedModel = model?.trim();
  if (trimmedModel) {
    const endpoints = readGatewayEndpoints(gw);
    const declaresModel = (proto: GatewayProtocol): boolean => {
      const ep = endpoints?.[proto];
      const defModel = ep ? ep.defaultModel : proto === gw.protocol ? gw.defaultModel : undefined;
      const models = ep ? ep.models : proto === gw.protocol ? gw.models : undefined;
      if (defModel === trimmedModel) return true;
      return Boolean(models?.some((m) => m.id === trimmedModel || m.requestModel === trimmedModel));
    };
    const nativeMatches = enabled.filter(declaresModel);
    if (nativeMatches.length > 0) {
      return preferredProtocol && nativeMatches.includes(preferredProtocol) ? preferredProtocol : nativeMatches[0];
    }
  }
  return preferredProtocol && enabled.includes(preferredProtocol) ? preferredProtocol : enabled[0];
}

export function hasMixedRouteProtocolsForModel(
  routes: ReadonlyArray<{ gatewayId: string; model?: string; enabled?: boolean }>,
  byId: ReadonlyMap<string, GatewayListItem>,
  fallbackModelHint?: string,
): boolean {
  const activeRoutes: Array<{ target: GatewayListItem; modelHint?: string }> = [];
  for (const r of routes) {
    if (r.enabled === false || !r.gatewayId) continue;
    const target = byId.get(r.gatewayId);
    if (!target || target.entryKind === "group" || target.entryKind === "external") continue;
    activeRoutes.push({
      target,
      modelHint: r.model?.trim() || fallbackModelHint?.trim() || undefined,
    });
  }
  if (activeRoutes.length < 2) return false;
  return GATEWAY_PROTOCOL_ORDER.some((ingress) => {
    const resolved = new Set(
      activeRoutes.map(({ target, modelHint }) =>
        resolveProviderRouteProtocol(target, ingress, modelHint),
      ),
    );
    return resolved.size > 1;
  });
}

export function resolveGroupModelNativeProtocols(
  gw: GatewayListItem,
  allGateways: readonly GatewayListItem[],
  modelId?: string,
): GatewayProtocol[] {
  const trimmedModel = modelId?.trim() || undefined;
  if (gw.entryKind !== "group") {
    if (gw.entryKind === "external") return [];
    return GATEWAY_PROTOCOL_ORDER.filter(
      (ingress) => resolveProviderRouteProtocol(gw, ingress, trimmedModel) === ingress,
    );
  }
  const byId = new Map(allGateways.map((item) => [item.id, item]));
  const vms = readGatewayVirtualModels(gw);
  let activeRoutes: Array<{ target: GatewayListItem; modelHint?: string }> = [];
  if (vms.length > 0) {
    const chosenVm =
      (trimmedModel ? vms.find((vm) => vm.id === trimmedModel && vm.exposed !== false) : undefined) ??
      vms.find((vm) => vm.exposed !== false);
    if (!chosenVm) return [];
    for (const r of chosenVm.routes ?? []) {
      if (r.enabled === false || !r.gatewayId) continue;
      const target = byId.get(r.gatewayId);
      if (!target || target.entryKind === "group" || target.entryKind === "external") continue;
      activeRoutes.push({ target, modelHint: r.model?.trim() || chosenVm.id });
    }
  } else {
    for (const r of gw.routes ?? []) {
      if (r.enabled === false || !r.gatewayId) continue;
      const target = byId.get(r.gatewayId);
      if (!target || target.entryKind === "group" || target.entryKind === "external") continue;
      activeRoutes.push({ target, modelHint: r.model?.trim() || trimmedModel });
    }
  }
  const primary = activeRoutes[0];
  if (!primary) return [];
  return GATEWAY_PROTOCOL_ORDER.filter(
    (ingress) => resolveProviderRouteProtocol(primary.target, ingress, primary.modelHint) === ingress,
  );
}

export function isOpenRouterOfficialUrl(
  adapter: string,
  authMode: string,
  upstreamUrl: string,
  extraUrls?: readonly string[],
): boolean {
  if (adapter.trim() !== "openrouter" || authMode !== "api-key") return false;
  const urls = [upstreamUrl, ...(extraUrls ?? [])];
  return urls.some((rawUrl) => {
    const raw = rawUrl.trim();
    if (!raw) return false;
    try {
      return new URL(raw).origin === "https://openrouter.ai";
    } catch {
      return false;
    }
  });
}

export const PROTOCOL_SHORT: Record<GatewayProtocol, string> = {
  "openai-chat": "Chat",
  "openai-responses": "Responses",
  "anthropic-messages": "Anthropic",
};

export function errorDetailsCode(error: unknown): string | undefined {
  const err = error as { details?: { code?: string } };
  return err?.details?.code;
}

export function parseKeyDestinationChangedDetails(error: unknown): GatewayKeyDestinationChangedDetails | null {
  const raw = (error as { details?: unknown } | null)?.details;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const details = raw as Partial<GatewayKeyDestinationChangedDetails>;
  if (details.code !== "GATEWAY_KEY_DESTINATION_CHANGED") return null;
  if (!details.next || typeof details.next !== "object" || Array.isArray(details.next)) return null;
  return {
    code: "GATEWAY_KEY_DESTINATION_CHANGED",
    changedFields: Array.isArray(details.changedFields) ? details.changedFields : [],
    previous: details.previous && typeof details.previous === "object" && !Array.isArray(details.previous) ? details.previous : null,
    next: details.next,
    ...(details.willClearManagementKey === true ? { willClearManagementKey: true as const } : {}),
  };
}

export function gateErrorOverrides(): VortexErrorOverrides {
  return {
    GATEWAY_PROTOCOL_IN_USE: (err) => {
      const raw = err.details?.referencedBy;
      const groups = Array.isArray(raw)
        ? raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0).join(", ")
        : "";
      return groups ? gt("gate.err.protocolInUse", { groups }) : gt("gate.err.protocolInUseGeneric");
    },
    GATEWAY_IN_USE: (err) => {
      const modelRefs = parseGatewayModelInUseReferences(err);
      if (modelRefs.length > 0) {
        const zh = i18n.get().toLowerCase().startsWith("zh");
        const sep = zh ? "、" : ", ";
        const models = [...new Set(modelRefs.map((r) => r.modelId))];
        const identities = [...new Set(modelRefs.map((r) => r.name))];
        return gt(
          models.length === 1 && identities.length === 1 ? "gate.err.groupModelInUseOne" : "gate.err.groupModelInUseMany",
          { models: models.join(sep), identities: identities.join(sep) },
        );
      }
      const raw = err.details?.referencedBy;
      const groups = Array.isArray(raw)
        ? raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0).join(", ")
        : "";
      return groups ? gt("gate.err.protocolInUse", { groups }) : gt("gate.err.protocolInUseGeneric");
    },
    GATEWAY_KEY_DESTINATION_CHANGED: () => gt("gate.err.keyDestinationChanged"),
    GATEWAY_KEY_MISSING: () => gt("gate.err.keyMissing"),
    GATEWAY_GROUP_NO_READY_ROUTE: (err) => {
      const modelId = typeof err.details?.modelId === "string" ? err.details.modelId.trim() : "";
      if (modelId) return gt("gate.group.val.exposedVmNoEnabledRoute", { name: modelId });
      return gt("gate.group.val.noEnabledLegacyRoutes");
    },
    GATEWAY_GROUP_INVALID: (err) => {
      const reasons = Array.isArray(err.details?.reasons)
        ? err.details.reasons.filter((r): r is string => typeof r === "string")
        : [];
      const externalIds = [
        ...new Set(
          reasons
            .filter((r) => r.startsWith("ROUTE_EXTERNAL_UNSUPPORTED:"))
            .map((r) => r.slice("ROUTE_EXTERNAL_UNSUPPORTED:".length).trim())
            .filter(Boolean),
        ),
      ];
      if (externalIds.length > 0) {
        return gt("gate.err.groupExternalUnsupported", { ids: externalIds.join(", ") });
      }
      const modelId = typeof err.details?.modelId === "string" ? err.details.modelId.trim() : "";
      if (modelId) {
        return gt("gate.group.val.exposedVmNoEnabledRoute", { name: modelId });
      }
      if (reasons.includes("NO_ENABLED_ROUTES")) {
        return gt("gate.group.val.noEnabledLegacyRoutes");
      }
      const rawMessage = typeof err.message === "string" ? err.message.trim() : "";
      return rawMessage || gt("gate.err.groupInvalidGeneric");
    },
  };
}

export function findExternalRouteGateways(
  draft: { routes?: ReadonlyArray<{ gatewayId: string }>; virtualModels?: ReadonlyArray<{ routes?: ReadonlyArray<{ gatewayId: string }> }> },
  allGateways: readonly GatewayListItem[],
): Array<{ id: string; name: string }> {
  const byId = new Map(allGateways.map((g) => [g.id, g]));
  const found = new Map<string, { id: string; name: string }>();
  const visit = (routes?: ReadonlyArray<{ gatewayId: string }>) => {
    for (const r of routes ?? []) {
      const target = byId.get(r.gatewayId);
      if (target?.entryKind === "external" && !found.has(target.id)) {
        found.set(target.id, { id: target.id, name: target.name || target.id });
      }
    }
  };
  visit(draft.routes);
  for (const vm of draft.virtualModels ?? []) visit(vm.routes);
  return [...found.values()];
}

export function errorText(error: unknown): string {
  return formatVortexError(error, gateErrorOverrides());
}

export function readGatewayVirtualModels(gw?: Pick<GatewayListItem, "virtualModels" | "document">): GatewayVirtualModel[] {
  if (!gw) return [];
  if (Array.isArray(gw.virtualModels)) return gw.virtualModels;
  const raw = gw.document?.virtualModels;
  return Array.isArray(raw) ? (raw as GatewayVirtualModel[]) : [];
}

export function readGatewayCategories(gw?: Pick<GatewayListItem, "document"> & { categories?: string[] }): string[] {
  if (!gw) return [];
  const src = Array.isArray(gw.categories)
    ? gw.categories
    : Array.isArray(gw.document?.categories)
      ? (gw.document.categories as unknown[])
      : [];
  return [...new Set(src.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim()))];
}

export function readGatewayMarketCategories(
  gw?: Pick<GatewayListItem, "fromMarket" | "marketCategories" | "document"> & { categories?: string[] },
): string[] {
  return [...new Set(extractMarketCategories(gw))];
}

export function marketSourceLabel(provenance?: MarketProvenance): string {
  return formatMarketSourceLabel(provenance);
}

export function readGatewayUserTags(gw?: Pick<GatewayListItem, "userTags" | "tags">): string[] {
  if (!gw) return [];
  const src = Array.isArray(gw.userTags) ? gw.userTags : gw.tags ?? [];
  return [...new Set(src.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim()))];
}

export function globalProxySummaryText(routing?: NetworkRoutingConfig): string {
  if (routing) {
    const defLabel = proxyNodeLabel(routing.defaultNodeId || "system", routing.nodes);
    const ruleCount = routing.rules.filter((r) => r.enabled !== false).length;
    return ruleCount > 0
      ? gt("gate.net.rulesSummary", { count: ruleCount, fallback: defLabel })
      : gt("gate.net.fallbackOnly", { fallback: defLabel });
  }
  return gt("gate.net.defaultDirect");
}

export function providerEgressLabel(
  gw: Pick<GatewayListItem, "proxy" | "upstreamUrl">,
  routing?: NetworkRoutingConfig,
): string {
  const mode = gw.proxy?.mode ?? "default";
  if (mode === "direct") return gt("gate.net.direct");
  if (mode === "node" && gw.proxy?.nodeId) {
    return proxyNodeLabel(gw.proxy.nodeId, routing?.nodes ?? []);
  }
  if (mode === "custom" && gw.proxy?.url) return gt("gate.net.customPrefix", { url: gw.proxy.url });
  if (routing) {
    const matched = resolveEgressPreview(gw.upstreamUrl, routing);
    if (matched.status === "unknown") return gt("gate.net.autoMatch");
    const nodeText = proxyNodeLabel(matched.nodeId, routing.nodes);
    const ruleText = egressPreviewRuleText(matched);
    return ruleText
      ? gt("gate.net.byRuleLabel", { rule: ruleText, node: nodeText })
      : gt("gate.net.byRuleNode", { node: nodeText });
  }
  return gt("gate.net.autoMatch");
}

function collectAllGroupRoutes(gw: GatewayListItem): GatewayGroupRoute[] {
  const vms = readGatewayVirtualModels(gw);
  if (vms.length > 0) {
    return vms.flatMap((vm) => vm.routes ?? []);
  }
  return gw.routes ?? [];
}

export function summarizeGroupRoutes(
  gw: GatewayListItem,
  allGateways: readonly GatewayListItem[],
): GroupRouteSummary {
  const vms = readGatewayVirtualModels(gw);
  const routes = collectAllGroupRoutes(gw);
  const byId = new Map(allGateways.map((item) => [item.id, item]));
  let enabledCount = 0;
  let readyCount = 0;
  let rateLimitedCount = 0;
  let cooldownCount = 0;
  let exhaustedCount = 0;
  let unreadyCount = 0;

  for (const route of routes) {
    if (route.enabled === false) continue;
    enabledCount++;
    const target = byId.get(route.gatewayId);
    if (!target || target.entryKind === "group" || target.entryKind === "external" || !isProviderCredentialReady(target)) {
      unreadyCount++;
      continue;
    }
    if (isProviderHardExhausted(target)) exhaustedCount++;
    else if (isProviderRateLimited(target)) rateLimitedCount++;
    else if (isOutageCooldownHealth(target.health)) cooldownCount++;
    else readyCount++;
  }

  const exposedWithoutRouteCount = vms.filter(
    (vm) => vm.exposed !== false && !(vm.routes ?? []).some((r) => r.enabled !== false && Boolean(r.gatewayId)),
  ).length;

  return {
    totalCount: routes.length,
    enabledCount,
    readyCount,
    rateLimitedCount,
    cooldownCount,
    exhaustedCount,
    unreadyCount,
    virtualModelCount: vms.length,
    exposedModelCount: vms.filter((vm) => vm.exposed !== false).length,
    exposedWithoutRouteCount,
  };
}

export function gatewayNeedsAttention(
  gw: GatewayListItem,
  allGateways: readonly GatewayListItem[],
): boolean {
  if (gw.entryKind === "external") return false;
  if (gw.entryKind === "group") {
    const s = summarizeGroupRoutes(gw, allGateways);
    return s.enabledCount === 0 || s.readyCount < s.enabledCount || s.exposedWithoutRouteCount > 0;
  }
  if (!isProviderCredentialReady(gw)) return true;
  if (isProviderHardExhausted(gw) || isProviderRateLimited(gw) || isOutageCooldownHealth(gw.health)) return true;
  if (gw.health && gw.health.status !== "healthy") return true;
  return false;
}

export function gatewayTone(
  gw: GatewayListItem,
  allGateways: readonly GatewayListItem[],
): StatusTone {
  if (gw.entryKind === "external") return "info";
  if (gw.entryKind === "group") {
    const s = summarizeGroupRoutes(gw, allGateways);
    if (s.exposedWithoutRouteCount > 0) {
      return s.readyCount > 0 ? "waiting" : "error";
    }
    return resolveGroupDisplayTone({
      enabledCount: s.enabledCount,
      readyCount: s.readyCount,
      rateLimitedCount: s.rateLimitedCount,
      outageCooldownCount: s.cooldownCount,
      exhaustedCount: s.exhaustedCount,
      unreadyCount: s.unreadyCount,
    });
  }
  if (isProviderHardExhausted(gw) || gw.quota?.errorKind === "auth") return "error";
  if (!isProviderCredentialReady(gw) || isProviderRateLimited(gw) || isOutageCooldownHealth(gw.health)) return "waiting";
  return "ok";
}

export function expireElapsedCooldowns(
  gateways: GatewayListItem[],
  now = Date.now(),
): { gateways: GatewayListItem[]; changed: boolean; expiredIds: string[] } {
  let changed = false;
  const expiredIds: string[] = [];
  const next = gateways.map((gw) => {
    const healthElapsed =
      gw.health?.status === "cooldown" && gw.health.cooldownUntil !== undefined && gw.health.cooldownUntil <= now;
    const periodicElapsed = isExpiredPeriodicExhaustion(gw.quota, gw.health, now);
    const nextHealth = healthElapsed
      ? (() => {
          const { cooldownUntil: _expired, ...rest } = gw.health!;
          return { ...rest, status: "healthy" as const };
        })()
      : periodicElapsed && gw.health?.status === "exhausted" && gw.health.lastHttpStatus !== 402
        ? { status: "healthy" as const, consecutiveFailures: 0 }
        : gw.health;
    const quotaElapsed = Boolean(gw.quota && isExpiredRateLimitSnapshot(gw.quota, nextHealth, now));
    if (healthElapsed || quotaElapsed || periodicElapsed) {
      changed = true;
      expiredIds.push(gw.id);
      const afterRateLimit = clearExpiredRateLimitQuota(gw.quota, now);
      const nextQuota = periodicElapsed ? clearExpiredPeriodicQuota(afterRateLimit, now) : afterRateLimit;
      return {
        ...gw,
        ...(nextHealth ? { health: nextHealth } : {}),
        ...(nextQuota !== gw.quota ? { quota: nextQuota } : {}),
      };
    }
    return gw;
  });
  return { gateways: changed ? next : gateways, changed, expiredIds };
}

export function describeProxyNodeBrief(node: ProxyNode): string {
  return `${node.name} · ${node.protocol}://${node.host}:${node.port}`;
}
