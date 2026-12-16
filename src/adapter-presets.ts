import {
  invalidArgument,
  type GatewayRemoteModel,
  type ProviderErrorClassification,
  type ProviderModelListParseResult,
} from "@hikoo-core/ai-law-contracts";
import { resolveProviderProtocolEndpoints, type GatewayProtocol, type ProviderGateway } from "@hikoo-core/ai-scroll-spec";
import { defaultClassifyHttpError, extractErrorSummary } from "./adapter-http.js";
import type { AdapterHttpResponse, AdapterRequestPlan, ResolvedProviderAdapter } from "./adapters.js";
import {
  OPENCODE_GO_ADAPTER,
  OPENCODE_SESSION_HEADER,
  isOpenCodeGoUpstream,
  openCodeGoBaseUrl,
  type EgressPreset,
  type ProviderAdapterInfo,
  type ProviderQuotaMode,
  type ProviderRegionalEndpoint,
} from "./contract.js";
import {
  parseDeepSeekQuota,
  parseLiteLlmQuota,
  parseMiniMaxQuota,
  parseMoonshotQuota,
  parseNewApiQuota,
  parseOpenCodeGoQuota,
  parseOpenRouterQuota,
  parseProviderBalance,
  parseStepFunQuota,
} from "./quota.js";

const CHANNEL_EGRESS_PRESETS: readonly EgressPreset[] = [
  { categoryId: "channel-telegram", label: "Telegram 渠道", domains: ["api.telegram.org"] },
  { categoryId: "channel-whatsapp", label: "WhatsApp 渠道", domains: ["web.whatsapp.com", "*.whatsapp.net", "*.whatsapp.com"] },
  { categoryId: "channel-line", label: "LINE 渠道", domains: ["api.line.me", "api-data.line.me"] },
  { categoryId: "channel-lark", label: "Lark / 飞书渠道", domains: ["open.feishu.cn", "open.larksuite.com", "*.feishu.cn", "*.larksuite.com"] },
  { categoryId: "channel-wechat", label: "微信渠道", domains: ["ilinkai.weixin.qq.com", "*.weixin.qq.com"] },
];

export function normalizeRemoteModels(items: unknown[]): GatewayRemoteModel[] {
  const byId = new Map<string, GatewayRemoteModel>();
  for (const raw of items) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const row = raw as Record<string, unknown>;
    const rawId = typeof row.id === "string" ? row.id : typeof row.model === "string" ? row.model : typeof row.name === "string" ? row.name : "";
    const id = rawId.trim();
    if (!id || /[\x00\r\n]/.test(id)) continue;
    const nameRaw = typeof row.name === "string" ? row.name : typeof row.display_name === "string" ? row.display_name : undefined;
    const name = nameRaw?.trim() && nameRaw.trim() !== id && !/[\x00\r\n]/.test(nameRaw) ? nameRaw.trim() : undefined;
    const ownedRaw = typeof row.ownedBy === "string" ? row.ownedBy : typeof row.owned_by === "string" ? row.owned_by : undefined;
    const ownedBy = ownedRaw?.trim() && !/[\x00\r\n]/.test(ownedRaw) ? ownedRaw.trim() : undefined;
    const ctxRaw = typeof row.contextLength === "number" ? row.contextLength
      : typeof row.context_length === "number" ? row.context_length
        : typeof row.max_context_length === "number" ? row.max_context_length
          : typeof row.max_model_len === "number" ? row.max_model_len
            : typeof row.inputTokenLimit === "number" ? row.inputTokenLimit
              : undefined;
    const contextLength = ctxRaw !== undefined && Number.isFinite(ctxRaw) && ctxRaw > 0 ? Math.round(ctxRaw) : undefined;
    const topProvider = row.top_provider as { max_completion_tokens?: unknown } | undefined;
    const maxOutputTokens = [row.maxOutputTokens, row.max_output_tokens, row.max_completion_tokens, row.max_tokens,
      row.outputTokenLimit, topProvider?.max_completion_tokens]
      .find((limit): limit is number => typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0);
    if (!byId.has(id)) {
      byId.set(id, {
        id,
        ...(name ? { name } : {}),
        ...(ownedBy ? { ownedBy } : {}),
        ...(contextLength !== undefined ? { contextLength } : {}),
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      });
    }
  }
  return [...byId.values()];
}

export function parseOpenAiStyleModels(body: string): ProviderModelListParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw invalidArgument("上游返回了非 JSON 模型列表响应。");
  }
  if (!parsed || typeof parsed !== "object") {
    throw invalidArgument("上游返回的模型列表格式无效。");
  }
  const obj = parsed as Record<string, unknown>;
  const list = Array.isArray(obj.data) ? obj.data : Array.isArray(obj.models) ? obj.models : Array.isArray(parsed) ? parsed : null;
  if (!list) {
    throw invalidArgument("上游响应中未找到模型列表数组（data 或 models）。");
  }
  return { models: normalizeRemoteModels(list) };
}

export function parseAnthropicModels(body: string): ProviderModelListParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw invalidArgument("Anthropic 上游返回了非 JSON 模型列表响应。");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalidArgument("Anthropic 模型列表响应格式无效。");
  }
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.data)) {
    throw invalidArgument("Anthropic 模型列表响应缺少 data 数组。");
  }
  const models = normalizeRemoteModels(obj.data);
  const nextCursor = obj.has_more === true && typeof obj.last_id === "string" && obj.last_id.trim()
    ? obj.last_id.trim()
    : undefined;
  return { models, ...(nextCursor ? { nextCursor } : {}) };
}

export function anthropicBase(upstreamUrl: string): string {
  return upstreamUrl.endsWith("/v1") ? upstreamUrl : `${upstreamUrl}/v1`;
}

const stripSlash = (url: string): string => url.replace(/\/+$/, "");

const bearerOverride = (gateway: ProviderGateway): Pick<AdapterRequestPlan, "authScheme"> | Record<string, never> =>
  gateway.protocol === "anthropic-messages" ? { authScheme: "bearer" } : {};

const replaceSuffix = (pattern: RegExp, replacement: string) => (upstreamUrl: string): string =>
  stripSlash(upstreamUrl).replace(pattern, replacement);

function modelPage(
  gateway: ProviderGateway, pathname: string, query?: Record<string, string>,
): AdapterRequestPlan {
  const url = new URL(gateway.upstreamUrl);
  url.pathname = pathname;
  url.search = new URLSearchParams(query).toString();
  return { url: url.href, method: "GET", includeAuth: true, ...bearerOverride(gateway) };
}

function planCohereModels(gateway: ProviderGateway, cursor?: string): AdapterRequestPlan {
  return modelPage(gateway, "/v1/models", { page_size: "100", ...(cursor ? { page_token: cursor } : {}) });
}

function parseCohereModels(_gateway: ProviderGateway, { body }: AdapterHttpResponse): ProviderModelListParseResult {
  const page = JSON.parse(body);
  const { models } = parseOpenAiStyleModels(body);
  const nextCursor = typeof page.next_page_token === "string" ? page.next_page_token.trim() : "";
  return { models, ...(nextCursor ? { nextCursor } : {}) };
}

function planCloudflareModels(gateway: ProviderGateway, cursor?: string): AdapterRequestPlan {
  const prefix = new URL(gateway.upstreamUrl).pathname.replace(/\/v1\/?$/, "");
  return modelPage(gateway, `${prefix}/models/search`, { per_page: "50", page: cursor ?? "1", task: "Text Generation" });
}

