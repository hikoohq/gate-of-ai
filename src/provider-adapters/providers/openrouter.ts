import type { ProviderGateway } from "@hikoo-core/ai-scroll-spec";
import { parseOpenRouterQuota } from "../../quota-parsers.js";
import { BaseProviderAdapter, builtinAdapterInfo, bearerOverride, stripSlash, type AdapterGateway, type AdapterHttpResponse, type AdapterRequestPlan } from "../base.js";

function normalizeOpenRouterUpstreamUrl(upstreamUrl: string): string {
  const base = stripSlash(upstreamUrl);
  return base === "https://openrouter.ai" || base === "https://openrouter.ai/api" ? "https://openrouter.ai/api/v1" : upstreamUrl;
}

export class OpenRouterAdapter extends BaseProviderAdapter {
  constructor() {
    super(builtinAdapterInfo({
      id: "openrouter",
      name: "OpenRouter",
      egressDomains: ["openrouter.ai"],
      supportedProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
      defaultUpstreamUrl: "https://openrouter.ai/api/v1",
      protocolUpstreamUrls: {
        "openai-chat": "https://openrouter.ai/api/v1",
        "openai-responses": "https://openrouter.ai/api/v1",
        "anthropic-messages": "https://openrouter.ai/api",
      },
      quotaMode: "balance-api",
      consoleUrl: "https://openrouter.ai/settings/credits",
      defaultAuthMode: "api-key",
      defaultAuthHeader: "Authorization",
      defaultAuthPrefix: "Bearer ",
    }, true));
  }

  protected override resolveModelsBase(upstreamUrl: string, protocol?: AdapterGateway["protocol"]): string {
    return super.resolveModelsBase(normalizeOpenRouterUpstreamUrl(upstreamUrl), protocol);
  }

  override resolveEndpoint(gateway: ProviderGateway, models = false): string {
    return super.resolveEndpoint({ ...gateway, upstreamUrl: normalizeOpenRouterUpstreamUrl(gateway.upstreamUrl) }, models);
  }

  override async planQuotaQuery(gateway: AdapterGateway): Promise<AdapterRequestPlan | undefined> {
    return { url: this.resolveModelsBase(gateway.upstreamUrl, gateway.protocol) + "/key", method: "GET", includeAuth: true, ...bearerOverride(gateway) };
  }

  override async parseQuota(_gateway: AdapterGateway, { body }: AdapterHttpResponse) {
    return parseOpenRouterQuota(body);
  }
}
