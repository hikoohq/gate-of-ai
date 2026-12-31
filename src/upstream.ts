import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import { PassThrough, Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isVortexError, type GatewayRemoteModel, type ProviderErrorClassification } from "@hikoo-core/ai-law-contracts";
import { effectiveGatewayAuth, type GatewayProtocol, type ProviderGateway } from "@hikoo-core/ai-scroll-spec";
import { proxyCredentialSecrets, type ResolvedProxyConfig } from "@hikoo-core/ai-tide-core/net";
import {
  createSecretRedactor,
  defaultClassifyHttpError,
  extractErrorSummary,
  includeJsonEscapes,
  redactSecrets,
  sanitizeAdapterPlan,
  sanitizeResponseHeadersForAdapter,
} from "./adapter-http.js";
import { classifyWithAdapter, type AdapterRegistry, type AdapterRequestPlan, type ResolvedProviderAdapter } from "./adapters.js";
import { createResponsesAffinityPeek } from "./affinity.js";
import type { GatewayModelListResult, GatewayTestResult } from "./contract.js";
import type { GatewayProviderClassification } from "./health.js";
import { createSseBridgeTransform, translateJsonResponse } from "./protocol-bridge.js";
import { object, protocolError, readUsage } from "./protocol-content.js";
import type { CaptureToolContext } from "./protocol-tool-history.js";
import { BUILTIN_BY_ID, builtinAdapterFor } from "./provider-adapters/index.js";
import { resolveProviderEndpoint } from "./provider-adapters/base.js";
import { isMiniMaxGateway, miniMaxBusinessErrorPrefix } from "./provider-adapters/providers/minimax.js";
import { parseQuotaResponseHeaders } from "./quota-headers.js";
import {
  blockRedirect,
  dispatchUpstreamRequest,
  ERROR_SNIPPET_BYTE_LIMIT,
  readBoundedBody,
  UpstreamDispatchError,
  type ErrorPrefixRead,
  type UpstreamHttpResponse,
} from "./transport.js";
import { collectSubscriptionResponse, probeSubscriptionResponse } from "./subscription-sse.js";
import { createUsagePeek, type ExtractedUsage } from "./usage-peek.js";

const OMITTED_RESPONSE_HEADERS = new Set([
  "connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade",
  "proxy-authenticate", "proxy-authorization", "proxy-connection", "location", "set-cookie", "content-length",
]);

const protocolHeaders = [
  "accept", "anthropic-version", "anthropic-beta", "openai-beta", "openai-organization", "openai-project",
];
export const UPSTREAM_REDIRECT = "GATEWAY_UPSTREAM_REDIRECT";
export const UPSTREAM_TIMEOUT = "GATEWAY_UPSTREAM_TIMEOUT";
export const UPSTREAM_HTTP_ERROR = "GATEWAY_UPSTREAM_HTTP_ERROR";
export const UPSTREAM_AUTH_ERROR = "GATEWAY_AUTH_ERROR";
export const UPSTREAM_UNAVAILABLE = "GATEWAY_UPSTREAM_UNAVAILABLE";
export const UPSTREAM_INVALID_RESPONSE = "GATEWAY_INVALID_RESPONSE";
export const UPSTREAM_QUOTA_EXHAUSTED = "GATEWAY_QUOTA_EXHAUSTED";
export const UPSTREAM_RATE_LIMITED = "GATEWAY_RATE_LIMITED";
export const UPSTREAM_STREAM_FAILED = "GATEWAY_UPSTREAM_STREAM_FAILED";
export const streamFailure: ProviderErrorClassification = {
  kind: "upstream_error", retryable: true, message: "Upstream reported a stream error.",
};
export const MODEL_LIST_INCOMPLETE = "GATEWAY_MODEL_LIST_INCOMPLETE";

const BRIDGED_JSON_BYTE_LIMIT = 64 * 1024 * 1024;
const PROBE_BYTE_LIMIT = 64 * 1024;
const MODEL_LIST_PAGE_BYTE_LIMIT = 2 * 1024 * 1024;
const MODEL_LIST_TOTAL_BYTE_LIMIT = 4 * 1024 * 1024;
const MODEL_LIST_MAX_PAGES = 10;

export function copyUpstreamHeaders(
  upstream: UpstreamHttpResponse, res: ServerResponse, secrets: ReadonlyArray<string | undefined> = [],
): void {
  res.statusCode = upstream.status;
  const connectionHeaders = (upstream.headers.get("connection") ?? "").toLowerCase().split(/\s*,\s*/);
  for (const [name, value] of upstream.headers) {
    if (OMITTED_RESPONSE_HEADERS.has(name) || connectionHeaders.includes(name)) continue;
    if (upstream.decompressed && name === "content-encoding") continue;
    if (redactSecrets(name, secrets) === name) res.setHeader(name, redactSecrets(value, secrets));
  }
}

export function errorCodeFromClassification(classified: ProviderErrorClassification): string {
  if (classified.kind === "auth_error") return UPSTREAM_AUTH_ERROR;
  return classified.kind === "quota_exhausted"
    ? UPSTREAM_QUOTA_EXHAUSTED
    : classified.kind === "rate_limited"
      ? UPSTREAM_RATE_LIMITED
      : UPSTREAM_HTTP_ERROR;
}

