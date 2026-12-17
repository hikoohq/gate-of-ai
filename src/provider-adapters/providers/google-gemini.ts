import type { ProviderErrorClassification, ProviderModelListParseResult } from "@hikoo-core/ai-law-contracts";
import { extractErrorSummary } from "../../adapter-http.js";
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

  override async classifyError(gateway: AdapterGateway, status: number, headers: Headers, bodySnippet: string): Promise<ProviderErrorClassification> {
  const base = await super.classifyError(gateway, status, headers, bodySnippet);
  const summary = extractErrorSummary(bodySnippet);
  const errStatus = (summary.status ?? summary.code ?? "").toUpperCase();
  const violations = (summary.quotaViolations ?? []).join(" ");
  if (errStatus === "RESOURCE_EXHAUSTED") {
  const dailyOrHard = /perday|daily|free_tier|billing|limit:\s*0/i.test(violations + " " + (summary.message ?? ""));
  if (dailyOrHard) {
    return { kind: "quota_exhausted", retryable: true, message: summary.message?.slice(0, 240) || "Google Gemini 每日或账户配额已耗尽。" };
  }
  return {
    kind: "rate_limited",
    retryable: true,
    retryAfterMs: base.retryAfterMs ?? summary.retryAfterMs,
    message: summary.message?.slice(0, 240) || "Google Gemini 触发速率限制，请稍后重试。",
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