function parseCloudflareModels(_gateway: ProviderGateway, { body }: AdapterHttpResponse): ProviderModelListParseResult {
  const page = JSON.parse(body);
  if (page?.success !== true || !Array.isArray(page.result)) {
    throw invalidArgument("Cloudflare 模型列表响应缺少有效的 result 数组。");
  }
  const { page: index, total_pages: totalPages, total_count: totalCount, per_page: perPage } = page.result_info ?? {};
  const hasNext = Number.isSafeInteger(totalPages) ? index < totalPages
    : Number.isSafeInteger(totalCount) && Number.isSafeInteger(perPage) && perPage > 0 && index * perPage < totalCount;
  const nextCursor = Number.isSafeInteger(index) && index >= 1 && hasNext ? String(index + 1) : undefined;
  return { models: normalizeRemoteModels(page.result), ...(nextCursor ? { nextCursor } : {}) };
}

function officialBalancePlan(inferenceOrigin: string | string[], path: string, billingOrigin?: string) {
  const origins = typeof inferenceOrigin === "string" ? [inferenceOrigin] : inferenceOrigin;
  return async (gateway: ProviderGateway): Promise<AdapterRequestPlan | undefined> => {
    if (!origins.includes(new URL(gateway.upstreamUrl).origin)) return undefined;
    return { url: (billingOrigin ?? origins[0]) + path, method: "GET", includeAuth: true, ...bearerOverride(gateway) };
  };
}

function proxyQuotaPlan(path: string) {
  return async (gateway: ProviderGateway): Promise<AdapterRequestPlan | undefined> => {
    const url = new URL(gateway.upstreamUrl);
    const base = url.pathname.replace(/\/v1\/?$/, "");
    if (base === url.pathname) return undefined;
    return modelPage(gateway, base + path);
  };
}

const miniMaxQuotaHost = (upstreamUrl: string): string | undefined => {
  if (!URL.canParse(upstreamUrl)) return undefined;
  const host = new URL(upstreamUrl).hostname.toLowerCase();
  if (host === "api.minimax.io" || host === "www.minimax.io") return "https://www.minimax.io/v1/token_plan/remains";
  if (host === "api.minimaxi.com" || host === "www.minimaxi.com") return "https://www.minimaxi.com/v1/token_plan/remains";
  return undefined;
};

type ErrorClassifier = (
  gateway: ProviderGateway,
  status: number,
  headers: Headers,
  bodySnippet: string,
) => ProviderErrorClassification;

interface BuiltinAdapterSpec {
  id: string;
  name: string;
  egressLabel?: string;
  egressDomains: readonly string[];
  egressDefaultRoute?: "direct" | "system";
  supportedProtocols: GatewayProtocol[];
  defaultUpstreamUrl?: string;
  protocolUpstreamUrls?: Partial<Record<GatewayProtocol, string>>;
  regionalEndpoints?: ProviderRegionalEndpoint[];
  quotaMode?: ProviderQuotaMode;
  consoleUrl?: string;
  defaultAuthMode?: "api-key" | "none";
  defaultAuthHeader?: string;
  defaultAuthPrefix?: string;
  sharedAuthHeader?: boolean;
  defaultHeaders?: Record<string, string>;
  listModels?: boolean;
  modelsBase?: (upstreamUrl: string) => string;
  planListModels?: (gateway: ProviderGateway, cursor?: string) => AdapterRequestPlan;
  parseModels?: (gateway: ProviderGateway, response: AdapterHttpResponse) => ProviderModelListParseResult;
  planQuotaQuery?: (gateway: ProviderGateway) => Promise<AdapterRequestPlan | undefined>;
  parseQuota?: (gateway: ProviderGateway, response: AdapterHttpResponse) => Promise<unknown>;
  classifyError?: ErrorClassifier;
}

const classifyGoogleGeminiError: ErrorClassifier = (_gw, status, headers, bodySnippet) => {
  const base = defaultClassifyHttpError(status, headers, bodySnippet);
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
};

const classifyMoonshotError: ErrorClassifier = (_gw, status, headers, bodySnippet) => {
  const base = defaultClassifyHttpError(status, headers, bodySnippet);
  const summary = extractErrorSummary(bodySnippet);
  const token = [summary.type, summary.code].filter(Boolean).join(" ").toLowerCase();
  if (token.includes("exceeded_current_quota_error")) {
    return { kind: "quota_exhausted", retryable: true, message: summary.message?.slice(0, 240) || "Moonshot 账户余额不足或配额已用尽。" };
  }
  if (token.includes("engine_overloaded_error")) {
    return { kind: "upstream_error", retryable: true, retryAfterMs: base.retryAfterMs, message: summary.message?.slice(0, 240) || "Moonshot 推理引擎繁忙，请稍后重试。" };
  }
  return base;
};

const classifyMiniMaxError: ErrorClassifier = (_gw, status, headers, bodySnippet) => {
  const base = defaultClassifyHttpError(status, headers, bodySnippet);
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
};

const classifySiliconFlowError: ErrorClassifier = (_gw, status, headers, bodySnippet) => {
  const base = defaultClassifyHttpError(status, headers, bodySnippet);
  const summary = extractErrorSummary(bodySnippet);
  switch (summary.code) {
    case "30001":
      return { kind: "quota_exhausted", retryable: true, message: summary.message?.slice(0, 240) || "SiliconFlow 账户余额不足（30001）。" };
    case "30014":
      return { kind: "auth_error", retryable: false, message: summary.message?.slice(0, 240) || "SiliconFlow API Key 无效或被禁用（30014）。" };
    case "30011":
      return { kind: "client_error", retryable: false, message: summary.message?.slice(0, 240) || "SiliconFlow 当前账户无权访问该付费模型（30011）。" };
    case "50505":
      return { kind: "upstream_error", retryable: true, retryAfterMs: base.retryAfterMs, message: summary.message?.slice(0, 240) || "SiliconFlow 服务过载，请稍后重试（50505）。" };
    default:
      return base;
  }
};

const classifyDashScopeError: ErrorClassifier = (_gw, status, headers, bodySnippet) => {
  const base = defaultClassifyHttpError(status, headers, bodySnippet);
  const summary = extractErrorSummary(bodySnippet);
  const code = summary.code ?? "";
  if (code === "Arrearage") {
    return { kind: "quota_exhausted", retryable: true, message: summary.message?.slice(0, 240) || "阿里云百炼账户欠费或额度不足（Arrearage）。" };
  }
  if (code.startsWith("Throttling")) {
    return { kind: "rate_limited", retryable: true, retryAfterMs: base.retryAfterMs, message: summary.message?.slice(0, 240) || `阿里云百炼触发限流（${code}）。` };
  }
  if (code === "InvalidApiKey") {
    return { kind: "auth_error", retryable: false, message: summary.message?.slice(0, 240) || "阿里云百炼 API Key 无效（InvalidApiKey）。" };
  }
  if (code === "DataInspectionFailed") {
    return { kind: "client_error", retryable: false, message: summary.message?.slice(0, 240) || "请求未通过阿里云百炼内容安全检测（DataInspectionFailed）。" };
  }
  return base;
};

const classifyBigModelError: ErrorClassifier = (_gw, status, headers, bodySnippet) => {
  const base = defaultClassifyHttpError(status, headers, bodySnippet);
  const summary = extractErrorSummary(bodySnippet);
  switch (summary.code) {
    case "1113":
      return { kind: "quota_exhausted", retryable: true, message: summary.message?.slice(0, 240) || "智谱 BigModel 余额不足或无可用资源包（1113）。" };
    case "1309":
    case "1310":
      return { kind: "quota_exhausted", retryable: true, message: summary.message?.slice(0, 240) || `智谱 GLM Coding Plan 套餐已过期或周期额度已耗尽（${summary.code}）。` };
    case "1000":
    case "1001":
    case "1002":
    case "1003":
    case "1005":
    case "1220":
      return { kind: "auth_error", retryable: false, message: summary.message?.slice(0, 240) || `智谱 BigModel 鉴权失败或无权限（${summary.code}）。` };
    case "1302":
    case "1303":
    case "1305":
    case "1308":
      return { kind: "rate_limited", retryable: true, retryAfterMs: base.retryAfterMs, message: summary.message?.slice(0, 240) || `智谱 BigModel 触发并发或窗口速率限制（${summary.code}）。` };
    case "1211":
      return { kind: "client_error", retryable: false, message: summary.message?.slice(0, 240) || "智谱 BigModel 找不到指定模型（1211），请核对模型 ID。" };
    case "1261":
      return { kind: "client_error", retryable: false, message: summary.message?.slice(0, 240) || "请求超出智谱 BigModel 上下文长度限制（1261）。" };
    case "1301":
      return { kind: "client_error", retryable: false, message: summary.message?.slice(0, 240) || "请求未通过智谱 BigModel 内容安全检测（1301）。" };
    default:
      return base;
  }
};

