import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  alreadyExists, conflict, failedPrecondition, invalidArgument, isVortexError, MARKET_MARKER, notFound, PROXY_NODE_DIRECT, PROXY_NODE_SYSTEM,
  type NetworkRoutingConfig, type PluginHostBridge, type UserTagsStoreFile,
} from "@hikoo-core/ai-law-contracts";
import {
  assertWritableSpecVersion, checkId, collectProviderModels, configDigest, directories, effectiveGatewayAuth, gatewayDestinationDigest, getProviderNativeProtocols, isExternalGateway, isGatewayGroup,
  isProviderGateway, normalizeUserTags,
  projectProviderEndpoint, readCatalog, readMarketAdoptedIds, readResource, resolveProviderProtocolEndpoints, resolveResourceUserTags, validateGateway,
  type Gateway, type GatewayProtocol, type ModelGroupGateway, type ProviderGateway,
} from "@hikoo-core/ai-scroll-spec";
import { KeyedSerialQueue, writeJsonAtomic } from "@hikoo-core/ai-tide-core";
import type { ResolvedProxyConfig } from "@hikoo-core/ai-tide-core/net";
import type { AdapterRegistry } from "./adapters.js";
import {
  OPENCODE_GO_ADAPTER, OPENCODE_SESSION_HEADER, PLUGIN_ID, type GatewayCachedModels, type GatewayListItem, type GatewayModelListResult,
  type GatewayDestinationChangedField, type GatewayDestinationSummarySide, type GatewayKeyDestinationChangedDetails,
  type GatewayRouteValidationIssue, type GatewaySecretRevealResult, type GatewayTestResult, type SaveGatewayInput,
} from "./contract.js";
import { collectGroupModelIds, deriveGroupProtocol, findReferencingGroups, groupRoutes, probeModelGroup, validateGroupDraftFields, validateGroupRoutes } from "./groups.js";
import type { HealthTracker } from "./health.js";
import { ModelsCacheStore, resolveModelCaches, type ModelsCacheFile } from "./models-cache.js";
import { splitProxyUrl, type ProviderProxyAuthInput, type SettingsStore } from "./settings.js";
import { callGatewayCore, Subscriptions, type SubscriptionAuthorizationOptions } from "./subscriptions.js";
import { fetchUpstreamModels, probeUpstream, type ProbeAuthChecks, type RefreshAccessToken } from "./upstream.js";

interface VaultStatus {
  gatewayId: string; confirmedDigest: string | null; apiKeyConfigured: boolean; subscriptionAuthorized?: boolean;
}

export function isOpenRouterManagementGateway(gateway: Gateway): boolean {
  return isProviderGateway(gateway) && gateway.adapter === "openrouter" && gateway.authMode === "api-key"
    && resolveProviderProtocolEndpoints(gateway).some(({ upstreamUrl }) => new URL(upstreamUrl).origin === "https://openrouter.ai");
}

export type AuthorizedRouteTarget =
  | { ok: true; gateway: ProviderGateway; apiKey?: string; proxy: ResolvedProxyConfig; refreshAccessToken?: RefreshAccessToken; quotaGeneration?: symbol }
  | { ok: false; code: string; message: string };

export type { SaveGatewayInput } from "./contract.js";
export interface TestGatewayInput {
  id?: string; document: unknown; model?: string; apiKey?: string; proxyUsername?: string; proxyPassword?: string;
  protocol?: GatewayProtocol;
  requireChatCompletion?: boolean;
}
export interface ListModelsInput {
  id?: string; document?: unknown; apiKey?: string; proxyUsername?: string; proxyPassword?: string;
  protocol?: GatewayProtocol; timeoutMs?: number;
}

const subscriptionRequired = () => failedPrecondition("Save the gateway with this subscription target before testing.", {
  code: "GATEWAY_SUBSCRIPTION_REQUIRED",
});
type ManagedGateway = ProviderGateway | ModelGroupGateway;
const externalReadOnly = () => failedPrecondition("External gateways are maintained through the open format. Manage their keys in desktop settings.");
function assertManagedGateway(gateway: Gateway): asserts gateway is ManagedGateway {
  if (isExternalGateway(gateway)) throw externalReadOnly();
}
function draftGateway(id: string, document: unknown): { gateway: ManagedGateway; pastedAuth?: ProviderProxyAuthInput["pastedAuth"] } {
  const row = document as { entryKind?: unknown; proxy?: { mode?: unknown; url?: unknown } } | undefined;
  if (row?.entryKind === "external") throw externalReadOnly();
  validateGroupDraftFields(document);
  let gateway: ManagedGateway;
  let pastedAuth: ProviderProxyAuthInput["pastedAuth"];
  try {
    const { proxy } = row ?? {};
    if (proxy?.mode === "custom" && typeof proxy.url === "string") {
      const { url, auth } = splitProxyUrl(proxy.url);
      pastedAuth = auth;
      document = { ...row, proxy: { ...proxy, url } };
    }
    gateway = validateGateway(id, document) as ManagedGateway;
  } catch (error) {
    if (isVortexError(error)) {
      if (error.details?.code === "GATEWAY_FORBIDDEN_HEADER" ||
        error.details?.code === "GATEWAY_DUPLICATE_VIRTUAL_MODEL") throw error;
      if (error.code === "INVALID_ARGUMENT") {
        if (error.details?.field === "upstreamUrl") {
          throw invalidArgument("上游地址须为 HTTP(S) 地址，不能包含凭据、查询参数或片段。",
            { field: "upstreamUrl", protocol: error.details.protocol });
        }
        const field = /^(timeoutMs|failover\.(?:cooldownMs|maxAttempts|retryableStatuses)) /.exec(error.message)?.[1];
        if (field) throw invalidArgument(error.message, { field });
      }
    }
    throw invalidArgument("网关配置无效。请检查地址、协议、请求头、模型、代理和路线后重试。");
  }
  if (isProviderGateway(gateway) && (gateway.adapter === "dashscope" || gateway.adapter === undefined)) {
    const domain = "cn-hongkong.maas.aliyuncs.com";
    for (const { protocol, upstreamUrl } of resolveProviderProtocolEndpoints(gateway)) {
      const url = new URL(upstreamUrl), host = url.hostname;
      if (host === domain || host.endsWith("." + domain)) {
        if (host === domain || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host.slice(0, -domain.length - 1))) {
          throw invalidArgument("百炼香港区需要业务空间 ID，请填写完整的业务空间域名。");
        }
      } else if (host !== "cn-hongkong.dashscope.aliyuncs.com") continue;
      const base = protocol === "anthropic-messages" ? "/apps/anthropic" : "/compatible-mode/v1";
      const path = url.pathname.replace(/\/+$/, "");
      if (url.protocol !== "https:" || (path !== base && !(protocol === "anthropic-messages" && path === base + "/v1"))) {
        throw invalidArgument(`百炼香港区的 ${protocol} 接口需要 HTTPS 地址，路径应为 ${base}。`);
      }
    }
  }
  return { gateway, pastedAuth };
}

