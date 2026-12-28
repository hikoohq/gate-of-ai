import {
  GATEWAY_DEFAULT_RETRYABLE_STATUSES, isAvailableVirtualModel, isProviderGateway,
  type GatewayGroupRoute, type GatewayGroupStrategy, type GatewayProtocol, type ProviderGateway,
} from "@hikoo-core/ai-scroll-spec";
import { proxyCredentialSecrets } from "@hikoo-core/ai-tide-core/net";
import { redactSecrets } from "./adapter-http.js";
import type { AdapterRegistry } from "./adapters.js";
import { ResponseAffinityStore } from "./affinity.js";
import {
  executeRouteAttempt, NON_RETRYABLE_STATUSES, SAME_ROUTE_RETRY_DELAY_MS,
} from "./attempt.js";
import type { GatewayDiagnosticEntry } from "./contract.js";
import type { Gateways } from "./gateways.js";
import { defaultVirtualModel, fixedRouteModel, projectGroupRoute } from "./groups.js";
import type { HealthTracker } from "./health.js";
import type { ToolHistory } from "./protocol-tool-history.js";
import type { QuotaTracker } from "./quota.js";
import {
  resolveRouteModel, routeSupportsModel, sendGroupError, writeJsonError, type GroupRouteContext, type RouteAttemptSummary,
} from "./router-helpers.js";
import type { ErrorPrefixRead } from "./transport.js";
import { relayErrorResponse, type UpstreamErrorResponse } from "./upstream.js";
import type { UsageRecordInput, UsageStore } from "./usage.js";

export { NON_RETRYABLE_STATUSES };
export { resolveRouteModel, routeSupportsModel, type GroupRouteContext, type RouteAttemptSummary } from "./router-helpers.js";

const DEFAULT_COOLDOWN_MS = 60_000;

interface PendingRetryableError {
  upstream: UpstreamErrorResponse;
  errRead: ErrorPrefixRead;
  code: string;
  diagBase: Omit<GatewayDiagnosticEntry, "ts" | "latencyMs">;
  secrets?: ReadonlyArray<string | undefined>;
  clientProtocol?: GatewayProtocol;
}

function disposePendingError(pending: PendingRetryableError | undefined): void {
  if (!pending) return;
  pending.errRead.rest?.destroy();
  pending.upstream.destroy();
}

type CandidateEntry = { route: GatewayGroupRoute; provider?: ProviderGateway; matchModel?: string; upstreamModel?: string };

export class GatewayRouter {
  private readonly rrCursors = new Map<string, number>();
  private readonly affinity = new ResponseAffinityStore();
  private readonly sameRouteRetryDelayMs: number;

  constructor(
    private readonly gateways: Gateways,
    private readonly adapters: AdapterRegistry,
    private readonly health: HealthTracker,
    private readonly usage: UsageStore,
    private readonly quota: Pick<QuotaTracker, "observeHeaders" | "onInferenceSuccess" | "setCatalog" | "smartResetRank">,
    private readonly toolHistory: ToolHistory,
    options?: { sameRouteRetryDelayMs?: number },
  ) {
    this.sameRouteRetryDelayMs = options?.sameRouteRetryDelayMs ?? SAME_ROUTE_RETRY_DELAY_MS;
  }

  clearGroupState(groupId: string): void {
    for (const key of this.rrCursors.keys()) {
      if (key === groupId || key.startsWith(groupId + "\0")) this.rrCursors.delete(key);
    }
    this.affinity.clearGroup(groupId);
  }

  private async orderLayer(
    layer: CandidateEntry[],
    strategy: GatewayGroupStrategy,
    cursorBase: string,
    suffix: string,
  ): Promise<CandidateEntry[]> {
    if (layer.length <= 1 || strategy === "priority") return layer;
    if (strategy === "round-robin") {
      const readyIds = await this.gateways.readyProviderIds(
        layer.map((e) => e.provider).filter((p): p is ProviderGateway => Boolean(p)),
      );
      const readyEntries = layer.filter((e) => e.provider && readyIds.has(e.provider.id));
      const unreadyEntries = layer.filter((e) => !e.provider || !readyIds.has(e.provider.id));
      if (readyEntries.length > 1) {
        const key = `${cursorBase}\0${suffix}`;
        const cursor = this.rrCursors.get(key) ?? 0;
        const start = cursor % readyEntries.length;
        this.rrCursors.set(key, (cursor + 1) % 1_000_000);
        return [...readyEntries.slice(start), ...readyEntries.slice(0, start), ...unreadyEntries];
      }
      return readyEntries.length === 1 ? [...readyEntries, ...unreadyEntries] : layer;
    }
    const now = Date.now();
    return layer
      .map((entry) => ({ entry, rank: this.quota.smartResetRank(entry.route.gatewayId, now) }))
      .sort((a, b) => (a.rank === b.rank ? 0 : a.rank - b.rank))
      .map(({ entry }) => entry);
  }

