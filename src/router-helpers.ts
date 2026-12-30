import type { IncomingMessage, ServerResponse } from "node:http";
import type { GatewayGroupRoute, GatewayProtocol, ModelGroupGateway, ProviderGateway } from "@hikoo-core/ai-scroll-spec";
import type { GatewayDiagnosticEntry } from "./contract.js";
import type { GatewayThresholdPolicy } from "./lease-policy.js";
import { selectModel } from "./upstream.js";
import type { UsageAttribution, UsageStore } from "./usage.js";

export interface RouteAttemptSummary {
  gatewayId: string;
  httpStatus?: number;
  errorCode: string;
  stage?: "ready" | "connect" | "response";
}

export interface GroupRouteContext {
  group: ModelGroupGateway;
  protocol: GatewayProtocol;
  search: string;
  rawBody: string;
  body: Record<string, unknown>;
  req: IncomingMessage;
  res: ServerResponse;
  leaseToken: string;
  attribution: UsageAttribution;
  startedAt: number;
  isLeaseActive: () => boolean;
  policy: () => GatewayThresholdPolicy;
  lockedModelId?: string;
  sessionAffinityKey?: string;
  clientSignal: AbortSignal;
  recordDiagnostic: (entry: Omit<GatewayDiagnosticEntry, "ts" | "latencyMs">) => void;
}

export function resolveRouteModel(
  group: ModelGroupGateway, route: GatewayGroupRoute, provider: ProviderGateway, requestedModel: string | undefined, virtual = false,
): ReturnType<typeof selectModel> {
  if (route.model !== undefined) {
    return {
      ...selectModel(provider, route.model),
      logicalModel: requestedModel ?? group.defaultModel ?? route.model,
      upstreamModel: route.model,
    };
  }
  if (virtual) {
    const declaresRequested = requestedModel !== undefined && (
      provider.defaultModel === requestedModel ||
      provider.models?.some((m) => m.id === requestedModel || m.requestModel === requestedModel)
    );
    const chosen = declaresRequested ? requestedModel : (provider.defaultModel ?? provider.models?.[0]?.id ?? requestedModel);
    return { ...selectModel(provider, chosen), logicalModel: requestedModel };
  }
  return selectModel(provider, requestedModel ?? group.defaultModel ?? provider.defaultModel);
}

export function routeSupportsModel(route: GatewayGroupRoute, provider: ProviderGateway, effectiveModel: string | undefined): boolean {
  if (!effectiveModel) return true;
  if (route.model !== undefined) return route.model === effectiveModel;
  if (!provider.models?.length) return true;
  return provider.models.some((m) => m.id === effectiveModel) || provider.defaultModel === effectiveModel;
}

export function writeJsonError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  extra?: { retryAfterSec?: number; attempts?: RouteAttemptSummary[]; reason?: string },
): void {
  if (res.headersSent || res.destroyed) return;
  const headers: Record<string, string> = { "content-type": "application/json; charset=utf-8" };
  if (extra?.retryAfterSec !== undefined) headers["retry-after"] = String(extra.retryAfterSec);
  res.writeHead(status, headers);
  res.end(JSON.stringify({
    error: { code, message, ...(extra?.reason && { reason: extra.reason }), ...(extra?.attempts?.length ? { attempts: extra.attempts } : {}) },
  }));
}

export function sendGroupError(
  ctx: GroupRouteContext,
  usage: UsageStore,
  status: number, code: string, message: string,
  opts?: {
    targetGatewayId?: string; upstreamOrigin?: string; logicalModel?: string;
    upstreamModel?: string; retryAfterSec?: number; upstreamAttempts?: number; attempts?: RouteAttemptSummary[]; reason?: string;
  },
): void {
  if (!opts?.upstreamAttempts) {
    const { defaultModel, routes, virtualModels } = ctx.group;
    const model = opts?.logicalModel;
    const known = model !== undefined && (model === defaultModel ||
      virtualModels?.some(entry => entry.id === model) || routes.some(route => route.model === model));
    usage.record({
      ...ctx.attribution,
      gatewayId: ctx.group.id,
      groupId: ctx.group.id,
      model: known ? model : undefined,
      error: true,
      errorCode: code,
      httpStatus: status,
      protocol: ctx.protocol,
      durationMs: performance.now() - ctx.startedAt,
      secrets: [ctx.leaseToken],
    });
  }
  ctx.recordDiagnostic({
    gatewayId: ctx.group.id, groupId: ctx.group.id, protocol: ctx.protocol, httpStatus: status, errorCode: code,
    upstreamOrigin: opts?.upstreamOrigin ?? `group://${ctx.group.id}`,
    ...(opts?.targetGatewayId ? { targetGatewayId: opts.targetGatewayId } : {}),
    ...(opts?.logicalModel ? { logicalModel: opts.logicalModel } : {}),
    ...(opts?.upstreamModel ? { upstreamModel: opts.upstreamModel } : {}),
    ...(opts?.upstreamAttempts ? { attemptCount: opts.upstreamAttempts, failoverUsed: opts.upstreamAttempts > 1 } : {}),
  });
  writeJsonError(ctx.res, status, code, message, opts);
}
