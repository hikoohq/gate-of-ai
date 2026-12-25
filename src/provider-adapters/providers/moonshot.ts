import type { ProviderErrorClassification } from "@hikoo-core/ai-law-contracts";
import { extractErrorSummary } from "../../adapter-http.js";
import { regionalConsoleUrl } from "../declarative.js";
import { parseMoonshotQuota } from "../../quota-parsers.js";
import { BaseProviderAdapter, builtinAdapterInfo, bearerOverride, type ConsoleGateway, type AdapterGateway, type AdapterHttpResponse, type AdapterRequestPlan } from "../base.js";

export class MoonshotAdapter extends BaseProviderAdapter {
  constructor() {
    super(builtinAdapterInfo({
      id: "moonshot",
      name: "Moonshot（Kimi）",
      egressDomains: ["api.moonshot.cn", "api.moonshot.ai", "platform.moonshot.cn", "platform.moonshot.ai"],
      supportedProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
      defaultUpstreamUrl: "https://api.moonshot.cn/v1",
      protocolUpstreamUrls: {
        "openai-chat": "https://api.moonshot.cn/v1",
        "openai-responses": "https://api.moonshot.cn/v1",
        "anthropic-messages": "https://api.moonshot.cn/anthropic",
      },
      regionalEndpoints: [
        {
          id: "cn",
          label: "国内区 (.cn)",
          upstreamUrl: "https://api.moonshot.cn/v1",
          protocolUpstreamUrls: {
            "openai-chat": "https://api.moonshot.cn/v1",
            "openai-responses": "https://api.moonshot.cn/v1",
            "anthropic-messages": "https://api.moonshot.cn/anthropic",
          },
        },
        {
          id: "global",
          label: "国际区 (.ai)",
          upstreamUrl: "https://api.moonshot.ai/v1",
          protocolUpstreamUrls: {
            "openai-chat": "https://api.moonshot.ai/v1",
            "openai-responses": "https://api.moonshot.ai/v1",
            "anthropic-messages": "https://api.moonshot.ai/anthropic",
          },
        },
      ],
      quotaMode: "balance-api",
      consoleUrl: "https://platform.moonshot.cn/console/account",
      defaultAuthMode: "api-key",
      defaultAuthHeader: "Authorization",
      defaultAuthPrefix: "Bearer ",
    }, true));
  }

  protected override resolveModelsBase(upstreamUrl: string, protocol?: AdapterGateway["protocol"]): string {
    return super.resolveModelsBase(upstreamUrl.replace(/\/anthropic(?:\/v1)?\/?$/, "/v1"), protocol);
  }

  override resolveConsoleUrl(gateway: ConsoleGateway): string | undefined {
    return regionalConsoleUrl(gateway.upstreamUrl, [{ hosts: /\.moonshot\.ai$/, url: "https://platform.moonshot.ai/console/account" }])
      ?? super.resolveConsoleUrl(gateway);
  }

  override async planQuotaQuery(gateway: AdapterGateway): Promise<AdapterRequestPlan | undefined> {
    return { url: this.resolveModelsBase(gateway.upstreamUrl, gateway.protocol) + "/users/me/balance", method: "GET", includeAuth: true, ...bearerOverride(gateway) };
  }

  override async parseQuota(gateway: AdapterGateway, { body }: AdapterHttpResponse) {
    return parseMoonshotQuota(body, gateway.upstreamUrl);
  }

  override async classifyError(gateway: AdapterGateway, status: number, headers: Headers, bodySnippet: string): Promise<ProviderErrorClassification> {
  const base = await super.classifyError(gateway, status, headers, bodySnippet);
  const summary = extractErrorSummary(bodySnippet);
  const token = [summary.type, summary.code].filter(Boolean).join(" ").toLowerCase();
  if (token.includes("exceeded_current_quota_error")) {
  return { kind: "quota_exhausted", retryable: true, message: summary.message?.slice(0, 240) || "Moonshot 账户余额不足或配额已用尽。" };
  }
  if (token.includes("engine_overloaded_error")) {
  return { kind: "upstream_error", retryable: true, retryAfterMs: base.retryAfterMs, message: summary.message?.slice(0, 240) || "Moonshot 推理引擎繁忙，请稍后重试。" };
  }
  return base;
  }
}