  private async orderCandidates(
    entries: CandidateEntry[],
    strategy: GatewayGroupStrategy,
    groupId: string,
    virtualModelId: string | undefined,
    protocol: GatewayProtocol,
  ): Promise<CandidateEntry[]> {
    if (entries.length <= 1 || strategy === "priority") return entries;
    const cursorBase = virtualModelId ? `${groupId}\0${virtualModelId}` : groupId;
    const native = entries.filter((e) => e.provider?.protocol === protocol);
    const bridged = entries.filter((e) => !e.provider || e.provider.protocol !== protocol);
    const orderedNative = await this.orderLayer(native, strategy, cursorBase, "native");
    const orderedBridged = await this.orderLayer(bridged, strategy, cursorBase, "bridged");
    return [...orderedNative, ...orderedBridged];
  }

  async routeGroupRequest(ctx: GroupRouteContext): Promise<void> {
    const { group, protocol, body, leaseToken } = ctx;
    const requestedModel = typeof body.model === "string" && body.model.trim() ? body.model.trim() : undefined;
    const virtualModels = group.virtualModels?.length ? group.virtualModels.filter(isAvailableVirtualModel) : undefined;
    const effectiveModel = requestedModel ?? (virtualModels
      ? defaultVirtualModel(virtualModels.map(({ id }) => id), group.defaultModel)
      : group.defaultModel);
    const virtualModel = virtualModels?.find(({ id }) => id === effectiveModel);
    const strategy = virtualModel?.strategy ?? group.strategy ?? "priority";
    if (virtualModels && !virtualModel) {
      sendGroupError(ctx, this.usage, 404, "GATEWAY_MODEL_NOT_SUPPORTED", "选择的虚拟模型不可用。");
      return;
    }
    const previousResponseId =
      protocol === "openai-responses" && typeof body.previous_response_id === "string" && body.previous_response_id.trim()
        ? body.previous_response_id.trim()
        : undefined;
    const pinnedGatewayId = previousResponseId ? this.affinity.get(group.id, previousResponseId) : undefined;
    const safeLogical = effectiveModel && !effectiveModel.includes(leaseToken) ? effectiveModel : undefined;
    if (previousResponseId && this.affinity.isBridged(group.id, previousResponseId)) {
      sendGroupError(ctx, this.usage, 400, "GATEWAY_RESPONSE_CONTEXT_UNAVAILABLE",
        "该回应来自跨协议桥接，无法跨供应商续接，请提交完整对话。", { logicalModel: safeLogical });
      return;
    }

    const providers = await this.gateways.readProviderMap();
    this.quota.setCatalog(providers);
    const fixed = !virtualModel ? fixedRouteModel(group, providers, requestedModel) : undefined;
    const enabledEntries: CandidateEntry[] = (virtualModel?.routes ?? group.routes)
      .filter((r) => r.enabled !== false)
      .map((route) => {
        const target = providers.get(route.gatewayId);
        const modelHint = route.model ?? effectiveModel;
        const provider = target && isProviderGateway(target)
          ? projectGroupRoute(target, protocol, modelHint)
          : undefined;
        const upstreamModel = provider && resolveRouteModel(group, route, provider,
          virtualModel ? effectiveModel : requestedModel, Boolean(virtualModel)).upstreamModel;
        return { route, provider, matchModel: route.model ? fixed : effectiveModel, upstreamModel };
      });
    if (previousResponseId && !pinnedGatewayId && (virtualModel || enabledEntries.length > 1)) {
      sendGroupError(ctx, this.usage, 400, "GATEWAY_RESPONSE_CONTEXT_UNAVAILABLE",
        "该回应没有可续接的供应商上下文，请提交完整对话。", { logicalModel: safeLogical });
      return;
    }
    if (enabledEntries.length === 0) {
      sendGroupError(
        ctx,
        this.usage,
        503,
        "GATEWAY_GROUP_NO_READY_ROUTE",
        "当前模型没有可用的供应商路线。请前往「网关 → 模型组」启用支持该模型的供应商并确认密钥已填写；如需改用其他供应商，可新开一段对话。",
        { logicalModel: safeLogical },
      );
      return;
    }

    if (pinnedGatewayId) {
      const pinnedEntry = enabledEntries.find(
        (e) => e.route.gatewayId === pinnedGatewayId && (!e.provider || (
          e.provider.protocol === protocol && (virtualModel || routeSupportsModel(e.route, e.provider, e.matchModel))
        )),
      );
      if (!pinnedEntry?.provider) {
        sendGroupError(
          ctx, this.usage, 503, "GATEWAY_AFFINITY_ROUTE_UNAVAILABLE",
          `会话上下文绑定的供应商「${pinnedGatewayId}」已从模型组移除、停用或不支持当前模型。`,
          { targetGatewayId: pinnedGatewayId, logicalModel: safeLogical },
        );
        return;
      }
      const decision = this.health.evaluateRoute(pinnedGatewayId, Date.now(), pinnedEntry.upstreamModel);
      const forcedProbe = decision.state === "cooldown" || decision.state === "exhausted";
      await this.executePlan(ctx, [pinnedEntry], 1, true, requestedModel, effectiveModel, Boolean(virtualModel), strategy, false, forcedProbe);
      return;
    }

    // A2: filter candidates with the effective logical model (requestedModel ?? group.defaultModel).
    const matchingEntries = virtualModel ? enabledEntries
      : enabledEntries.filter((e) => !e.provider || routeSupportsModel(e.route, e.provider, e.matchModel));
    if (matchingEntries.length === 0) {
      sendGroupError(
        ctx, this.usage, 404, "GATEWAY_MODEL_NOT_SUPPORTED",
        `模型组「${group.id}」中没有支持模型「${redactSecrets(effectiveModel ?? "", [leaseToken])}」的启用路线。`, { logicalModel: safeLogical },
      );
      return;
    }

    const now = Date.now();
    const healthyBase: CandidateEntry[] = [];
    const cooldownBase: Array<{ entry: CandidateEntry; cooldownUntil: number }> = [];
    const exhaustedBase: CandidateEntry[] = [];
    for (const entry of matchingEntries) {
      const d = this.health.evaluateRoute(entry.route.gatewayId, now, entry.upstreamModel);
      if (d.state === "healthy" || d.state === "half-open") healthyBase.push(entry);
      else if (d.state === "cooldown") cooldownBase.push({ entry, cooldownUntil: d.cooldownUntil });
      else exhaustedBase.push(entry);
    }
    cooldownBase.sort((a, b) => a.cooldownUntil - b.cooldownUntil);
    const probeFallbackOrder = [...cooldownBase.map((c) => c.entry), ...exhaustedBase];

    if (healthyBase.length > 0) {
      const runnable = await this.orderCandidates(healthyBase, strategy, group.id, virtualModel?.id, protocol);
      const maxAttempts = Math.min(runnable.length, group.failover?.maxAttempts ?? (virtualModel ? runnable.length : 3));
      const primaryBypassedUnhealthy = strategy === "priority" && matchingEntries[0] !== undefined && runnable[0] !== matchingEntries[0];
      const outcome = await this.executePlan(
        ctx, runnable, maxAttempts, false, requestedModel, effectiveModel, Boolean(virtualModel), strategy, primaryBypassedUnhealthy, false,
        probeFallbackOrder.length > 0,
      );
      if (outcome !== "fallback_probe") return;
      const forcedCandidates = [...probeFallbackOrder, ...runnable];
      const forcedMax = Math.min(forcedCandidates.length, group.failover?.maxAttempts ?? (virtualModel ? forcedCandidates.length : 3));
      await this.executePlan(
        ctx, forcedCandidates, forcedMax, false, requestedModel, effectiveModel, Boolean(virtualModel), strategy, false, true, false,
      );
      return;
    }

    const forcedMax = Math.min(probeFallbackOrder.length, group.failover?.maxAttempts ?? (virtualModel ? probeFallbackOrder.length : 3));
    await this.executePlan(
      ctx, probeFallbackOrder, forcedMax, false, requestedModel, effectiveModel, Boolean(virtualModel), strategy, false, true,
    );
  }

