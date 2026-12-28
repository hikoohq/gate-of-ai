import { Transform } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { forbidden, invalidArgument, type ProviderErrorClassification } from "@hikoo-core/ai-law-contracts";
import { effectiveGatewayAuth, type ProviderGateway } from "@hikoo-core/ai-scroll-spec";
import { redactSecrets } from "@hikoo-core/ai-tide-core";
import type { AdapterRequestPlan } from "./adapters.js";

export { redactSecrets };

export const HEADER_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
export const FORBIDDEN_TRANSPORT_HEADERS: ReadonlySet<string> = new Set([
  "x-forwarded-proto",
  "host",
  "via",
  "connection",
  "transfer-encoding",
  "te",
  "x-forwarded-host",
  "forwarded",
  "x-forwarded-for",
  "content-length",
  "proxy-connection",
  "proxy-authenticate",
  "trailer",
  "proxy-authorization",
  "upgrade",
  "keep-alive",
]);
export const FORBIDDEN_PLAN_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "x-api-key",
  ...FORBIDDEN_TRANSPORT_HEADERS,
]);
const SENSITIVE_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  "set-cookie",
  "www-authenticate",
  "proxy-authenticate",
  "authorization",
  "x-api-key",
  "proxy-authorization",
  "cookie",
]);

export function includeJsonEscapes(credentials: ReadonlyArray<string | undefined>): ReadonlyArray<string | undefined> {
  const escaped = credentials.map((secret) => secret && JSON.stringify(secret).slice(1, -1))
    .filter((secret, index) => secret !== credentials[index]);
  return [...escaped, ...credentials];
}

export function createSecretRedactor(secrets: ReadonlyArray<string | undefined>): Transform {
  const tokens = secrets.flatMap((secret) => secret?.trim() ? [secret.trim()] : []).sort((a, b) => b.length - a.length);
  const decoder = new StringDecoder("utf8");
  let pending = "";
  return new Transform({
    transform(chunk, _encoding, done) {
      const safe = redactSecrets(pending + decoder.write(chunk), tokens);
      let hold = 0;
      // A credential may straddle chunks. Keep only a suffix that can still match one.
      for (const token of tokens) {
        for (let size = Math.min(token.length - 1, safe.length); size > hold; size--) {
          if (safe.endsWith(token.slice(0, size))) { hold = size; break; }
        }
      }
      const split = safe.length - hold;
      pending = safe.slice(split);
      done(null, safe.slice(0, split));
    },
    flush(done) { done(null, redactSecrets(pending + decoder.end(), tokens)); },
  });
}

export function sanitizeResponseHeadersForAdapter(
  headers: Headers,
  secrets: ReadonlyArray<string | undefined> = [],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of headers.entries()) {
    if (!SENSITIVE_RESPONSE_HEADERS.has(name.toLowerCase()) && redactSecrets(name, secrets) === name) {
      out[name] = redactSecrets(value, secrets);
    }
  }
  return out;
}

export function parseRetryAfterMs(headers: Headers): number | undefined {
  const raw = headers.get("retry-after")?.trim();
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.max(1_000, Math.min(600_000, Math.round(seconds * 1_000)));
  }
  const ts = Date.parse(raw);
  if (Number.isFinite(ts)) {
    const delta = ts - Date.now();
    if (delta > 0) return Math.max(1_000, Math.min(600_000, Math.round(delta)));
  }
  return undefined;
}

export interface ExtractedErrorSummary {
  code?: string;
  baseRespCode?: string;
  type?: string;
  status?: string;
  message?: string;
  retryAfterMs?: number;
  quotaViolations?: string[];
}

