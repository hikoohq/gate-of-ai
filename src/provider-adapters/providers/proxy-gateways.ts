import { parseLiteLlmQuota, parseNewApiQuota } from "../../quota-parsers.js";
import { BaseProviderAdapter, builtinAdapterInfo, getRequestPlan, resolveProtocolBase, type AdapterGateway, type AdapterHttpResponse, type AdapterRequestPlan } from "../base.js";

function proxyQuotaPlan(gateway: AdapterGateway, path: string): AdapterRequestPlan | undefined {
  const url = new URL(resolveProtocolBase(gateway.upstreamUrl, gateway.protocol));
  const base = url.pathname.replace(/\/v1\/?$/, "");
  return base === url.pathname ? undefined : getRequestPlan(gateway, base + path);
}

export class NewApiAdapter extends BaseProviderAdapter {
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

export class LiteLlmAdapter extends BaseProviderAdapter {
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
