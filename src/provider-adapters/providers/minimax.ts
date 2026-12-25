import type { ProviderErrorClassification } from "@hikoo-core/ai-law-contracts";
import { extractErrorSummary } from "../../adapter-http.js";
import { regionalConsoleUrl } from "../declarative.js";
import { parseMiniMaxQuota } from "../../quota-parsers.js";
import { BaseProviderAdapter, builtinAdapterInfo, type ConsoleGateway, type AdapterGateway, type AdapterHttpResponse, type AdapterRequestPlan } from "../base.js";

const cnHosts = ["api.minimaxi.com", "www.minimaxi.com"];

export class MiniMaxAdapter extends BaseProviderAdapter {
  constructor() {
    super(builtinAdapterInfo({
      id: "minimax",
      name: "MiniMax",
      egressDomains: ["api.minimax.io", "www.minimax.io", "api.minimaxi.com", "www.minimaxi.com"],
      supportedProtocols: ["openai-chat", "anthropic-messages"],
      defaultUpstreamUrl: "https://api.minimax.io/v1",
      protocolUpstreamUrls: {
        "openai-chat": "https://api.minimax.io/v1",
        "anthropic-messages": "https://api.minimax.io/anthropic",
      },
      regionalEndpoints: [
        {
          id: "global",
          label: "国际区 (.io)",
          upstreamUrl: "https://api.minimax.io/v1",
          protocolUpstreamUrls: {
            "openai-chat": "https://api.minimax.io/v1",
            "anthropic-messages": "https://api.minimax.io/anthropic",
          },
        },
        {
          id: "cn",
          label: "国内区 (.com)",
          upstreamUrl: "https://api.minimaxi.com/v1",
          protocolUpstreamUrls: {
            "openai-chat": "https://api.minimaxi.com/v1",
            "anthropic-messages": "https://api.minimaxi.com/anthropic",
          },
        },
      ],
      quotaMode: "balance-api",
      consoleUrl: "https://platform.minimax.io/user-center/payment/balance",
      defaultAuthMode: "api-key",
      defaultAuthHeader: "Authorization",
      defaultAuthPrefix: "Bearer ",
    }, true));
  }

  protected override resolveModelsBase(upstreamUrl: string, protocol?: AdapterGateway["protocol"]): string {
    return super.resolveModelsBase(upstreamUrl.replace(/\/anthropic(?:\/v1)?\/?$/, "/v1"), protocol);
  }

  override resolveConsoleUrl(gateway: ConsoleGateway): string | undefined {
    return regionalConsoleUrl(gateway.upstreamUrl, [{ hosts: cnHosts, url: "https://platform.minimaxi.com/user-center/payment/balance" }])
      ?? super.resolveConsoleUrl(gateway);
  }

  override async planQuotaQuery(gateway: AdapterGateway): Promise<AdapterRequestPlan | undefined> {
    if ((gateway.authMode ?? "api-key") !== "api-key" || !URL.canParse(gateway.upstreamUrl)) return undefined;
    const host = new URL(gateway.upstreamUrl).hostname.toLowerCase();
    const origin = cnHosts.includes(host) ? "https://www.minimaxi.com"
      : host === "api.minimax.io" || host === "www.minimax.io" ? "https://www.minimax.io" : undefined;
    if (!origin) return undefined;
    return { url: origin + "/v1/token_plan/remains", method: "GET", includeAuth: true, authScheme: "bearer" };
  }

  override async parseQuota(_gateway: AdapterGateway, { body }: AdapterHttpResponse) {
    return parseMiniMaxQuota(body);
  }

  override async classifyError(gateway: AdapterGateway, status: number, headers: Headers, bodySnippet: string): Promise<ProviderErrorClassification> {
  const base = await super.classifyError(gateway, status, headers, bodySnippet);
  const summary = extractErrorSummary(bodySnippet);
  switch (summary.code) {
  case "1004":
    return { kind: "auth_error", retryable: false, message: summary.message?.slice(0, 240) || "MiniMax API Key 鉴权失败（1004），请确认国内区 (.com) 与国际区 (.io) 密钥未混用。" };
  case "1008":
    return { kind: "quota_exhausted", retryable: true, message: summary.message?.slice(0, 240) || "MiniMax 账户余额不足（1008）。" };
  case "1002":
  case "2045":
  case "2049":
  case "2056":
    return { kind: "rate_limited", retryable: true, retryAfterMs: base.retryAfterMs, message: summary.message?.slice(0, 240) || `MiniMax 触发速率限制（${summary.code}）。` };
  case "1000":
  case "1001":
    return { kind: "upstream_error", retryable: true, retryAfterMs: base.retryAfterMs, message: summary.message?.slice(0, 240) || `MiniMax 上游服务暂时异常（${summary.code}），请稍后重试。` };
  case "1026":
  case "1027":
    return { kind: "client_error", retryable: false, message: summary.message?.slice(0, 240) || `MiniMax 内容安全审核未通过（${summary.code}）。` };
  default:
    return base;
  }
  }
}