function savedGateway(id: string, path: string, bytes: Buffer, allowLegacyRepair = false): Gateway | undefined {
  let document: unknown;
  let gateway: Gateway;
  try {
    document = JSON.parse(bytes.toString("utf8"));
    assertWritableSpecVersion(document, path);
    gateway = validateGateway(id, document);
  } catch (error) {
    if (isVortexError(error) && error.code === "FAILED_PRECONDITION") throw error;
    const kind = (document as { entryKind?: unknown } | undefined)?.entryKind;
    if (allowLegacyRepair && (kind === undefined || kind === "provider" || kind === "group")) return undefined;
    throw failedPrecondition("The saved gateway document is invalid. Correct it before editing or deleting it.", { gatewayId: id });
  }
  return gateway;
}

function openDocument(gateway: Gateway) {
  const document = { ...gateway.document };
  if (isExternalGateway(gateway)) return document;
  for (const key of ["tags", "userTags", "categories", "category", "localCategories"]) delete document[key];
  for (const key of Object.keys(document)) if (/^proxy[-_]?username$/i.test(key)) delete document[key];
  if (isProviderGateway(gateway) && gateway.proxy) document.proxy = { ...gateway.proxy };
  return document;
}
const normalizeApiKey = (value: string | undefined) => (value && value.trim() ? value : undefined);
const keyMissing = () => failedPrecondition("Configure an API key for this gateway.", { code: "GATEWAY_KEY_MISSING" });
const keyDestinationChanged = (details?: GatewayKeyDestinationChangedDetails) => failedPrecondition(
  details ? "The gateway destination changed. Confirm reuse of the saved API key, enter a new key or clear it."
    : "The gateway destination changed. Enter its API key again or clear the saved key.",
  { code: "GATEWAY_KEY_DESTINATION_CHANGED", ...details },
);
const sameDestination = (saved: Gateway, draft: Gateway) => gatewayDestinationDigest(saved) === gatewayDestinationDigest(draft) &&
  (!isProviderGateway(saved) || !isProviderGateway(draft) || saved.adapter === draft.adapter);
const usesApiKey = (gateway: Gateway) => isProviderGateway(gateway) && (gateway.authMode ?? "api-key") === "api-key";