export async function classifyUpstreamError(
  adapters: AdapterRegistry,
  provider: ProviderGateway,
  status: number,
  headers: Headers,
  bodySnippet: string,
  secrets: ReadonlyArray<string | undefined>,
): Promise<{ classified: GatewayProviderClassification; code: string }> {
  const classified: GatewayProviderClassification = await adapters.classifyError(provider, status, headers, bodySnippet, secrets);
  if (classified.kind === "rate_limited" || classified.modelQuota) {
    const nowMs = Date.now();
    const quotaResetAtMs = Date.parse(parseQuotaResponseHeaders(headers, { status: 429, nowMs })?.resetsAt ?? "");
    if (quotaResetAtMs > nowMs) classified.quotaResetAtMs = quotaResetAtMs;
  }
  return { classified, code: errorCodeFromClassification(classified) };
}

const businessErrorStatus = {
  quota_exhausted: 402,
  rate_limited: 429,
  auth_error: 401,
  upstream_error: 502,
  client_error: 400,
} as const;

export function miniMaxErrorClassifier(
  gateway: ProviderGateway, response: UpstreamHttpResponse, secrets: ReadonlyArray<string | undefined>,
  resolveAdapter: () => ResolvedProviderAdapter | undefined | Promise<ResolvedProviderAdapter | undefined>,
) {
  if (response.status !== 200 || response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) return;
  if (!isMiniMaxGateway(gateway)) return;
  return async (text: string, truncated = false) => {
    const resolved = gateway.adapter ? await resolveAdapter() : undefined;
    const adapter = resolved && resolved.info.source !== "builtin" ? resolved : BUILTIN_BY_ID.get("minimax")!;
    const snippet = truncated && !adapter.isExternal ? miniMaxBusinessErrorPrefix(text) ?? text : text;
    const classified: GatewayProviderClassification = await classifyWithAdapter(adapter, gateway, response.status, response.headers, snippet, secrets);
    if (classified.kind !== "ok") {
      return { classified, status: businessErrorStatus[classified.kind], code: errorCodeFromClassification(classified) };
    }
  };
}

export function replayUpstreamPrefix(upstream: UpstreamHttpResponse, read: ErrorPrefixRead): UpstreamHttpResponse {
  async function* chunks() {
    if (read.prefix.length) yield read.prefix;
    if (read.interrupted) throw upstream.body.errored ?? new UpstreamStreamInterruptedError("Upstream stream interrupted.", false);
    if (read.rest) yield* read.rest;
  }
  return { ...upstream, body: Readable.from(chunks(), { objectMode: false }) };
}

export type UpstreamErrorResponse = UpstreamHttpResponse & {
  businessError?: { protocol: GatewayProtocol; code: string; message?: string };
};

export async function relayErrorResponse(
  upstream: UpstreamErrorResponse,
  errRead: ErrorPrefixRead,
  res: ServerResponse,
  secrets?: ReadonlyArray<string | undefined>,
  clientProtocol?: GatewayProtocol,
): Promise<void> {
  const { businessError } = upstream;
  const errorProtocol = clientProtocol ?? businessError?.protocol;
  if (errorProtocol) {
    let detail: unknown;
    try { detail = object(JSON.parse(errRead.text))?.error; } catch { /* Upstream error may be plain text. */ }
    const message = `Upstream request failed (${upstream.status}).`;
    const body = protocolError(errorProtocol, detail ?? (businessError
      ? { code: businessError.code, message: businessError.message ?? extractErrorSummary(errRead.text).message ?? message }
      : { message }));
    errRead.rest?.destroy();
    upstream.destroy();
    copyUpstreamHeaders({ ...upstream, decompressed: true }, res, secrets);
    res.removeHeader("etag");
    res.removeHeader("content-md5");
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(redactSecrets(JSON.stringify(body), secrets ?? []));
    return;
  }
  copyUpstreamHeaders(upstream, res, secrets);
  res.flushHeaders();
  if (secrets) {
    const chunks = async function* () {
      yield errRead.prefix;
      if (!errRead.interrupted && errRead.rest) yield* errRead.rest;
    };
    await pipeline(chunks(), createSecretRedactor(secrets), res);
    return;
  }
  if (errRead.prefix.byteLength > 0) res.write(errRead.prefix);
  if (errRead.interrupted || !errRead.rest) {
    res.end();
    return;
  }
  try {
    await pipeline(errRead.rest, res);
  } catch (error) {
    errRead.rest.destroy();
    throw error;
  }
}

export class UpstreamStreamInterruptedError extends Error {
  constructor(message: string, readonly timedOut: boolean) {
    super(message);
    this.name = "UpstreamStreamInterruptedError";
  }
}

export async function relaySuccessResponse(
  upstream: UpstreamHttpResponse,
  res: ServerResponse,
  clientSignal: AbortSignal,
  peeks?: readonly Transform[],
  secrets?: ReadonlyArray<string | undefined>,
  waitForBody = false,
): Promise<void> {
  let upstreamBroken = false;
  let upstreamTimedOut = false;
  const onUpstreamError = (err: unknown) => {
    if (!clientSignal.aborted) {
      upstreamBroken = true;
      if (err instanceof UpstreamDispatchError && err.timedOut) upstreamTimedOut = true;
    }
  };
  const onUpstreamClose = () => {
    if (!clientSignal.aborted && !upstream.body.readableEnded) {
      upstreamBroken = true;
    }
  };
  upstream.body.once("error", onUpstreamError);
  upstream.body.once("close", onUpstreamClose);
  try {
    if (waitForBody) {
      const stream = new PassThrough();
      const pump = pipeline([upstream.body, ...(peeks ?? []), stream]).catch((error: Error) => stream.destroy(error));
      const iterator = stream[Symbol.asyncIterator]();
      const first = await iterator.next();
      const chunks = async function* () {
        try {
          for (let item = first; !item.done; item = await iterator.next()) yield item.value;
        } finally {
          await iterator.return?.();
        }
      };
      copyUpstreamHeaders(upstream, res, secrets);
      res.flushHeaders();
      await pipeline(chunks(), res);
      await pump;
    } else {
      copyUpstreamHeaders(upstream, res, secrets);
      res.flushHeaders();
      if (peeks?.length) await pipeline([upstream.body, ...peeks, res]);
      else await pipeline(upstream.body, res);
    }
  } catch (error) {
    if (upstreamBroken) {
      throw new UpstreamStreamInterruptedError(
        upstreamTimedOut ? "Upstream stream timed out." : "Upstream stream interrupted.",
        upstreamTimedOut,
      );
    }
    throw error;
  } finally {
    upstream.body.off("error", onUpstreamError);
    upstream.body.off("close", onUpstreamClose);
  }
}

