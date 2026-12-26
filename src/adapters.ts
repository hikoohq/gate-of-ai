import {
  forbidden,
  GATEWAY_PROVIDER_ADAPTER_CAPABILITY,
  isExecutableGatewayProtocol,
  isProviderUpstreamProtocol,
  invalidArgument,
  type CapabilityProviderInfo,
  type PluginHostBridge,
  type PluginLogger,
  type ProviderAdapterGatewaySnapshot,
  type ProviderErrorClassification,
  type ProviderModelListParseResult,
  type ProviderRequestPlan,
} from "@hikoo-core/ai-law-contracts";
import type { ProviderGateway } from "@hikoo-core/ai-scroll-spec";
import { nonEmptyStringSchema, z } from "@hikoo-core/ai-tide-core";
import type { PluginEventBus } from "@hikoo-core/ai-tide-core/plugin";
import {
  defaultClassifyHttpError,
  FORBIDDEN_PLAN_HEADERS,
  FORBIDDEN_TRANSPORT_HEADERS,
  HEADER_TOKEN,
  redactSecrets,
  sanitizeResponseHeadersForAdapter,
} from "./adapter-http.js";
import {
  BUILTIN_ADAPTERS, BUILTIN_BY_ID, builtinAdapterFor, defaultAdapterIdForProtocol,
} from "./provider-adapters/index.js";
import { BaseProviderAdapter, type AdapterGateway, type AdapterHttpResponse, type AdapterRequestPlan, type ResolvedProviderAdapter } from "./provider-adapters/base.js";
import { catalogRecord, normalizeRemoteModels } from "./provider-adapters/catalog-parse.js";
import { OPENCODE_GO_ADAPTER, isLegacyOpenCodeGo, type ProviderAdapterInfo, type QuotaAdapterGateway } from "./contract.js";
import type { LocalAdapterStore } from "./local-adapters.js";

const ADAPTER_RPC_TIMEOUT_MS = 5_000;
export type { AdapterHeaderContext, AdapterHttpResponse, AdapterRequestPlan, ResolvedProviderAdapter } from "./provider-adapters/base.js";

function withTimeout<T>(work: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

const egressSchema = z.object({
  categoryId: nonEmptyStringSchema,
  label: nonEmptyStringSchema,
  domains: z.array(nonEmptyStringSchema),
  defaultRoute: z.enum(["direct", "system"]).optional(),
});

function parseOptionalHttpUrl(raw: unknown, httpsOnly = false): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const parsed = new URL(raw.trim());
    const validProtocol = httpsOnly ? parsed.protocol === "https:" : (parsed.protocol === "http:" || parsed.protocol === "https:");
    if (validProtocol && !parsed.username && !parsed.password && !parsed.search && !parsed.hash) {
      return parsed.href.replace(/\/+$/, "");
    }
  } catch {
    // ignore malformed optional URL
  }
  return undefined;
}

function parseProtocolUrls<Protocol extends string>(
  value: unknown, isProtocol: (key: unknown) => key is Protocol,
): Partial<Record<Protocol, string>> | undefined {
  const record = catalogRecord(value);
  if (!record) return undefined;
  const urls: Partial<Record<Protocol, string>> = {};
  for (const [key, raw] of Object.entries(record)) {
    if (!isProtocol(key)) continue;
    const url = parseOptionalHttpUrl(raw);
    if (url) urls[key] = url;
  }
  return Object.keys(urls).length ? urls : undefined;
}

const VALID_QUOTA_MODES: ReadonlySet<string> = new Set(["balance-api", "rate-limit-headers", "manual-only"]);

