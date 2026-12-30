import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isVortexError, unauthorized } from "@hikoo-core/ai-law-contracts";
import { gatewayDestinationDigest, type GatewayProtocol, type ProviderGateway } from "@hikoo-core/ai-scroll-spec";
import type { ResolvedProxyConfig } from "@hikoo-core/ai-tide-core/net";
import { redactSecrets } from "./adapter-http.js";
import type { AdapterRegistry } from "./adapters.js";
import { OPENCODE_SESSION_HEADER, type GatewayDiagnosticEntry } from "./contract.js";
import type { HealthTracker } from "./health.js";
import { translateRequestBody } from "./protocol-bridge.js";
import type { ToolHistory } from "./protocol-tool-history.js";
import type { QuotaTracker } from "./quota.js";
import { RESPONSE_CONTEXT_UNAVAILABLE, responseContextMessage, type ResponseChain } from "./session-affinity.js";
import {
  blockRedirect, CONNECT_TIMEOUT_MS, dispatchUpstreamRequest, readErrorPrefix,
  UpstreamDispatchError, type ErrorPrefixRead,
} from "./transport.js";
import {
  classifyUpstreamError, dispatchWithSubscriptionRefresh, miniMaxErrorClassifier, relayModelResponse, replayUpstreamPrefix, streamFailure,
  UPSTREAM_QUOTA_EXHAUSTED, UPSTREAM_RATE_LIMITED, UPSTREAM_REDIRECT, UPSTREAM_TIMEOUT, UPSTREAM_UNAVAILABLE,
  UpstreamStreamInterruptedError, upstreamHeaders, upstreamRequestBody, upstreamUrl,
  type RefreshAccessToken, type UpstreamErrorResponse,
} from "./upstream.js";
import type { UsageAttribution, UsageRecordInput } from "./usage.js";

const SAME_ROUTE_RETRY_DELAYS_MS = [300, 1_000, 2_500] as const;
export const SAME_ROUTE_MAX_RETRIES = SAME_ROUTE_RETRY_DELAYS_MS.length;
export const SAME_ROUTE_RETRY_DELAY_MS = SAME_ROUTE_RETRY_DELAYS_MS[0];
// Caller-configured failover cannot retry these client errors. Subscription 401 uses the OAuth recovery path.
export const NON_RETRYABLE_STATUSES: ReadonlySet<number> = new Set([400, 401, 403, 404, 413, 422]);