export async function relayModelResponse(
  gateway: ProviderGateway, upstream: UpstreamHttpResponse, res: ServerResponse, clientSignal: AbortSignal,
  options: {
    stream: boolean; secrets: ReadonlyArray<string | undefined>; rememberResponseId?: (id: string) => void;
    rememberBridgedResponseId?: (id: string) => void;
    clientProtocol?: GatewayProtocol; logicalModel?: string; waitForBody?: boolean;
    captureTool?: CaptureToolContext;
    expectedChoices?: number;
    startedAt: number; onTtft?: (ms: number) => void;
    onResponseStart?: () => void;
  },
): Promise<{ usage?: ExtractedUsage; errorCode?: string; ttftMs?: number }> {
  const { protocol, authMode } = gateway;
  let ttftMs: number | undefined;
  const firstToken = (at = performance.now()) => {
    if (ttftMs !== undefined) return;
    ttftMs = Math.max(0, at - options.startedAt);
    options.onTtft?.(ttftMs);
  };
  const contentType = (upstream.headers.get("content-type") ?? "").toLowerCase();
  const clientProtocol = options.clientProtocol !== protocol ? options.clientProtocol : undefined;
  const secrets = options.secrets.some(Boolean) ? options.secrets : undefined;
  const headers = clientProtocol ? new Headers(upstream.headers) : upstream.headers;
  if (clientProtocol) {
    headers.delete("content-encoding");
    headers.delete("etag");
    headers.delete("content-md5");
  }
  const outgoing = clientProtocol ? { ...upstream, headers } : upstream;
  let accepted = false;
  let pendingLink: (() => void) | undefined;
  const accept = () => {
    if (accepted || clientSignal.aborted) return;
    accepted = true;
    options.onResponseStart?.();
    pendingLink?.();
    pendingLink = undefined;
  };
  const remember = (callback: ((id: string) => void) | undefined, id: string) => {
    if (!callback || clientSignal.aborted) return;
    if (accepted) callback(id);
    else pendingLink = () => callback(id);
  };
  const endBridgedJson = (body: unknown, status = upstream.status) => {
    copyUpstreamHeaders(outgoing, res, secrets);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    res.end(redactSecrets(JSON.stringify(body), secrets ?? []));
  };
  const rememberBridged = (body: Record<string, unknown>) => {
    if (clientProtocol === "openai-responses" && typeof body.id === "string" && redactSecrets(body.id, secrets ?? []) === body.id) {
      remember(options.rememberBridgedResponseId, body.id);
    }
  };
  if (authMode === "subscription" && secrets && !options.stream && !contentType.includes("application/json")) {
    const response = await collectSubscriptionResponse(upstream).catch((error: unknown) => {
      if (clientSignal.aborted) throw error;
      if (options.waitForBody && !res.headersSent) {
        const timedOut = error instanceof UpstreamDispatchError && error.timedOut;
        throw new UpstreamStreamInterruptedError(
          timedOut ? "Upstream stream timed out." : "Upstream stream interrupted.",
          timedOut,
        );
      }
      return undefined;
    });
    if (!response) {
      res.writeHead(502, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify({
        error: { code: UPSTREAM_STREAM_FAILED, message: streamFailure.message },
      }));
      return { errorCode: UPSTREAM_STREAM_FAILED };
    }
    if (clientProtocol) {
      const translated = translateJsonResponse(protocol, clientProtocol, response, options.logicalModel, options.captureTool);
      if (!response.error) {
        accept();
        rememberBridged(translated);
      }
      endBridgedJson(translated);
    } else {
      if (!response.error) {
        accept();
        if (typeof response.id === "string" && redactSecrets(response.id, secrets) === response.id) {
          remember(options.rememberResponseId, response.id);
        }
      }
      copyUpstreamHeaders(upstream, res, secrets);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(redactSecrets(JSON.stringify(response), secrets));
    }
    return { usage: readUsage(protocol, response.usage), ...(response.error ? { errorCode: UPSTREAM_STREAM_FAILED } : {}) };
  }

  if (clientProtocol && !contentType.includes("text/event-stream")) {
    let text: string;
    let truncated: boolean;
    try {
      ({ text, truncated } = await readBoundedBody(upstream, BRIDGED_JSON_BYTE_LIMIT));
    } catch (error) {
      if (clientSignal.aborted) throw error;
      const timedOut = error instanceof UpstreamDispatchError && error.timedOut;
      throw new UpstreamStreamInterruptedError(
        timedOut ? "Upstream stream timed out." : "Upstream stream interrupted.",
        timedOut,
      );
    }
    let response: Record<string, unknown> | undefined;
    if (!truncated) {
      try { response = object(JSON.parse(text)); } catch { /* An invalid response cannot be translated. */ }
    }
    if (!response) {
      endBridgedJson(protocolError(clientProtocol, { message: "Upstream returned an invalid model response." }), 502);
      return { errorCode: UPSTREAM_INVALID_RESPONSE };
    }
    const translated = translateJsonResponse(protocol, clientProtocol, response, options.logicalModel, options.captureTool);
    if (!response.error) {
      accept();
      rememberBridged(translated);
    }
    endBridgedJson(translated);
    return { usage: readUsage(protocol, response.usage), ...(response.error ? { errorCode: UPSTREAM_STREAM_FAILED } : {}) };
  }

  const usage = createUsagePeek(protocol, contentType, firstToken, isMiniMaxGateway(gateway), options.expectedChoices);
  const peeks = [usage.transform];
  if (secrets) peeks.push(createSecretRedactor(secrets));
  if (protocol === "openai-responses" && options.rememberResponseId) {
    peeks.push(createResponsesAffinityPeek(contentType, id => remember(options.rememberResponseId, id)));
  }
  const bridge = clientProtocol ? createSseBridgeTransform(protocol, clientProtocol, options.logicalModel, options.captureTool) : undefined;
  if (bridge) {
    peeks.push(bridge);
    if (clientProtocol === "openai-responses" && options.rememberBridgedResponseId) {
      peeks.push(createResponsesAffinityPeek("text/event-stream", id => remember(options.rememberBridgedResponseId, id)));
    }
  }
  if (options.onResponseStart || options.rememberResponseId || options.rememberBridgedResponseId) {
    const acceptObservedResponse = () => {
      if (usage.hasAcceptedResponse() && !bridge?.hasProtocolError()) accept();
    };
    peeks.push(new Transform({
      transform(chunk, _encoding, done) {
        acceptObservedResponse();
        done(null, chunk);
      },
      flush(done) {
        acceptObservedResponse();
        done();
      },
    }));
  }
  await relaySuccessResponse(outgoing, res, clientSignal, peeks, secrets, options.waitForBody);
  const missingTerminal = contentType.includes("text/event-stream") && !usage.hasTerminalEvent();
  return { usage: usage.getUsage(), ttftMs,
    errorCode: usage.hasProtocolError() || bridge?.hasProtocolError() || missingTerminal ? UPSTREAM_STREAM_FAILED : undefined };
}