function validateExternalInfo(raw: unknown): ProviderAdapterInfo | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!id || !/^[a-z0-9][a-z0-9._/-]{0,127}$/.test(id) || !name) return undefined;
  if (!Array.isArray(obj.supportedProtocols) || obj.supportedProtocols.length === 0) return undefined;
  const supportedProtocols = obj.supportedProtocols.filter(isExecutableGatewayProtocol);
  if (supportedProtocols.length === 0) return undefined;
  const defaultEnabledProtocols = Array.isArray(obj.defaultEnabledProtocols)
    ? [...new Set(obj.defaultEnabledProtocols.filter(isExecutableGatewayProtocol).filter(protocol => supportedProtocols.includes(protocol)))]
    : undefined;
  const caps = obj.capabilities && typeof obj.capabilities === "object" && !Array.isArray(obj.capabilities)
    ? (obj.capabilities as Record<string, unknown>)
    : {};
  const defaultUpstreamUrl = parseOptionalHttpUrl(obj.defaultUpstreamUrl);
  const protocolUpstreamUrls = parseProtocolUrls(obj.protocolUpstreamUrls, isExecutableGatewayProtocol);
  const upstreamProtocolUrls = parseProtocolUrls(obj.upstreamProtocolUrls, isProviderUpstreamProtocol);
  let regionalEndpoints: ProviderAdapterInfo["regionalEndpoints"];
  if (Array.isArray(obj.regionalEndpoints)) {
    const regions = obj.regionalEndpoints.slice(0, 12).flatMap((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
      const row = entry as Record<string, unknown>;
      const regionId = typeof row.id === "string" ? row.id.trim() : "";
      const label = typeof row.label === "string" ? row.label.trim() : "";
      const upstreamUrl = parseOptionalHttpUrl(row.upstreamUrl);
      if (!regionId || !label || !upstreamUrl) return [];
      const regionProtoUrls = parseProtocolUrls(row.protocolUpstreamUrls, isExecutableGatewayProtocol);
      return [{ id: regionId, label, upstreamUrl, ...(regionProtoUrls ? { protocolUpstreamUrls: regionProtoUrls } : {}) }];
    });
    if (regions.length > 0) regionalEndpoints = regions;
  }
  const quotaMode = typeof obj.quotaMode === "string" && VALID_QUOTA_MODES.has(obj.quotaMode)
    ? (obj.quotaMode as ProviderAdapterInfo["quotaMode"])
    : undefined;
  const consoleUrl = parseOptionalHttpUrl(obj.consoleUrl, true);
  const defaultAuthMode = obj.defaultAuthMode === "none" || obj.defaultAuthMode === "api-key" ? obj.defaultAuthMode : undefined;
  const rawDefaultAuthHeader = typeof obj.defaultAuthHeader === "string" ? obj.defaultAuthHeader.trim() : "";
  const defaultAuthHeader =
    rawDefaultAuthHeader &&
    HEADER_TOKEN.test(rawDefaultAuthHeader) &&
    !FORBIDDEN_TRANSPORT_HEADERS.has(rawDefaultAuthHeader.toLowerCase())
      ? rawDefaultAuthHeader
      : undefined;
  const defaultAuthPrefix = typeof obj.defaultAuthPrefix === "string" && !/[\x00\r\n]/.test(obj.defaultAuthPrefix)
    ? obj.defaultAuthPrefix
    : undefined;
  let defaultHeaders: Record<string, string> | undefined;
  if (obj.defaultHeaders && typeof obj.defaultHeaders === "object" && !Array.isArray(obj.defaultHeaders)) {
    const out: Record<string, string> = {};
    const authHeaderLower = defaultAuthHeader?.toLowerCase();
    for (const [rawKey, rawVal] of Object.entries(obj.defaultHeaders as Record<string, unknown>)) {
      const key = rawKey.trim();
      const lower = key.toLowerCase();
      if (
        !key ||
        !HEADER_TOKEN.test(key) ||
        typeof rawVal !== "string" ||
        /[\x00\r\n]/.test(rawVal) ||
        FORBIDDEN_PLAN_HEADERS.has(lower) ||
        (authHeaderLower && lower === authHeaderLower)
      ) {
        continue;
      }
      out[key] = rawVal;
    }
    if (Object.keys(out).length > 0) defaultHeaders = out;
  }
  const egress = egressSchema.safeParse(obj.egress);
  return {
    id,
    name,
    supportedProtocols,
    ...(defaultEnabledProtocols ? { defaultEnabledProtocols } : {}),
    ...(typeof obj.sharedAuthHeader === "boolean" ? { sharedAuthHeader: obj.sharedAuthHeader } : {}),
    ...(egress.success ? { egress: egress.data } : {}),
    ...(defaultUpstreamUrl ? { defaultUpstreamUrl } : {}),
    ...(protocolUpstreamUrls ? { protocolUpstreamUrls } : {}),
    ...(upstreamProtocolUrls ? { upstreamProtocolUrls } : {}),
    ...(regionalEndpoints ? { regionalEndpoints } : {}),
    ...(quotaMode ? { quotaMode } : {}),
    ...(consoleUrl ? { consoleUrl } : {}),
    ...(defaultAuthMode ? { defaultAuthMode } : {}),
    ...(defaultAuthHeader ? { defaultAuthHeader } : {}),
    ...(defaultAuthPrefix !== undefined ? { defaultAuthPrefix } : {}),
    ...(defaultHeaders ? { defaultHeaders } : {}),
    capabilities: {
      listModels: caps.listModels === true,
      queryQuota: caps.queryQuota === true,
      classifyError: caps.classifyError === true,
    },
  };
}

