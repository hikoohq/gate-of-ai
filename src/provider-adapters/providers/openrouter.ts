import { parseOpenRouterQuota } from "../../quota-parsers.js";
import { BaseProviderAdapter, builtinAdapterInfo, bearerOverride, stripSlash, type AdapterGateway, type AdapterHttpResponse, type AdapterRequestPlan } from "../base.js";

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
    if (stripSlash(upstreamUrl) === "https://openrouter.ai") return "https://openrouter.ai/api/v1";
    return super.resolveModelsBase(upstreamUrl, protocol).replace(/\/api$/, "/api/v1");
  }

  override async planQuotaQuery(gateway: AdapterGateway): Promise<AdapterRequestPlan | undefined> {
    return { url: this.resolveModelsBase(gateway.upstreamUrl, gateway.protocol) + "/key", method: "GET", includeAuth: true, ...bearerOverride(gateway) };
  }

  override async parseQuota(_gateway: AdapterGateway, { body }: AdapterHttpResponse) {
    return parseOpenRouterQuota(body);
  }
}
