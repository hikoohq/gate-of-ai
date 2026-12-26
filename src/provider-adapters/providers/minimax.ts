import type { ProviderErrorClassification } from "@hikoo-core/ai-law-contracts";
import { baseRespStatusCode, extractErrorSummary, isExplicitRateLimitText, isHardQuotaExhaustedText, parseRetryAfterMs } from "../../adapter-http.js";
import { readJsonObjectPrefix } from "../../json-prefix.js";
import { regionalConsoleUrl } from "../declarative.js";
import { parseMiniMaxQuota } from "../../quota-parsers.js";
import { BaseProviderAdapter, builtinAdapterInfo, type ConsoleGateway, type AdapterGateway, type AdapterHttpResponse, type AdapterRequestPlan } from "../base.js";

const globalApiHost = "api.minimax.io";
const cnApiHost = "api.minimaxi.com";
const cnHosts = [cnApiHost, "www.minimaxi.com"];
const globalApiOrigin = `https://${globalApiHost}`;
const cnApiOrigin = `https://${cnApiHost}`;

export function isMiniMaxGateway(gateway: Pick<AdapterGateway, "adapter" | "upstreamUrl">): boolean {
  if (gateway.adapter === "minimax") return true;
  const { hostname } = new URL(gateway.upstreamUrl);
  return hostname === globalApiHost || hostname === cnApiHost;
}

export function miniMaxBusinessErrorPrefix(text: string): string | undefined {
  const root = readJsonObjectPrefix(text);
  if (!root || root.complete) return;
  const base = root.members.get("base_resp");
  if (!base) return;
  const partial = base.value === undefined ? readJsonObjectPrefix(text, base.start) : undefined;
  const response = { base_resp: partial ? {
    status_code: partial.members.get("status_code")?.value,
    status_msg: partial.members.get("status_msg")?.value,
  } : base.value };
  if (baseRespStatusCode(response) !== undefined) return JSON.stringify(response);
}

export class MiniMaxAdapter extends BaseProviderAdapter {
  constructor() {
    super(builtinAdapterInfo({
      id: "minimax",
      name: "MiniMax",
      egressDomains: [globalApiHost, "www.minimax.io", ...cnHosts],
      supportedProtocols: ["openai-chat", "anthropic-messages"],
      defaultUpstreamUrl: globalApiOrigin + "/v1",
      protocolUpstreamUrls: {
        "openai-chat": globalApiOrigin + "/v1",
        "anthropic-messages": globalApiOrigin + "/anthropic",
      },
      regionalEndpoints: [
        {
          id: "global",
          label: "国际区 (.io)",
          upstreamUrl: globalApiOrigin + "/v1",
          protocolUpstreamUrls: {
            "openai-chat": globalApiOrigin + "/v1",
            "anthropic-messages": globalApiOrigin + "/anthropic",
          },
        },
        {
          id: "cn",
          label: "国内区 (.com)",
          upstreamUrl: cnApiOrigin + "/v1",
          protocolUpstreamUrls: {
            "openai-chat": cnApiOrigin + "/v1",
            "anthropic-messages": cnApiOrigin + "/anthropic",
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
      : host === globalApiHost || host === "www.minimax.io" ? "https://www.minimax.io" : undefined;
    if (!origin) return undefined;
    return { url: origin + "/v1/token_plan/remains", method: "GET", includeAuth: true, authScheme: "bearer" };
  }

  override async parseQuota(_gateway: AdapterGateway, { body }: AdapterHttpResponse) {
    return parseMiniMaxQuota(body);
  }

  override async classifyError(gateway: AdapterGateway, status: number, headers: Headers, bodySnippet: string): Promise<ProviderErrorClassification> {
    const base = await super.classifyError(gateway, status, headers, bodySnippet);
    const summary = extractErrorSummary(bodySnippet);
    const code = base.kind === "ok" ? summary.baseRespCode : summary.code;
    if (base.kind === "ok" && (code === undefined || code === "0")) return base;
    const message = summary.message?.slice(0, 240);
    const retryAfterMs = parseRetryAfterMs(headers) ?? summary.retryAfterMs ?? base.retryAfterMs;
    switch (code) {
      case "1004":
        return { kind: "auth_error", retryable: false, message: message || "MiniMax API Key 鉴权失败（1004），请确认国内区 (.com) 与国际区 (.io) 密钥未混用。" };
      case "1008":
        return { kind: "quota_exhausted", retryable: true, message: message || "MiniMax 账户余额不足（1008）。" };
      case "1002":
      case "1039":
      case "2045":
      case "2049":
      case "2056":
        return { kind: "rate_limited", retryable: true, retryAfterMs, message: message || `MiniMax 触发速率限制（${code}）。` };
      case "1000":
      case "1001":
        return { kind: "upstream_error", retryable: true, retryAfterMs, message: message || `MiniMax 上游服务暂时异常（${code}）。` };
      case "1026":
      case "1027":
        return { kind: "client_error", retryable: false, message: message || `MiniMax 内容安全审核未通过（${code}）。` };
    }
    if (base.kind !== "ok" || code === undefined) return base;
    const errorMessage = message || `MiniMax 返回业务错误（${code}）。`;
    const combined = `${summary.type ?? ""} ${summary.message ?? ""}`;
    if (isHardQuotaExhaustedText(combined) || /\binsufficient balance\b/i.test(combined)) {
      return { kind: "quota_exhausted", retryable: true, message: errorMessage };
    }
    if (isExplicitRateLimitText(combined) || /\brate limit|\btoo many requests\b/i.test(combined)) {
      return { kind: "rate_limited", retryable: true, retryAfterMs, message: errorMessage };
    }
    return /^1\d{3}$/.test(code)
      ? { kind: "upstream_error", retryable: true, retryAfterMs, message: errorMessage }
      : { kind: "client_error", retryable: false, message: errorMessage };
  }
}
