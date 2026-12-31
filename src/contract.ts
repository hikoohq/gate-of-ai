import {
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  type GatewayProviderHealth,
  type GatewayQuotaSnapshot as CoreGatewayQuotaSnapshot,
  type GatewayQuotaState as CoreGatewayQuotaState,
  type GatewayRemoteModel,
  type PluginManifest,
  type ProviderAdapterInfo as CoreProviderAdapterInfo,
  type ProviderQuotaMode,
  type ProviderRegionalEndpoint,
  type QuotaUnit,
  type CustomModelPriceRule,
  type ReferenceModelPricePreset,
  type UsageModelPrice,
  type UnifiedUsageBudgetConfig,
  type UnifiedUsageBudgetStatus,
  type UnifiedUsageErrorBreakdown,
  type UnifiedUsageErrorKind,
  type UnifiedUsageFacets,
  type UnifiedUsageFilters,
  type UnifiedUsageGroupBy,
  type UnifiedUsageHeatmapCell,
  type UnifiedUsageLedgerEntry,
  type UnifiedUsageLedgerResult,
  type UnifiedUsageLedgerSortBy,
  type UnifiedUsagePriceSource,
  type UnifiedUsageRange,
  type UnifiedUsageRow,
  type UnifiedUsageSeriesPoint,
  type UnifiedUsageSourceFilter,
  type UnifiedUsageSummary,
  type UnifiedUsageTotals,
} from "@hikoo-core/ai-law-contracts";
import type {
  GatewayAuthMode,
  GatewayEntryKind,
  GatewayFailoverPolicy,
  GatewayGroupRoute,
  GatewayGroupStrategy,
  GatewayModelMapping,
  GatewayProtocol,
  GatewayProxyPolicy,
  GatewayVirtualModel,
  ProviderGateway,
} from "@hikoo-core/ai-scroll-spec";

export type {
  GatewayProviderHealth,
  GatewayRemoteModel,
};
export type GatewayQuotaState = CoreGatewayQuotaState | "rate_limited";
export type GatewayQuotaSnapshot = Omit<CoreGatewayQuotaSnapshot, "state"> & { state: GatewayQuotaState };
export { normalizeThresholdPolicy } from "./lease-policy.js";
export type { GatewayThresholdPolicy } from "./lease-policy.js";

export interface GatewayPoolEntryInput {
  entryId: string;
  gatewayId: string;
  lockedModelId: string;
  sessionAffinityKey?: string;
  policy?: unknown;
}

export type GatewayPoolUnavailableReason = "all_below_hard" | "exhausted" | "cooldown" | "auth_unavailable" | "route_unavailable";