function asCodeString(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

export function baseRespStatusCode(response: Record<string, unknown>): string | undefined {
  const base = response.base_resp;
  if (base && typeof base === "object" && !Array.isArray(base)) {
    return asCodeString((base as Record<string, unknown>).status_code);
  }
}

function boundedRetryDelayMs(value: number): number | undefined {
  if (!Number.isFinite(value) || value < 0) return undefined;
  return Math.max(1_000, Math.min(600_000, Math.round(value)));
}

function parseGoogleRetryDelayMs(raw: unknown): number | undefined {
  if (typeof raw !== "string") return undefined;
  const match = /^(\d+(?:\.\d+)?)s$/i.exec(raw.trim());
  if (!match) return undefined;
  return boundedRetryDelayMs(Number(match[1]) * 1_000);
}

export function extractErrorSummary(bodySnippet: string): ExtractedErrorSummary {
  const trimmed = bodySnippet.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const root = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!root || typeof root !== "object" || Array.isArray(root)) {
      return { message: trimmed.slice(0, 240) };
    }
    const obj = root as Record<string, unknown>;
    const err = obj.error && typeof obj.error === "object" && !Array.isArray(obj.error)
      ? (obj.error as Record<string, unknown>)
      : obj.base_resp && typeof obj.base_resp === "object" && !Array.isArray(obj.base_resp)
        ? (obj.base_resp as Record<string, unknown>)
        : obj;
    const code = asCodeString(err.code) ?? asCodeString(err.status_code) ?? asCodeString(err.Code) ?? asCodeString(obj.code);
    const type = typeof err.type === "string" ? err.type : typeof obj.type === "string" ? obj.type : undefined;
    const status = typeof err.status === "string" ? err.status : typeof obj.status === "string" ? obj.status : undefined;
    const rawMsg =
      (typeof err.message === "string" && err.message) ||
      (typeof err.status_msg === "string" && err.status_msg) ||
      (typeof err.message_zh === "string" && err.message_zh) ||
      (typeof err.Message === "string" && err.Message) ||
      (typeof err.msg === "string" && err.msg) ||
      (typeof obj.message === "string" && obj.message) ||
      (typeof obj.msg === "string" && obj.msg) ||
      undefined;
    let retryAfterMs: number | undefined;
    const quotaViolations: string[] = [];
    if (Array.isArray(err.details)) {
      for (const detail of err.details) {
        if (!detail || typeof detail !== "object" || Array.isArray(detail)) continue;
        const item = detail as Record<string, unknown>;
        const detailType = typeof item["@type"] === "string" ? item["@type"] : "";
        if (detailType.endsWith("RetryInfo")) {
          retryAfterMs ??= parseGoogleRetryDelayMs(item.retryDelay);
        } else if (detailType.endsWith("QuotaFailure") && Array.isArray(item.violations)) {
          for (const violation of item.violations) {
            if (!violation || typeof violation !== "object" || Array.isArray(violation)) continue;
            const v = violation as Record<string, unknown>;
            const fields: string[] = [];
            for (const field of [v.quotaId, v.quotaMetric, v.description]) {
              if (typeof field === "string" && field.trim()) fields.push(field.trim());
            }
            if (v.quotaValue === 0 || v.quotaValue === "0") fields.push("limit: 0");
            if ((v.quotaDimensions as { model?: string } | undefined)?.model) fields.push("PerModel");
            if (fields.length) quotaViolations.push(fields.join(" "));
          }
        }
      }
    }
    const retryIn = retryAfterMs === undefined && rawMsg?.match(/\bplease retry in (\d+(?:\.\d+)?)\s*(ms|s)\b/i);
    if (retryIn) retryAfterMs = boundedRetryDelayMs(Number(retryIn[1]) * (retryIn[2].toLowerCase() === "s" ? 1_000 : 1));
    const baseRespCode = baseRespStatusCode(obj);
    return {
      code,
      ...(baseRespCode !== undefined ? { baseRespCode } : {}),
      type,
      status,
      message: rawMsg,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(quotaViolations.length ? { quotaViolations } : {}),
    };
  } catch {
    return { message: trimmed.slice(0, 240) };
  }
}

export function isExplicitRateLimitText(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("rate_limit_exceeded") ||
    lower.includes("rate_limited") ||
    lower.includes("rate_limit_reached") ||
    lower.includes("too_many_requests") ||
    lower.includes("throttling") ||
    lower.includes("requests_per_minute") ||
    lower.includes("tokens_per_minute") ||
    lower.includes("requests per minute") ||
    lower.includes("tokens per minute") ||
    lower.includes("rpmratelimitexceeded") ||
    lower.includes("tpmratelimitexceeded") ||
    lower.includes("requestbursttoofast")
  );
}

export function isHardQuotaExhaustedText(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("insufficient_quota") ||
    lower.includes("insufficient_balance") ||
    lower.includes("insufficient account balance") ||
    lower.includes("credit_exhausted") ||
    lower.includes("credit_balance_exhausted") ||
    lower.includes("billing_hard_limit") ||
    lower.includes("billing_error") ||
    lower.includes("billing_wallet_depleted") ||
    lower.includes("spend_cap_reached") ||
    lower.includes("organization_spend_limit_exceeded") ||
    lower.includes("project_spend_limit_exceeded") ||
    lower.includes("organization_usage_limit_exceeded") ||
    lower.includes("in_flight_budget_exhausted") ||
    lower.includes("credit balance is too low") ||
    lower.includes("insufficient credits") ||
    lower.includes("more credits") ||
    lower.includes("out of credits") ||
    lower.includes("balance is insufficient") ||
    lower.includes("exceeded_current_quota_error") ||
    lower.includes("enforced_spend_limit_reached") ||
    lower.includes("arrearage") ||
    lower.includes("accountoverdueerror") ||
    lower.includes("setlimitexceeded") ||
    text.includes("余额不足") ||
    text.includes("欠费") ||
    text.includes("无可用资源包") ||
    text.includes("资源包已用完") ||
    text.includes("额度已用完")
  );
}

function isQuotaExhaustedText(text: string): boolean {
  if (isHardQuotaExhaustedText(text)) return true;
  if (isExplicitRateLimitText(text)) return false;
  return text.toLowerCase().includes("quota exceeded");
}