export function upstreamUrl(gateway: ProviderGateway, models = false): string {
  return builtinAdapterFor(gateway)?.resolveEndpoint(gateway, models) ?? resolveProviderEndpoint(gateway, models);
}

export function selectModel(gateway: Pick<ProviderGateway, "models" | "defaultModel">, logicalModel = gateway.defaultModel) {
  const mapping = gateway.models?.find(({ id }) => id === logicalModel) ??
    (logicalModel === undefined ? undefined : gateway.models?.find(({ requestModel }) => requestModel === logicalModel));
  const upstreamModel = mapping?.requestModel ?? logicalModel;
  return { logicalModel, upstreamModel, declaredContextLength: mapping?.contextLength, declaredMaxOutputTokens: mapping?.maxOutputTokens };
}

export function upstreamRequestBody(
  gateway: ProviderGateway, raw: string, body: Record<string, unknown>, model?: string, bridged = false,
): string {
  const mapped = (body.model === undefined || typeof body.model === "string") && model !== body.model
    ? { ...body, model } : body;
  if (gateway.authMode === "subscription") {
    if (gateway.protocol !== "openai-responses") return JSON.stringify({ ...mapped, store: false, stream: true });
    const { max_output_tokens: _outputLimit, max_completion_tokens: _completionLimit, max_tokens: _limit,
      temperature: _temperature, top_p: _topP, ...request } = mapped;
    const instructions = typeof request.instructions === "string" && request.instructions.trim()
      ? request.instructions : "You are a helpful assistant.";
    if (Array.isArray(request.tools) && request.tools.length && request.tool_choice == null) request.tool_choice = "auto";
    return JSON.stringify({ ...request, instructions, store: false, stream: true });
  }
  const adapted = builtinAdapterFor(gateway)?.transformRequestBody?.(gateway, mapped, bridged) ?? mapped;
  return adapted === body ? raw : JSON.stringify(adapted);
}

export type RefreshAccessToken = () => Promise<string>;

export async function dispatchWithSubscriptionRefresh(
  send: (apiKey?: string) => Promise<UpstreamHttpResponse>, apiKey: string | undefined,
  refreshAccessToken: RefreshAccessToken | undefined, secrets: Array<string | undefined>,
): Promise<UpstreamHttpResponse> {
  const first = await send(apiKey);
  if (first.status !== 401 || !refreshAccessToken) return first;
  first.destroy();
  let refreshed: string;
  try {
    refreshed = await refreshAccessToken();
  } catch (error) {
    if (isVortexError(error) && error.code !== "UNAVAILABLE") throw error;
    throw new UpstreamDispatchError(error instanceof Error ? error.message : "Unable to refresh subscription token.",
      "connect", false, false, error);
  }
  secrets.push(refreshed);
  return send(refreshed);
}

