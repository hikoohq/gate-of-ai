import type { ProviderModelListParseResult } from "@hikoo-core/ai-law-contracts";
import type { GatewayProviderClassification } from "../../health.js";
import { extractErrorSummary, isHardQuotaExhaustedText, parseRetryAfterMs } from "../../adapter-http.js";
import { parseQuotaResponseHeaders } from "../../quota-headers.js";
import { BaseProviderAdapter, builtinAdapterInfo, stripSlash, type AdapterGateway, type AdapterHttpResponse, type AdapterRequestPlan } from "../base.js";
import { normalizeRemoteModels, readOpenAiStyleCatalog } from "../catalog-parse.js";

export class GoogleGeminiAdapter extends BaseProviderAdapter {
  constructor() {
    super(builtinAdapterInfo({
      id: "google-gemini",
      name: "Google Gemini",
      egressDomains: ["generativelanguage.googleapis.com", "aiplatform.googleapis.com", "aistudio.google.com"],
      supportedProtocols: ["openai-chat"],
      defaultUpstreamUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      quotaMode: "manual-only",
      consoleUrl: "https://aistudio.google.com/apikey",
      defaultAuthMode: "api-key",
      defaultAuthHeader: "Authorization",
      defaultAuthPrefix: "Bearer ",
    }));
  }

  override async planListModels(gw: AdapterGateway, cursor?: string): Promise<AdapterRequestPlan> {
    const base = stripSlash(gw.upstreamUrl);
    const query = cursor ? `?pageToken=${encodeURIComponent(cursor)}` : "";
    return { url: `${base}/models${query}`, method: "GET", includeAuth: true };
  }

  override async parseModels(_gateway: AdapterGateway, { body }: AdapterHttpResponse): Promise<ProviderModelListParseResult> {
    const { rows, metadata } = readOpenAiStyleCatalog(body);
    const nextCursor = typeof metadata?.nextPageToken === "string" ? metadata.nextPageToken.trim() : "";
    return {
      models: normalizeRemoteModels(rows).map(model => model.id.startsWith("models/") ? { ...model, id: model.id.slice(7) } : model),
      ...(nextCursor ? { nextCursor } : {}),
    };
  }

  override async classifyError(gateway: AdapterGateway, status: number, headers: Headers, bodySnippet: string): Promise<GatewayProviderClassification> {
    const base = await super.classifyError(gateway, status, headers, bodySnippet);
    const summary = extractErrorSummary(bodySnippet);
    const errStatus = (summary.status ?? summary.code ?? "").toUpperCase();
    const message = summary.message?.slice(0, 240);
    if (errStatus === "RESOURCE_EXHAUSTED" || status === 429) {
      const combined = [summary.code, summary.type, summary.message, ...(summary.quotaViolations ?? [])].filter(Boolean).join(" ");
      const zeroOrMonthly = /\blimit:\s*0\b|per[_-\s]*month|\bmonthly\b/i;
      const quotaLimit = (text: string) => zeroOrMonthly.test(text) || /per[_-\s]*day|\bdaily\b|\brpd\b|\btpd\b/i.test(text);
      const needsBilling = /\bbilling\s+(?:account|not\s+enabled|disabled|required|closed|delinquent)\b|\benable\s+billing\b|\bspending\s+cap\b/i.test(combined);
      const retryAfterMs = parseRetryAfterMs(headers) ?? summary.retryAfterMs ?? base.retryAfterMs;
      if (needsBilling || isHardQuotaExhaustedText(combined)) {
        return { kind: "quota_exhausted", retryable: true, message: message || "Google Gemini 每日或账户配额已耗尽。" };
      }
      if (quotaLimit(combined)) {
        const modelQuota = (summary.quotaViolations ?? [combined]).some(violation =>
          quotaLimit(violation) && /per[_\s-]*model|\bmodel\s*[:=]/i.test(violation));
        const exhausted: GatewayProviderClassification = {
          kind: "quota_exhausted", retryable: true, message: message || "Google Gemini 周期配额已耗尽。",
        };
        if (modelQuota) return { ...exhausted, modelQuota: true, retryAfterMs };
        if (status === 429 && !zeroOrMonthly.test(combined)) {
          const nowMs = Date.now();
          const reset = parseQuotaResponseHeaders(headers, { status, nowMs })?.resetsAt;
          exhausted.quotaResetAtMs = reset ? Date.parse(reset) : nowMs + 86_400_000;
        }
        return exhausted;
      }
      return {
        kind: "rate_limited",
        retryable: true,
        retryAfterMs,
        message: message || "Google Gemini 触发速率限制，请稍后重试。",
      };
    }
    if (errStatus === "FAILED_PRECONDITION") {
      return {
        kind: "client_error",
        retryable: false,
        message: "Google Gemini 当前区域不支持该请求（FAILED_PRECONDITION），请检查出口节点或区域设置。",
      };
    }
    if (errStatus === "API_KEY_INVALID" || errStatus === "PERMISSION_DENIED" || errStatus === "UNAUTHENTICATED") {
      return { kind: "auth_error", retryable: false, message: base.message };
    }
    return base;
  }
}
