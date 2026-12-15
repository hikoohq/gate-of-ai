import type { LookupFunction } from "node:net";
import {
  forbidden,
  GATEWAY_PROVIDER_ADAPTER_CAPABILITY,
  invalidArgument,
  type CapabilityProviderInfo,
  type PluginHostBridge,
  type PluginLogger,
  type ProviderErrorClassification,
  type ProviderModelListParseResult,
  type ProviderRequestPlan,
} from "@hikoo-core/ai-law-contracts";
import type { GatewayProtocol, ProviderGateway } from "@hikoo-core/ai-scroll-spec";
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
  BUILTIN_ADAPTERS, BUILTIN_BY_ID, builtinAdapterFor, defaultAdapterIdForProtocol, normalizeRemoteModels,
} from "./adapter-presets.js";
import { OPENCODE_GO_ADAPTER, isLegacyOpenCodeGo, type ProviderAdapterInfo, type QuotaAdapterGateway } from "./contract.js";
import type { LocalAdapterStore } from "./local-adapters.js";

const ADAPTER_RPC_TIMEOUT_MS = 5_000;
const VALID_PROTOCOLS: ReadonlySet<string> = new Set([
  "openai-chat",
  "openai-responses",
  "anthropic-messages",
]);

export interface AdapterRequestPlan extends ProviderRequestPlan {
  authScheme?: "bearer";
}

export interface AdapterHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface ResolvedProviderAdapter {
  readonly info: ProviderAdapterInfo;
  readonly isExternal: boolean;
  readonly pluginId?: string;
  planListModels(gateway: ProviderGateway, cursor?: string): Promise<AdapterRequestPlan>;
  parseModels(gateway: ProviderGateway, response: AdapterHttpResponse): Promise<ProviderModelListParseResult>;
  planQuotaQuery?(gateway: ProviderGateway): Promise<AdapterRequestPlan | undefined>;
  resolveQuotaLookup?(url: string): Promise<LookupFunction>;
  parseQuota?(gateway: ProviderGateway, response: AdapterHttpResponse): Promise<unknown>;
  classifyError(
    gateway: ProviderGateway,
    status: number,
    headers: Headers,
    bodySnippet: string,
  ): Promise<ProviderErrorClassification>;
}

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

const VALID_QUOTA_MODES: ReadonlySet<string> = new Set(["balance-api", "rate-limit-headers", "manual-only"]);