export function upstreamHeaders(
  gateway: ProviderGateway,
  apiKey?: string,
  client: IncomingHttpHeaders = {},
  hasBody = true,
  extraHeaders?: Record<string, string>,
  includeAuth = true,
  authScheme?: "bearer",
): Headers {
  const headers = new Headers(hasBody ? { "content-type": "application/json" } : undefined);
  for (const name of protocolHeaders) {
    const value = client[name];
    if (typeof value === "string") headers.set(name, value);
  }
  if (gateway.protocol === "anthropic-messages" && authScheme !== "bearer" && !headers.has("anthropic-version")) {
    headers.set("anthropic-version", "2023-06-01");
  }
  for (const [name, value] of Object.entries(extraHeaders ?? {})) headers.set(name, value);
  for (const [name, value] of Object.entries(gateway.headers ?? {})) headers.set(name, value);
  const adapterHeaders = builtinAdapterFor(gateway)?.buildHeaders(gateway, { clientHeaders: client, hasBody, authScheme });
  for (const [name, value] of Object.entries(adapterHeaders ?? {})) headers.set(name, value);
  if (includeAuth && apiKey) {
    if (authScheme === "bearer") {
      headers.set("authorization", "Bearer " + apiKey);
    } else {
      const { authHeader, authPrefix } = effectiveGatewayAuth(gateway);
      if (gateway.authMode === "subscription") headers.set("authorization", "Bearer " + apiKey);
      else if (authHeader) headers.set(authHeader, (authPrefix ?? "") + apiKey);
    }
  }
  return headers;
}

function gatewayForRequestHeaders(gateway: ProviderGateway, plan?: AdapterRequestPlan): ProviderGateway {
  if (plan?.includeAuth === false && gateway.headers && new URL(plan.url).origin !== new URL(gateway.upstreamUrl).origin) {
    return { ...gateway, headers: undefined };
  }
  return gateway;
}

function probeApiResponse(
  response: UpstreamHttpResponse, body: { text: string; truncated: boolean }, requireChatCompletion = false,
): "valid" | "invalid" | "auth-error" | "api-error" {
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (contentType && (contentType.includes("text/html") || contentType.includes("xhtml") || contentType.startsWith("image/"))) {
    return "invalid";
  }
  const trimmed = body.text.trim();
  if (!trimmed) return "invalid";
  if (body.truncated) return !requireChatCompletion && contentType.includes("json") && trimmed.startsWith("{") ? "valid" : "invalid";
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "invalid";
    if (parsed.error) {
      const error = parsed.error;
      const fields = [error.code, error.type, error.message, error];
      return fields.some(value => typeof value === "string" &&
        /\b(?:(?:invalid|incorrect|expired)[ _-]?api[ _-]?key|authentication_error)\b/i.test(value)) ? "auth-error" : "api-error";
    }
    return !requireChatCompletion || (Array.isArray(parsed.choices) && parsed.choices.some(
      (choice: { message?: { role?: unknown; content?: unknown } } | null) =>
        choice?.message?.role === "assistant" && typeof choice.message.content === "string",
    )) ? "valid" : "invalid";
  } catch {
    return "invalid";
  }
}

function describeProbeHttpError(
  status: number, headers: Headers, bodySnippet: string, sentCredential: boolean,
  classified = defaultClassifyHttpError(status, headers, bodySnippet),
): { code: string; message: string; authRejected?: true } {
  const code = errorCodeFromClassification(classified);
  if (classified.kind === "quota_exhausted") {
    return {
      code,
      message: "测试未通过，供应商返回余额不足、欠费或消费限额已达。请到供应商控制台确认账单与额度。",
    };
  }
  if (isAuthStatus(status) && classified.kind === "auth_error") {
    return sentCredential ? {
      code, authRejected: true,
      message: "测试未通过，供应商拒绝了当前密钥。请检查 API Key 是否填错、过期或缺少该模型权限，修改后再测。",
    } : {
      code: UPSTREAM_HTTP_ERROR,
      message: "测试未通过，供应商要求鉴权。请核对网关的鉴权配置。",
    };
  }
  if (status === 404) {
    return {
      code,
      message: "测试未通过，找不到对应的接口或模型。请核对「接口地址」与「测试模型」名称是否与供应商文档一致。",
    };
  }
  if (status === 429 || classified.kind === "rate_limited") {
    return {
      code,
      message: "测试未通过，供应商当前正在限流。请稍后再试，或到供应商控制台确认速率配额。",
    };
  }
  if (status === 498 || status === 529 || (status >= 500 && status <= 599)) {
    return {
      code,
      message: `测试未通过，供应商服务端暂时异常或过载（HTTP ${status}）。请稍后再试。`,
    };
  }
  return {
    code,
    message: `测试未通过，供应商返回异常状态（HTTP ${status}）。请核对接口地址与参数后再试。`,
  };
}

type AuthCheckResult = { status: number; verified: boolean };
export type ProbeAuthChecks = Map<string, Promise<AuthCheckResult | undefined>>;
const isAuthStatus = (status: number) => status === 401 || status === 403;
const rejectedKeyMessage = "接口端点可达，但供应商拒绝了当前 API Key，请核对密钥。";
const authProbeTimeoutMs = 5_000;

