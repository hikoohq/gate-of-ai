import type { IncomingHttpHeaders } from "node:http";
import type { LookupFunction } from "node:net";
import type {
  ProviderAdapterGatewaySnapshot,
  ProviderAdapterHttpResponse,
  ProviderErrorClassification,
  ProviderModelListParseResult,
  ProviderRequestPlan,
} from "@hikoo-core/ai-law-contracts";
import type { GatewayProtocol, ProviderGateway } from "@hikoo-core/ai-scroll-spec";
import { defaultClassifyHttpError } from "../adapter-http.js";
import type { ProviderAdapterInfo } from "../contract.js";
import { parseOpenAiStyleModels } from "./catalog-parse.js";

export type AdapterGateway = Pick<ProviderGateway, keyof ProviderAdapterGatewaySnapshot>;
export type ConsoleGateway = Partial<Pick<ProviderGateway, "adapter" | "upstreamUrl">>;
export type AdapterHttpResponse = ProviderAdapterHttpResponse;

export interface AdapterRequestPlan extends ProviderRequestPlan {
  authScheme?: "bearer";
}

export interface AdapterHeaderContext {
  clientHeaders?: IncomingHttpHeaders;
  hasBody?: boolean;
  authScheme?: "bearer";
}

export interface ResolvedProviderAdapter {
  readonly info: ProviderAdapterInfo;
  readonly isExternal: boolean;
  readonly pluginId?: string;
  resolveEndpoint(gateway: ProviderGateway, models?: boolean): string;
  resolveConsoleUrl(gateway: ConsoleGateway): string | undefined;
  buildHeaders(gateway: ProviderGateway, context?: AdapterHeaderContext): Record<string, string> | undefined;
  transformRequestBody?(gateway: ProviderGateway, body: Record<string, unknown>, bridged?: boolean): Record<string, unknown> | undefined;
  planListModels(gateway: AdapterGateway, cursor?: string): Promise<AdapterRequestPlan>;
  parseModels(gateway: AdapterGateway, response: AdapterHttpResponse): Promise<ProviderModelListParseResult>;
  planQuotaQuery?(gateway: AdapterGateway): Promise<AdapterRequestPlan | undefined>;
  parseQuota?(gateway: AdapterGateway, response: AdapterHttpResponse): Promise<unknown>;
  resolveQuotaLookup?(url: string): Promise<LookupFunction>;
  classifyError(gateway: AdapterGateway, status: number, headers: Headers, bodySnippet: string): Promise<ProviderErrorClassification>;
}

const inferencePaths: Record<GatewayProtocol, string> = {
  "openai-chat": "/chat/completions",
  "openai-responses": "/responses",
  "anthropic-messages": "/messages",
};

export function stripSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

export function anthropicBase(upstreamUrl: string): string {
  return upstreamUrl.endsWith("/v1") ? upstreamUrl : `${upstreamUrl}/v1`;
}

export function resolveProtocolBase(upstreamUrl: string, protocol?: GatewayProtocol): string {
  const base = stripSlash(upstreamUrl);
  return protocol === "anthropic-messages" ? anthropicBase(base) : base;
}

export function resolveProviderEndpoint({ protocol, upstreamUrl }: Pick<ProviderGateway, "protocol" | "upstreamUrl">, models = false): string {
  return resolveProtocolBase(upstreamUrl, protocol) + (models ? "/models" : inferencePaths[protocol]);
}

export function bearerOverride(gateway: Pick<ProviderGateway, "protocol">): Pick<AdapterRequestPlan, "authScheme"> {
  return gateway.protocol === "anthropic-messages" ? { authScheme: "bearer" } : {};
}

export function getRequestPlan(gateway: AdapterGateway, pathname: string, query?: Record<string, string>): AdapterRequestPlan {
  const url = new URL(gateway.upstreamUrl);
  url.pathname = pathname;
  url.search = new URLSearchParams(query).toString();
  return { url: url.href, method: "GET", includeAuth: true, ...bearerOverride(gateway) };
}