function destinationFields(gateway?: Gateway): Record<GatewayDestinationChangedField, unknown> {
  const provider = gateway && isProviderGateway(gateway) ? gateway : undefined;
  const auth = provider && effectiveGatewayAuth(provider);
  const endpoints = Object.entries(provider?.endpoints ?? {});
  const headers = (entries?: Record<string, string>) => Object.fromEntries(
    Object.entries(entries ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
  );
  return {
    adapter: provider?.adapter,
    protocol: gateway?.protocol,
    upstreamUrl: provider?.upstreamUrl,
    endpoints: Object.fromEntries(endpoints.filter(([protocol]) => protocol !== provider?.protocol)
      .map(([protocol, value]) => [protocol, { upstreamUrl: value.upstreamUrl, enabled: value.enabled !== false }])),
    authHeader: auth && [auth.authMode, auth.authHeader?.toLowerCase(), provider?.subscriptionTarget],
    authPrefix: auth?.authPrefix,
    headers: {
      primary: headers(provider?.headers),
      endpoints: Object.fromEntries(endpoints.filter(([, endpoint]) => Object.keys(endpoint.headers ?? {}).length > 0)
        .map(([protocol, endpoint]) => [protocol, headers(endpoint.headers)])),
    },
    proxy: provider?.proxy,
  };
}

function destinationSummary(gateway: Gateway): GatewayDestinationSummarySide {
  if (!isProviderGateway(gateway)) return { protocol: gateway.protocol };
  const redactUrl = (value: string) => {
    const { origin, pathname } = new URL(value);
    return origin + pathname;
  };
  const { authHeader } = effectiveGatewayAuth(gateway);
  return {
    protocol: gateway.protocol,
    ...(gateway.adapter !== undefined ? { adapter: gateway.adapter } : {}),
    upstreamUrl: redactUrl(gateway.upstreamUrl),
    ...(gateway.endpoints ? { endpoints: Object.fromEntries(resolveProviderProtocolEndpoints(gateway)
      .map(({ protocol, upstreamUrl }) => [protocol, redactUrl(upstreamUrl)])) } : {}),
    ...(authHeader !== undefined ? { authHeader } : {}),
  };
}

function destinationChangedDetails(previous: Gateway | undefined, next: Gateway, willClearManagementKey: boolean): GatewayKeyDestinationChangedDetails {
  const before = destinationFields(previous);
  const after = destinationFields(next);
  return {
    code: "GATEWAY_KEY_DESTINATION_CHANGED",
    changedFields: (Object.keys(after) as GatewayDestinationChangedField[]).filter(field => !isDeepStrictEqual(before[field], after[field])),
    previous: previous ? destinationSummary(previous) : null,
    next: destinationSummary(next),
    ...(willClearManagementKey ? { willClearManagementKey: true } : {}),
  };
}

const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
async function fileInfo(path: string) {
  try { return await lstat(path); } catch (error) { if (!absent(error)) throw error; }
}
async function writeBytesAtomic(path: string, bytes: Buffer): Promise<void> {
  const temp = join(dirname(path), `.${randomUUID()}.tmp`);
  try { await writeFile(temp, bytes, { mode: 0o600, flag: "wx" }); await rename(temp, path); }
  finally { await rm(temp, { force: true }); }
}

export class Gateways {
  private readonly dir: string;
  private readonly cache: ModelsCacheStore;
  private readonly modelCacheGenerations = new Map<string, symbol>();
  private readonly quotaGenerations = new Map<string, symbol>();
  private hasActiveExportKeys?: (id: string) => boolean;
  readonly subscriptions: Subscriptions;

  constructor(
    private readonly home: string,
    private readonly host: PluginHostBridge,
    cacheDir: string,
    private readonly adapters: AdapterRegistry,
    private readonly health: HealthTracker,
    private readonly settings: SettingsStore,
    private readonly queue: KeyedSerialQueue,
  ) {
    this.dir = join(home, directories.gateway);
    this.cache = new ModelsCacheStore(cacheDir);
    this.subscriptions = new Subscriptions(host, settings);
  }

  setExportKeyChecker(check: (id: string) => boolean): void {
    this.hasActiveExportKeys = check;
  }

  private core<T>(method: string, params: Record<string, unknown>): Promise<T> {
    return callGatewayCore<T>(this.host, method, params);
  }

  async revealApiKey(id: string): Promise<GatewaySecretRevealResult> {
    const key = `plugins/${PLUGIN_ID}/${checkId(id)}`;
    await this.assertEditableId(id);
    try {
      const value = await this.core<string>("secrets.readOwn", { key });
      return { id, kind: "apiKey", configured: true, value };
    } catch (error) {
      if (!isVortexError(error) || error.code !== "FAILED_PRECONDITION") throw error;
      return { id, kind: "apiKey", configured: false, value: null };
    }
  }

  async revealProxyAuth(id: string) {
    await this.assertEditableId(id);
    return this.settings.revealProviderProxyAuth(id);
  }

  private managementAddress(id: string) { return `plugins/${PLUGIN_ID}/management-key:${checkId(id)}`; }

  async readManagementKey(id: string): Promise<string | undefined> {
    try { return await this.core<string>("secrets.readOwn", { key: this.managementAddress(id) }); }
    catch (error) {
      if (!isVortexError(error) || error.code !== "FAILED_PRECONDITION") throw error;
    }
  }

  private setManagementKey(id: string, value?: string) {
    const key = this.managementAddress(id);
    return value === undefined ? this.core("secrets.delete", { key }) : this.core("secrets.set", { key, value });
  }

  async revealManagementKey(id: string): Promise<GatewaySecretRevealResult> {
    return this.serial(id, async () => {
      const gateway = await this.read(id);
      assertManagedGateway(gateway);
      const value = isOpenRouterManagementGateway(gateway) ? await this.readManagementKey(id) : undefined;
      return { id, kind: "managementKey", configured: value !== undefined, value: value ?? null };
    });
  }

  private async managementStatus(gateway: Gateway) {
    return isOpenRouterManagementGateway(gateway) ? { managementKeyConfigured: Boolean(await this.readManagementKey(gateway.id)) } : {};
  }

  serial<T>(id: string, work: () => Promise<T>): Promise<T> { return this.queue.run(id, work); }
  quotaGeneration(id: string): symbol | undefined { return this.quotaGenerations.get(id); }
  advanceQuotaGeneration(id: string): void { this.quotaGenerations.set(id, Symbol()); }
  async read(id: string): Promise<Gateway> {
    try {
      return await readResource(this.home, "gateway", id) as Gateway;
    } catch (error) {
      if (absent(error)) throw notFound("Gateway configuration was not found.");
      throw invalidArgument("Unable to read a valid gateway document.");
    }
  }

  private async assertEditableId(id: string) {
    const gateway = await this.read(id).catch(() => undefined);
    if (gateway) assertManagedGateway(gateway);
  }

  async readAllGateways(): Promise<Gateway[]> {
    const { resources } = await readCatalog(this.home, ["gateway"]);
    return resources.filter((resource): resource is Gateway => resource.kind === "gateway");
  }

  private tagStore(): Promise<UserTagsStoreFile> {
    return this.core<UserTagsStoreFile>("tags.list", {});
  }

  private userTags(gateway: Gateway, store: UserTagsStoreFile): string[] {
    return resolveResourceUserTags(store, "gateway", gateway.id);
  }

  async saveUserTags(id: string, tags: string[], kind: "gateway" | "proxy-node" = "gateway"): Promise<string[]> {
    return this.serial(id, async () => {
      if (kind === "gateway") {
        assertManagedGateway(await this.read(id));
      } else if (tags.length > 0 && id !== PROXY_NODE_DIRECT && id !== PROXY_NODE_SYSTEM) {
        const { nodes } = await this.core<NetworkRoutingConfig>("network.routing.get", {});
        if (!nodes.some((node) => node.id === id)) throw notFound("该出口节点已被删除。");
      }
      return this.core<string[]>("tags.set", { kind, id, tags });
    });
  }

  async readProviderMap(): Promise<Map<string, Gateway>> {
    return new Map((await this.readAllGateways()).map((g) => [g.id, g]));
  }

  private async clearModelCache(id: string): Promise<void> {
    this.modelCacheGenerations.set(id, Symbol());
    await this.cache.write(id, undefined).catch(() => undefined);
  }

  private listItem(
    gateway: Gateway,
    userTags: string[],
    status?: VaultStatus,
    proxyAuthConfigured = false,
    cache?: ModelsCacheFile,
    includeCachedModels = false,
    adoptedGatewayIds?: ReadonlySet<string>,
  ): GatewayListItem {
    const diskDigest = gatewayDestinationDigest(gateway);
    const confirmedDigest = status?.confirmedDigest ?? null;
    const fromMarket = Boolean(gateway.document[MARKET_MARKER]) || Boolean(adoptedGatewayIds?.has(gateway.id));
    const cachedModelsByProtocol = cache && isProviderGateway(gateway)
      ? resolveModelCaches(gateway, this.cache.pickByProtocol(cache, gateway.id, gateway.protocol)) : undefined;
    const cachedModels = gateway.protocol ? cachedModelsByProtocol?.[gateway.protocol] : undefined;
    const newest = Object.values(cachedModelsByProtocol ?? {}).reduce<GatewayCachedModels | undefined>(
      (best, entry) => !best || entry.fetchedAt > best.fetchedAt ? entry : best, undefined,
    );
    const base = {
      id: gateway.id, name: gateway.name,
      ...(gateway.description !== undefined ? { description: gateway.description } : {}),
      tags: gateway.tags, userTags,
      fromMarket, marketCategories: fromMarket ? gateway.categories ?? [] : [],
      ...(gateway.protocol !== undefined ? { protocol: gateway.protocol } : {}),
      ...(gateway.defaultModel !== undefined ? { defaultModel: gateway.defaultModel } : {}),
      ...(gateway.timeoutMs !== undefined ? { timeoutMs: gateway.timeoutMs } : {}),
      document: openDocument(gateway), docDigest: configDigest(gateway.document), diskDigest, confirmedDigest,
      configConfirmed: !usesApiKey(gateway) || !status?.apiKeyConfigured || confirmedDigest === diskDigest,
      apiKeyConfigured: status?.apiKeyConfigured ?? false,
      proxyAuthConfigured: isProviderGateway(gateway) && gateway.proxy?.mode === "custom" ? proxyAuthConfigured : false,
      health: this.health.get(gateway.id),
      ...(newest
        ? {
            cachedModelsMeta: { count: newest.models.length, fetchedAt: newest.fetchedAt, adapterId: newest.adapterId },
            ...(includeCachedModels ? { cachedModelsByProtocol, ...(cachedModels && { cachedModels }) } : {}),
          }
        : {}),
    };
    if (isExternalGateway(gateway)) {
      return {
        ...base, entryKind: "external", endpoint: gateway.endpoint, authMode: gateway.apiKey ? "api-key" : "none",
        ...(gateway.apiKey && { apiKeySecretRef: gateway.apiKey.$secret }), ...(gateway.models && { models: gateway.models }),
        configConfirmed: true, apiKeyConfigured: false, subscriptionAuthorized: false,
      };
    }
    if (isGatewayGroup(gateway)) {
      const { virtualModels } = gateway;
      return {
        ...base, ...(virtualModels ? { virtualModels } : {}), entryKind: "group", authMode: "none", routes: gateway.routes, subscriptionAuthorized: false,
        ...(gateway.strategy !== undefined ? { strategy: gateway.strategy } : {}),
        ...(gateway.failover !== undefined ? { failover: gateway.failover } : {}),
      };
    }
    return {
      ...base, entryKind: "provider", upstreamUrl: gateway.upstreamUrl, authMode: gateway.authMode ?? "api-key",
      ...(gateway.subscriptionTarget !== undefined ? { subscriptionTarget: gateway.subscriptionTarget } : {}),
      subscriptionAuthorized: status?.subscriptionAuthorized === true,
      ...(gateway.authHeader !== undefined ? { authHeader: gateway.authHeader } : {}),
      ...(gateway.authPrefix !== undefined ? { authPrefix: gateway.authPrefix } : {}),
      ...(gateway.headers !== undefined ? { headers: gateway.headers } : {}),
      ...(gateway.models !== undefined ? { models: gateway.models } : {}),
      ...(gateway.endpoints !== undefined ? { endpoints: gateway.endpoints } : {}),
      ...(gateway.adapter !== undefined ? { adapter: gateway.adapter } : {}),
      ...(gateway.proxy !== undefined ? { proxy: gateway.proxy } : {}),
    };
  }

  private async authorizeSubscription(gateway: ProviderGateway, options: SubscriptionAuthorizationOptions) {
    const proxy = options.proxy ?? await this.settings.resolveEffectiveProxy(gateway);
    const { accessToken } = await this.subscriptions.authorizeSubscription(gateway, { ...options, proxy });
    const refreshAccessToken = async () => (await this.subscriptions.authorizeSubscription(gateway, {
      ...options, proxy, forceRefresh: true,
    })).accessToken;
    return { apiKey: accessToken, proxy, refreshAccessToken };
  }

  startSubscription(id: string) {
    return this.serial(id, async () => {
      const gateway = await this.read(id);
      assertManagedGateway(gateway);
      return this.subscriptions.start(gateway);
    });
  }

  logoutSubscription(id: string) {
    return this.serial(id, async () => {
      const gateway = await this.read(id).catch(() => undefined);
      if (gateway) assertManagedGateway(gateway);
      return this.subscriptions.logout(id, gateway);
    });
  }

  async authorized(id: string) {
    return this.authorizeSaved(await this.read(id));
  }

  private async authorizeSaved(gateway: Gateway): Promise<{
    gateway: ManagedGateway; apiKey?: string; proxy?: ResolvedProxyConfig; refreshAccessToken?: RefreshAccessToken;
  }> {
    assertManagedGateway(gateway);
    if (!isGatewayGroup(gateway) && gateway.authMode === "subscription") {
      return { gateway, ...await this.authorizeSubscription(gateway, {}) };
    }
    return { gateway, apiKey: await this.authorizedKey(gateway) };
  }

  async authorizedRouteTarget(
    targetId: string,
    expectedProtocol: GatewayProtocol | undefined,
  ): Promise<AuthorizedRouteTarget> {
    const routeFailure = (error: unknown): Extract<AuthorizedRouteTarget, { ok: false }> => {
      const code = isVortexError(error) ? String(error.details?.code ?? error.code) : "GATEWAY_ROUTE_NOT_READY";
      return { ok: false, code: code === "NOT_FOUND" || code === "GATEWAY_KEY_MISSING" ? "GATEWAY_ROUTE_NOT_READY" : code,
        message: error instanceof Error ? error.message : String(error) };
    };
    return this.serial<AuthorizedRouteTarget>(targetId, async () => {
      const saved = await this.read(targetId).catch(routeFailure);
      if ("ok" in saved) return saved;
      assertManagedGateway(saved);
      try {
        const { gateway, apiKey, proxy, refreshAccessToken } = await this.authorizeSaved(saved);
        if (isGatewayGroup(gateway) || (expectedProtocol !== undefined && !getProviderNativeProtocols(gateway).includes(expectedProtocol))) {
          return { ok: false, code: "GATEWAY_ROUTE_NOT_READY", message: `供应商「${targetId}」协议不匹配或为嵌套模型组。` };
        }
        return { ok: true, gateway, apiKey, proxy: proxy ?? await this.settings.resolveEffectiveProxy(gateway), refreshAccessToken,
          quotaGeneration: this.quotaGeneration(targetId) };
      } catch (error) { return routeFailure(error); }
    });
  }

  async collectGroupModels(group: Pick<ModelGroupGateway, "defaultModel" | "routes" | "virtualModels">): Promise<string[]> {
    return collectGroupModelIds(group, group.virtualModels?.length ? [] : await this.readAllGateways());
  }

  private async checkSubscriptionStatus(gateway: Gateway, status?: VaultStatus) {
    if (!isProviderGateway(gateway) || gateway.authMode !== "subscription" || status?.subscriptionAuthorized !== true) return status;
    const auth = await this.subscriptions.status(gateway.id).catch(() => undefined);
    return { ...status, subscriptionAuthorized: auth?.state === "logged-in" && !auth.reason };
  }

  private async credentialStatuses(gateways: readonly Gateway[]) {
    const gatewayIds = [...new Set(gateways.filter(gateway => !isExternalGateway(gateway)).map(({ id }) => id))];
    const statuses = gatewayIds.length ? await this.core<VaultStatus[]>("gateway.status", { gatewayIds }) : [];
    const byId = new Map(statuses.map(status => [status.gatewayId, status]));
    return new Map(await Promise.all(gateways.map(async gateway =>
      [gateway.id, await this.checkSubscriptionStatus(gateway, byId.get(gateway.id))] as const)));
  }

  async readyProviderIds(providers: readonly ProviderGateway[], verifyDestination = false): Promise<Set<string>> {
    const statusById = await this.credentialStatuses(providers);
    return new Set(providers.filter((target) => {
      const st = statusById.get(target.id);
      return target.authMode === "subscription" ? st?.subscriptionAuthorized === true
        : target.authMode === "none" || (st?.apiKeyConfigured === true &&
          (!verifyDestination || st.confirmedDigest === gatewayDestinationDigest(target)));
    }).map(({ id }) => id));
  }

  async validateMarketRoutes(routes: { slotKey: string; gatewayId: string; model?: string }[]) {
    const byId = await this.readProviderMap();
    const targets = routes.map(({ gatewayId }) => byId.get(gatewayId));
    const statuses = await this.credentialStatuses(targets.filter((target): target is ProviderGateway =>
      !!target && isProviderGateway(target) && target.authMode !== "none"));
    const seen = new Set<string>();
    const issues = routes.flatMap(({ slotKey, gatewayId }, index): GatewayRouteValidationIssue[] => {
      const route = { slotKey, gatewayId };
      if (seen.has(gatewayId)) return [{ ...route, code: "ROUTE_DUPLICATE_GATEWAY" }];
      seen.add(gatewayId);
      const target = targets[index];
      if (!target) return [{ ...route, code: "ROUTE_TARGET_NOT_FOUND" }];
      if (isExternalGateway(target)) return [{ ...route, code: "ROUTE_EXTERNAL_UNSUPPORTED" }];
      if (isGatewayGroup(target)) return [{ ...route, code: "ROUTE_NESTED_GROUP" }];
      const status = statuses.get(gatewayId);
      const authorized = target.authMode === "none" || (target.authMode === "subscription"
        ? status?.subscriptionAuthorized === true
        : status?.apiKeyConfigured === true && status.confirmedDigest === gatewayDestinationDigest(target));
      return authorized ? [] : [{ ...route, code: "GATEWAY_AUTH_REQUIRED" }];
    });
    return { ok: issues.length === 0, issues };
  }

  async validateGroupReadyForIssue(group: ModelGroupGateway): Promise<{ models: string[]; virtual: boolean; byId: Map<string, Gateway> }> {
    const rows = await this.readAllGateways();
    const virtual = Boolean(group.virtualModels?.length);
    const issues = validateGroupRoutes(group, rows, virtual);
    if (issues.length > 0) {
      const { reason: _reason, message, ...location } = issues[0];
      throw failedPrecondition(message, {
        code: "GATEWAY_GROUP_NO_READY_ROUTE", gatewayId: group.id, reasons: issues.map(issue => issue.reason), ...location,
      });
    }
    const byId = new Map(rows.map((g) => [g.id, g]));
    const enabledTargets = groupRoutes(group)
      .filter((r) => r.enabled !== false)
      .map((r) => byId.get(r.gatewayId))
      .filter((g): g is ProviderGateway => Boolean(g && isProviderGateway(g)));
    const ready = await this.readyProviderIds(enabledTargets);
    if (ready.size === 0) {
      throw failedPrecondition("模型组没有凭据就绪的供应商路线，请先配置至少一条供应商。", {
        code: "GATEWAY_GROUP_NO_READY_ROUTE", gatewayId: group.id,
      });
    }
    return { models: collectGroupModelIds(group, rows), virtual, byId };
  }

  private async authorizedKey(gateway: ManagedGateway): Promise<string | undefined> {
    if (!usesApiKey(gateway)) return;
    const { apiKey } = await this.core<{ apiKey?: string }>("gateway.readAuthorized", {
      gatewayId: gateway.id, expectedDigest: gatewayDestinationDigest(gateway),
    });
    if (!apiKey) throw keyMissing();
    return apiKey;
  }

  async list() {
    const [catalog, cache, tagStore, adopted] = await Promise.all([
      readCatalog(this.home, ["gateway"]),
      this.cache.readAll(),
      this.tagStore(),
      readMarketAdoptedIds(this.home),
    ]);
    const rows = catalog.resources.filter((resource): resource is Gateway => resource.kind === "gateway");
    const customProxyIds = rows
      .filter((g): g is ProviderGateway => isProviderGateway(g) && g.proxy?.mode === "custom")
      .map((g) => g.id);
    const [byId, proxyAuthMap] = await Promise.all([
      this.credentialStatuses(rows),
      this.settings.getProviderProxyAuthMap(customProxyIds),
    ]);
    const nodeTagPrefix = "proxy-node:";
    const nodeTags = Object.fromEntries<string[]>(Object.entries(tagStore.items)
      .filter(([key]) => key.startsWith(nodeTagPrefix))
      .map(([key, tags]) => [key.slice(nodeTagPrefix.length), tags]));
    return {
      gateways: await Promise.all(rows.map(async gw => ({
        ...this.listItem(gw, this.userTags(gw, tagStore),
          byId.get(gw.id), proxyAuthMap.get(gw.id) ?? false, cache, false, adopted.gateway),
        ...await this.managementStatus(gw),
      }))),
      issues: catalog.errors.map(({ kind, file }) => ({
        kind,
        id: file.endsWith(".json") ? file.slice(0, -5) : "",
        path: file.endsWith(".json") ? join(this.dir, file) : this.dir,
        message: "Unable to read a valid gateway document.",
      })),
      nodeTags,
    };
  }

  get(id: string): Promise<GatewayListItem> {
    return this.serial(id, async () => {
      const gateway = await this.read(id);
      if (isExternalGateway(gateway)) return this.listItem(gateway, this.userTags(gateway, await this.tagStore()));
      const needsProxyStatus = isProviderGateway(gateway) && gateway.proxy?.mode === "custom";
      const [statuses, cache, proxyAuthMap, tagStore, adopted] = await Promise.all([
        this.credentialStatuses([gateway]),
        this.cache.readAll(),
        needsProxyStatus ? this.settings.getProviderProxyAuthMap([id]) : Promise.resolve(new Map<string, boolean>()),
        this.tagStore(),
        readMarketAdoptedIds(this.home),
      ]);
      return { ...this.listItem(gateway, this.userTags(gateway, tagStore), statuses.get(id),
        proxyAuthMap.get(id) ?? false, cache, true, adopted.gateway), ...await this.managementStatus(gateway) };
    });
  }
  ensureApiKey(id: string, expectedDocument: Record<string, unknown>, apiKey: string): Promise<boolean> {
    return this.serial(id, async () => {
      const gateway = await this.read(id);
      assertManagedGateway(gateway);
      if (!isDeepStrictEqual(openDocument(gateway), expectedDocument)) {
        throw conflict("Gateway configuration changed before the API key could be applied.");
      }
      if (isGatewayGroup(gateway) || (gateway.authMode ?? "api-key") !== "api-key") {
        throw invalidArgument("This gateway does not use an API key.");
      }
      const digest = gatewayDestinationDigest(gateway);
      const current = await this.core<{ apiKey?: string }>("gateway.readAuthorized", { gatewayId: id, diskDigest: digest });
      if (current.apiKey !== undefined) {
        const hash = (key: string) => createHash("sha256").update(key).digest();
        if (!timingSafeEqual(hash(current.apiKey), hash(apiKey))) {
          throw conflict("This gateway already has a different API key.");
        }
        return false;
      }
      await this.core("gateway.commit", { gatewayId: id, digest, apiKey });
      this.advanceQuotaGeneration(id);
      this.health.reset(id);
      await this.clearModelCache(id);
      return true;
    });
  }

  async save(params: SaveGatewayInput): Promise<GatewayListItem> {
    const { id } = params;
    const { gateway, pastedAuth } = draftGateway(id, params.document);
    const requestedTags = params.userTags === undefined ? undefined : normalizeUserTags(params.userTags);
    const subscription = !isGatewayGroup(gateway) && gateway.authMode === "subscription";
    if (subscription) await this.subscriptions.requireSubscriptionTarget(gateway);
    const apiKey = isGatewayGroup(gateway) || subscription ? undefined : normalizeApiKey(params.apiKey);
    const managementKey = normalizeApiKey(params.managementKey);
    if (managementKey && (params.clearManagementKey || !isOpenRouterManagementGateway(gateway)))
      throw invalidArgument("Management Key 仅适用于 OpenRouter 官方 HTTPS 网关，且不能同时填写和清除。");
    const clearApiKey = isGatewayGroup(gateway) || params.clearApiKey === true;
    if (clearApiKey && apiKey) throw invalidArgument("Choose either a new API key or clearing the API key.");
    return this.serial(id, async () => {
      if (params.create === true) await this.assertEditableId(id);
      const path = await this.file(id, params.create === true);
      const previous = path.exists ? await readFile(path.name).catch(error => {
        if (!absent(error)) throw error;
      }) : undefined;
      const previousGateway = previous && savedGateway(id, path.name, previous, params.create === undefined);
      if (params.create === false && !previous) throw notFound("该网关配置已被删除。");
      if (previousGateway) assertManagedGateway(previousGateway);
      if (isProviderGateway(gateway) && gateway.adapter === OPENCODE_GO_ADAPTER) {
        const headers = new Headers(gateway.headers);
        if (!headers.get(OPENCODE_SESSION_HEADER)) {
          const saved = previousGateway && isProviderGateway(previousGateway) && previousGateway.adapter === OPENCODE_GO_ADAPTER
            ? new Headers(previousGateway.headers).get(OPENCODE_SESSION_HEADER) : null;
          headers.set(OPENCODE_SESSION_HEADER, saved || randomUUID());
          gateway.headers = Object.fromEntries(headers);
          gateway.document = { ...gateway.document, headers: gateway.headers };
        }
      }
      const destinationChanged = !previousGateway || !sameDestination(previousGateway, gateway);
      const digest = gatewayDestinationDigest(gateway);
      const apiKeyActive = usesApiKey(gateway);
      // A newly supplied optional key is bound to its destination when API key mode is enabled.
      const keyDigest = apiKeyActive || isGatewayGroup(gateway) ? digest
        : apiKey !== undefined && isProviderGateway(gateway) ? gatewayDestinationDigest({ ...gateway, authMode: "api-key" }) : undefined;
      const clearManagementRequested = params.clearManagementKey === true;
      const clearOrphanedManagement = !previousGateway || !isOpenRouterManagementGateway(gateway);
      const [managementStatus] = await this.core<Array<{ configured: boolean }>>("secrets.status", { keys: [this.managementAddress(id)] });
      const previousManagementConfigured = managementStatus?.configured === true;
      const clearManagement = clearManagementRequested || (clearOrphanedManagement && managementKey === undefined && previousManagementConfigured);
      if (apiKeyActive && !apiKey && !clearApiKey) {
        const [status] = await this.core<VaultStatus[]>("gateway.status", { gatewayIds: [id] });
        const previousApiGateway = previousGateway && usesApiKey(previousGateway) ? previousGateway : undefined;
        if (status?.apiKeyConfigured && (!previousGateway || (previousApiGateway && destinationChanged) || status.confirmedDigest !== digest)
          && !(params.confirmReuseApiKey === true && !params.create && previousGateway !== undefined)) {
          throw keyDestinationChanged(destinationChangedDetails(destinationChanged ? previousApiGateway : undefined,
            gateway, clearManagement && previousManagementConfigured));
        }
      }
      const { [MARKET_MARKER]: source, ...document } = openDocument(gateway);
      const marker = previousGateway?.document[MARKET_MARKER] ?? (!previousGateway && source === true ? true : undefined);
      gateway.document = { ...document, specVersion: "1", ...(marker === undefined ? {} : { [MARKET_MARKER]: marker }) };
      const isMarket = Boolean(marker);
      if (isMarket) {
        if (previousGateway) gateway.categories = previousGateway.categories;
        if (gateway.categories?.length) gateway.document.categories = gateway.categories;
      }
      const existingAll = await this.readAllGateways();
      if (isGatewayGroup(gateway)) {
        const issues = validateGroupRoutes(gateway, existingAll, true);
        if (issues.length > 0) {
          const { reason: _reason, message, ...location } = issues[0];
          throw invalidArgument(message, { code: "GATEWAY_GROUP_INVALID", reasons: issues.map(issue => issue.reason), ...location });
        }
        const byId = new Map(existingAll.map((g) => [g.id, g]));
        const derivedProtocol = deriveGroupProtocol(gateway, byId);
        gateway.protocol = derivedProtocol;
        gateway.document = { ...gateway.document, protocol: derivedProtocol };
      }
      if (previousGateway && isGatewayGroup(previousGateway) && previousGateway.virtualModels?.length) {
        const nextIds = new Set(isGatewayGroup(gateway) ? collectGroupModelIds(gateway, existingAll)
          : isProviderGateway(gateway) ? collectProviderModels(gateway).map(model => model.id) : []);
        const removed = collectGroupModelIds(previousGateway, existingAll).filter(model => !nextIds.has(model));
        if (removed.length) {
          const { resources } = await readCatalog(this.home, ["identity"]);
          const references = resources.flatMap(row =>
            row.kind === "identity" && row.gateway === id && row.model && removed.includes(row.model)
              ? [{ modelId: row.model, identityId: row.id, name: row.name }] : []);
          if (references.length) throw failedPrecondition("仍有身份使用即将下架的模型，请先修改身份绑定。",
            { code: "GATEWAY_IN_USE", gatewayId: id, references });
        }
      }
      if (previousGateway && isProviderGateway(previousGateway) && isGatewayGroup(gateway)) {
        const refs = findReferencingGroups(id, existingAll);
        if (refs.length > 0) {
          throw failedPrecondition(
            `该供应商正被模型组（${refs.join("、")}）引用，不能修改类型；请先从对应模型组移除该路线。`,
            { code: "GATEWAY_PROTOCOL_IN_USE", referencedBy: refs },
          );
        }
      }
      if (previousGateway && isGatewayGroup(previousGateway) !== isGatewayGroup(gateway) && this.hasActiveExportKeys?.(id)) {
        throw failedPrecondition(
          "该网关存在有效的导出 Key，不能直接更改资源类型；请先吊销相关导出 Key。",
          { code: "GATEWAY_EXPORT_KEYS_IN_USE" },
        );
      }
      const tags = requestedTags ?? this.userTags(gateway, await this.tagStore());
      const { proxyAuth, proxyAuthConfigured } = await this.settings.prepareProviderProxy(id, { ...params, pastedAuth });
      const managementPatch = managementKey ?? (clearManagement ? null : undefined);
      const needsCommit = keyDigest !== undefined || clearApiKey || proxyAuth !== undefined || managementPatch !== undefined || requestedTags !== undefined;
      let status: VaultStatus | undefined;
      if (!needsCommit) [status] = await this.core<VaultStatus[]>("gateway.status", { gatewayIds: [id] });
      gateway.tags = [];
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      await writeJsonAtomic(path.name, gateway.document);
      if (needsCommit) {
        try {
          status = await this.core<VaultStatus>("gateway.commit", {
            gatewayId: id,
            ...(keyDigest !== undefined ? { digest: keyDigest } : {}),
            ...(apiKey !== undefined ? { apiKey } : {}),
            ...(managementPatch !== undefined ? { managementKey: managementPatch } : {}),
            ...(proxyAuth !== undefined ? { proxyAuth } : {}),
            ...(requestedTags !== undefined ? { userTags: requestedTags } : {}),
            clearApiKey,
          });
        } catch (error) {
          try {
            if (previous) await writeBytesAtomic(path.name, previous);
            else await rm(path.name, { force: true });
          } catch {
            throw failedPrecondition("Credential save failed and the previous gateway document could not be restored.", { gatewayId: id });
          }
          throw error;
        }
      }
      this.advanceQuotaGeneration(id);
      this.health.reset(id);
      const catalogChanged = destinationChanged || apiKey !== undefined || clearApiKey || proxyAuth !== undefined;
      if (catalogChanged) await this.clearModelCache(id);
      const cache = catalogChanged ? undefined : await this.cache.readAll();
      const managementKeyConfigured = managementPatch === undefined ? previousManagementConfigured : managementPatch !== null;
      return { ...this.listItem(gateway, tags, await this.checkSubscriptionStatus(gateway, status), proxyAuthConfigured,
        cache, true), ...(isOpenRouterManagementGateway(gateway) && { managementKeyConfigured }) };
    });
  }

  async delete(id: string, revoke: () => Promise<void>): Promise<{ removed: true }> {
    return this.serial(id, async () => {
      const path = await this.file(id);
      const previous = path.exists && savedGateway(id, path.name, await readFile(path.name));
      if (previous) assertManagedGateway(previous);
      const catalog = await this.readAllGateways();
      const refs = findReferencingGroups(id, catalog);
      if (refs.length > 0) {
        throw failedPrecondition(
          `该供应商正被模型组（${refs.join("、")}）引用，请先从对应模型组移除该路线后再删除。`,
          { code: "GATEWAY_IN_USE", referencedBy: refs },
        );
      }
      this.advanceQuotaGeneration(id);
      await revoke();
      if (await this.readManagementKey(id)) await this.setManagementKey(id);
      await this.settings.forgetProviderProxyAuth(id);
      await this.core("gateway.forget", { gatewayId: id });
      if (path.exists) {
        await rm(path.name, { force: true });
        await this.core("tags.remove", { kind: "gateway", id }).catch(() => undefined);
      }
      this.health.reset(id);
      await this.clearModelCache(id);
      return { removed: true };
    });
  }

  async resetHealth(id: string) {
    const gateway = await this.read(id).catch(() => undefined);
    if (gateway) assertManagedGateway(gateway);
    if (gateway && isGatewayGroup(gateway)) {
      const resetIds = Array.from(new Set(groupRoutes(gateway).map((r) => r.gatewayId)));
      for (const targetId of resetIds) this.health.reset(targetId);
      return { gatewayId: id, health: this.health.reset(id), resetIds };
    }
    return { gatewayId: id, health: this.health.reset(id) };
  }

  private async file(id: string, create = false) {
    const dir = await fileInfo(this.dir);
    if (dir && !dir.isDirectory()) throw invalidArgument("Expected a gateway resource directory.");
    const name = join(this.dir, checkId(id) + ".json");
    const info = dir && await fileInfo(name);
    if (info && create) throw alreadyExists("Gateway configuration already exists.");
    if (info && !info.isFile()) throw invalidArgument("Expected a regular gateway document.");
    return { name, exists: info !== undefined };
  }

  private async resolveProviderApiKeyForDraft(id: string | undefined, gateway: ProviderGateway, rawApiKey: string | undefined) {
    const suppliedKey = gateway.authMode === "none" ? undefined : normalizeApiKey(rawApiKey);
    const usedInputKey = Boolean(suppliedKey);
    const resolveKey = async () => {
      const saved = id ? await this.read(id).catch(() => undefined) : undefined;
      const matchesSaved = Boolean(saved && sameDestination(saved, gateway));
      const cacheGeneration = id ? this.modelCacheGenerations.get(id) : undefined;
      if (!suppliedKey && gateway.authMode !== "none") {
        if (!saved) throw keyMissing();
        if (!matchesSaved) throw keyDestinationChanged();
        return { apiKey: await this.authorizedKey(gateway), matchesSaved, usedInputKey, cacheGeneration };
      }
      return { apiKey: suppliedKey, matchesSaved, usedInputKey, cacheGeneration };
    };
    return id ? this.serial(id, resolveKey) : resolveKey();
  }

  async test(params: TestGatewayInput): Promise<GatewayTestResult> {
    const { id } = params;
    if (id) await this.assertEditableId(id);
    const { gateway, pastedAuth } = draftGateway(id ?? "draft", params.document);
    if (params.requireChatCompletion && !isGatewayGroup(gateway)) {
      throw invalidArgument("Chat Completions verification requires a model group with explicit route models.");
    }
    if (isGatewayGroup(gateway)) {
      return probeModelGroup(
        gateway,
        await this.readProviderMap(),
        (targetId, proto) => this.authorizedRouteTarget(targetId, proto),
        params.model?.trim() || undefined,
        params.requireChatCompletion,
        params.protocol,
        this.adapters,
      );
    }
    const proxyInput = {
      id, proxyUsername: params.proxyUsername, proxyPassword: params.proxyPassword, pastedAuth,
    };
    const model = params.model?.trim() || undefined;
    if (gateway.authMode === "subscription") {
      if (!id) throw subscriptionRequired();
      const { apiKey, proxy, refreshAccessToken } = await this.serial(id, async () => {
        const saved = await this.read(id);
        if (!isProviderGateway(saved) || saved.authMode !== "subscription" || saved.subscriptionTarget !== gateway.subscriptionTarget) {
          throw subscriptionRequired();
        }
        await this.subscriptions.requireSubscriptionTarget(gateway);
        const proxy = await this.settings.resolveEffectiveProxy(gateway, proxyInput);
        return this.authorizeSubscription(gateway, { proxy });
      });
      return probeUpstream(projectProviderEndpoint(gateway, params.protocol), apiKey, model, undefined, proxy, refreshAccessToken);
    }
    const { apiKey } = await this.resolveProviderApiKeyForDraft(id, gateway, params.apiKey);
    const proxy = await this.settings.resolveEffectiveProxy(gateway, proxyInput);
    const protocols = params.protocol ? [params.protocol] : getProviderNativeProtocols(gateway);
    const sharedAuthChecks: ProbeAuthChecks = new Map();
    const probe = async (protocol: GatewayProtocol) => {
      const endpoint = projectProviderEndpoint(gateway, protocol);
      return probeUpstream(endpoint, apiKey, model, undefined, proxy, undefined, false, await this.adapters.resolve(endpoint), sharedAuthChecks);
    };
    if (protocols.length === 1) return probe(protocols[0]);
    const started = performance.now();
    const protocolResults = await Promise.all(protocols.map(async protocol => ({ ...await probe(protocol), protocol })));
    const failure = protocolResults.find(result => result.authRejected === true) ?? protocolResults.find(result => !result.ok);
    const { protocol: _protocol, ...summary } = failure ?? protocolResults.find(result => !result.authVerified) ?? protocolResults[0];
    return { ...summary, latencyMs: Math.round(performance.now() - started), protocolResults };
  }

  async listModels(params: ListModelsInput): Promise<GatewayModelListResult> {
    const { id } = params;
    let gateway: Gateway;
    let pastedAuth: ProviderProxyAuthInput["pastedAuth"];
    if (params.document !== undefined) {
      if (id) await this.assertEditableId(id);
      ({ gateway, pastedAuth } = draftGateway(id ?? "draft", params.document));
    } else if (id) {
      gateway = await this.serial(id, () => this.read(id));
    } else throw invalidArgument("Either a gateway id or document is required.");
    assertManagedGateway(gateway);
    if (isGatewayGroup(gateway)) {
      throw invalidArgument("Refreshing upstream models applies to provider gateways, not model groups.");
    }
    const protocol = params.protocol ?? gateway.protocol;
    const endpoint = projectProviderEndpoint(gateway, protocol);
    if (gateway.authMode === "subscription") return {
      ok: false, protocol, adapterId: gateway.subscriptionTarget ?? "", models: [], latencyMs: 0,
      errorCode: "SUBSCRIPTION_MODELS_UNSUPPORTED", error: "订阅模式不依赖上游 /v1/models 列表，请直接填写默认模型或模型映射。",
    };

    const adapter = await this.adapters.resolve(endpoint);
    if (!adapter) {
      return {
        ok: false, protocol, adapterId: gateway.adapter ?? "", models: [], latencyMs: 0,
        errorCode: "ADAPTER_NOT_FOUND", error: `未找到所选供应商适配器「${gateway.adapter ?? ""}」，请检查本机适配器库或插件，也可改选内置适配器。`,
      };
    }
    const { apiKey, matchesSaved, usedInputKey, cacheGeneration } = await this.resolveProviderApiKeyForDraft(id, gateway, params.apiKey);
    const proxy = await this.settings.resolveEffectiveProxy(gateway, {
      id, proxyUsername: params.proxyUsername, proxyPassword: params.proxyPassword, pastedAuth,
    });
    const usedInputProxy = Boolean(params.proxyUsername || params.proxyPassword || pastedAuth);

    const result = await fetchUpstreamModels(endpoint, adapter, apiKey, proxy, params.timeoutMs);
    if (result.ok && !result.truncated && id && matchesSaved && !usedInputKey && !usedInputProxy && result.fetchedAt) {
      await this.serial(id, async () => {
        const current = await this.read(id).catch(() => undefined);
        if (current && this.modelCacheGenerations.get(id) === cacheGeneration && sameDestination(current, gateway)) {
          await this.cache.write(id, {
            count: result.models.length, fetchedAt: result.fetchedAt!, adapterId: result.adapterId, models: result.models,
          }, protocol === gateway.protocol ? undefined : protocol);
        }
      });
    }
    return { ...result, protocol };
  }
}