async function checkProviderKey(
  gateway: ProviderGateway, apiKey: string, adapter: ResolvedProviderAdapter | undefined,
  proxy: ResolvedProxyConfig | undefined, shared: ProbeAuthChecks,
): Promise<AuthCheckResult | undefined> {
  if (adapter?.info.source !== "builtin" || !adapter.planQuotaQuery) return;
  const rawPlan = await adapter.planQuotaQuery(gateway);
  if (!rawPlan || rawPlan.includeAuth === false) return;
  const plan = sanitizeAdapterPlan(gateway, rawPlan, false);
  const headers = upstreamHeaders(gateway, apiKey, {}, plan.body !== undefined, plan.headers, true, plan.authScheme);
  const requestKey = JSON.stringify([adapter.info.id, plan.url, plan.method, plan.body, [...headers]]);
  let check = shared.get(requestKey);
  if (!check) {
    check = (async () => {
      const response = await dispatchUpstreamRequest({
        url: plan.url, method: plan.method, body: plan.body, headers, proxy,
        lookup: await adapter.resolveQuotaLookup?.(plan.url), timeoutMs: authProbeTimeoutMs,
      });
      if (response.status !== 200 && !isAuthStatus(response.status)) {
        response.destroy();
        return;
      }
      const body = await readBoundedBody(response, PROBE_BYTE_LIMIT).catch(error => {
        if (response.ok) throw error;
        return { text: "", truncated: false };
      });
      const classified = await adapter.classifyError(gateway, response.status, response.headers, body.text);
      if (isAuthStatus(response.status) && classified.kind === "auth_error")
        return { status: response.status, verified: false };
      if (response.status === 200) {
        const outcome = probeApiResponse(response, body);
        if (outcome === "auth-error") return { status: response.status, verified: false };
        if (outcome === "valid" && classified.kind !== "auth_error") return { status: response.status, verified: true };
      }
    })();
    shared.set(requestKey, check);
  }
  return check;
}

async function modelsRequireAuth(
  url: string, method: AdapterRequestPlan["method"] | undefined, headers: Headers, proxy: ResolvedProxyConfig | undefined,
): Promise<boolean> {
  const response = await dispatchUpstreamRequest({ url, method, headers, proxy, timeoutMs: authProbeTimeoutMs });
  response.destroy();
  return isAuthStatus(response.status);
}