function declaresMethod(provider: CapabilityProviderInfo, method: string): boolean {
  const methods = provider.capability.methods;
  return methods === undefined || methods.includes(method);
}

function sanitizeGatewaySnapshot(gateway: AdapterGateway): ProviderAdapterGatewaySnapshot {
  return {
    id: gateway.id,
    name: gateway.name,
    protocol: gateway.protocol,
    upstreamUrl: gateway.upstreamUrl,
    authMode: gateway.authMode ?? "api-key",
    adapter: gateway.adapter,
    defaultModel: gateway.defaultModel,
  };
}

const providerErrorKinds: ReadonlySet<string> = new Set([
  "ok", "quota_exhausted", "rate_limited", "auth_error", "upstream_error", "client_error",
]);

class ExternalPluginAdapter extends BaseProviderAdapter {
  override readonly isExternal = true;
  override readonly pluginId: string;

  constructor(
    private readonly provider: CapabilityProviderInfo,
    info: ProviderAdapterInfo,
    private readonly host: PluginHostBridge,
    private readonly logger?: PluginLogger,
  ) {
    const queryQuota = info.capabilities.queryQuota
      && declaresMethod(provider, "providerAdapter.planQuotaQuery")
      && declaresMethod(provider, "providerAdapter.parseQuota");
    super({ ...info, source: "plugin", capabilities: { ...info.capabilities, queryQuota } });
    this.pluginId = provider.pluginId;

    if (queryQuota) {
      this.planQuotaQuery = gateway => this.call<ProviderRequestPlan | undefined>("providerAdapter.planQuotaQuery", {
        gateway: sanitizeGatewaySnapshot(gateway),
      });
      this.parseQuota = (gateway, response) => this.call("providerAdapter.parseQuota", {
        gateway: sanitizeGatewaySnapshot(gateway),
        response,
      });
    }
  }

  private call<T>(method: string, params: Record<string, unknown>): Promise<T> {
    if (!declaresMethod(this.provider, method)) {
      throw forbidden(`External adapter "${this.pluginId}" does not declare method "${method}".`);
    }
    return withTimeout(
      this.host.callCapability<T>(GATEWAY_PROVIDER_ADAPTER_CAPABILITY, method, params, { pluginId: this.pluginId }),
      ADAPTER_RPC_TIMEOUT_MS,
      `${method}(${this.pluginId})`,
    );
  }

  override async planListModels(gateway: AdapterGateway, cursor?: string): Promise<AdapterRequestPlan> {
    if (!this.info.capabilities.listModels) {
      throw invalidArgument(`Adapter "${this.info.id}" does not support listing upstream models.`);
    }
    return this.call<ProviderRequestPlan>("providerAdapter.planListModels", {
      gateway: sanitizeGatewaySnapshot(gateway),
      ...(cursor ? { cursor } : {}),
    });
  }

  override async parseModels(gateway: AdapterGateway, response: AdapterHttpResponse): Promise<ProviderModelListParseResult> {
    const parsed = catalogRecord(await this.call("providerAdapter.parseModels", {
      gateway: sanitizeGatewaySnapshot(gateway),
      response,
    }));
    if (!parsed) throw invalidArgument(`Adapter "${this.info.id}" returned an invalid model list parse result.`);
    if (!Array.isArray(parsed.models)) {
      throw invalidArgument(`Adapter "${this.info.id}" parseModels result is missing models array.`);
    }
    const nextCursor = typeof parsed.nextCursor === "string" ? parsed.nextCursor.trim() : "";
    return { models: normalizeRemoteModels(parsed.models), ...(nextCursor ? { nextCursor } : {}) };
  }