const classifyVolcengineArkError: ErrorClassifier = (_gw, status, headers, bodySnippet) => {
  const base = defaultClassifyHttpError(status, headers, bodySnippet);
  const summary = extractErrorSummary(bodySnippet);
  const code = summary.code ?? "";
  if (code === "AccountOverdueError" || code === "SetLimitExceeded") {
    return { kind: "quota_exhausted", retryable: true, message: summary.message?.slice(0, 240) || `火山方舟账户欠费或触发消费限额（${code}）。` };
  }
  if (code === "ModelAccountRpmRateLimitExceeded" || code === "ModelAccountTpmRateLimitExceeded" || code === "RequestBurstTooFast") {
    return { kind: "rate_limited", retryable: true, retryAfterMs: base.retryAfterMs, message: summary.message?.slice(0, 240) || `火山方舟触发速率限制（${code}）。` };
  }
  if (code === "ServerOverloaded") {
    return { kind: "upstream_error", retryable: true, retryAfterMs: base.retryAfterMs, message: summary.message?.slice(0, 240) || "火山方舟推理服务过载（ServerOverloaded）。" };
  }
  if (code === "InvalidEndpoint.ClosedEndpoint") {
    return { kind: "client_error", retryable: false, message: summary.message?.slice(0, 240) || "火山方舟推理接入点已关闭（InvalidEndpoint.ClosedEndpoint）。" };
  }
  return base;
};

const classifyMistralError: ErrorClassifier = (_gw, status, headers, bodySnippet) => {
  const base = defaultClassifyHttpError(status, headers, bodySnippet);
  const summary = extractErrorSummary(bodySnippet);
  if (summary.code === "2300" || summary.type === "billing_wallet_depleted") {
    return { kind: "quota_exhausted", retryable: true, message: summary.message?.slice(0, 240) || "Mistral 账户钱包余额已用尽（2300）。" };
  }
  if (summary.code === "1300") {
    return { kind: "rate_limited", retryable: true, retryAfterMs: base.retryAfterMs, message: summary.message?.slice(0, 240) || "Mistral 触发请求速率限制（1300）。" };
  }
  if (summary.code === "1500") {
    return { kind: "client_error", retryable: false, message: summary.message?.slice(0, 240) || "Mistral 找不到指定模型（1500），请核对模型 ID。" };
  }
  if (summary.code === "3059") {
    return { kind: "upstream_error", retryable: true, retryAfterMs: base.retryAfterMs, message: summary.message?.slice(0, 240) || "Mistral 推理服务容量繁忙（3059），请稍后重试。" };
  }
  return base;
};

const classifyHunyuanError: ErrorClassifier = (_gw, status, headers, bodySnippet) => {
  const base = defaultClassifyHttpError(status, headers, bodySnippet);
  const summary = extractErrorSummary(bodySnippet);
  const code = summary.code ?? "";
  if (code === "AccountArrears" || code.includes("ResourceInsufficient")) {
    return { kind: "quota_exhausted", retryable: true, message: summary.message?.slice(0, 240) || `腾讯混元账户欠费或资源包不足（${code}）。` };
  }
  if (code.includes("RequestLimitExceeded")) {
    return { kind: "rate_limited", retryable: true, retryAfterMs: base.retryAfterMs, message: summary.message?.slice(0, 240) || `腾讯混元触发速率限制（${code}）。` };
  }
  if (code.startsWith("AuthFailure") || status === 401) {
    return {
      kind: "auth_error",
      retryable: false,
      message: summary.message?.slice(0, 240) || "腾讯混元鉴权失败，请使用混元 / TokenHub 的 sk- 专属 API Key（勿填腾讯云 CAM SecretId/SecretKey）。",
    };
  }
  return base;
};

const classifyStepFunError: ErrorClassifier = (_gw, status, headers, bodySnippet) => {
  const base = defaultClassifyHttpError(status, headers, bodySnippet);
  const summary = extractErrorSummary(bodySnippet);
  if (status === 401) {
    return {
      kind: "auth_error",
      retryable: false,
      message: summary.message?.slice(0, 240) || "阶跃星辰 API Key 鉴权失败，请确认国内区 (.com) 与国际区 (.ai) 密钥未混用。",
    };
  }
  return base;
};

const classifyYiError: ErrorClassifier = (_gw, status, headers, bodySnippet) => {
  const base = defaultClassifyHttpError(status, headers, bodySnippet);
  const summary = extractErrorSummary(bodySnippet);
  if (status === 410 || status === 404) {
    return {
      kind: "client_error",
      retryable: false,
      message: summary.message?.slice(0, 240) || "零一万物公开消费端 API 已于 2026-09-03 关停；若使用企业版或兼容端点请核对接口地址与模型名。",
    };
  }
  return base;
};

const classifyQianfanError: ErrorClassifier = (_gw, status, headers, bodySnippet) => {
  const base = defaultClassifyHttpError(status, headers, bodySnippet);
  const summary = extractErrorSummary(bodySnippet);
  if (status === 401) {
    return {
      kind: "auth_error",
      retryable: false,
      message: summary.message?.slice(0, 240) || "百度千帆鉴权失败，请使用 bce-v3/ 开头的千帆 API Key 作为 Bearer 凭据。",
    };
  }
  return base;
};

const classifyNvidiaNimError: ErrorClassifier = (_gw, status, headers, bodySnippet) => {
  const base = defaultClassifyHttpError(status, headers, bodySnippet);
  const summary = extractErrorSummary(bodySnippet);
  if (status === 410) {
    return {
      kind: "client_error",
      retryable: false,
      message: summary.message?.slice(0, 240) || "NVIDIA NIM 该模型已下线或停止托管（HTTP 410），请从模型列表重新选择。",
    };
  }
  if (status === 401) {
    return {
      kind: "auth_error",
      retryable: false,
      message: summary.message?.slice(0, 240) || "NVIDIA NIM 鉴权失败，请检查来自 build.nvidia.com 的 nvapi- 密钥。",
    };
  }
  return base;
};

const localEngineError = (notFoundHint: string): ErrorClassifier => (_gw, status, headers, bodySnippet) => {
  const base = defaultClassifyHttpError(status, headers, bodySnippet);
  if (status === 404) {
    const summary = extractErrorSummary(bodySnippet);
    return { kind: "client_error", retryable: false, message: summary.message?.slice(0, 240) || notFoundHint };
  }
  return base;
};