function validateExternalInfo(raw: unknown): ProviderAdapterInfo | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!id || !/^[a-z0-9][a-z0-9._/-]{0,127}$/.test(id) || !name) return undefined;
  if (!Array.isArray(obj.supportedProtocols) || obj.supportedProtocols.length === 0) return undefined;
  const supportedProtocols = obj.supportedProtocols.filter(
    (p): p is GatewayProtocol => typeof p === "string" && VALID_PROTOCOLS.has(p),
  );
  if (supportedProtocols.length === 0) return undefined;
  const caps = obj.capabilities && typeof obj.capabilities === "object" && !Array.isArray(obj.capabilities)
    ? (obj.capabilities as Record<string, unknown>)
    : {};
  const defaultUpstreamUrl = parseOptionalHttpUrl(obj.defaultUpstreamUrl);
  let protocolUpstreamUrls: ProviderAdapterInfo["protocolUpstreamUrls"];
  if (obj.protocolUpstreamUrls && typeof obj.protocolUpstreamUrls === "object" && !Array.isArray(obj.protocolUpstreamUrls)) {
    const mapped: Partial<Record<GatewayProtocol, string>> = {};
    for (const [proto, val] of Object.entries(obj.protocolUpstreamUrls as Record<string, unknown>)) {
      if (!VALID_PROTOCOLS.has(proto)) continue;
      const clean = parseOptionalHttpUrl(val);
      if (clean) mapped[proto as GatewayProtocol] = clean;
    }
    if (Object.keys(mapped).length > 0) protocolUpstreamUrls = mapped;
  }
  let regionalEndpoints: ProviderAdapterInfo["regionalEndpoints"];
  if (Array.isArray(obj.regionalEndpoints)) {
    const regions = obj.regionalEndpoints.slice(0, 12).flatMap((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
      const row = entry as Record<string, unknown>;
      const regionId = typeof row.id === "string" ? row.id.trim() : "";
      const label = typeof row.label === "string" ? row.label.trim() : "";
      const upstreamUrl = parseOptionalHttpUrl(row.upstreamUrl);
      if (!regionId || !label || !upstreamUrl) return [];
      let regionProtoUrls: Partial<Record<GatewayProtocol, string>> | undefined;
      if (row.protocolUpstreamUrls && typeof row.protocolUpstreamUrls === "object" && !Array.isArray(row.protocolUpstreamUrls)) {
        const mapped: Partial<Record<GatewayProtocol, string>> = {};
        for (const [proto, val] of Object.entries(row.protocolUpstreamUrls as Record<string, unknown>)) {
          if (!VALID_PROTOCOLS.has(proto)) continue;
          const clean = parseOptionalHttpUrl(val);
          if (clean) mapped[proto as GatewayProtocol] = clean;
        }
        if (Object.keys(mapped).length > 0) regionProtoUrls = mapped;
      }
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
    ...(egress.success ? { egress: egress.data } : {}),
    ...(defaultUpstreamUrl ? { defaultUpstreamUrl } : {}),
    ...(protocolUpstreamUrls ? { protocolUpstreamUrls } : {}),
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

function sanitizeGatewaySnapshot(gateway: ProviderGateway) {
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

export class AdapterRegistry {
  private readonly infoCache = new Map<string, ProviderAdapterInfo | null>();

  constructor(
    private readonly host: PluginHostBridge,
    events: PluginEventBus,
    private readonly logger?: PluginLogger,
    private readonly localStore?: LocalAdapterStore,
  ) {
    const clearAll = () => this.infoCache.clear();
    const clearOne = (payload: unknown) => {
      const pluginId = payload && typeof payload === "object" ? (payload as { pluginId?: unknown }).pluginId : undefined;
      if (typeof pluginId === "string" && pluginId) this.infoCache.delete(pluginId);
      else this.infoCache.clear();
    };
    events.onTopic("throne.registry.changed", clearAll);
    events.onTopic("throne.plugin.updated", clearOne);
  }

  dispose(): void {
    this.infoCache.clear();
  }

  private async loadExternalInfo(provider: CapabilityProviderInfo): Promise<ProviderAdapterInfo | undefined> {
    if (this.infoCache.has(provider.pluginId)) {
      return this.infoCache.get(provider.pluginId) ?? undefined;
    }
    if (!declaresMethod(provider, "providerAdapter.info")) {
      this.infoCache.set(provider.pluginId, null);
      return undefined;
    }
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
      const info = validateExternalInfo(raw);
      if (!info) {
        this.logger?.warn(`External gateway adapter "${provider.pluginId}" returned malformed info.`);
        this.infoCache.set(provider.pluginId, null);
        return undefined;
      }
      this.infoCache.set(provider.pluginId, info);
      return info;
    } catch (error) {
      this.logger?.warn(`Failed to query external gateway adapter "${provider.pluginId}": ${String(error)}`);
      return undefined;
    }
  }

  private wrapExternal(provider: CapabilityProviderInfo, info: ProviderAdapterInfo): ResolvedProviderAdapter {
    const logger = this.logger;
    const queryQuota = info.capabilities.queryQuota
      && declaresMethod(provider, "providerAdapter.planQuotaQuery")
      && declaresMethod(provider, "providerAdapter.parseQuota");
    const call = <T>(method: string, params: Record<string, unknown>): Promise<T> => {
      if (!declaresMethod(provider, method)) {
        throw forbidden(`External adapter "${provider.pluginId}" does not declare method "${method}".`);
      }
      return withTimeout(
        this.host.callCapability<T>(
          GATEWAY_PROVIDER_ADAPTER_CAPABILITY,
          method,
          params,
          { pluginId: provider.pluginId },
        ),
        ADAPTER_RPC_TIMEOUT_MS,
        `${method}(${provider.pluginId})`,
      );
    };

    return {
      info: { ...info, source: "plugin", capabilities: { ...info.capabilities, queryQuota } },
      isExternal: true,
      pluginId: provider.pluginId,
      async planListModels(gateway, cursor) {
        if (!info.capabilities.listModels) {
          throw invalidArgument(`Adapter "${info.id}" does not support listing upstream models.`);
        }
        const raw = await call<unknown>("providerAdapter.planListModels", {
          gateway: sanitizeGatewaySnapshot(gateway),
          ...(cursor ? { cursor } : {}),
        });
        return raw as ProviderRequestPlan;
      },
      async parseModels(gateway, response) {
        const raw = await call<unknown>("providerAdapter.parseModels", {
          gateway: sanitizeGatewaySnapshot(gateway),
          response,
        });
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          throw invalidArgument(`Adapter "${info.id}" returned an invalid model list parse result.`);
        }
        const obj = raw as Record<string, unknown>;
        if (!Array.isArray(obj.models)) {
          throw invalidArgument(`Adapter "${info.id}" parseModels result is missing models array.`);
        }
        const nextCursor = typeof obj.nextCursor === "string" && obj.nextCursor.trim()
          ? obj.nextCursor.trim()
          : undefined;
        return {
          models: normalizeRemoteModels(obj.models),
          ...(nextCursor ? { nextCursor } : {}),
        };
      },
      ...(queryQuota ? {
        planQuotaQuery: (gateway: ProviderGateway) => call<ProviderRequestPlan>("providerAdapter.planQuotaQuery", {
          gateway: sanitizeGatewaySnapshot(gateway),
        }),
        parseQuota: (gateway: ProviderGateway, response: AdapterHttpResponse) => call<unknown>("providerAdapter.parseQuota", {
          gateway: sanitizeGatewaySnapshot(gateway),
          response,
        }),
      } : {}),
      async classifyError(gateway, status, headers, bodySnippet) {
        if (!info.capabilities.classifyError || !declaresMethod(provider, "providerAdapter.classifyError")) {
          return defaultClassifyHttpError(status, headers, bodySnippet);
        }
        try {
          const raw = await call<unknown>("providerAdapter.classifyError", {
            gateway: sanitizeGatewaySnapshot(gateway),
            status,
            headers: sanitizeResponseHeadersForAdapter(headers),
            bodySnippet,
          });
          if (raw && typeof raw === "object" && !Array.isArray(raw)) {
            const obj = raw as Record<string, unknown>;
            const validKinds = new Set(["ok", "quota_exhausted", "rate_limited", "auth_error", "upstream_error", "client_error"]);
            if (typeof obj.kind === "string" && validKinds.has(obj.kind) && typeof obj.retryable === "boolean") {
              const retryAfterMs = typeof obj.retryAfterMs === "number" && Number.isFinite(obj.retryAfterMs) && obj.retryAfterMs > 0
                ? Math.max(1_000, Math.min(600_000, Math.round(obj.retryAfterMs)))
                : undefined;
              const message = typeof obj.message === "string" ? obj.message.slice(0, 240) : undefined;
              return {
                kind: obj.kind as ProviderErrorClassification["kind"],
                retryable: obj.retryable,
                ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
                ...(message ? { message } : {}),
              };
            }
          }
        } catch (error) {
          logger?.warn(`External adapter "${provider.pluginId}" classifyError failed: ${String(error)}`);
        }
        return defaultClassifyHttpError(status, headers, bodySnippet);
      },
    };
  }

  private async resolveExternalAdapters(): Promise<Map<string, ResolvedProviderAdapter>> {
    const providers = [...this.host.listCapabilityProviders(GATEWAY_PROVIDER_ADAPTER_CAPABILITY)]
      .sort((a, b) => (a.pluginId < b.pluginId ? -1 : a.pluginId > b.pluginId ? 1 : 0));
    const settled = await Promise.allSettled(providers.map(async (provider) => ({
      provider,
      info: await this.loadExternalInfo(provider),
    })));
    const result = new Map<string, ResolvedProviderAdapter>();
    for (const item of settled) {
      if (item.status !== "fulfilled" || !item.value.info) continue;
      const { provider, info } = item.value;
      if (BUILTIN_BY_ID.has(info.id) || this.localStore?.get(info.id) || result.has(info.id)) {
        this.logger?.warn(`Skipping external gateway adapter "${info.id}" from "${provider.pluginId}": ID collision.`);
        continue;
      }
      result.set(info.id, this.wrapExternal(provider, info));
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
    const safeSnippet = redactSecrets(bodySnippet, secrets);
    const safeHeaders = adapter.isExternal
      ? new Headers(sanitizeResponseHeadersForAdapter(headers, secrets))
      : headers;
    const classified = await adapter.classifyError(gateway, status, safeHeaders, safeSnippet);
    return classified.message
      ? { ...classified, message: redactSecrets(classified.message, secrets) }
      : classified;
  }
}