export function planOfficialBalance(
  gateway: AdapterGateway, origins: readonly [string, ...string[]], path: string, billingOrigin = origins[0],
): AdapterRequestPlan | undefined {
  if (!origins.includes(new URL(gateway.upstreamUrl).origin)) return undefined;
  return { url: billingOrigin + path, method: "GET", includeAuth: true, ...bearerOverride(gateway) };
}

export type BuiltinAdapterSpec = Omit<ProviderAdapterInfo, "source" | "defaultEnabledProtocols" | "egress" | "capabilities"> & {
  egressDomains: readonly string[];
  egressLabel?: string;
  egressDefaultRoute?: "direct" | "system";
  listModels?: boolean;
};

export function validateConsoleUrl(value: string | undefined): string | undefined {
  if (!value || !/^https:\/\//i.test(value) || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return !url.username && !url.password ? value : undefined;
}

export function builtinAdapterInfo(spec: BuiltinAdapterSpec, queryQuota = false): ProviderAdapterInfo {
  const { egressDomains, egressLabel, egressDefaultRoute, listModels, ...metadata } = spec;
  const enabled = metadata.supportedProtocols.filter(protocol => metadata.protocolUpstreamUrls?.[protocol] !== undefined);
  return {
    ...metadata,
    source: "builtin",
    ...(enabled.length > 1 ? { defaultEnabledProtocols: enabled } : {}),
    capabilities: { listModels: listModels !== false, queryQuota, classifyError: true },
    egress: {
      categoryId: metadata.id,
      label: egressLabel ?? metadata.name,
      domains: [...egressDomains],
      ...(egressDefaultRoute ? { defaultRoute: egressDefaultRoute } : {}),
    },
  };
}

export interface BaseProviderAdapter {
  planQuotaQuery?(gateway: AdapterGateway): Promise<AdapterRequestPlan | undefined>;
  parseQuota?(gateway: AdapterGateway, response: AdapterHttpResponse): Promise<unknown>;
  resolveQuotaLookup?(url: string): Promise<LookupFunction>;
  transformRequestBody?(gateway: ProviderGateway, body: Record<string, unknown>, bridged?: boolean): Record<string, unknown> | undefined;
}

export abstract class BaseProviderAdapter implements ResolvedProviderAdapter {
  readonly isExternal: boolean = false;
  declare readonly pluginId?: string;

  constructor(readonly info: ProviderAdapterInfo) {
    // Callers also copy registered adapters to override individual hooks.
    for (const name of [
      "resolveEndpoint", "resolveConsoleUrl", "buildHeaders", "transformRequestBody", "planListModels",
      "parseModels", "planQuotaQuery", "parseQuota", "resolveQuotaLookup", "classifyError",
    ] as const) {
      const hook = this[name];
      if (typeof hook === "function") Object.assign(this, { [name]: hook.bind(this) });
    }
  }

  resolveEndpoint(gateway: ProviderGateway, models = false): string {
    return resolveProviderEndpoint(gateway, models);
  }

  resolveConsoleUrl(_gateway: ConsoleGateway): string | undefined {
    return validateConsoleUrl(this.info.consoleUrl);
  }

  buildHeaders(_gateway: ProviderGateway, _context?: AdapterHeaderContext): Record<string, string> | undefined {
    return undefined;
  }

  async planListModels(gateway: AdapterGateway, _cursor?: string): Promise<AdapterRequestPlan> {
    return {
      url: `${this.resolveModelsBase(gateway.upstreamUrl, gateway.protocol)}/models`,
      method: "GET",
      includeAuth: true,
      ...(!this.info.sharedAuthHeader && bearerOverride(gateway)),
    };
  }

  async parseModels(_gateway: AdapterGateway, response: AdapterHttpResponse): Promise<ProviderModelListParseResult> {
    return parseOpenAiStyleModels(response.body);
  }

  async classifyError(_gateway: AdapterGateway, status: number, headers: Headers, bodySnippet: string): Promise<ProviderErrorClassification> {
    return defaultClassifyHttpError(status, headers, bodySnippet);
  }

  protected resolveModelsBase(upstreamUrl: string, protocol?: GatewayProtocol): string {
    return resolveProtocolBase(upstreamUrl, protocol);
  }
}
