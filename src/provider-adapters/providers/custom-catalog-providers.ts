import type { ProviderErrorClassification } from "@hikoo-core/ai-law-contracts";
import { extractErrorSummary, parseRetryAfterMs } from "../../adapter-http.js";
import { parseProviderBalance, parseStepFunQuota } from "../../quota-parsers.js";
import { anthropicBase, BaseProviderAdapter, bearerOverride, builtinAdapterInfo, planOfficialBalance, stripSlash, type ConsoleGateway, type AdapterGateway, type AdapterHttpResponse, type AdapterRequestPlan } from "../base.js";
import { regionalConsoleUrl } from "../declarative.js";

export class ChutesAdapter extends BaseProviderAdapter {
  constructor() {
    super(builtinAdapterInfo({
      id: "chutes",
      name: "Chutes AI",
      egressDomains: ["llm.chutes.ai", "responses.chutes.ai", "api.chutes.ai", "chutes.ai"],
      supportedProtocols: ["openai-chat", "openai-responses"],
      defaultUpstreamUrl: "https://llm.chutes.ai/v1",
      protocolUpstreamUrls: {
        "openai-chat": "https://llm.chutes.ai/v1",
        "openai-responses": "https://responses.chutes.ai/v1",
      },
      quotaMode: "balance-api",
      consoleUrl: "https://chutes.ai/app/settings/api-keys",
      defaultAuthMode: "api-key",
      defaultAuthHeader: "Authorization",
      defaultAuthPrefix: "Bearer ",
    }, true));
  }

  override async planListModels(gw: AdapterGateway): Promise<AdapterRequestPlan> {
    return new URL(gw.upstreamUrl).origin === "https://responses.chutes.ai"
      ? { url: "https://llm.chutes.ai/v1/models", method: "GET", includeAuth: false }
      : { url: `${stripSlash(gw.upstreamUrl)}/models`, method: "GET", includeAuth: true };
  }

  override async planQuotaQuery(gateway: AdapterGateway): Promise<AdapterRequestPlan | undefined> {
    return planOfficialBalance(gateway, ["https://llm.chutes.ai", "https://responses.chutes.ai"], "/users/me", "https://api.chutes.ai");
  }

  override async parseQuota(_gateway: AdapterGateway, res: AdapterHttpResponse) {
    const balance = parseProviderBalance(res.body, "balance", "usd");
    return balance.state === "exhausted"
      ? { ...balance, state: "unknown", message: "钱包余额为零，订阅余量按模型查询。" } : balance;
  }
}

export class GiteeAiAdapter extends BaseProviderAdapter {
  constructor() {
    super(builtinAdapterInfo({
      id: "gitee-ai",
      name: "模力方舟 · Gitee AI",
      egressDomains: ["api.moark.com", "moark.com", "www.moark.com", "api.moark.ai"],
      supportedProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
      defaultUpstreamUrl: "https://api.moark.com/v1",
      protocolUpstreamUrls: {
        "openai-chat": "https://api.moark.com/v1",
        "openai-responses": "https://moark.com/v1",
        "anthropic-messages": "https://moark.com/anthropic",
      },
      quotaMode: "manual-only",
      consoleUrl: "https://moark.com/",
      defaultAuthMode: "api-key",
      defaultAuthHeader: "Authorization",
      defaultAuthPrefix: "Bearer ",
      sharedAuthHeader: true,
    }));
  }

  override async planListModels(gw: AdapterGateway): Promise<AdapterRequestPlan> {
    return {
      url: /^https:\/\/moark\.com\/(?:v1|anthropic(?:\/v1)?)\/?$/.test(gw.upstreamUrl)
        ? "https://api.moark.com/v1/models" : `${anthropicBase(stripSlash(gw.upstreamUrl))}/models`,
      method: "GET", includeAuth: true, ...bearerOverride(gw),
    };
  }

  override async classifyError(gateway: AdapterGateway, status: number, headers: Headers, body: string): Promise<ProviderErrorClassification> {
    const message = extractErrorSummary(body).message ?? "";
    if (status === 400 && /free API access limit exceeded|已达到最大当日免费 API 使用次数/i.test(message)) {
      return { kind: "rate_limited", retryable: true, retryAfterMs: parseRetryAfterMs(headers), message: "模力方舟当日免费额度已用尽。" };
    }
    return await super.classifyError(gateway, status, headers, body);
  }
}

export class StepFunAdapter extends BaseProviderAdapter {
  constructor() {
    super(builtinAdapterInfo({
      id: "stepfun",
      name: "阶跃星辰 · StepFun",
      egressDomains: ["api.stepfun.com", "api.stepfun.ai", "platform.stepfun.com"],
      supportedProtocols: ["openai-chat", "anthropic-messages"],
      defaultUpstreamUrl: "https://api.stepfun.com/v1",
      regionalEndpoints: [
        { id: "cn", label: "国内区 (.com)", upstreamUrl: "https://api.stepfun.com/v1" },
        { id: "global", label: "国际区 (.ai)", upstreamUrl: "https://api.stepfun.ai/v1" },
      ],
      quotaMode: "balance-api",
      consoleUrl: "https://platform.stepfun.com/interface-key",
      defaultAuthMode: "api-key",
      defaultAuthHeader: "Authorization",
      defaultAuthPrefix: "Bearer ",
    }, true));
  }

  override resolveConsoleUrl(gateway: ConsoleGateway): string | undefined {
    return regionalConsoleUrl(gateway.upstreamUrl, [{ hosts: /\.stepfun\.ai$/, url: "https://platform.stepfun.ai" }])
      ?? super.resolveConsoleUrl(gateway);
  }

  override async planQuotaQuery(gateway: AdapterGateway): Promise<AdapterRequestPlan | undefined> {
    return { url: this.resolveModelsBase(gateway.upstreamUrl, gateway.protocol) + "/accounts", method: "GET", includeAuth: true, ...bearerOverride(gateway) };
  }

  override async parseQuota(gateway: AdapterGateway, { body }: AdapterHttpResponse) {
    return parseStepFunQuota(body, gateway.upstreamUrl);
  }

  override async classifyError(gateway: AdapterGateway, status: number, headers: Headers, bodySnippet: string): Promise<ProviderErrorClassification> {
  const base = await super.classifyError(gateway, status, headers, bodySnippet);
  const summary = extractErrorSummary(bodySnippet);
  if (status === 401) {
  return {
    kind: "auth_error",
    retryable: false,
    message: summary.message?.slice(0, 240) || "阶跃星辰 API Key 鉴权失败，请确认国内区 (.com) 与国际区 (.ai) 密钥未混用。",
  };
  }
  return base;
  }
}
