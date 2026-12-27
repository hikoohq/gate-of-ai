import type { ProviderGateway } from "@hikoo-core/ai-scroll-spec";
import { parseRetryAfterMs } from "../../adapter-http.js";
import type { GatewayProviderClassification } from "../../health.js";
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

  override async classifyError(gateway: AdapterGateway, status: number, headers: Headers, body: string): Promise<GatewayProviderClassification> {
    if (status === 403 || status === 402) {
      let metadata: { limit_source?: string; resets_at?: string } | undefined;
      try { metadata = JSON.parse(body)?.error?.metadata; } catch { /* Fall back to normal HTTP classification. */ }
      const source = metadata?.limit_source;
      if (status === 402 && source === "openrouter_in_flight_budget") {
        return { kind: "rate_limited", retryable: true, retryAfterMs: parseRetryAfterMs(headers),
          message: "OpenRouter 的预算暂被进行中的请求占用。" };
      }
      if (status === 403 && (source === "openrouter_workspace_budget" || source === "openrouter_guardrail_budget" ||
          source === "openrouter_key_limit")) {
        const reset = typeof metadata?.resets_at === "string" ? Date.parse(metadata.resets_at) : NaN;
        return { kind: "quota_exhausted", retryable: true, message: "OpenRouter 已达到预算上限。",
          ...(reset > Date.now() && { quotaResetAtMs: reset }) };
      }
    }
    return super.classifyError(gateway, status, headers, body);
  }

  override async planQuotaQuery(gateway: AdapterGateway): Promise<AdapterRequestPlan | undefined> {
    return { url: this.resolveModelsBase(gateway.upstreamUrl, gateway.protocol) + "/key", method: "GET", includeAuth: true, ...bearerOverride(gateway) };
  }

  override async parseQuota(_gateway: AdapterGateway, { body }: AdapterHttpResponse) {
    return parseOpenRouterQuota(body);
  }
}
