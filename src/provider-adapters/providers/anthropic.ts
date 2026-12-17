import type { ProviderErrorClassification, ProviderModelListParseResult } from "@hikoo-core/ai-law-contracts";
import { anthropicBase, BaseProviderAdapter, builtinAdapterInfo, type AdapterGateway, type AdapterHttpResponse, type AdapterRequestPlan } from "../base.js";
import { parseAnthropicModels } from "../catalog-parse.js";

export class AnthropicAdapter extends BaseProviderAdapter {
  constructor() {
    super(builtinAdapterInfo({
      id: "anthropic",
      name: "Anthropic",
      egressLabel: "Anthropic / Claude",
      egressDomains: ["api.anthropic.com", "claude.ai", "console.anthropic.com", "statsig.anthropic.com"],
      supportedProtocols: ["anthropic-messages"],
      defaultUpstreamUrl: "https://api.anthropic.com",
      quotaMode: "rate-limit-headers",
      consoleUrl: "https://console.anthropic.com/settings/billing",
      defaultAuthMode: "api-key",
      defaultAuthHeader: "x-api-key",
      defaultAuthPrefix: "",
    }));
  }

  override async planListModels(gw: AdapterGateway, cursor?: string): Promise<AdapterRequestPlan> {
    const query = cursor ? `?limit=100&after_id=${encodeURIComponent(cursor)}` : "?limit=100";
    return {
      url: `${anthropicBase(gw.upstreamUrl)}/models${query}`,
      method: "GET",
      headers: { "anthropic-version": "2023-06-01" },
      includeAuth: true,
    };
  }

  override async parseModels(_gateway: AdapterGateway, { body }: AdapterHttpResponse): Promise<ProviderModelListParseResult> {
    return parseAnthropicModels(body);
  }

  override async classifyError(gateway: AdapterGateway, status: number, headers: Headers, bodySnippet: string): Promise<ProviderErrorClassification> {
    const base = await super.classifyError(gateway, status, headers, bodySnippet);
    const lower = bodySnippet.toLowerCase();
    if (lower.includes("enforced_spend_limit_reached")) {
      return { kind: "quota_exhausted", retryable: true, message: base.message || "Anthropic 账户消费上限已达。" };
    }
    if (status === 529 || (status !== 429 && lower.includes("overloaded_error"))) {
      return { ...base, kind: "upstream_error", retryable: true };
    }
    return base;
  }
}
