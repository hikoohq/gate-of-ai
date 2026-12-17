import type { ProviderModelListParseResult, ProviderUpstreamProtocol } from "@hikoo-core/ai-law-contracts";
import { resolveProviderProtocolEndpoints, type ProviderGateway } from "@hikoo-core/ai-scroll-spec";
import { isOpenCodeGoUpstream, openCodeGoBaseUrl, OPENCODE_GO_ADAPTER, OPENCODE_SESSION_HEADER } from "../../contract.js";
import { parseOpenCodeGoQuota } from "../../quota-parsers.js";
import { BaseProviderAdapter, builtinAdapterInfo, type AdapterGateway, type AdapterHeaderContext, type AdapterHttpResponse, type AdapterRequestPlan } from "../base.js";
import { catalogRecord, normalizeRemoteModels, readOpenAiStyleCatalog } from "../catalog-parse.js";

const goBase = "https://opencode.ai/inference/go";
export const OPENCODE_GO_PROTOCOL_SUFFIXES: Record<ProviderUpstreamProtocol, string> = {
  "openai-chat": "/openai/v1",
  "openai-responses": "/openai/v1",
  "anthropic-messages": "/anthropic/v1",
  "google-gemini": "/google/v1beta",
};

export function resolveProtocolBaseUrl(upstreamUrl: string, protocol: ProviderUpstreamProtocol): string {
  return openCodeGoBaseUrl(upstreamUrl) + OPENCODE_GO_PROTOCOL_SUFFIXES[protocol];
}

const protocolUpstreamUrls = {
  "openai-chat": resolveProtocolBaseUrl(goBase, "openai-chat"),
  "openai-responses": resolveProtocolBaseUrl(goBase, "openai-responses"),
  "anthropic-messages": resolveProtocolBaseUrl(goBase, "anthropic-messages"),
};

const protocolByApi = new Map<string, ProviderUpstreamProtocol>([
  ["chat-completions", "openai-chat"],
  ["responses", "openai-responses"],
  ["messages", "anthropic-messages"],
  ["interactions", "google-gemini"],
  ["generate-content", "google-gemini"],
]);
const nonChatApis = new Set(["embeddings", "systemone", "audio", "image", "moderation"]);

function protocolFromBaseUrls(api: Record<string, unknown> | undefined): ProviderUpstreamProtocol | undefined {
  const protocols = new Set<ProviderUpstreamProtocol>();
  for (const entry of Object.values(api ?? {})) {
    const base = catalogRecord(entry)?.base_url;
    if (typeof base !== "string" || !URL.canParse(base)) continue;
    const pathname = new URL(base).pathname.replace(/\/+$/, "");
    if (/\/openai(?:\/v1)?$/.test(pathname)) return undefined;
    if (/\/anthropic(?:\/v1)?$/.test(pathname)) protocols.add("anthropic-messages");
    if (/\/google(?:\/v1beta|\/v1)?$/.test(pathname)) protocols.add("google-gemini");
  }
  return protocols.size === 1 ? protocols.values().next().value : undefined;
}

function modelFromCatalog(raw: unknown): Record<string, unknown>[] {
  const row = catalogRecord(raw);
  if (!row) return [];
  const api = catalogRecord(row.api);
  const declared = new Set<ProviderUpstreamProtocol>();
  for (const name of Object.keys(api ?? {})) {
    const protocol = protocolByApi.get(name);
    if (protocol) declared.add(protocol);
  }
  const recommendedApi = typeof row.recommended_api === "string" ? row.recommended_api : "";
  if (row.type !== undefined) {
    if (typeof row.type !== "string" || row.type.trim().toLowerCase() !== "chat") return [];
  } else if (nonChatApis.has(recommendedApi) || api && declared.size === 0) {
    return [];
  }

  const recommendedProtocol = protocolByApi.get(recommendedApi)
    ?? (declared.size === 1 ? declared.values().next().value : undefined)
    ?? (declared.size === 0 ? protocolFromBaseUrls(api) : undefined);
  const supportedProtocols = recommendedProtocol ? [recommendedProtocol, ...declared] : [...declared];
  return [{ ...row, recommendedProtocol, supportedProtocols }];
}

export class OpenCodeGoAdapter extends BaseProviderAdapter {
  constructor() {
    super(builtinAdapterInfo({
      id: OPENCODE_GO_ADAPTER,
      name: "OpenCode Go",
      egressDomains: ["opencode.ai"],
      supportedProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
      defaultUpstreamUrl: protocolUpstreamUrls["openai-chat"],
      protocolUpstreamUrls,
      upstreamProtocolUrls: { ...protocolUpstreamUrls, "google-gemini": resolveProtocolBaseUrl(goBase, "google-gemini") },
      defaultAuthMode: "api-key",
      defaultAuthHeader: "Authorization",
      defaultAuthPrefix: "Bearer ",
      sharedAuthHeader: true,
      defaultHeaders: { [OPENCODE_SESSION_HEADER]: "" },
    }, true));
  }

  override resolveEndpoint(gateway: ProviderGateway, models = false): string {
    if (!isOpenCodeGoUpstream(gateway.upstreamUrl)) return super.resolveEndpoint(gateway, models);
    return super.resolveEndpoint({ ...gateway, upstreamUrl: resolveProtocolBaseUrl(gateway.upstreamUrl, gateway.protocol) }, models);
  }

  override buildHeaders(_gateway: ProviderGateway, context?: AdapterHeaderContext): Record<string, string> | undefined {
    const session = context?.clientHeaders?.[OPENCODE_SESSION_HEADER];
    return typeof session === "string" && session.trim() ? { [OPENCODE_SESSION_HEADER]: session } : undefined;
  }

  override async planListModels(gateway: AdapterGateway): Promise<AdapterRequestPlan> {
    return { url: `${openCodeGoBaseUrl(gateway.upstreamUrl)}/v1/models`, method: "GET", includeAuth: true };
  }

  override async parseModels(_gateway: AdapterGateway, { body }: AdapterHttpResponse): Promise<ProviderModelListParseResult> {
    return { models: normalizeRemoteModels(readOpenAiStyleCatalog(body).rows.flatMap(modelFromCatalog)) };
  }

  override async planQuotaQuery(gateway: AdapterGateway & Pick<ProviderGateway, "endpoints">): Promise<AdapterRequestPlan> {
    const target = resolveProviderProtocolEndpoints(gateway).find(endpoint => isOpenCodeGoUpstream(endpoint.upstreamUrl));
    return { url: `${openCodeGoBaseUrl(target?.upstreamUrl ?? gateway.upstreamUrl)}/v1/usage`, method: "GET", includeAuth: true };
  }

  override async parseQuota(_gateway: AdapterGateway, response: AdapterHttpResponse) {
    return parseOpenCodeGoQuota(response);
  }
}