export interface GatewayPoolEntryEvaluation {
  entryId: string;
  available: boolean;
  band: "above-soft" | "below-soft" | "below-hard" | "unavailable";
  quotaClass: "periodic-window" | "free-exhausted-paid-credits" | "unmetered-api-key" | "unknown-observation";
  activeRoute?: { providerId: string; providerName: string; snapshot: GatewayQuotaSnapshot };
  hasAlternativeInGroup: boolean;
  unblockAt?: string;
  unavailableReason?: GatewayPoolUnavailableReason;
}
export {
  ENCRYPTED_PROXY_PROTOCOLS,
  GATEWAY_AUTH_CHANGED_EVENT,
  PROXY_NODE_DIRECT,
  PROXY_NODE_PROTOCOLS,
  PROXY_NODE_SYSTEM,
  STANDARD_PROXY_PROTOCOLS,
  isEncryptedProxyProtocol,
} from "@hikoo-core/ai-law-contracts";
export type {
  EgressPreset, EncryptedProxyProtocol, NetworkEgressEndpoint, NetworkRoutingConfig,
  ProviderQuotaMode, ProviderRegionalEndpoint, ProxyImportCommitParams, ProxyImportCommitResult, ProxyImportPreviewItem,
  ProxyImportPreviewResult, ProxyImportSkipped, ProxyKernelInstallParams, ProxyKernelSource,
  ProxyKernelState, ProxyKernelStatus, ProxyNode, ProxyNodeProbeResult, ProxyNodeProtocol,
  ProxyNodeSecret, ProxyNodeXrayOptions, StandardProxyProtocol, VendorRouteRule,
  XraySecurityMode, XrayTransportNetwork,
} from "@hikoo-core/ai-law-contracts";
export type ProxyImportCommitItem = import("@hikoo-core/ai-law-contracts").ProxyImportCommitParams["items"][number];
export type { GatewayProxyPolicy, GatewayVirtualModel } from "@hikoo-core/ai-scroll-spec";
export type { GatewayAuthState, GatewayAuthStatus, GatewayAuthStartResult } from "@hikoo-core/ai-law-contracts";
export type {
  QuotaAlertLevel, QuotaScopeKind, QuotaSource, QuotaState, QuotaUnit, QuotaWindow, UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
export type { ExportKeyProbeResult, GatewayExportKey } from "./export-keys.js";

export type ProviderAdapterSource = "builtin" | "local" | "plugin";
export interface ProviderAdapterInfo extends CoreProviderAdapterInfo {
  source?: ProviderAdapterSource;
  description?: string;
}

export interface LocalAdapterModelsConfig {
  enabled: boolean;
  path?: string;
  style?: "openai" | "anthropic";
}

export interface LocalAdapterQuotaQueryConfig {
  endpoint: string;
  method: "GET" | "POST";
  remainingPath: string;
  limitPath?: string;
  unit: QuotaUnit;
}

export interface LocalAdapterDocument {
  specVersion: "1";
  id: string;
  name: string;
  description?: string;
  supportedProtocols: GatewayProtocol[];
  defaultUpstreamUrl?: string;
  protocolUpstreamUrls?: Partial<Record<GatewayProtocol, string>>;
  regionalEndpoints?: ProviderRegionalEndpoint[];
  defaultAuthMode?: "api-key" | "none";
  defaultAuthHeader?: string;
  defaultAuthPrefix?: string;
  sharedAuthHeader?: boolean;
  defaultHeaders?: Record<string, string>;
  models?: LocalAdapterModelsConfig;
  quotaMode?: ProviderQuotaMode;
  consoleUrl?: string;
  quotaQuery?: LocalAdapterQuotaQueryConfig;
  egressDomains?: string[];
}

export interface LocalAdapterGatewayRef {
  id: string;
  name: string;
}

export interface LocalAdapterIssue {
  id: string;
  file: string;
  path: string;
  code: "INVALID_JSON" | "INVALID_SCHEMA" | "ID_MISMATCH" | "BUILTIN_CONFLICT" | "UNSAFE_FILE" | "READ_FAILED";
  message: string;
}

export interface LocalAdapterRecord {
  document: LocalAdapterDocument;
  info: ProviderAdapterInfo;
  referencedBy: LocalAdapterGatewayRef[];
}

export type GatewayDestinationChangedField =
  | "adapter" | "protocol" | "upstreamUrl" | "endpoints"
  | "authHeader" | "authPrefix" | "headers" | "proxy";

export interface GatewayDestinationSummarySide {
  adapter?: string;
  protocol?: GatewayProtocol;
  upstreamUrl?: string;
  endpoints?: Partial<Record<GatewayProtocol, string>>;
  authHeader?: string;
}

export interface GatewayKeyDestinationChangedDetails {
  code: "GATEWAY_KEY_DESTINATION_CHANGED";
  changedFields: GatewayDestinationChangedField[];
  previous: GatewayDestinationSummarySide | null;
  next: GatewayDestinationSummarySide;
  willClearManagementKey?: true;
}

export const PLUGIN_ID = "hikoo.gate-of-ai";
export const OPENCODE_GO_ADAPTER = "opencode-go";
export const OPENCODE_SESSION_HEADER = "x-opencode-session";

export function isOpenCodeGoUpstream(value?: string): boolean {
  if (!value || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.origin === "https://opencode.ai" && /^\/inference\/go(?:\/|$)/.test(url.pathname);
}

export function openCodeGoBaseUrl(value: string): string {
  const url = new URL(value);
  return url.origin + url.pathname
    .replace(/\/+$/, "")
    .replace(/\/(?:openai|anthropic)(?:\/v1)?$|\/google(?:\/v1beta|\/v1)?$|\/v1(?:beta)?$/, "");
}

export type QuotaAdapterGateway = Partial<Pick<ProviderGateway, "adapter" | "protocol" | "upstreamUrl" | "authMode" | "endpoints">>;

export function isLegacyOpenCodeGo(gateway: QuotaAdapterGateway): boolean {
  return (gateway.adapter === undefined || gateway.adapter === "anthropic" || gateway.adapter === "generic-openai")
    && (gateway.authMode ?? "api-key") === "api-key" && (isOpenCodeGoUpstream(gateway.upstreamUrl) ||
      Object.values(gateway.endpoints ?? {}).some(endpoint => endpoint?.enabled !== false && isOpenCodeGoUpstream(endpoint?.upstreamUrl)));
}

export function usesOpenCodeGoQuota(gateway: QuotaAdapterGateway): boolean {
  return gateway.adapter === OPENCODE_GO_ADAPTER || isLegacyOpenCodeGo(gateway);
}

export const PLUGIN_NAME = "网关 · Gateway";

export const PLUGIN_MANIFEST: PluginManifest = {
  manifestVersion: PLUGIN_MANIFEST_VERSION,
  protocolMajor: PLUGIN_PROTOCOL_MAJOR,
  id: PLUGIN_ID,
  name: PLUGIN_NAME,
  version: "0.1.12",
  kind: "composite",
  platforms: ["any"],
  activation: "eager",
  privileges: ["gateway", "harness", "avatar"],
  capabilities: [{ name: "gateway", version: 1 }],
  entry: { module: "./dist/index.js" },
  ui: { entry: "ui/index.html", title: PLUGIN_NAME, modes: ["embedded", "standalone"] },
};

export interface GatewayDiagnosticEntry {
  ts: string;
  gatewayId: string;
  groupId?: string;
  targetGatewayId?: string;
  protocol: GatewayProtocol;
  upstreamProtocol?: GatewayProtocol;
  bridged?: boolean;
  outputLimitWarning?: boolean;
  omittedField?: "reasoning_effort" | "reasoning.effort";
  logicalModel?: string;
  upstreamModel?: string;
  upstreamOrigin: string;
  httpStatus?: number;
  latencyMs: number;
  attemptCount?: number;
  failoverUsed?: boolean;
  proxyMode?: "direct" | "default" | "node" | "custom";
  errorCode?: string;
}

export type GatewaySecretRevealResult =
  | { id: string; kind: "apiKey"; configured: boolean; value: string | null }
  | { id: string; kind: "managementKey"; configured: boolean; value: string | null }
  | { id: string; kind: "proxy"; configured: boolean; username: string | null; password: string | null };

export type GatewayUsageSource = UnifiedUsageSourceFilter;
export type GatewayUsageRange = UnifiedUsageRange;
export type GatewayUsageGroupBy = UnifiedUsageGroupBy;
export type GatewayPriceSource = UnifiedUsagePriceSource;
export type GatewayUsageReportFormat = "markdown" | "csv" | "json";
export type GatewayUsageErrorKind = UnifiedUsageErrorKind;
export type GatewayLedgerSortBy = UnifiedUsageLedgerSortBy;
export type GatewayUsageFilters = UnifiedUsageFilters;
export type GatewayUsageFacets = UnifiedUsageFacets;
export type GatewayUsageErrorBreakdown = UnifiedUsageErrorBreakdown;

export type GatewayModelPrice = UsageModelPrice;
export type GatewayDefaultPricePreset = ReferenceModelPricePreset;
export type GatewayCustomPriceRule = CustomModelPriceRule;

export interface GatewayPricingConfig {
  specVersion: "1";
  rules: GatewayCustomPriceRule[];
  updatedAt?: string;
}

export interface GatewayPricingResponse {
  defaults: GatewayDefaultPricePreset[];
  rules: GatewayCustomPriceRule[];
  updatedAt?: string;
}

export type GatewayUsageTotals = UnifiedUsageTotals;
export type GatewayUsageRow = UnifiedUsageRow;
export type GatewayUsageSeriesPoint = UnifiedUsageSeriesPoint;
export type GatewayUsageHeatmapCell = UnifiedUsageHeatmapCell;
export type GatewayUsageBudgetConfig = UnifiedUsageBudgetConfig;
export type GatewayUsageBudgetStatus = UnifiedUsageBudgetStatus & { dailyBurnUsdKnown?: boolean };

export interface GatewayUsageSummary extends UnifiedUsageSummary {
  budgetStatus: GatewayUsageBudgetStatus;
}

export type GatewayScopedUsageSummary = Omit<GatewayUsageSummary, "budgetStatus" | "facets" | "nativeMeta">;

export type GatewayUsageLedgerEntry = UnifiedUsageLedgerEntry & { source: "gateway" };

export interface GatewayUsageLedgerResult extends UnifiedUsageLedgerResult {
  entries: GatewayUsageLedgerEntry[];
}

export interface GatewayUsageReportResult {
  format: GatewayUsageReportFormat;
  range: GatewayUsageRange;
  groupBy: GatewayUsageGroupBy;
  gatewayId?: string;
  fromDate: string;
  toDate: string;
  filename: string;
  content: string;
  generatedAt: string;
  savedPath?: string;
}

export interface GatewayRuntimeStatus {
  running: boolean;
  host: "127.0.0.1";
  port: number;
  configuredPort?: number;
  actualPort?: number;
  portFallback?: boolean;
  portWarning?: { code: "PORT_IN_USE"; message: string };
  activeLeases: number;
  inFlight: number;
  diagnostics: GatewayDiagnosticEntry[];
}

export interface GatewayCachedModelsMeta {
  count: number;
  fetchedAt: string;
  adapterId: string;
}

export interface GatewayCachedModels extends GatewayCachedModelsMeta {
  models: GatewayRemoteModel[];
}

export interface SubscriptionTargetInfo {
  targetId: string;
  displayName: string;
  baseUrl: string;
  protocols: GatewayProtocol[];
  supportsQuota: boolean;
}

export interface SaveGatewayInput {
  id: string;
  document: unknown;
  create?: boolean;
  apiKey?: string;
  clearApiKey?: boolean;
  confirmReuseApiKey?: boolean;
  managementKey?: string;
  clearManagementKey?: boolean;
  userTags?: string[];
  proxyUsername?: string;
  proxyPassword?: string;
  clearProxyAuth?: boolean;
}

export interface GatewayListItem {
  id: string;
  name: string;
  description?: string;
  tags: string[];
  marketCategories?: string[];
  userTags: string[];
  fromMarket?: boolean;
  entryKind: GatewayEntryKind;
  protocol?: GatewayProtocol;
  upstreamUrl?: string;
  endpoint?: string;
  apiKeySecretRef?: string;
  authMode: GatewayAuthMode;
  authHeader?: string;
  authPrefix?: string;
  headers?: Record<string, string>;
  defaultModel?: string;
  models?: GatewayModelMapping[];
  endpoints?: ProviderGateway["endpoints"];
  adapter?: string;
  proxy?: GatewayProxyPolicy;
  routes?: GatewayGroupRoute[];
  virtualModels?: GatewayVirtualModel[];
  strategy?: GatewayGroupStrategy;
  failover?: GatewayFailoverPolicy;
  timeoutMs?: number;
  document: Record<string, unknown>;
  docDigest: string;
  diskDigest: string;
  confirmedDigest: string | null;
  configConfirmed: boolean;
  apiKeyConfigured: boolean;
  managementKeyConfigured?: boolean;
  subscriptionTarget?: string;
  subscriptionAuthorized: boolean;
  proxyAuthConfigured: boolean;
  health: GatewayProviderHealth;
  quota?: GatewayQuotaSnapshot;
  cachedModelsMeta?: GatewayCachedModelsMeta;
  cachedModels?: GatewayCachedModels;
  cachedModelsByProtocol?: Partial<Record<GatewayProtocol, GatewayCachedModels>>;
}

export interface GatewayQuotaQueryInput {
  ids?: string[];
  refresh?: boolean;
  auto?: boolean;
}

export interface GatewayQuotaQueryResult {
  snapshots: GatewayQuotaSnapshot[];
}

export interface GatewayMergeCandidateGroup {
  targetId: string;
  sourceIds: string[];
  name: string;
  protocols: GatewayProtocol[];
}

export interface GatewayMergePlan {
  canMerge: boolean;
  expectedFingerprint: string;
  target: { id: string; name: string; protocols: GatewayProtocol[]; proxy?: GatewayProxyPolicy; credentialSourceId?: string };
  affectedGroups: Array<{ id: string; name: string }>;
  affectedIdentities: Array<{ id: string; name: string }>;
  affectedExportKeys: Array<{ keyId: string; name: string; sourceGatewayId: string }>;
  conflicts: Array<{ code: string; message: string }>;
}

export interface GatewayMergeResult {
  gateway: GatewayListItem;
  mergedSourceIds: string[];
  updatedGroupIds: string[];
  updatedIdentityIds: string[];
  migratedExportKeyIds: string[];
}

interface GatewayProbeVerification {
  endpointReachable?: boolean;
  authVerified?: boolean;
  /** Set only when the upstream explicitly rejects a credential sent by the probe. */
  authRejected?: boolean;
  verificationMode?: "inference" | "auth-check" | "models-auth" | "models-public" | "auth-not-required";
}

export interface GatewayRouteTestResult extends GatewayProbeVerification {
  gatewayId: string;
  routeIndex?: number;
  virtualModelIndex?: number;
  field?: "gatewayId";
  model?: string;
  enabled: boolean;
  upstreamProtocol?: GatewayProtocol;
  protocolBridged?: boolean;
  outputLimitWarning?: boolean;
  ok: boolean;
  latencyMs: number;
  testedUrl?: string;
  modelUsed?: string;
  httpStatus?: number;
  errorCode?: string;
  error?: string;
}

export interface GatewayTestResult extends GatewayProbeVerification {
  ok: boolean;
  latencyMs: number;
  httpStatus?: number;
  testedUrl: string;
  modelUsed?: string;
  errorCode?: string;
  error?: string;
  groupResults?: GatewayRouteTestResult[];
  protocolResults?: GatewayProtocolTestResult[];
}

export type GatewayProtocolTestResult = Omit<GatewayTestResult, "groupResults" | "protocolResults"> & { protocol: GatewayProtocol };

export interface GatewayModelListResult {
  ok: boolean;
  adapterId: string;
  protocol?: GatewayProtocol;
  models: GatewayRemoteModel[];
  fetchedAt?: string;
  latencyMs: number;
  pagesFetched?: number;
  truncated?: boolean;
  httpStatus?: number;
  errorCode?: string;
  error?: string;
  fromCache?: boolean;
}

export interface GatewayCanRunModelResult {
  status: "supported" | "unsupported" | "unknown";
  reasonCode:
    | "PROVIDER_DECLARED_MATCH" | "PROVIDER_DECLARED_MISS" | "PROVIDER_PASSTHROUGH_UNDECLARED" | "PROVIDER_SUBSCRIPTION"
    | "GROUP_VIRTUAL_MATCH" | "GROUP_VIRTUAL_MISS" | "GROUP_FLAT_ROUTE_MATCH" | "GROUP_FLAT_PASSTHROUGH_UNKNOWN"
    | "GROUP_FLAT_NO_MATCHING_ROUTE" | "GROUP_NO_ENABLED_ROUTES" | "GATEWAY_NOT_FOUND";
  gatewayName?: string;
  entryKind?: GatewayEntryKind;
}

export interface GatewayRouteValidationIssue {
  slotKey: string;
  gatewayId: string;
  code: "ROUTE_TARGET_NOT_FOUND" | "ROUTE_NESTED_GROUP" | "ROUTE_EXTERNAL_UNSUPPORTED" | "ROUTE_PROTOCOL_MISMATCH" | "ROUTE_DUPLICATE_GATEWAY" | "GATEWAY_AUTH_REQUIRED";
  supportedProtocols?: GatewayProtocol[];
}