  override async classifyError(gateway: AdapterGateway, status: number, headers: Headers, bodySnippet: string): Promise<ProviderErrorClassification> {
    if (this.info.capabilities.classifyError && declaresMethod(this.provider, "providerAdapter.classifyError")) {
      try {
        const parsed = catalogRecord(await this.call("providerAdapter.classifyError", {
          gateway: sanitizeGatewaySnapshot(gateway),
          status,
          headers: sanitizeResponseHeadersForAdapter(headers),
          bodySnippet,
        }));
        if (typeof parsed?.kind === "string" && providerErrorKinds.has(parsed.kind) && typeof parsed.retryable === "boolean") {
          const delay = parsed.retryAfterMs;
          const retryAfterMs = typeof delay === "number" && Number.isFinite(delay) && delay > 0
            ? Math.max(1_000, Math.min(600_000, Math.round(delay))) : undefined;
          const message = typeof parsed.message === "string" ? parsed.message.slice(0, 240) : undefined;
          return {
            kind: parsed.kind as ProviderErrorClassification["kind"],
            retryable: parsed.retryable,
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
            ...(message ? { message } : {}),
          };
        }
      } catch (error) {
        this.logger?.warn(`External adapter "${this.pluginId}" classifyError failed: ${String(error)}`);
      }
    }
    return defaultClassifyHttpError(status, headers, bodySnippet);
  }
}

export class AdapterRegistry {
  private readonly infoCache = new Map<string, ProviderAdapterInfo | null>();
  private readonly pluginEpochs = new Map<string, number>();
  private globalEpoch = 0;

  constructor(
    private readonly host: PluginHostBridge,
    events: PluginEventBus,
    private readonly logger?: PluginLogger,
    private readonly localStore?: LocalAdapterStore,
  ) {
    const clearAll = () => this.invalidateAll();
    const clearOne = (payload: unknown) => {
      const pluginId = payload && typeof payload === "object" ? (payload as { pluginId?: unknown }).pluginId : undefined;
      if (typeof pluginId === "string" && pluginId) {
        this.pluginEpochs.set(pluginId, ++this.globalEpoch);
        this.infoCache.delete(pluginId);
      } else {
        clearAll();
      }
    };
    events.onTopic("throne.registry.changed", clearAll);
    events.onTopic("throne.plugin.updated", clearOne);
  }

  private invalidateAll(): void {
    this.globalEpoch++;
    this.pluginEpochs.clear();
    this.infoCache.clear();
  }

  dispose(): void {
    this.invalidateAll();
  }

  private async loadExternalInfo(provider: CapabilityProviderInfo): Promise<ProviderAdapterInfo | undefined> {
    if (this.infoCache.has(provider.pluginId)) {
      return this.infoCache.get(provider.pluginId) ?? undefined;
    }
    if (!declaresMethod(provider, "providerAdapter.info")) {
      this.infoCache.set(provider.pluginId, null);
      return undefined;
    }
    const startedAt = this.pluginEpochs.get(provider.pluginId) ?? this.globalEpoch;
    this.pluginEpochs.set(provider.pluginId, startedAt);
    try {
      const raw = await withTimeout(
        this.host.callCapability<unknown>(
          GATEWAY_PROVIDER_ADAPTER_CAPABILITY,
          "providerAdapter.info",
          {},
          { pluginId: provider.pluginId },
        ),
        ADAPTER_RPC_TIMEOUT_MS,
        `providerAdapter.info(${provider.pluginId})`,
      );
      if (this.pluginEpochs.get(provider.pluginId) !== startedAt) return undefined;
      const info = validateExternalInfo(raw);
      if (!info) {
        this.logger?.warn(`External gateway adapter "${provider.pluginId}" returned malformed info.`);
        this.infoCache.set(provider.pluginId, null);
        return undefined;
      }
      this.infoCache.set(provider.pluginId, info);
      return info;
    } catch (error) {
      if (this.pluginEpochs.get(provider.pluginId) !== startedAt) return undefined;
      this.logger?.warn(`Failed to query external gateway adapter "${provider.pluginId}": ${String(error)}`);
      return undefined;
    }
  }