export function computeSameRouteBackoffMs(retryIndex: number, configuredBaseMs: number, random = Math.random): number {
  if (configuredBaseMs <= 0) return 0;
  const delayMs = SAME_ROUTE_RETRY_DELAYS_MS[Math.min(retryIndex, SAME_ROUTE_MAX_RETRIES - 1)];
  const scaled = delayMs * configuredBaseMs / SAME_ROUTE_RETRY_DELAY_MS;
  return Math.max(1, Math.round(scaled * (0.8 + random() * 0.4)));
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(!signal.aborted);
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function clientOmittedMaxTokens(protocol: GatewayProtocol, body: Record<string, unknown>): boolean {
  if (protocol === "openai-responses") return body.max_output_tokens == null;
  if (protocol === "anthropic-messages") return body.max_tokens == null;
  return body.max_completion_tokens == null && body.max_tokens == null;
}

class ResponseContextUnavailable extends Error {}

export function prepareResponseRoute(
  chain: ResponseChain | undefined, provider: ProviderGateway, protocol: GatewayProtocol, search: string,
  upstreamModel: string | undefined, isCurrent: () => boolean,
) {
  if (!chain) return;
  const url = upstreamUrl(provider) + (provider.protocol === protocol ? search : "");
  const destination = createHash("sha256").update(JSON.stringify([gatewayDestinationDigest(provider), url])).digest("hex");
  return {
    url,
    valid: () => {
      if (!chain.parent) return true;
      const parent = chain.findParent();
      return isCurrent() && parent !== undefined && !parent.bridged && protocol === provider.protocol &&
        parent.gatewayId === provider.id && parent.destination === destination && parent.upstreamModel === upstreamModel;
    },
    remember: (id: string, bridged: boolean, affinityKey: string) =>
      chain.remember(id, { gatewayId: provider.id, upstreamModel, destination, bridged, affinityKey }),
  };
}

export interface RouteAttemptInput {
  toolHistory: ToolHistory;
  sessionScope: string;
  provider: ProviderGateway;
  savedProvider: ProviderGateway;
  clientProtocol: GatewayProtocol;
  search: string;
  body: Record<string, unknown>;
  rawBody: string;
  req: IncomingMessage;
  res: ServerResponse;
  clientSignal: AbortSignal;
  isLeaseActive: () => boolean;
  apiKey?: string;
  proxy?: ResolvedProxyConfig;
  refreshAccessToken?: RefreshAccessToken;
  quotaGeneration?: symbol;
  quotaCurrent: () => boolean;
  secrets: Array<string | undefined>;
  logicalModel?: string;
  upstreamModel?: string;
  declaredMaxOutputTokens?: number;
  timeoutMs: number;
  cooldownMs?: number;
  waitForBody: boolean;
  forcedProbe: boolean;
  sameRouteRetryDelayMs: number;
  groupId?: string;
  attemptCount?: number;
  failoverUsed?: boolean;
  attribution?: UsageAttribution;
  startedAt: number;
  retryableStatuses?: ReadonlySet<number>;
  virtual?: boolean;
  rememberResponseId?: (id: string) => void;
  rememberBridgedResponseId?: (id: string) => void;
  responseRoute?: ReturnType<typeof prepareResponseRoute>;
  onResponseStart?: () => void;
  adapters: AdapterRegistry;
  health: HealthTracker;
  quota: Pick<QuotaTracker, "observeHeaders" | "onInferenceSuccess">;
}

export type RouteAttemptResult =
  | {
      kind: "completed";
      succeeded: boolean;
      errorCode?: string;
      diagEntry: Omit<GatewayDiagnosticEntry, "ts" | "latencyMs">;
      usageOutcome: UsageRecordInput;
    }
  | {
      kind: "aborted";
      diagEntry: Omit<GatewayDiagnosticEntry, "ts" | "latencyMs">;
      usageOutcome: UsageRecordInput;
    }
  | {
      kind: "http_error";
      upstream: UpstreamErrorResponse;
      errRead: ErrorPrefixRead;
      code: string;
      canSwitchRoute: boolean;
      responseSecrets?: ReadonlyArray<string | undefined>;
      clientProtocol?: GatewayProtocol;
      diagBase: Omit<GatewayDiagnosticEntry, "ts" | "latencyMs">;
      usageOutcome: UsageRecordInput;
    }
  | {
      kind: "redirect";
      httpStatus: number;
      code: string;
      message: string;
      diagBase: Omit<GatewayDiagnosticEntry, "ts" | "latencyMs">;
      usageOutcome: UsageRecordInput;
    }
  | {
      kind: "auth_local";
      status: number;
      code: string;
      message: string;
      canFailover: boolean;
      skipUsage?: boolean;
      diagBase: Omit<GatewayDiagnosticEntry, "ts" | "latencyMs">;
      usageOutcome: UsageRecordInput;
    }
  | {
      kind: "dispatch_error";
      status: number;
      code: string;
      message: string;
      stage: "connect" | "response";
      canFailover: boolean;
      diagBase: Omit<GatewayDiagnosticEntry, "ts" | "latencyMs">;
      usageOutcome: UsageRecordInput;
    };

export async function executeRouteAttempt(input: RouteAttemptInput): Promise<RouteAttemptResult> {
  const {
    provider, savedProvider, clientProtocol, search, body, rawBody, req, res, clientSignal, isLeaseActive,
    apiKey, proxy, refreshAccessToken, quotaGeneration, quotaCurrent, secrets, timeoutMs, cooldownMs, waitForBody,
    forcedProbe, sameRouteRetryDelayMs, groupId, attemptCount, failoverUsed,
    attribution, startedAt, retryableStatuses, virtual, rememberResponseId, rememberBridgedResponseId, responseRoute, onResponseStart,
    adapters, health, quota,
  } = input;

  const safeText = (value?: string) => (value && redactSecrets(value, secrets) === value ? value : undefined);
  const subscription = provider.authMode === "subscription";
  const bridged = provider.protocol !== clientProtocol;
  const clientHeaders = bridged ? { [OPENCODE_SESSION_HEADER]: req.headers[OPENCODE_SESSION_HEADER] } : req.headers;
  const declaredMaxOutput = input.declaredMaxOutputTokens;
  const outputLimitWarning = bridged
    && (provider.protocol === "anthropic-messages" || provider.protocol === "openai-chat")
    && clientOmittedMaxTokens(clientProtocol, body)
    && declaredMaxOutput === undefined;
  const origin = new URL(provider.upstreamUrl).origin;
  const proxyMode = provider.proxy?.mode === "node" && proxy?.mode !== "direct" ? ("node" as const) : proxy?.mode;

  const diagBase: Omit<GatewayDiagnosticEntry, "ts" | "latencyMs"> = {
    gatewayId: groupId ?? provider.id,
    ...(groupId !== undefined ? { groupId, targetGatewayId: provider.id } : {}),
    protocol: clientProtocol,
    ...(bridged ? { upstreamProtocol: provider.protocol, bridged: true } : {}),
    ...(outputLimitWarning ? { outputLimitWarning: true } : {}),
    logicalModel: safeText(input.logicalModel),
    upstreamModel: safeText(input.upstreamModel),
    upstreamOrigin: origin,
    ...(attemptCount !== undefined ? { attemptCount } : {}),
    ...(failoverUsed !== undefined ? { failoverUsed } : {}),
    ...(proxyMode !== undefined ? { proxyMode } : {}),
  };

  const usageOutcome: UsageRecordInput = {
    ...attribution,
    gatewayId: provider.id,
    ...(groupId !== undefined ? { groupId } : {}),
    model: diagBase.logicalModel ?? diagBase.upstreamModel,
    upstreamModel: diagBase.upstreamModel,
    error: true,
    protocol: provider.protocol,
    billing: subscription ? "subscription" : "api",
    pricingGateway: provider,
  };

  const history = bridged && provider.protocol === "openai-chat"
    ? input.toolHistory.forAttempt(input.sessionScope, req.headers[OPENCODE_SESSION_HEADER], provider.id,
        gatewayDestinationDigest(provider), input.upstreamModel)
    : undefined;
  let request: Record<string, unknown>;
  try {
    request = bridged
      ? translateRequestBody(clientProtocol, provider.protocol, body, input.upstreamModel, declaredMaxOutput, history?.read,
          field => { diagBase.omittedField = field; })
      : body;
  } catch (error) {
    const local = isVortexError(error) ? error : undefined;
    if (local?.code === "INVALID_ARGUMENT") {
      return {
        kind: "auth_local",
        status: 400,
        code: "INVALID_ARGUMENT",
        message: redactSecrets(local.message, secrets),
        canFailover: false,
        skipUsage: true,
        diagBase,
        usageOutcome,
      };
    }
    throw error;
  }
  const outgoing = upstreamRequestBody(provider, bridged ? JSON.stringify(request) : rawBody, request, input.upstreamModel, bridged);

  const syncSafeModels = () => {
    diagBase.logicalModel = safeText(diagBase.logicalModel);
    diagBase.upstreamModel = safeText(diagBase.upstreamModel);
    usageOutcome.model = diagBase.logicalModel ?? diagBase.upstreamModel;
    usageOutcome.upstreamModel = diagBase.upstreamModel;
  };

  const canRetrySameRoute = (retryIndex: number) => retryIndex < SAME_ROUTE_MAX_RETRIES &&
    !forcedProbe && !res.headersSent && !clientSignal.aborted && isLeaseActive();
  const waitSameRouteRetry = async (retryIndex: number): Promise<RouteAttemptResult | undefined> => {
    const okToRetry = await abortableDelay(computeSameRouteBackoffMs(retryIndex, sameRouteRetryDelayMs), clientSignal);
    if (okToRetry && isLeaseActive()) return undefined;
    if (clientSignal.aborted) {
      usageOutcome.error = false;
      usageOutcome.errorCode = "GATEWAY_CLIENT_DISCONNECTED";
      return { kind: "aborted", diagEntry: { ...diagBase, errorCode: "GATEWAY_CLIENT_DISCONNECTED" }, usageOutcome };
    }
    usageOutcome.errorCode = "UNAUTHORIZED";
    return {
      kind: "auth_local", status: 401, code: "UNAUTHORIZED",
      message: "The local gateway token was revoked.", canFailover: false, diagBase, usageOutcome,
    };
  };

  let activeApiKey = apiKey;
  let refreshedOnce = false;
  const refreshOnce: RefreshAccessToken | undefined = refreshAccessToken
    ? async () => {
        refreshedOnce = true;
        activeApiKey = await refreshAccessToken();
        return activeApiKey;
      }
    : undefined;

  for (let sameRetry = 0; ; sameRetry++) {
    delete usageOutcome.httpStatus;
    delete usageOutcome.errorCode;
    try {
      let upstream: UpstreamErrorResponse = await dispatchWithSubscriptionRefresh(
        (token) => {
          if (!isLeaseActive()) throw unauthorized("The local gateway token was revoked.");
          if (responseRoute && !responseRoute.valid()) throw new ResponseContextUnavailable();
          return dispatchUpstreamRequest({
            url: responseRoute?.url ?? upstreamUrl(provider) + (bridged ? "" : search),
            headers: upstreamHeaders(provider, token, clientHeaders),
            body: outgoing,
            timeoutMs,
            connectTimeoutMs: CONNECT_TIMEOUT_MS,
            clientSignal,
            proxy,
          });
        },
        activeApiKey,
        refreshedOnce ? undefined : refreshOnce,
        secrets,
      ).finally(syncSafeModels);
      usageOutcome.httpStatus = upstream.status;

      const redirect = blockRedirect(upstream);
      if (redirect) {
        usageOutcome.errorCode = UPSTREAM_REDIRECT;
        if (quotaCurrent()) {
          health.recordFailure(
            provider.id,
            { kind: "upstream_error", retryable: true, message: redirect },
            upstream.status,
            UPSTREAM_REDIRECT,
            cooldownMs,
          );
        }
        return { kind: "redirect", httpStatus: upstream.status, code: UPSTREAM_REDIRECT, message: redirect, diagBase, usageOutcome };
      }

      const classifyBusinessError = miniMaxErrorClassifier(provider, upstream, secrets, () => adapters.resolve(provider));
      const errRead = !upstream.ok || classifyBusinessError ? await readErrorPrefix(upstream) : undefined;
      const businessError = errRead && await classifyBusinessError?.(errRead.text, errRead.truncated);
      if (errRead && (!upstream.ok || businessError)) {
        if (businessError) {
          const { status, code, classified } = businessError;
          upstream = { ...upstream, status, ok: false, businessError: { protocol: clientProtocol, code, message: classified.message } };
          usageOutcome.httpStatus = status;
        }
        let { classified, code } = businessError ?? await classifyUpstreamError(
          adapters,
          provider,
          upstream.status,
          upstream.headers,
          errRead.text,
          secrets,
        );
        if (upstream.status === 429 && classified.kind !== "quota_exhausted" && classified.kind !== "rate_limited") {
          classified = { ...classified, kind: "rate_limited", retryable: true };
          code = UPSTREAM_RATE_LIMITED;
        }
        usageOutcome.errorCode = code;
        const transientHttp = classified.kind === "upstream_error" && classified.retryable;
        const retryableHttp = retryableStatuses
          ? retryableStatuses.has(upstream.status) || upstream.status === 498 || upstream.status === 529
            || Boolean(virtual && upstream.status >= 500)
          : true;
        const shouldRetry = transientHttp && retryableHttp && canRetrySameRoute(sameRetry);
        if (quotaCurrent()) {
          if (classified.modelQuota && input.upstreamModel) {
            health.recordModelQuota(provider.id, input.upstreamModel, classified, cooldownMs);
          } else {
            if (!shouldRetry) health.recordFailure(provider.id, classified, upstream.status, code, cooldownMs);
            quota.observeHeaders(savedProvider, upstream.headers, upstream.status, secrets, classified.kind === "rate_limited");
          }
        }
        if (shouldRetry) {
          errRead.rest?.destroy();
          upstream.destroy();
          const stop = await waitSameRouteRetry(sameRetry);
          if (stop) return stop;
          continue;
        }
        const canSwitchRoute =
          (subscription && upstream.status === 401) ||
          classified.kind === "quota_exhausted" ||
          classified.kind === "rate_limited" ||
          (transientHttp && !NON_RETRYABLE_STATUSES.has(upstream.status) &&
            ((retryableStatuses?.has(upstream.status) ?? false) ||
              upstream.status === 498 || upstream.status === 529 ||
              (Boolean(virtual) && upstream.status >= 500)));
        return {
          kind: "http_error",
          upstream,
          errRead,
          code,
          canSwitchRoute,
          responseSecrets: secrets.some(Boolean) ? secrets : undefined,
          clientProtocol: bridged ? clientProtocol : undefined,
          diagBase,
          usageOutcome,
        };
      }

      if (errRead) upstream = replayUpstreamPrefix(upstream, errRead);
      if (quotaCurrent()) quota.observeHeaders(savedProvider, upstream.headers, upstream.status, secrets);
      let result: Awaited<ReturnType<typeof relayModelResponse>>;
      try {
        result = await relayModelResponse(provider, upstream, res, clientSignal, {
          stream: body.stream === true,
          secrets,
          waitForBody,
          captureTool: history?.capture,
          expectedChoices: typeof request.n === "number" && Number.isSafeInteger(request.n) && request.n > 1 ? request.n : 1,
          startedAt,
          onResponseStart,
          onTtft: (ms) => { usageOutcome.ttftMs = ms; },
          ...(bridged
            ? { clientProtocol, logicalModel: diagBase.logicalModel, rememberBridgedResponseId }
            : rememberResponseId ? { rememberResponseId } : {}),
        });
      } catch (streamErr) {
        if (waitForBody && !res.headersSent && !res.destroyed) {
          upstream.destroy();
          throw streamErr;
        }
        if (!res.writableEnded && !res.destroyed) res.destroy();
        const isUpstreamDrop = streamErr instanceof UpstreamStreamInterruptedError || !clientSignal.aborted;
        if (!isUpstreamDrop) {
          usageOutcome.error = false;
          usageOutcome.errorCode = "GATEWAY_CLIENT_DISCONNECTED";
          return {
            kind: "aborted",
            diagEntry: { ...diagBase, httpStatus: upstream.status, errorCode: "GATEWAY_CLIENT_DISCONNECTED" },
            usageOutcome,
          };
        }
        const timedOut =
          (streamErr instanceof UpstreamStreamInterruptedError && streamErr.timedOut) ||
          (streamErr instanceof UpstreamDispatchError && streamErr.timedOut);
        const errCode = timedOut ? UPSTREAM_TIMEOUT : UPSTREAM_UNAVAILABLE;
        usageOutcome.errorCode = errCode;
        if (quotaCurrent()) {
          health.recordFailure(
            provider.id,
            {
              kind: "upstream_error",
              retryable: true,
              message: timedOut ? "Upstream stream timed out." : "Upstream stream interrupted.",
            },
            upstream.status,
            errCode,
            cooldownMs,
          );
        }
        return {
          kind: "completed",
          succeeded: false,
          errorCode: errCode,
          diagEntry: { ...diagBase, httpStatus: upstream.status, errorCode: errCode },
          usageOutcome,
        };
      }

      const { errorCode, usage } = result;
      if (errorCode) {
        if (quotaCurrent()) health.recordFailure(provider.id, streamFailure, res.statusCode, errorCode, cooldownMs);
      } else if (quotaCurrent()) {
        health.recordSuccess(provider.id, input.upstreamModel);
        if (!clientSignal.aborted) {
          if (history && isLeaseActive()) history.commit();
          quota.onInferenceSuccess(savedProvider, quotaGeneration);
        }
      }
      Object.assign(usageOutcome, { error: Boolean(errorCode), errorCode, httpStatus: res.statusCode, usage });
      return {
        kind: "completed",
        succeeded: !errorCode,
        errorCode,
        diagEntry: { ...diagBase, httpStatus: res.statusCode, ...(errorCode ? { errorCode } : {}) },
        usageOutcome,
      };
    } catch (error) {
      if (res.headersSent) {
        if (!res.writableEnded && !res.destroyed) res.destroy();
        return {
          kind: "completed",
          succeeded: false,
          errorCode: usageOutcome.errorCode ?? UPSTREAM_UNAVAILABLE,
          diagEntry: { ...diagBase, ...(usageOutcome.httpStatus !== undefined ? { httpStatus: usageOutcome.httpStatus } : {}), errorCode: usageOutcome.errorCode ?? UPSTREAM_UNAVAILABLE },
          usageOutcome,
        };
      }
      if (clientSignal.aborted || (error instanceof UpstreamDispatchError && error.abortedByClient)) {
        usageOutcome.error = false;
        usageOutcome.errorCode = "GATEWAY_CLIENT_DISCONNECTED";
        return { kind: "aborted", diagEntry: { ...diagBase, errorCode: "GATEWAY_CLIENT_DISCONNECTED" }, usageOutcome };
      }
      if (error instanceof ResponseContextUnavailable) {
        usageOutcome.errorCode = RESPONSE_CONTEXT_UNAVAILABLE;
        return {
          kind: "auth_local", status: 400, code: RESPONSE_CONTEXT_UNAVAILABLE,
          message: responseContextMessage, canFailover: false, diagBase, usageOutcome,
        };
      }
      const local = isVortexError(error) ? error : undefined;
      if (local?.code === "INVALID_ARGUMENT") throw local;
      const loginRequired = local?.details?.code === "LOGIN_REQUIRED";
      if (local && (loginRequired || local.code === "UNAUTHORIZED")) {
        const code = loginRequired ? "LOGIN_REQUIRED" : local.code;
        usageOutcome.errorCode = code;
        return {
          kind: "auth_local",
          status: loginRequired ? 403 : 401,
          code,
          message: redactSecrets(local.message, secrets),
          canFailover: loginRequired,
          diagBase,
          usageOutcome,
        };
      }
      const dispatchErr = error instanceof UpstreamDispatchError ? error : undefined;
      const streamDrop = error instanceof UpstreamStreamInterruptedError ? error : undefined;
      const timedOut = dispatchErr?.timedOut === true || streamDrop?.timedOut === true;
      const isConnect = dispatchErr?.stage === "connect";
      const isProxyAuth = dispatchErr?.code === "PROXY_AUTH_FAILED";
      const errCode = dispatchErr?.code ?? (timedOut ? UPSTREAM_TIMEOUT : UPSTREAM_UNAVAILABLE);
      usageOutcome.errorCode = errCode;
      const preHeaderDrop = dispatchErr !== undefined && !timedOut;
      const preFirstByteDrop = streamDrop !== undefined && waitForBody && !timedOut;
      if (!isProxyAuth && (isConnect || preHeaderDrop || preFirstByteDrop) && canRetrySameRoute(sameRetry)) {
        const stop = await waitSameRouteRetry(sameRetry);
        if (stop) return stop;
        continue;
      }

      if (quotaCurrent()) {
        health.recordFailure(
          provider.id,
          isProxyAuth
            ? { kind: "auth_error", retryable: false, message: dispatchErr.message }
            : {
                kind: "upstream_error",
                retryable: true,
                message: timedOut ? "Upstream request timed out." : "Upstream connection failed.",
              },
          undefined,
          errCode,
          cooldownMs,
        );
      }

      return {
        kind: "dispatch_error",
        status: timedOut ? 504 : 502,
        code: errCode,
        message: dispatchErr?.code
          ? dispatchErr.message
          : timedOut
            ? "Upstream request timed out."
            : "Unable to complete the upstream request.",
        stage: isConnect ? "connect" : "response",
        canFailover: !res.headersSent && !clientSignal.aborted &&
          (isProxyAuth || isConnect || preHeaderDrop || (Boolean(virtual) && (timedOut || preFirstByteDrop))),
        diagBase,
        usageOutcome,
      };
    }
  }
}
