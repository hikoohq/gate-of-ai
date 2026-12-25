import { parseLiteLlmQuota, parseNewApiQuota } from "../../quota-parsers.js";
import { BaseProviderAdapter, builtinAdapterInfo, getRequestPlan, resolveProviderEndpoint, type AdapterGateway, type AdapterHttpResponse, type AdapterRequestPlan } from "../base.js";

function proxyQuotaPlan(gateway: AdapterGateway, path: string): AdapterRequestPlan | undefined {
  const base = new URL(gateway.upstreamUrl).pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
  return getRequestPlan(gateway, base + path);
}

class ProxyGatewayAdapter extends BaseProviderAdapter {
  override async planListModels(gateway: AdapterGateway): Promise<AdapterRequestPlan> {
    const plan = await super.planListModels(gateway);
    return { ...plan, url: resolveProviderEndpoint(gateway, true) };
  }
}

export class NewApiAdapter extends ProxyGatewayAdapter {
  constructor() {
    super(builtinAdapterInfo({
      id: "new-api",
      name: "New API / One API",
      egressDomains: [],
      supportedProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
      quotaMode: "balance-api",
      defaultAuthMode: "api-key",
      defaultAuthHeader: "Authorization",
      defaultAuthPrefix: "Bearer ",
    }, true));
  }

  override async planQuotaQuery(gateway: AdapterGateway): Promise<AdapterRequestPlan | undefined> {
    return proxyQuotaPlan(gateway, "/api/usage/token/");
  }

  override async parseQuota(_gateway: AdapterGateway, { body }: AdapterHttpResponse) {
    return parseNewApiQuota(body);
  }
}

export class LiteLlmAdapter extends ProxyGatewayAdapter {
  constructor() {
    super(builtinAdapterInfo({
      id: "litellm",
      name: "LiteLLM Proxy",
      egressDomains: [],
      supportedProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
      quotaMode: "balance-api",
      defaultAuthMode: "api-key",
      defaultAuthHeader: "Authorization",
      defaultAuthPrefix: "Bearer ",
    }, true));
  }

  override async planQuotaQuery(gateway: AdapterGateway): Promise<AdapterRequestPlan | undefined> {
    return proxyQuotaPlan(gateway, "/key/info");
  }

  override async parseQuota(_gateway: AdapterGateway, { body }: AdapterHttpResponse) {
    return parseLiteLlmQuota(body);
  }
}