  private async executePlan(
    ctx: GroupRouteContext,
    candidates: CandidateEntry[],
    maxAttempts: number,
    pinned: boolean,
    requestedModel: string | undefined,
    effectiveModel: string | undefined,
    virtual: boolean,
    strategy: GatewayGroupStrategy,
    primaryBypassedUnhealthy = false,
    forcedProbe = false,
    hasFallbackProbe = false,
  ): Promise<"done" | "fallback_probe"> {
    const { group, protocol, body, rawBody, req, res, leaseToken, isLeaseActive, clientSignal, search, recordDiagnostic } = ctx;
    const retryable = new Set(group.failover?.retryableStatuses ?? GATEWAY_DEFAULT_RETRYABLE_STATUSES);
    const cooldownMs = group.failover?.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    const attempts: RouteAttemptSummary[] = [];
    const secrets: Array<string | undefined> = [leaseToken];
    const safeText = (value?: string) => (value && redactSecrets(value, secrets) === value ? value : undefined);

    let upstreamAttempts = 0;
    let skippedByProbeRace = 0;
    let skippedPrimaryByProbeRace = false;
    let skippedByModel = false;
    let pendingError: PendingRetryableError | undefined;
    let usageOutcome: UsageRecordInput | undefined;
    let lastTerminal: {
      status: number; code: string; message: string; targetGatewayId?: string;
      upstreamOrigin: string; logicalModel?: string; upstreamModel?: string;
    } | undefined;

    const failPlan = (
      status: number, code: string, message: string,
      opts?: {
        targetGatewayId?: string; upstreamOrigin?: string; logicalModel?: string;
        upstreamModel?: string; retryAfterSec?: number; withAttempts?: boolean;
      },
    ) => sendGroupError(ctx, this.usage, status, code, message, {
      ...opts,
      logicalModel: opts?.logicalModel ?? safeText(effectiveModel),
      upstreamAttempts: upstreamAttempts > 0 ? upstreamAttempts : undefined,
      attempts: opts?.withAttempts ? attempts : undefined,
    });

    try {
      for (let i = 0; i < candidates.length && upstreamAttempts < maxAttempts; i++) {
        if (clientSignal.aborted) return "done";
        const { route, matchModel } = candidates[i];
        const targetId = route.gatewayId;
        let acquiredProbe = false;
        let upstreamModel: string | undefined;

        try {
          const authResult = await this.gateways.authorizedRouteTarget(targetId, undefined);
          if (!authResult.ok) {
            attempts.push({ gatewayId: targetId, errorCode: authResult.code, stage: "ready" });
            if (pinned) {
              failPlan(
                503, "GATEWAY_AFFINITY_ROUTE_UNAVAILABLE",
                `会话上下文绑定的供应商「${targetId}」当前未就绪（${authResult.code}）。`,
                { targetGatewayId: targetId, withAttempts: true },
              );
              return "done";
            }
            continue;
          }

          const { gateway, apiKey, proxy, refreshAccessToken, quotaGeneration } = authResult;
          const modelHint = route.model ?? effectiveModel;
          const provider = projectGroupRoute(gateway, protocol, modelHint);
          const quotaCurrent = () => this.gateways.quotaGeneration(targetId) === quotaGeneration;
          secrets.push(apiKey, ...proxyCredentialSecrets(proxy));

          if (pinned && provider.protocol !== protocol) {
            failPlan(
              503, "GATEWAY_AFFINITY_ROUTE_UNAVAILABLE",
              `会话上下文绑定的供应商「${targetId}」不再支持当前协议。`,
              { targetGatewayId: targetId, upstreamOrigin: new URL(provider.upstreamUrl).origin,
                logicalModel: safeText(effectiveModel), withAttempts: true },
            );
            return "done";
          }

          // A2: re-check model compatibility against the freshly authorized provider document.
          if (!virtual && !routeSupportsModel(route, provider, matchModel)) {
            skippedByModel = true;
            if (pinned) {
              failPlan(
                503, "GATEWAY_AFFINITY_ROUTE_UNAVAILABLE",
                `会话上下文绑定的供应商「${targetId}」不再支持模型「${redactSecrets(effectiveModel ?? "", secrets)}」。`,
                { targetGatewayId: targetId, upstreamOrigin: new URL(provider.upstreamUrl).origin,
                  logicalModel: safeText(effectiveModel), withAttempts: true },
              );
              return "done";
            }
            continue;
          }

          const resolvedModel = resolveRouteModel(group, route, provider, virtual ? effectiveModel : requestedModel, virtual);
          upstreamModel = resolvedModel.upstreamModel;
          if (!forcedProbe) {
            const now = Date.now();
            const decision = this.health.evaluateRoute(targetId, now, upstreamModel);
            acquiredProbe = decision.state === "half-open" && this.health.tryAcquireHalfOpenProbe(targetId, now, upstreamModel);
            if (decision.state !== "healthy" && !acquiredProbe) {
              skippedByProbeRace++;
              if (strategy === "priority" && !primaryBypassedUnhealthy && i === 0) skippedPrimaryByProbeRace = true;
              continue;
            }
          }

          // A8: verify original group lease is still live right before any new outbound POST.
          if (!isLeaseActive()) {
            disposePendingError(pendingError);
            pendingError = undefined;
            failPlan(401, "UNAUTHORIZED", "The local gateway token was revoked.", {
              targetGatewayId: targetId, upstreamOrigin: new URL(provider.upstreamUrl).origin, logicalModel: safeText(effectiveModel),
            });
            return "done";
          }

          // A6: only release previous retryable HTTP response once the next outbound attempt is actually ready to send.
          if (pendingError) {
            disposePendingError(pendingError);
            pendingError = undefined;
          }

          upstreamAttempts++;
          const canFailoverMore = !pinned && i + 1 < candidates.length && upstreamAttempts < maxAttempts;
          const result = await executeRouteAttempt({
            provider,
            toolHistory: this.toolHistory,
            sessionScope: ctx.attribution.externalKeyId ?? leaseToken,
            savedProvider: gateway,
            clientProtocol: protocol,
            search,
            body,
            rawBody,
            req,
            res,
            clientSignal,
            isLeaseActive,
            apiKey,
            proxy,
            refreshAccessToken,
            quotaGeneration,
            quotaCurrent,
            secrets,
            logicalModel: resolvedModel.logicalModel,
            upstreamModel: resolvedModel.upstreamModel,
            declaredMaxOutputTokens: resolvedModel.declaredMaxOutputTokens,
            timeoutMs: group.timeoutMs ?? provider.timeoutMs ?? 120_000,
            cooldownMs,
            waitForBody: virtual,
            forcedProbe,
            sameRouteRetryDelayMs: this.sameRouteRetryDelayMs,
            groupId: group.id,
            attemptCount: upstreamAttempts,
            failoverUsed: upstreamAttempts > 1,
            attribution: ctx.attribution,
            startedAt: ctx.startedAt,
            retryableStatuses: retryable,
            virtual,
            rememberResponseId: (id: string) => this.affinity.set(group.id, id, targetId),
            rememberBridgedResponseId: (id: string) => this.affinity.markBridged(group.id, id),
            adapters: this.adapters,
            health: this.health,
            quota: this.quota,
          });
          if (result.kind === "auth_local" && result.skipUsage) {
            upstreamAttempts--;
            recordDiagnostic({ ...result.diagBase, httpStatus: result.status, errorCode: result.code });
            writeJsonError(res, result.status, result.code, result.message);
            return "done";
          }
          usageOutcome = result.usageOutcome;

          if (result.kind === "aborted") {
            recordDiagnostic(result.diagEntry);
            return "done";
          }
          if (result.kind === "completed") {
            if (result.succeeded) {
              const hadPriorFailure = upstreamAttempts > 1 || attempts.some((a) => a.errorCode !== "GATEWAY_MODEL_NOT_SUPPORTED");
              const bypassedPrimary = strategy === "priority" && (primaryBypassedUnhealthy || skippedPrimaryByProbeRace);
              if (!pinned && !clientSignal.aborted && (hadPriorFailure || bypassedPrimary)) {
                result.usageOutcome.failoverSaved = true;
              }
            }
            recordDiagnostic(result.diagEntry);
            return "done";
          }
          if (result.kind === "redirect") {
            attempts.push({ gatewayId: targetId, httpStatus: result.httpStatus, errorCode: result.code, stage: "response" });
            lastTerminal = {
              status: 502, code: result.code, message: result.message, targetGatewayId: targetId,
              upstreamOrigin: result.diagBase.upstreamOrigin,
              logicalModel: result.diagBase.logicalModel, upstreamModel: result.diagBase.upstreamModel,
            };
            if (canFailoverMore) continue;
            break;
          }
          if (result.kind === "http_error") {
            attempts.push({ gatewayId: targetId, httpStatus: result.upstream.status, errorCode: result.code, stage: "response" });
            if (canFailoverMore && !clientSignal.aborted && result.canSwitchRoute) {
              pendingError = {
                upstream: result.upstream,
                errRead: result.errRead,
                code: result.code,
                diagBase: result.diagBase,
                secrets: result.responseSecrets,
                clientProtocol: result.clientProtocol,
              };
              continue;
            }
            recordDiagnostic({ ...result.diagBase, httpStatus: result.upstream.status, errorCode: result.code });
            await relayErrorResponse(result.upstream, result.errRead, res, result.responseSecrets, result.clientProtocol);
            return "done";
          }
          if (result.kind === "auth_local") {
            attempts.push({ gatewayId: targetId, errorCode: result.code, stage: "response" });
            lastTerminal = {
              status: result.status, code: result.code, message: result.message, targetGatewayId: targetId,
              upstreamOrigin: result.diagBase.upstreamOrigin,
              logicalModel: result.diagBase.logicalModel, upstreamModel: result.diagBase.upstreamModel,
            };
            if (result.canFailover && canFailoverMore) continue;
            break;
          }
          attempts.push({ gatewayId: targetId, errorCode: result.code, stage: result.stage });
          lastTerminal = {
            status: result.status, code: result.code, message: result.message, targetGatewayId: targetId,
            upstreamOrigin: result.diagBase.upstreamOrigin,
            logicalModel: result.diagBase.logicalModel, upstreamModel: result.diagBase.upstreamModel,
          };
          if (canFailoverMore && !clientSignal.aborted && result.canFailover) continue;
          break;
        } finally {
          if (acquiredProbe) this.health.releaseHalfOpenProbe(targetId, upstreamModel);
        }
      }

      if (clientSignal.aborted) return "done";

      // A6: no subsequent candidate could actually be dispatched -> relay the last real HTTP error verbatim.
      if (pendingError) {
        const held = pendingError;
        pendingError = undefined;
        recordDiagnostic({ ...held.diagBase, httpStatus: held.upstream.status, errorCode: held.code });
        await relayErrorResponse(held.upstream, held.errRead, res, held.secrets, held.clientProtocol);
        return "done";
      }
      if (lastTerminal) {
        failPlan(lastTerminal.status, lastTerminal.code, lastTerminal.message, { ...lastTerminal, withAttempts: true });
        return "done";
      }
      if (!forcedProbe && !pinned && upstreamAttempts === 0 && (skippedByProbeRace > 0 || hasFallbackProbe)) {
        return "fallback_probe";
      }
      if (skippedByModel && attempts.length === 0) {
        failPlan(
          404, "GATEWAY_MODEL_NOT_SUPPORTED",
          `模型组「${group.id}」中没有支持模型「${redactSecrets(effectiveModel ?? "", secrets)}」的就绪路线。请前往「网关 → 模型组」核对路线配置。`,
        );
        return "done";
      }
      failPlan(
        503,
        "GATEWAY_GROUP_NO_READY_ROUTE",
        "当前模型没有可用的供应商路线。请前往「网关 → 模型组」启用支持该模型的供应商并确认密钥已填写；如需改用其他供应商，可新开一段对话。",
        { withAttempts: true },
      );
      return "done";
    } finally {
      disposePendingError(pendingError);
      if (usageOutcome) {
        this.usage.record({
          ...usageOutcome,
          durationMs: performance.now() - ctx.startedAt,
          failoverAttempts: Math.max(0, upstreamAttempts - 1),
          secrets,
        });
      }
    }
  }
}