const ADAPTER_SPECS: readonly BuiltinAdapterSpec[] = [
  {
    id: "generic-openai",
    name: "OpenAI 兼容（通用）",
    egressDomains: [],
    supportedProtocols: ["openai-chat", "openai-responses"],
    quotaMode: "rate-limit-headers",
    defaultAuthMode: "api-key",
  },
  {
    id: "openai",
    name: "OpenAI",
    egressDomains: ["api.openai.com", "auth.openai.com", "chatgpt.com"],
    supportedProtocols: ["openai-responses", "openai-chat"],
    defaultUpstreamUrl: "https://api.openai.com/v1",
    quotaMode: "rate-limit-headers",
    consoleUrl: "https://platform.openai.com/settings/organization/billing/overview",
    defaultAuthMode: "api-key",
  },
  {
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
    planListModels: (gw, cursor) => {
      const query = cursor ? `?limit=100&after_id=${encodeURIComponent(cursor)}` : "?limit=100";
      return {
        url: `${anthropicBase(gw.upstreamUrl)}/models${query}`,
        method: "GET",
        headers: { "anthropic-version": "2023-06-01" },
        includeAuth: true,
      };
    },
    parseModels: (_gw, res) => parseAnthropicModels(res.body),
    classifyError: (_gw, status, headers, bodySnippet) => {
      const base = defaultClassifyHttpError(status, headers, bodySnippet);
      const lower = bodySnippet.toLowerCase();
      if (lower.includes("enforced_spend_limit_reached")) {
        return { kind: "quota_exhausted", retryable: true, message: base.message || "Anthropic 账户消费上限已达。" };
      }
      if (status === 529 || (status !== 429 && lower.includes("overloaded_error"))) {
        return { ...base, kind: "upstream_error", retryable: true };
      }
      return base;
    },
  },
  {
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
    modelsBase: replaceSuffix(/\/api$/, "/api/v1"),
    planQuotaQuery: async (gw) => ({
      url: `${replaceSuffix(/\/api$/, "/api/v1")(gw.upstreamUrl)}/key`,
      method: "GET",
      includeAuth: true,
      ...bearerOverride(gw),
    }),
    parseQuota: async (_gw, res) => parseOpenRouterQuota(res.body),
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    egressDomains: ["api.deepseek.com", "platform.deepseek.com"],
    supportedProtocols: ["openai-chat", "anthropic-messages"],
    defaultUpstreamUrl: "https://api.deepseek.com/v1",
    protocolUpstreamUrls: {
      "openai-chat": "https://api.deepseek.com/v1",
      "anthropic-messages": "https://api.deepseek.com/anthropic",
    },
    quotaMode: "balance-api",
    consoleUrl: "https://platform.deepseek.com/usage",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    modelsBase: replaceSuffix(/\/anthropic$/, "/v1"),
    planQuotaQuery: async (gw) => ({
      url: `${stripSlash(gw.upstreamUrl).replace(/\/(?:v1|anthropic)$/, "")}/user/balance`,
      method: "GET",
      includeAuth: true,
      ...bearerOverride(gw),
    }),
    parseQuota: async (_gw, res) => parseDeepSeekQuota(res.body),
  },
  {
    id: "siliconflow",
    name: "SiliconFlow（硅基流动）",
    egressDomains: ["api.siliconflow.cn", "api.siliconflow.com", "cloud.siliconflow.cn", "cloud.siliconflow.com"],
    supportedProtocols: ["openai-chat", "anthropic-messages"],
    defaultUpstreamUrl: "https://api.siliconflow.cn/v1",
    regionalEndpoints: [
      { id: "cn", label: "国内区 (.cn)", upstreamUrl: "https://api.siliconflow.cn/v1" },
      { id: "global", label: "国际区 (.com)", upstreamUrl: "https://api.siliconflow.com/v1" },
    ],
    quotaMode: "manual-only",
    consoleUrl: "https://cloud.siliconflow.cn",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    classifyError: classifySiliconFlowError,
  },
  {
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
    modelsBase: replaceSuffix(/\/anthropic$/, "/v1"),
    planQuotaQuery: async (gw) => ({
      url: `${replaceSuffix(/\/anthropic$/, "/v1")(gw.upstreamUrl)}/users/me/balance`,
      method: "GET",
      includeAuth: true,
      ...bearerOverride(gw),
    }),
    parseQuota: async (gw, res) => parseMoonshotQuota(res.body, gw.upstreamUrl),
    classifyError: classifyMoonshotError,
  },
  {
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
    planListModels: (gw, cursor) => {
      const base = stripSlash(gw.upstreamUrl);
      const query = cursor ? `?pageToken=${encodeURIComponent(cursor)}` : "";
      return { url: `${base}/models${query}`, method: "GET", includeAuth: true };
    },
    parseModels: (_gw, res) => {
      const parsed = parseOpenAiStyleModels(res.body);
      let nextCursor: string | undefined;
      try {
        const raw = JSON.parse(res.body) as Record<string, unknown>;
        if (typeof raw?.nextPageToken === "string" && raw.nextPageToken.trim()) {
          nextCursor = raw.nextPageToken.trim();
        }
      } catch {
        // parseOpenAiStyleModels already validated JSON; keep defensive catch
      }
      return {
        models: parsed.models.map((m) => (m.id.startsWith("models/") ? { ...m, id: m.id.slice(7) } : m)),
        ...(nextCursor ? { nextCursor } : {}),
      };
    },
    classifyError: classifyGoogleGeminiError,
  },
  {
    id: "dashscope",
    name: "阿里云百炼 · DashScope",
    egressLabel: "阿里云百炼",
    egressDomains: [
      "dashscope.aliyuncs.com",
      "dashscope-intl.aliyuncs.com",
      "dashscope-us.aliyuncs.com",
      "cn-hongkong.dashscope.aliyuncs.com",
    ],
    supportedProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
    defaultUpstreamUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    protocolUpstreamUrls: {
      "openai-chat": "https://dashscope.aliyuncs.com/compatible-mode/v1",
      "openai-responses": "https://dashscope.aliyuncs.com/compatible-mode/v1",
      "anthropic-messages": "https://dashscope.aliyuncs.com/apps/anthropic",
    },
    regionalEndpoints: [
      {
        id: "cn-beijing",
        label: "国内北京",
        upstreamUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        protocolUpstreamUrls: {
          "openai-chat": "https://dashscope.aliyuncs.com/compatible-mode/v1",
          "openai-responses": "https://dashscope.aliyuncs.com/compatible-mode/v1",
          "anthropic-messages": "https://dashscope.aliyuncs.com/apps/anthropic",
        },
      },
      {
        id: "sg",
        label: "国际新加坡",
        upstreamUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
        protocolUpstreamUrls: {
          "openai-chat": "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
          "openai-responses": "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
          "anthropic-messages": "https://dashscope-intl.aliyuncs.com/apps/anthropic",
        },
      },
      {
        id: "us",
        label: "美区弗吉尼亚",
        upstreamUrl: "https://dashscope-us.aliyuncs.com/compatible-mode/v1",
        protocolUpstreamUrls: {
          "openai-chat": "https://dashscope-us.aliyuncs.com/compatible-mode/v1",
          "openai-responses": "https://dashscope-us.aliyuncs.com/compatible-mode/v1",
          "anthropic-messages": "https://dashscope-us.aliyuncs.com/apps/anthropic",
        },
      },
      {
        id: "hk",
        label: "中国香港",
        upstreamUrl: "https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1",
      },
    ],
    quotaMode: "manual-only",
    consoleUrl: "https://bailian.console.aliyun.com",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    modelsBase: replaceSuffix(/\/apps\/anthropic$/, "/compatible-mode/v1"),
    classifyError: classifyDashScopeError,
  },
  {
    id: "bigmodel",
    name: "智谱 · BigModel",
    egressLabel: "智谱 BigModel",
    egressDomains: ["open.bigmodel.cn", "api.z.ai"],
    supportedProtocols: ["openai-chat", "anthropic-messages"],
    defaultUpstreamUrl: "https://open.bigmodel.cn/api/paas/v4",
    protocolUpstreamUrls: {
      "openai-chat": "https://open.bigmodel.cn/api/paas/v4",
      "anthropic-messages": "https://open.bigmodel.cn/api/anthropic",
    },
    regionalEndpoints: [
      {
        id: "cn",
        label: "国内智谱 (.cn)",
        upstreamUrl: "https://open.bigmodel.cn/api/paas/v4",
        protocolUpstreamUrls: {
          "openai-chat": "https://open.bigmodel.cn/api/paas/v4",
          "anthropic-messages": "https://open.bigmodel.cn/api/anthropic",
        },
      },
      {
        id: "global",
        label: "国际 Z.ai",
        upstreamUrl: "https://api.z.ai/api/paas/v4",
        protocolUpstreamUrls: {
          "openai-chat": "https://api.z.ai/api/paas/v4",
          "anthropic-messages": "https://api.z.ai/api/anthropic",
        },
      },
    ],
    quotaMode: "manual-only",
    consoleUrl: "https://open.bigmodel.cn/finance-center",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    modelsBase: replaceSuffix(/\/api\/anthropic$/, "/api/paas/v4"),
    classifyError: classifyBigModelError,
  },
  {
    id: "volcengine-ark",
    name: "火山方舟",
    egressDomains: [
      "ark.cn-beijing.volces.com",
      "ark.ap-southeast.bytepluses.com",
      "ark.eu-west.bytepluses.com",
    ],
    supportedProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
    defaultUpstreamUrl: "https://ark.cn-beijing.volces.com/api/v3",
    protocolUpstreamUrls: {
      "openai-chat": "https://ark.cn-beijing.volces.com/api/v3",
      "openai-responses": "https://ark.cn-beijing.volces.com/api/v3",
      "anthropic-messages": "https://ark.cn-beijing.volces.com/api/coding",
    },
    regionalEndpoints: [
      {
        id: "cn-beijing",
        label: "国内北京",
        upstreamUrl: "https://ark.cn-beijing.volces.com/api/v3",
        protocolUpstreamUrls: {
          "openai-chat": "https://ark.cn-beijing.volces.com/api/v3",
          "openai-responses": "https://ark.cn-beijing.volces.com/api/v3",
          "anthropic-messages": "https://ark.cn-beijing.volces.com/api/coding",
        },
      },
      {
        id: "ap-southeast",
        label: "BytePlus 亚太",
        upstreamUrl: "https://ark.ap-southeast.bytepluses.com/api/v3",
        protocolUpstreamUrls: {
          "openai-chat": "https://ark.ap-southeast.bytepluses.com/api/v3",
          "openai-responses": "https://ark.ap-southeast.bytepluses.com/api/v3",
          "anthropic-messages": "https://ark.ap-southeast.bytepluses.com/api/coding",
        },
      },
      {
        id: "eu-west",
        label: "BytePlus 欧洲",
        upstreamUrl: "https://ark.eu-west.bytepluses.com/api/v3",
        protocolUpstreamUrls: {
          "openai-chat": "https://ark.eu-west.bytepluses.com/api/v3",
          "openai-responses": "https://ark.eu-west.bytepluses.com/api/v3",
          "anthropic-messages": "https://ark.eu-west.bytepluses.com/api/coding",
        },
      },
    ],
    quotaMode: "manual-only",
    consoleUrl: "https://console.volcengine.com/ark",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    modelsBase: replaceSuffix(/\/(?:coding|compatible)(?:\/v3)?$/, "/v3"),
    classifyError: classifyVolcengineArkError,
  },
  {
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
    modelsBase: replaceSuffix(/\/anthropic$/, "/v1"),
    planQuotaQuery: async (gw) => {
      if ((gw.authMode ?? "api-key") !== "api-key") return undefined;
      const url = miniMaxQuotaHost(gw.upstreamUrl);
      if (!url) return undefined;
      return { url, method: "GET", includeAuth: true, authScheme: "bearer" };
    },
    parseQuota: async (_gw, res) => parseMiniMaxQuota(res.body),
    classifyError: classifyMiniMaxError,
  },
  // OpenCode Go preserves 0.3.17 three-protocol and /v1/usage subscription quota support verbatim.
  {
    id: OPENCODE_GO_ADAPTER,
    name: "OpenCode Go",
    egressDomains: ["opencode.ai"],
    supportedProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
    defaultUpstreamUrl: "https://opencode.ai/inference/go/openai/v1",
    protocolUpstreamUrls: {
      "openai-chat": "https://opencode.ai/inference/go/openai/v1",
      "openai-responses": "https://opencode.ai/inference/go/openai/v1",
      "anthropic-messages": "https://opencode.ai/inference/go/anthropic/v1",
    },
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    sharedAuthHeader: true,
    defaultHeaders: { [OPENCODE_SESSION_HEADER]: "" },
    planListModels: (gw) => ({ url: openCodeGoBaseUrl(gw.upstreamUrl) + "/v1/models", method: "GET", includeAuth: true }),
    planQuotaQuery: async (gw) => {
      const url = resolveProviderProtocolEndpoints(gw).find(endpoint => isOpenCodeGoUpstream(endpoint.upstreamUrl))?.upstreamUrl ?? gw.upstreamUrl;
      return { url: openCodeGoBaseUrl(url) + "/v1/usage", method: "GET", includeAuth: true };
    },
    parseQuota: async (_gw, response) => parseOpenCodeGoQuota(response),
  },
  {
    id: "xai",
    name: "xAI (Grok)",
    egressDomains: ["api.x.ai", "us.api.x.ai", "console.x.ai"],
    supportedProtocols: ["openai-responses", "openai-chat"],
    defaultUpstreamUrl: "https://api.x.ai/v1",
    regionalEndpoints: [
      { id: "global", label: "国际区", upstreamUrl: "https://api.x.ai/v1" },
      { id: "us", label: "美国区域 (US)", upstreamUrl: "https://us.api.x.ai/v1" },
    ],
    quotaMode: "rate-limit-headers",
    consoleUrl: "https://console.x.ai",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
  },
  {
    id: "groq",
    name: "Groq",
    egressDomains: ["api.groq.com", "console.groq.com"],
    supportedProtocols: ["openai-chat", "openai-responses"],
    defaultUpstreamUrl: "https://api.groq.com/openai/v1",
    quotaMode: "rate-limit-headers",
    consoleUrl: "https://console.groq.com/settings/limits",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    classifyError: (_gw, status, headers, bodySnippet) => {
      const base = defaultClassifyHttpError(status, headers, bodySnippet);
      if (status === 498) {
        return { kind: "upstream_error", retryable: true, retryAfterMs: base.retryAfterMs, message: base.message || "Groq Flex Tier 当前容量已满（HTTP 498），请稍后重试。" };
      }
      return base;
    },
  },
  {
    id: "mistral",
    name: "Mistral AI",
    egressDomains: ["api.mistral.ai", "console.mistral.ai"],
    supportedProtocols: ["openai-chat", "openai-responses"],
    defaultUpstreamUrl: "https://api.mistral.ai/v1",
    quotaMode: "rate-limit-headers",
    consoleUrl: "https://console.mistral.ai/billing",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    classifyError: classifyMistralError,
  },
  {
    id: "together",
    name: "Together AI",
    egressDomains: ["api.together.xyz", "api.together.ai"],
    supportedProtocols: ["openai-chat"],
    defaultUpstreamUrl: "https://api.together.xyz/v1",
    regionalEndpoints: [
      { id: "xyz", label: "主站 (.xyz)", upstreamUrl: "https://api.together.xyz/v1" },
      { id: "ai", label: "备用域 (.ai)", upstreamUrl: "https://api.together.ai/v1" },
    ],
    quotaMode: "rate-limit-headers",
    consoleUrl: "https://api.together.xyz/settings/billing",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
  },
  {
    id: "fireworks",
    name: "Fireworks AI",
    egressDomains: ["api.fireworks.ai", "fireworks.ai"],
    supportedProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
    defaultUpstreamUrl: "https://api.fireworks.ai/inference/v1",
    protocolUpstreamUrls: {
      "openai-chat": "https://api.fireworks.ai/inference/v1",
      "openai-responses": "https://api.fireworks.ai/inference/v1",
      "anthropic-messages": "https://api.fireworks.ai/inference",
    },
    quotaMode: "rate-limit-headers",
    consoleUrl: "https://fireworks.ai/account/billing",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    modelsBase: replaceSuffix(/\/inference$/, "/inference/v1"),
  },
  {
    id: "deepinfra",
    name: "DeepInfra",
    egressDomains: ["api.deepinfra.com", "deepinfra.com"],
    supportedProtocols: ["openai-chat", "anthropic-messages"],
    defaultUpstreamUrl: "https://api.deepinfra.com/v1/openai",
    protocolUpstreamUrls: {
      "openai-chat": "https://api.deepinfra.com/v1/openai",
      "anthropic-messages": "https://api.deepinfra.com/anthropic",
    },
    quotaMode: "manual-only",
    consoleUrl: "https://deepinfra.com/dash/usage",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    modelsBase: replaceSuffix(/\/anthropic$/, "/v1/openai"),
  },
  {
    id: "cerebras",
    name: "Cerebras",
    egressDomains: ["api.cerebras.ai", "cloud.cerebras.ai"],
    supportedProtocols: ["openai-chat"],
    defaultUpstreamUrl: "https://api.cerebras.ai/v1",
    quotaMode: "rate-limit-headers",
    consoleUrl: "https://cloud.cerebras.ai",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
  },
  {
    id: "perplexity",
    name: "Perplexity",
    egressDomains: ["api.perplexity.ai", "www.perplexity.ai"],
    supportedProtocols: ["openai-chat", "openai-responses"],
    defaultUpstreamUrl: "https://api.perplexity.ai",
    protocolUpstreamUrls: {
      "openai-chat": "https://api.perplexity.ai",
      "openai-responses": "https://api.perplexity.ai/v1",
    },
    regionalEndpoints: [
      {
        id: "standard",
        label: "标准接口",
        upstreamUrl: "https://api.perplexity.ai",
        protocolUpstreamUrls: {
          "openai-chat": "https://api.perplexity.ai",
          "openai-responses": "https://api.perplexity.ai/v1",
        },
      },
      {
        id: "orchestrator",
        label: "Orchestrator",
        upstreamUrl: "https://api.perplexity.ai/orchestrator/v1",
      },
    ],
    quotaMode: "manual-only",
    consoleUrl: "https://www.perplexity.ai/settings/api",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    modelsBase: (upstreamUrl) => {
      const clean = stripSlash(upstreamUrl);
      if (URL.canParse(clean) && new URL(clean).pathname === "/") return `${clean}/v1`;
      return clean;
    },
  },
  {
    id: "baichuan",
    name: "百川智能 · Baichuan",
    egressDomains: ["api.baichuan-ai.com", "platform.baichuan-ai.com"],
    supportedProtocols: ["openai-chat"],
    defaultUpstreamUrl: "https://api.baichuan-ai.com/v1",
    quotaMode: "manual-only",
    consoleUrl: "https://platform.baichuan-ai.com/console/apikey",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
  },
  {
    id: "hunyuan",
    name: "腾讯混元 · Hunyuan",
    egressDomains: [
      "api.hunyuan.cloud.tencent.com",
      "tokenhub.tencentmaas.com",
      "tokenhub-intl.tencentmaas.com",
      "tokenhub-us.tencentcloudmaas.tech",
    ],
    supportedProtocols: ["openai-chat", "anthropic-messages"],
    defaultUpstreamUrl: "https://api.hunyuan.cloud.tencent.com/v1",
    regionalEndpoints: [
      { id: "classic", label: "混元直连", upstreamUrl: "https://api.hunyuan.cloud.tencent.com/v1" },
      { id: "tokenhub-cn", label: "TokenHub 国内", upstreamUrl: "https://tokenhub.tencentmaas.com/v1" },
      { id: "tokenhub-sg", label: "TokenHub 新加坡", upstreamUrl: "https://tokenhub-intl.tencentmaas.com/v1" },
      { id: "tokenhub-us", label: "TokenHub 美区", upstreamUrl: "https://tokenhub-us.tencentcloudmaas.tech/v1" },
    ],
    quotaMode: "manual-only",
    consoleUrl: "https://console.cloud.tencent.com/hunyuan",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    classifyError: classifyHunyuanError,
  },
  {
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
    planQuotaQuery: async (gw) => ({
      url: `${stripSlash(gw.upstreamUrl)}/accounts`,
      method: "GET",
      includeAuth: true,
      ...bearerOverride(gw),
    }),
    parseQuota: async (gw, res) => parseStepFunQuota(res.body, gw.upstreamUrl),
    classifyError: classifyStepFunError,
  },
  {
    id: "yi-01ai",
    name: "零一万物 · Yi",
    egressDomains: ["api.lingyiwanwu.com", "platform.lingyiwanwu.com"],
    supportedProtocols: ["openai-chat"],
    defaultUpstreamUrl: "https://api.lingyiwanwu.com/v1",
    quotaMode: "manual-only",
    consoleUrl: "https://platform.lingyiwanwu.com/apikeys",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    classifyError: classifyYiError,
  },
  {
    id: "qianfan",
    name: "百度千帆 · Qianfan",
    egressDomains: ["qianfan.baidubce.com", "console.bce.baidu.com"],
    supportedProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
    defaultUpstreamUrl: "https://qianfan.baidubce.com/v2",
    protocolUpstreamUrls: {
      "openai-chat": "https://qianfan.baidubce.com/v2",
      "openai-responses": "https://qianfan.baidubce.com/v2",
      "anthropic-messages": "https://qianfan.baidubce.com/anthropic",
    },
    quotaMode: "manual-only",
    consoleUrl: "https://console.bce.baidu.com/qianfan",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    modelsBase: replaceSuffix(/\/anthropic$/, "/v2"),
    classifyError: classifyQianfanError,
  },
  {
    id: "nvidia-nim",
    name: "NVIDIA NIM",
    egressDomains: ["integrate.api.nvidia.com", "build.nvidia.com"],
    supportedProtocols: ["openai-chat"],
    defaultUpstreamUrl: "https://integrate.api.nvidia.com/v1",
    quotaMode: "manual-only",
    consoleUrl: "https://build.nvidia.com",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    classifyError: classifyNvidiaNimError,
  },
  {
    id: "ollama",
    name: "Ollama（本地）",
    egressDomains: ["127.0.0.1", "localhost", "ollama.com"],
    egressDefaultRoute: "direct",
    supportedProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
    defaultUpstreamUrl: "http://127.0.0.1:11434/v1",
    regionalEndpoints: [
      { id: "local", label: "本地服务", upstreamUrl: "http://127.0.0.1:11434/v1" },
      { id: "cloud", label: "Ollama Cloud", upstreamUrl: "https://ollama.com/v1" },
    ],
    quotaMode: "manual-only",
    defaultAuthMode: "none",
    classifyError: localEngineError("本地 Ollama 未找到该模型（404），请先执行 ollama pull <模型名> 或重新拉取模型列表。"),
  },
  {
    id: "lmstudio",
    name: "LM Studio（本地）",
    egressDomains: ["127.0.0.1", "localhost"],
    egressDefaultRoute: "direct",
    supportedProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
    defaultUpstreamUrl: "http://127.0.0.1:1234/v1",
    quotaMode: "manual-only",
    defaultAuthMode: "none",
    classifyError: localEngineError("本地 LM Studio 未找到已加载模型（404），请先在 LM Studio 中加载模型并开启 Local Server。"),
  },
  {
    id: "vllm",
    name: "vLLM（本地）",
    egressDomains: ["127.0.0.1", "localhost"],
    egressDefaultRoute: "direct",
    supportedProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
    defaultUpstreamUrl: "http://127.0.0.1:8000/v1",
    quotaMode: "manual-only",
    defaultAuthMode: "none",
    classifyError: localEngineError("本地 vLLM 未找到该模型（404），请核对 --served-model-name 与请求模型 ID 是否一致。"),
  },
  {
    id: "azure-openai",
    name: "Azure OpenAI / Microsoft Foundry",
    egressDomains: ["*.openai.azure.com", "*.services.ai.azure.com", "ai.azure.com"],
    supportedProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
    quotaMode: "manual-only",
    consoleUrl: "https://ai.azure.com",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "api-key",
    defaultAuthPrefix: "",
    sharedAuthHeader: true,
    modelsBase: replaceSuffix(/\/anthropic(?:\/v1)?$/, "/openai/v1"),
  },
  {
    id: "aws-bedrock",
    name: "Amazon Bedrock",
    egressDomains: ["bedrock-mantle.us-east-1.api.aws", "console.aws.amazon.com"],
    supportedProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
    defaultUpstreamUrl: "https://bedrock-mantle.us-east-1.api.aws/v1",
    protocolUpstreamUrls: {
      "openai-chat": "https://bedrock-mantle.us-east-1.api.aws/v1",
      "openai-responses": "https://bedrock-mantle.us-east-1.api.aws/v1",
      "anthropic-messages": "https://bedrock-mantle.us-east-1.api.aws/anthropic",
    },
    quotaMode: "manual-only",
    consoleUrl: "https://console.aws.amazon.com/bedrock/",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    sharedAuthHeader: true,
    modelsBase: replaceSuffix(/\/anthropic(?:\/v1)?$/, "/v1"),
  },
  {
    id: "google-vertex",
    name: "Google Vertex AI",
    egressDomains: ["aiplatform.googleapis.com", "aiplatform.us.rep.googleapis.com", "cloud.google.com", "console.cloud.google.com"],
    supportedProtocols: ["openai-chat", "openai-responses"],
    quotaMode: "manual-only",
    consoleUrl: "https://console.cloud.google.com/vertex-ai",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    listModels: false,
  },
  {
    id: "cloudflare-workers-ai",
    name: "Cloudflare Workers AI",
    egressDomains: ["api.cloudflare.com", "dash.cloudflare.com"],
    supportedProtocols: ["openai-chat"],
    quotaMode: "manual-only",
    consoleUrl: "https://dash.cloudflare.com/",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    planListModels: planCloudflareModels,
    parseModels: parseCloudflareModels,
  },
  {
    id: "vercel-ai-gateway",
    name: "Vercel AI Gateway",
    egressDomains: ["ai-gateway.vercel.sh", "vercel.com"],
    supportedProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
    defaultUpstreamUrl: "https://ai-gateway.vercel.sh/v1",
    protocolUpstreamUrls: {
      "openai-chat": "https://ai-gateway.vercel.sh/v1",
      "openai-responses": "https://ai-gateway.vercel.sh/v1",
      "anthropic-messages": "https://ai-gateway.vercel.sh",
    },
    quotaMode: "balance-api",
    consoleUrl: "https://vercel.com/ai-gateway",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    modelsBase: (url) => anthropicBase(stripSlash(url)),
    planQuotaQuery: officialBalancePlan("https://ai-gateway.vercel.sh", "/v1/credits"),
    parseQuota: async (_gw, res) => parseProviderBalance(res.body, "balance", "usd"),
  },
  {
    id: "cohere",
    name: "Cohere",
    egressDomains: ["api.cohere.ai", "dashboard.cohere.com"],
    supportedProtocols: ["openai-chat"],
    defaultUpstreamUrl: "https://api.cohere.ai/compatibility/v1",
    quotaMode: "manual-only",
    consoleUrl: "https://dashboard.cohere.com/",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    planListModels: planCohereModels,
    parseModels: parseCohereModels,
  },
  {
    id: "huggingface",
    name: "Hugging Face Inference Providers",
    egressDomains: ["router.huggingface.co", "huggingface.co"],
    supportedProtocols: ["openai-chat", "openai-responses"],
    defaultUpstreamUrl: "https://router.huggingface.co/v1",
    protocolUpstreamUrls: {
      "openai-chat": "https://router.huggingface.co/v1",
      "openai-responses": "https://router.huggingface.co/v1",
    },
    quotaMode: "manual-only",
    consoleUrl: "https://huggingface.co/settings/inference-providers",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
  },
  {
    id: "sambanova",
    name: "SambaNova Cloud",
    egressDomains: ["api.sambanova.ai", "cloud.sambanova.ai"],
    supportedProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
    defaultUpstreamUrl: "https://api.sambanova.ai/v1",
    protocolUpstreamUrls: {
      "openai-chat": "https://api.sambanova.ai/v1",
      "openai-responses": "https://api.sambanova.ai/v1",
      "anthropic-messages": "https://api.sambanova.ai",
    },
    quotaMode: "manual-only",
    consoleUrl: "https://cloud.sambanova.ai/",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    modelsBase: (url) => anthropicBase(stripSlash(url)),
  },
  {
    id: "novita",
    name: "Novita AI",
    egressDomains: ["api.novita.ai", "novita.ai"],
    supportedProtocols: ["openai-chat", "anthropic-messages"],
    defaultUpstreamUrl: "https://api.novita.ai/openai",
    protocolUpstreamUrls: {
      "openai-chat": "https://api.novita.ai/openai",
      "anthropic-messages": "https://api.novita.ai/anthropic",
    },
    quotaMode: "balance-api",
    consoleUrl: "https://novita.ai/settings/key-management",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    sharedAuthHeader: true,
    modelsBase: replaceSuffix(/\/anthropic(?:\/v1)?$/, "/openai"),
    planQuotaQuery: officialBalancePlan("https://api.novita.ai", "/openapi/v1/billing/balance/detail"),
    parseQuota: async (_gw, res) => parseProviderBalance(res.body, "availableBalance", "usd", 10_000),
  },
  {
    id: "nebius",
    name: "Nebius Token Factory",
    egressDomains: ["api.tokenfactory.nebius.com", "tokenfactory.nebius.com"],
    supportedProtocols: ["openai-chat"],
    defaultUpstreamUrl: "https://api.tokenfactory.nebius.com/v1",
    quotaMode: "manual-only",
    consoleUrl: "https://tokenfactory.nebius.com/",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
  },
  {
    id: "hyperbolic",
    name: "Hyperbolic",
    egressDomains: ["api.hyperbolic.ai", "app.hyperbolic.ai"],
    supportedProtocols: ["openai-chat"],
    defaultUpstreamUrl: "https://api.hyperbolic.ai/inference/v1",
    quotaMode: "balance-api",
    consoleUrl: "https://app.hyperbolic.ai/models",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    planQuotaQuery: officialBalancePlan("https://api.hyperbolic.ai", "/v2/customer/balance"),
    parseQuota: async (_gw, res) => parseProviderBalance(res.body, "balanceCents", "usd", 100),
  },
  {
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
    planListModels: (gw) => new URL(gw.upstreamUrl).origin === "https://responses.chutes.ai"
      ? { url: "https://llm.chutes.ai/v1/models", method: "GET", includeAuth: false }
      : { url: `${stripSlash(gw.upstreamUrl)}/models`, method: "GET", includeAuth: true },
    planQuotaQuery: officialBalancePlan(["https://llm.chutes.ai", "https://responses.chutes.ai"], "/users/me", "https://api.chutes.ai"),
    parseQuota: async (_gw, res) => {
      const balance = parseProviderBalance(res.body, "balance", "usd");
      return balance.state === "exhausted"
        ? { ...balance, state: "unknown", message: "钱包余额为零，订阅余量按模型查询。" } : balance;
    },
  },
  {
    id: "modelscope",
    name: "魔搭社区 · ModelScope",
    egressDomains: ["api-inference.modelscope.cn", "modelscope.cn"],
    supportedProtocols: ["openai-chat", "anthropic-messages"],
    defaultUpstreamUrl: "https://api-inference.modelscope.cn/v1",
    protocolUpstreamUrls: {
      "openai-chat": "https://api-inference.modelscope.cn/v1",
      "anthropic-messages": "https://api-inference.modelscope.cn",
    },
    quotaMode: "manual-only",
    consoleUrl: "https://modelscope.cn/my/myaccesstoken",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    modelsBase: (url) => anthropicBase(stripSlash(url)),
  },
  {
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
    planListModels: (gw) => ({
      url: /^https:\/\/moark\.com\/(?:v1|anthropic(?:\/v1)?)\/?$/.test(gw.upstreamUrl)
        ? "https://api.moark.com/v1/models" : `${anthropicBase(stripSlash(gw.upstreamUrl))}/models`,
      method: "GET", includeAuth: true, ...bearerOverride(gw),
    }),
    classifyError: (_gw, status, headers, body) => {
      const message = extractErrorSummary(body).message ?? "";
      if (status === 400 && /free API access limit exceeded|已达到最大当日免费 API 使用次数/i.test(message)) {
        return { kind: "quota_exhausted", retryable: true, message: "模力方舟当日免费额度已用尽。" };
      }
      return defaultClassifyHttpError(status, headers, body);
    },
  },
  {
    id: "infini-ai",
    name: "无问芯穹 · Infini-AI",
    egressDomains: ["cloud.infini-ai.com", "docs.infini-ai.com"],
    supportedProtocols: ["openai-chat", "anthropic-messages"],
    defaultUpstreamUrl: "https://cloud.infini-ai.com/maas/v1",
    protocolUpstreamUrls: {
      "openai-chat": "https://cloud.infini-ai.com/maas/v1",
      "anthropic-messages": "https://cloud.infini-ai.com/maas",
    },
    quotaMode: "manual-only",
    consoleUrl: "https://cloud.infini-ai.com/",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    sharedAuthHeader: true,
    modelsBase: (url) => anthropicBase(stripSlash(url)),
    classifyError: (_gw, status, headers, body) => {
      if (["10017", "10024"].includes(extractErrorSummary(body).code ?? "")) {
        return { kind: "quota_exhausted", retryable: true, message: "GenStudio 账户余额不足或达到消费预算上限。" };
      }
      return defaultClassifyHttpError(status, headers, body);
    },
  },
  {
    id: "ppio",
    name: "派欧云 · PPIO",
    egressDomains: ["api.ppio.com", "ppio.com"],
    supportedProtocols: ["openai-chat", "anthropic-messages"],
    defaultUpstreamUrl: "https://api.ppio.com/openai/v1",
    protocolUpstreamUrls: {
      "openai-chat": "https://api.ppio.com/openai/v1",
      "anthropic-messages": "https://api.ppio.com/anthropic",
    },
    quotaMode: "balance-api",
    consoleUrl: "https://ppio.com/",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    sharedAuthHeader: true,
    modelsBase: replaceSuffix(/\/anthropic(?:\/v1)?$/, "/openai/v1"),
    planQuotaQuery: officialBalancePlan("https://api.ppio.com", "/openapi/v1/billing/balance/detail"),
    parseQuota: async (_gw, res) => parseProviderBalance(res.body, "availableBalance", "cny", 10_000),
  },
  {
    id: "new-api",
    name: "New API / One API",
    egressDomains: [],
    supportedProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
    quotaMode: "balance-api",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    planQuotaQuery: proxyQuotaPlan("/api/usage/token/"),
    parseQuota: async (_gw, res) => parseNewApiQuota(res.body),
  },
  {
    id: "litellm",
    name: "LiteLLM Proxy",
    egressDomains: [],
    supportedProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
    quotaMode: "balance-api",
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    planQuotaQuery: proxyQuotaPlan("/key/info"),
    parseQuota: async (_gw, res) => parseLiteLlmQuota(res.body),
  },
];