  private async resolveExternalAdapters(): Promise<Map<string, ResolvedProviderAdapter>> {
    const providers = [...this.host.listCapabilityProviders(GATEWAY_PROVIDER_ADAPTER_CAPABILITY)]
      .sort((a, b) => (a.pluginId < b.pluginId ? -1 : a.pluginId > b.pluginId ? 1 : 0));
    const settled = await Promise.allSettled(providers.map(async (provider) => {
      const epoch = this.pluginEpochs.get(provider.pluginId) ?? this.globalEpoch;
      const info = await this.loadExternalInfo(provider);
      return { provider, epoch, info };
    }));
    const result = new Map<string, ResolvedProviderAdapter>();
    for (const item of settled) {
      if (item.status !== "fulfilled" || !item.value.info) continue;
      const { provider, epoch, info } = item.value;
      // An earlier result may have been invalidated while another provider was loading.
      if (this.pluginEpochs.get(provider.pluginId) !== epoch) continue;
      if (BUILTIN_BY_ID.has(info.id) || this.localStore?.get(info.id) || result.has(info.id)) {
        this.logger?.warn(`Skipping external gateway adapter "${info.id}" from "${provider.pluginId}": ID collision.`);
        continue;
      }
      result.set(info.id, new ExternalPluginAdapter(provider, info, this.host, this.logger));
    }
    return result;
  }

  async listAdapters(): Promise<ProviderAdapterInfo[]> {
    await this.localStore?.reload();
    const external = await this.resolveExternalAdapters();
    return [
      ...BUILTIN_ADAPTERS.map((adapter) => ({ ...adapter.info })),
      ...(this.localStore?.list().map((adapter) => ({ ...adapter.info })) ?? []),
      ...[...external.values()].map((adapter) => ({ ...adapter.info })),
    ];
  }

  async resolve(gateway: ProviderGateway): Promise<ResolvedProviderAdapter | undefined> {
    const localOrBuiltin = this.builtin(gateway);
    if (localOrBuiltin) return localOrBuiltin;
    const external = await this.resolveExternalAdapters();
    return gateway.adapter ? external.get(gateway.adapter) : undefined;
  }

  builtin(gateway: Partial<Pick<ProviderGateway, "adapter" | "protocol">>): ResolvedProviderAdapter | undefined {
    return builtinAdapterFor({ adapter: gateway.adapter, protocol: gateway.protocol ?? "openai-chat" })
      ?? (gateway.adapter ? this.localStore?.get(gateway.adapter) : undefined);
  }

  builtinQuotaSupport(gateway: QuotaAdapterGateway): boolean | undefined {
    return isLegacyOpenCodeGo(gateway) || this.builtin(gateway)?.info.capabilities.queryQuota;
  }

  async resolveQuota(gateway: ProviderGateway): Promise<ResolvedProviderAdapter | undefined> {
    const adapter = await this.resolve(gateway);
    return !adapter?.planQuotaQuery && isLegacyOpenCodeGo(gateway) ? BUILTIN_BY_ID.get(OPENCODE_GO_ADAPTER) : adapter;
  }

  builtinInfo(gateway: Partial<Pick<ProviderGateway, "adapter" | "protocol">>): ProviderAdapterInfo | undefined {
    return this.builtin(gateway)?.info;
  }

  async classifyError(
    gateway: ProviderGateway,
    status: number,
    headers: Headers,
    bodySnippet: string,
    secrets: ReadonlyArray<string | undefined> = [],
  ): Promise<ProviderErrorClassification> {
    const adapter = await this.resolve(gateway) ?? BUILTIN_BY_ID.get(defaultAdapterIdForProtocol(gateway.protocol))!;
    return classifyWithAdapter(adapter, gateway, status, headers, bodySnippet, secrets);
  }
}

export async function classifyWithAdapter(
  adapter: ResolvedProviderAdapter, gateway: ProviderGateway, status: number, headers: Headers,
  bodySnippet: string, secrets: ReadonlyArray<string | undefined>,
): Promise<ProviderErrorClassification> {
  const safeHeaders = adapter.isExternal ? new Headers(sanitizeResponseHeadersForAdapter(headers, secrets)) : headers;
  const classified = await adapter.classifyError(gateway, status, safeHeaders, redactSecrets(bodySnippet, secrets));
  return classified.message
    ? { ...classified, message: redactSecrets(classified.message, secrets) }
    : classified;
}