export function defaultClassifyHttpError(
  status: number,
  headers: Headers,
  bodySnippet: string,
): ProviderErrorClassification {
  const summary = extractErrorSummary(bodySnippet);
  const combined = [
    summary.code,
    summary.type,
    summary.status,
    summary.message,
    ...(summary.quotaViolations ?? []),
    bodySnippet.slice(0, 512),
  ]
    .filter(Boolean)
    .join(" ");
  const message = summary.message ? summary.message.slice(0, 240) : `Upstream returned HTTP ${status}.`;
  const retryAfterMs = parseRetryAfterMs(headers) ?? summary.retryAfterMs;

  if (status === 402) {
    return { kind: "quota_exhausted", retryable: true, message };
  }
  if (status === 429) {
    if (isHardQuotaExhaustedText(combined) || (!retryAfterMs && isQuotaExhaustedText(combined))) {
      return { kind: "quota_exhausted", retryable: true, message };
    }
    return {
      kind: "rate_limited",
      retryable: true,
      retryAfterMs,
      message,
    };
  }
  if (status === 403 && isHardQuotaExhaustedText(combined)) {
    return { kind: "quota_exhausted", retryable: true, message };
  }
  if (status === 401 || status === 403) {
    return { kind: "auth_error", retryable: false, message };
  }
  if (status === 408 || status === 498 || status === 529 || (status >= 500 && status <= 599)) {
    return {
      kind: "upstream_error",
      retryable: true,
      retryAfterMs,
      message,
    };
  }
  if (status === 451) {
    return {
      kind: "client_error",
      retryable: false,
      message: summary.message ? summary.message.slice(0, 240) : "请求未通过内容安全审核（HTTP 451）。",
    };
  }
  if (status >= 400 && status < 500) {
    if (isQuotaExhaustedText(combined)) {
      return { kind: "quota_exhausted", retryable: true, message };
    }
    return { kind: "client_error", retryable: false, message };
  }
  return { kind: "ok", retryable: false };
}

export function sanitizeAdapterPlan(
  gateway: ProviderGateway,
  rawPlan: unknown,
  isExternal: boolean,
): AdapterRequestPlan {
  if (!rawPlan || typeof rawPlan !== "object" || Array.isArray(rawPlan)) {
    throw invalidArgument("Adapter returned an invalid request plan.");
  }
  const plan = rawPlan as Record<string, unknown>;
  const method = plan.method;
  if (method !== "GET" && method !== "POST") {
    throw invalidArgument("Adapter request plan method must be GET or POST.");
  }
  if (typeof plan.url !== "string" || !plan.url.trim() || /[\x00\r\n]/.test(plan.url)) {
    throw invalidArgument("Adapter request plan requires a valid HTTP(S) URL.");
  }
  let targetUrl: URL;
  try {
    targetUrl = new URL(plan.url.trim());
  } catch {
    throw invalidArgument("Adapter request plan URL is malformed.");
  }
  if ((targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") || targetUrl.username || targetUrl.password) {
    throw forbidden("Adapter request plan URL must be HTTP(S) without embedded credentials.", {
      code: "ADAPTER_PLAN_INVALID_URL",
    });
  }
  const includeAuth = plan.includeAuth !== false;
  if (isExternal) {
    const gatewayOrigin = new URL(gateway.upstreamUrl).origin;
    if (targetUrl.origin !== gatewayOrigin) {
      throw forbidden("External adapter request plan must match the gateway upstream origin.", {
        code: "ADAPTER_PLAN_ORIGIN_MISMATCH",
      });
    }
  }
  let headers: Record<string, string> | undefined;
  if (plan.headers !== undefined) {
    if (!plan.headers || typeof plan.headers !== "object" || Array.isArray(plan.headers)) {
      throw invalidArgument("Adapter request plan headers must be an object.");
    }
    const authHeaderLower = effectiveGatewayAuth(gateway).authHeader?.toLowerCase();
    const out: Record<string, string> = {};
    for (const [rawKey, rawVal] of Object.entries(plan.headers as Record<string, unknown>)) {
      const key = rawKey.trim();
      const lower = key.toLowerCase();
      if (!key || !HEADER_TOKEN.test(key) || typeof rawVal !== "string" || /[\x00\r\n]/.test(rawVal)) {
        throw invalidArgument(`Adapter request plan header "${rawKey}" is invalid.`);
      }
      if (FORBIDDEN_PLAN_HEADERS.has(lower) || (authHeaderLower && lower === authHeaderLower)) {
        throw forbidden(`Adapter request plan header "${key}" is forbidden.`, {
          code: "ADAPTER_PLAN_FORBIDDEN_HEADER",
        });
      }
      out[key] = rawVal;
    }
    headers = out;
  }
  let body: string | undefined;
  if (plan.body !== undefined) {
    if (typeof plan.body !== "string") throw invalidArgument("Adapter request plan body must be a string.");
    body = plan.body;
  }
  const authScheme = !isExternal && plan.authScheme === "bearer" ? "bearer" as const : undefined;
  return {
    url: targetUrl.href,
    method,
    ...(headers ? { headers } : {}),
    ...(body !== undefined ? { body } : {}),
    includeAuth,
    ...(authScheme ? { authScheme } : {}),
  };
}