export const BUILTIN_EGRESS_PRESETS: readonly EgressPreset[] = [
  ...ADAPTER_SPECS.map((spec): EgressPreset => ({
    categoryId: spec.id,
    label: spec.egressLabel ?? spec.name,
    domains: [...spec.egressDomains],
    ...(spec.egressDefaultRoute ? { defaultRoute: spec.egressDefaultRoute } : {}),
  })),
  ...CHANNEL_EGRESS_PRESETS,
];

function buildAdapter(spec: BuiltinAdapterSpec): ResolvedProviderAdapter {
  const egress = BUILTIN_EGRESS_PRESETS.find((preset) => preset.categoryId === spec.id);
  const defaultEnabledProtocols = spec.supportedProtocols.filter(protocol => spec.protocolUpstreamUrls?.[protocol] !== undefined);
  const info: ProviderAdapterInfo = {
    id: spec.id,
    name: spec.name,
    source: "builtin",
    supportedProtocols: spec.supportedProtocols,
    ...(spec.defaultUpstreamUrl ? { defaultUpstreamUrl: spec.defaultUpstreamUrl } : {}),
    ...(spec.protocolUpstreamUrls ? { protocolUpstreamUrls: spec.protocolUpstreamUrls } : {}),
    ...(defaultEnabledProtocols.length > 1 ? { defaultEnabledProtocols } : {}),
    ...(spec.regionalEndpoints ? { regionalEndpoints: spec.regionalEndpoints } : {}),
    ...(spec.quotaMode ? { quotaMode: spec.quotaMode } : {}),
    ...(spec.consoleUrl ? { consoleUrl: spec.consoleUrl } : {}),
    ...(spec.defaultAuthMode ? { defaultAuthMode: spec.defaultAuthMode } : {}),
    ...(spec.defaultAuthHeader ? { defaultAuthHeader: spec.defaultAuthHeader } : {}),
    ...(spec.defaultAuthPrefix !== undefined ? { defaultAuthPrefix: spec.defaultAuthPrefix } : {}),
    ...(spec.sharedAuthHeader ? { sharedAuthHeader: true } : {}),
    ...(spec.defaultHeaders ? { defaultHeaders: spec.defaultHeaders } : {}),
    capabilities: {
      listModels: spec.listModels !== false,
      queryQuota: spec.planQuotaQuery !== undefined && spec.parseQuota !== undefined,
      classifyError: true,
    },
    ...(egress ? { egress } : {}),
  };
  return {
    info,
    isExternal: false,
    planQuotaQuery: spec.planQuotaQuery,
    parseQuota: spec.parseQuota,
    async planListModels(gateway, cursor) {
      if (spec.planListModels) return spec.planListModels(gateway, cursor);
      const base = spec.modelsBase ? spec.modelsBase(gateway.upstreamUrl) : stripSlash(gateway.upstreamUrl);
      return { url: `${base}/models`, method: "GET", includeAuth: true, ...(!spec.sharedAuthHeader && bearerOverride(gateway)) };
    },
    async parseModels(gateway, response) {
      return spec.parseModels ? spec.parseModels(gateway, response) : parseOpenAiStyleModels(response.body);
    },
    async classifyError(gateway, status, headers, bodySnippet) {
      return spec.classifyError
        ? spec.classifyError(gateway, status, headers, bodySnippet)
        : defaultClassifyHttpError(status, headers, bodySnippet);
    },
  };
}

export const BUILTIN_ADAPTERS: readonly ResolvedProviderAdapter[] = ADAPTER_SPECS.map(buildAdapter);

export const BUILTIN_BY_ID = new Map(BUILTIN_ADAPTERS.map((adapter) => [adapter.info.id, adapter]));

export function defaultAdapterIdForProtocol(protocol: GatewayProtocol): string {
  return protocol === "anthropic-messages" ? "anthropic" : "generic-openai";
}

export function builtinAdapterFor(gateway: Pick<ProviderGateway, "adapter" | "protocol">): ResolvedProviderAdapter | undefined {
  return BUILTIN_BY_ID.get(gateway.adapter ?? defaultAdapterIdForProtocol(gateway.protocol));
}