export async function probeUpstream(
  gateway: ProviderGateway,
  apiKey?: string,
  model?: string,
  overrideUpstreamModel?: string,
  proxy?: ResolvedProxyConfig,
  refreshAccessToken?: RefreshAccessToken,
  requireChatCompletion = false,
  modelListAdapter?: ResolvedProviderAdapter,
  sharedAuthChecks: ProbeAuthChecks = new Map(),
): Promise<GatewayTestResult> {
  const subscription = gateway.authMode === "subscription";
  const modelUsed = overrideUpstreamModel ?? selectModel(gateway, model ?? gateway.defaultModel ?? gateway.models?.[0]?.id).upstreamModel;
  let testedUrl = subscription ? upstreamUrl(gateway, false) : upstreamUrl(gateway, modelUsed === undefined);
  const secrets = [apiKey];
  const started = performance.now();
  let httpStatus: number | undefined;
  let authVerified = false;
  let verificationMode: GatewayTestResult["verificationMode"] = modelUsed === undefined ? "models-public" : "inference";
  const result = (ok: boolean, errorCode?: string, error?: string, authRejected = false): GatewayTestResult => ({
    ok,
    endpointReachable: httpStatus !== undefined,
    authVerified,
    ...(authRejected && { authRejected: true }),
    verificationMode,
    latencyMs: Math.round(performance.now() - started),
    testedUrl,
    ...(modelUsed !== undefined ? { modelUsed: redactSecrets(modelUsed, secrets) } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(errorCode ? { errorCode, error: error && redactSecrets(error, secrets) } : {}),
  });

  if (subscription && !modelUsed) return result(false, "MODEL_REQUIRED", "订阅模式测连通需先填写默认模型或测试模型。");
  try {
    const adapter = !subscription && modelUsed === undefined && !modelListAdapter?.isExternal
      ? modelListAdapter ?? builtinAdapterFor(gateway) : undefined;
    if (adapter?.info.capabilities.listModels === false) {
      return result(false, "MODEL_REQUIRED", "该上游需填写默认模型或测试模型才能测连通。");
    }
    const plan = adapter && sanitizeAdapterPlan(gateway, await adapter.planListModels(gateway), false);
    if (plan) testedUrl = plan.url;
    const input = subscription || gateway.protocol === "openai-responses"
      ? { input: "ping", max_output_tokens: 16 }
      : requireChatCompletion
        ? { messages: [{ role: "user", content: "Reply with OK." }] }
        : { messages: [{ role: "user", content: "ping" }],
          ...(gateway.protocol === "openai-chat" && gateway.adapter === "openai" && new URL(testedUrl).origin === "https://api.openai.com"
            ? { max_completion_tokens: 1 } : { max_tokens: 1 }) };
    const request = { ...input, model: modelUsed, stream: false };
    const body = modelUsed === undefined ? undefined : upstreamRequestBody(gateway, JSON.stringify(request), request, modelUsed);
    const headersFor = (token?: string) =>
      upstreamHeaders(gatewayForRequestHeaders(gateway, plan), token, {}, body !== undefined, plan?.headers, plan?.includeAuth, plan?.authScheme);
    let sentCredential = false;
    const response = await dispatchWithSubscriptionRefresh(token => {
      sentCredential = Boolean(token) && gateway.authMode !== "none" && plan?.includeAuth !== false;
      return dispatchUpstreamRequest({
        url: testedUrl, headers: headersFor(token), body, method: plan?.method, timeoutMs: 15_000, proxy,
      });
    }, apiKey, refreshAccessToken, secrets);
    httpStatus = response.status;
    const redirect = blockRedirect(response);
    if (redirect) return result(false, UPSTREAM_REDIRECT, redirect);
    if (!response.ok) {
      const { text } = await readBoundedBody(response, ERROR_SNIPPET_BYTE_LIMIT).catch(() => ({ text: "" }));
      const fail = describeProbeHttpError(response.status, response.headers, text, sentCredential);
      if (modelUsed === undefined && fail.authRejected) verificationMode = "models-auth";
      return result(false, fail.code, fail.message, fail.authRejected);
    }
    if (subscription) {
      if (!await probeSubscriptionResponse(response))
        return result(false, UPSTREAM_INVALID_RESPONSE, "接口地址未返回有效的模型响应，请检查接口配置后重试。");
    } else {
      const probeBody = await readBoundedBody(response, PROBE_BYTE_LIMIT);
      const classifyBusinessError = miniMaxErrorClassifier(gateway, response, secrets, () => modelListAdapter);
      const prefix = probeBody.buffer.subarray(0, ERROR_SNIPPET_BYTE_LIMIT);
      const businessError = await classifyBusinessError?.(prefix.toString("utf8"), probeBody.truncated || prefix.length < probeBody.bytes);
      if (businessError) {
        const fail = describeProbeHttpError(businessError.status, response.headers, probeBody.text, sentCredential, businessError.classified);
        if (modelUsed === undefined && fail.authRejected) verificationMode = "models-auth";
        return result(false, fail.code, fail.message, fail.authRejected);
      }
      const outcome = probeApiResponse(response, probeBody, requireChatCompletion);
      if (outcome === "auth-error" && sentCredential) {
        if (modelUsed === undefined) verificationMode = "models-auth";
        return result(false, UPSTREAM_AUTH_ERROR, rejectedKeyMessage, true);
      }
      if (outcome === "api-error" || outcome === "auth-error")
        return result(false, UPSTREAM_INVALID_RESPONSE, "测试未通过，供应商返回了业务错误。请核对网关配置和模型。");
      if (outcome === "invalid") {
        return result(
          false,
          UPSTREAM_INVALID_RESPONSE,
          "接口地址返回的不是模型 API 内容（可能是普通网页）。请检查「接口地址」是否填写正确，通常需要包含 /v1 等接口路径。",
        );
      }
    }
    if (modelUsed !== undefined) {
      authVerified = sentCredential;
      if (!sentCredential) verificationMode = "auth-not-required";
    } else if (apiKey && sentCredential) {
      const authCheck = await checkProviderKey(gateway, apiKey, adapter, proxy, sharedAuthChecks).catch(() => undefined);
      if (authCheck) {
        httpStatus = authCheck.status;
        authVerified = authCheck.verified;
        verificationMode = "auth-check";
        if (!authVerified) return result(false, UPSTREAM_AUTH_ERROR, rejectedKeyMessage, true);
      } else {
        // Omit just the supplied key. Other headers must still match the original request.
        authVerified = await modelsRequireAuth(testedUrl, plan?.method, headersFor(), proxy).catch(() => false);
        if (authVerified) verificationMode = "models-auth";
      }
    }
    return result(true);
  } catch (error) {
    if (isVortexError(error)) return result(false, String(error.details?.code ?? error.code), error.message);
    if (error instanceof UpstreamDispatchError && error.code) {
      return result(
        false,
        error.code,
        error.code === "PROXY_AUTH_FAILED"
          ? "无法连接到供应商服务器，代理认证失败。请前往「网关 → 网络代理」核对代理凭据后再试。"
          : error.message,
      );
    }
    const timedOut = error instanceof UpstreamDispatchError && error.timedOut;
    return timedOut
      ? result(false, UPSTREAM_TIMEOUT, "测试超时，供应商长时间没有响应。请检查网络或「网络出口」代理设置后再试。")
      : result(false, UPSTREAM_UNAVAILABLE, "无法连接到供应商服务器。请检查接口地址拼写、网络连接或「网络出口」代理设置后再试。");
  }
}

export async function fetchUpstreamModels(
  gateway: ProviderGateway,
  adapter: ResolvedProviderAdapter,
  apiKey?: string,
  proxy?: ResolvedProxyConfig,
  timeoutMs?: number,
): Promise<GatewayModelListResult> {
  const started = performance.now();
  const deadline = Date.now() + (Number.isFinite(timeoutMs) ? Math.min(20_000, Math.max(500, timeoutMs!)) : 20_000);
  const modelsById = new Map<string, GatewayRemoteModel>();
  const seenCursors = new Set<string>();
  const catalogSecrets = includeJsonEscapes([apiKey, ...proxyCredentialSecrets(proxy, false)]);
  const secrets = [...catalogSecrets, ...includeJsonEscapes([proxy?.auth?.username])];
  let cursor: string | undefined;
  let pagesFetched = 0;
  let totalBytes = 0;
  let httpStatus: number | undefined;

  const fail = (errorCode: string, error: string): GatewayModelListResult => ({
    ok: false,
    adapterId: adapter.info.id,
    models: [],
    latencyMs: Math.round(performance.now() - started),
    pagesFetched,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    errorCode,
    error,
  });

  if (!adapter.info.capabilities.listModels) {
    return fail("ADAPTER_CAPABILITY_UNSUPPORTED", `适配器「${adapter.info.name}」不支持拉取上游模型列表。`);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(0, deadline - Date.now()));
  const beforeDeadline = <T>(run: () => Promise<T>): Promise<T> => new Promise((resolve, reject) => {
    const onAbort = () => { cleanup(); reject(new Error("Model list deadline exceeded.")); };
    const cleanup = () => controller.signal.removeEventListener("abort", onAbort);
    if (controller.signal.aborted) return onAbort();
    controller.signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve().then(() => {
      if (controller.signal.aborted) throw new Error("Model list deadline exceeded.");
      return run();
    }).then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
  let hasMore = false;
  let cursorLooped = false;
  try {
    while (pagesFetched < MODEL_LIST_MAX_PAGES) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) return fail(UPSTREAM_TIMEOUT, "拉取上游模型列表超时。");
      const plan = sanitizeAdapterPlan(gateway, await beforeDeadline(() => adapter.planListModels(gateway, cursor)), adapter.isExternal);
      const includeAuth = plan.includeAuth !== false;
      const response = await beforeDeadline(() => dispatchUpstreamRequest({
        url: plan.url,
        headers: upstreamHeaders(gatewayForRequestHeaders(gateway, plan), apiKey, {}, plan.body !== undefined, plan.headers, includeAuth, plan.authScheme),
        body: plan.body,
        method: plan.method,
        timeoutMs: remainingMs,
        proxy,
        clientSignal: controller.signal,
      }));
      httpStatus = response.status;
      pagesFetched++;

      const redirect = blockRedirect(response);
      if (redirect) return fail(UPSTREAM_REDIRECT, redirect);

      if (!response.ok) {
        const errBody = await beforeDeadline(() => readBoundedBody(response, ERROR_SNIPPET_BYTE_LIMIT));
        const safeSnippet = redactSecrets(errBody.text, secrets);
        const safeHeaders = adapter.isExternal
          ? new Headers(sanitizeResponseHeadersForAdapter(response.headers, secrets))
          : response.headers;
        const classified = await beforeDeadline(() => adapter.classifyError(gateway, response.status, safeHeaders, safeSnippet)
          .catch(() => defaultClassifyHttpError(response.status, response.headers, safeSnippet)));
        const safeMessage = classified.message ? redactSecrets(classified.message, secrets) : undefined;
        const code = classified.kind === "quota_exhausted"
          ? UPSTREAM_QUOTA_EXHAUSTED
          : classified.kind === "rate_limited"
            ? UPSTREAM_RATE_LIMITED
            : UPSTREAM_HTTP_ERROR;
        return fail(code, safeMessage ?? `上游返回 HTTP ${response.status}。`);
      }

      const remainingBudget = MODEL_LIST_TOTAL_BYTE_LIMIT - totalBytes;
      if (remainingBudget <= 0) {
        response.destroy();
        return fail("GATEWAY_MODEL_LIST_TOO_LARGE", "上游模型列表累计超过 4 MB 限额。");
      }
      const body = await beforeDeadline(() => readBoundedBody(response, Math.min(MODEL_LIST_PAGE_BYTE_LIMIT, remainingBudget)));
      totalBytes += body.bytes;
      if (body.truncated) return fail("GATEWAY_MODEL_LIST_TOO_LARGE", "上游单页或累计模型列表响应超过体积上限。");

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.includes("text/html") || contentType.includes("xhtml")) {
        return fail(UPSTREAM_INVALID_RESPONSE, "上游返回了网页而非模型列表 JSON，请核对上游地址。");
      }

      const parsed = await beforeDeadline(() => adapter.parseModels(gateway, {
        status: response.status,
        headers: sanitizeResponseHeadersForAdapter(response.headers, secrets),
        body: adapter.isExternal ? redactSecrets(body.text, catalogSecrets) : body.text,
      }));
      for (const model of parsed.models) {
        if (!modelsById.has(model.id)) modelsById.set(model.id, model);
      }
      if (!parsed.nextCursor) { hasMore = false; break; }
      if (seenCursors.has(parsed.nextCursor)) { cursorLooped = true; break; }
      seenCursors.add(parsed.nextCursor);
      cursor = parsed.nextCursor;
      hasMore = true;
    }

    if (cursorLooped) {
      return { ...fail(MODEL_LIST_INCOMPLETE, "上游模型列表分页游标重复，未完整拉取，保留上次完整缓存。"), truncated: true };
    }
    if (hasMore) {
      return { ...fail(MODEL_LIST_INCOMPLETE, `上游模型列表超过 ${MODEL_LIST_MAX_PAGES} 页上限未拉完，保留上次完整缓存。`), truncated: true };
    }

    const models = [...modelsById.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return {
      ok: true,
      adapterId: adapter.info.id,
      models,
      fetchedAt: new Date().toISOString(),
      latencyMs: Math.round(performance.now() - started),
      pagesFetched,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      fromCache: false,
    };
  } catch (error) {
    if (controller.signal.aborted) return fail(UPSTREAM_TIMEOUT, "拉取上游模型列表超时。");
    if (error instanceof UpstreamDispatchError) {
      if (error.code) return fail(error.code, error.message);
      if (error.timedOut) return fail(UPSTREAM_TIMEOUT, "拉取上游模型列表超时。");
    }
    const err = error as { code?: string; details?: { code?: string }; message?: string };
    const message = redactSecrets(err?.message ?? String(error), secrets);
    if (err?.details?.code || err?.code === "FORBIDDEN" || err?.code === "INVALID_ARGUMENT") {
      return fail(String(err.details?.code ?? err.code ?? UPSTREAM_INVALID_RESPONSE), message);
    }
    return fail(UPSTREAM_UNAVAILABLE, `无法拉取上游模型列表：${message}`);
  } finally { clearTimeout(timer); }
}
