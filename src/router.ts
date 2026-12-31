import {
  collectProviderModels, GATEWAY_DEFAULT_RETRYABLE_STATUSES, isAvailableVirtualModel, isGatewayGroup, isProviderGateway,
  type Gateway, type GatewayGroupRoute, type GatewayGroupStrategy, type GatewayProtocol, type ModelGroupGateway, type ProviderGateway,
} from "@hikoo-core/ai-scroll-spec";
import { KeyedSerialQueue } from "@hikoo-core/ai-tide-core";
import { proxyCredentialSecrets } from "@hikoo-core/ai-tide-core/net";
import { redactSecrets } from "./adapter-http.js";
import type { AdapterRegistry } from "./adapters.js";
import {
  executeRouteAttempt, NON_RETRYABLE_STATUSES, prepareResponseRoute, SAME_ROUTE_RETRY_DELAY_MS,
} from "./attempt.js";
import type { GatewayDiagnosticEntry, GatewayPoolEntryEvaluation, GatewayPoolEntryInput } from "./contract.js";
import type { Gateways } from "./gateways.js";
import { collectGroupModelIds, defaultVirtualModel, deriveGroupProtocol, fixedRouteModel, projectGroupRoute } from "./groups.js";
import type { HealthTracker, RouteHealthDecision } from "./health.js";
import { normalizeThresholdPolicy, thresholdRouteError } from "./lease-policy.js";
import { assessRouteQuota, earliestRouteRecovery } from "./pool-quota.js";
import type { ToolHistory } from "./protocol-tool-history.js";
import { smartResetRank } from "./quota-analysis.js";
import type { QuotaTracker } from "./quota.js";
import {
  resolveRouteModel, routeSupportsModel, sendGroupError, writeJsonError, type GroupRouteContext, type RouteAttemptSummary,
} from "./router-helpers.js";
import {
  cacheTtl, explicitSession, externalSessionKey, groupAffinityKey, RESPONSE_CONTEXT_UNAVAILABLE, responseContextMessage,
  responseKey, responseParent, sessionKey, type ResponseChain, type SessionAffinityStore, type SessionBinding,
} from "./session-affinity.js";
import type { ErrorPrefixRead } from "./transport.js";
import { relayErrorResponse, selectModel, UPSTREAM_AUTH_ERROR, type UpstreamErrorResponse } from "./upstream.js";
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

type CandidateEntry = {
  route: GatewayGroupRoute;
  provider?: ProviderGateway;
  savedProvider?: ProviderGateway;
  matchModel?: string;
  upstreamModel?: string;
  cursorKey?: string;
};

function groupCandidates(
  group: ModelGroupGateway, providers: ReadonlyMap<string, Gateway>, protocol: GatewayProtocol,
  effectiveModel: string | undefined, requestedModel: string | undefined,
  virtualModel: NonNullable<ModelGroupGateway["virtualModels"]>[number] | undefined,
): CandidateEntry[] {
  const fixed = !virtualModel ? fixedRouteModel(group, providers, effectiveModel) : undefined;
  return (virtualModel?.routes ?? group.routes).filter(route => route.enabled !== false).map(route => {
    const target = providers.get(route.gatewayId);
    const savedProvider = target && isProviderGateway(target) ? target : undefined;
    const provider = savedProvider && projectGroupRoute(savedProvider, protocol, route.model ?? effectiveModel);
    const upstreamModel = provider && resolveRouteModel(group, route, provider,
      virtualModel ? effectiveModel : requestedModel, Boolean(virtualModel)).upstreamModel;
    return { route, provider, savedProvider, matchModel: route.model ? fixed : effectiveModel, upstreamModel };
  });
}

const matchesModel = (entry: CandidateEntry) =>
  !entry.provider || routeSupportsModel(entry.route, entry.provider, entry.matchModel);

type GroupAssignment = {
  key?: string;
  anchor?: string;
  binding?: SessionBinding;
  chain?: ResponseChain;
  reservations?: CursorReservations;
  release?: () => void;
};

type CursorReservations = Map<string, { offset: number; pending: Set<number> }>;

export class GatewayRouter {
  private readonly sessions = new KeyedSerialQueue();
  private readonly pendingCursors = new Map<string, Set<number>>();
  private readonly sameRouteRetryDelayMs: number;

  constructor(
    private readonly gateways: Gateways,
    private readonly adapters: AdapterRegistry,
    private readonly health: HealthTracker,
    private readonly usage: UsageStore,
    private readonly quota: Pick<QuotaTracker,
      "observeHeaders" | "onInferenceSuccess" | "setCatalog" | "smartResetRank" | "peekProviderSnapshot" | "peekRouteQuota">,
    private readonly toolHistory: ToolHistory,
    private readonly affinity: SessionAffinityStore,
    options?: { sameRouteRetryDelayMs?: number },
  ) {
    this.sameRouteRetryDelayMs = options?.sameRouteRetryDelayMs ?? SAME_ROUTE_RETRY_DELAY_MS;
  }

  clearGroupState(groupId: string): Promise<void> {
    for (const key of this.pendingCursors.keys()) {
      if (key.startsWith(groupId + "\0")) this.pendingCursors.delete(key);
    }
    return this.affinity.clearGateway(groupId);
  }

  private reserveCursor(key: string, reservations?: CursorReservations): number {
    let offset = this.affinity.cursor(key);
    if (!reservations) return offset;
    const existing = reservations.get(key);
    if (existing) return existing.offset;
    const pending = this.pendingCursors.get(key) ?? new Set<number>();
    offset += pending.size;
    while (pending.has(offset)) offset++;
    pending.add(offset);
    this.pendingCursors.set(key, pending);
    reservations.set(key, { offset, pending });
    return offset;
  }

  private releaseReservations(reservations?: CursorReservations): void {
    if (!reservations) return;
    for (const [key, { offset, pending }] of reservations) {
      pending.delete(offset);
      if (pending.size === 0 && this.pendingCursors.get(key) === pending) this.pendingCursors.delete(key);
    }
    reservations.clear();
  }

  private authHealthy(gatewayId: string, now: number): boolean {
    return this.health.get(gatewayId, now).lastErrorCode !== UPSTREAM_AUTH_ERROR;
  }

  private orderLayer(
    layer: CandidateEntry[],
    strategy: GatewayGroupStrategy,
    cursorBase: string,
    readyIds: ReadonlySet<string>,
    rank: (entry: CandidateEntry) => number,
    reservations?: CursorReservations,
  ): CandidateEntry[] {
    if (layer.length <= 1 || strategy === "priority") return layer;
    if (strategy === "round-robin") {
      const readyEntries = layer.filter((e) => e.provider && readyIds.has(e.provider.id));
      const unreadyEntries = layer.filter((e) => !e.provider || !readyIds.has(e.provider.id));
      if (readyEntries.length > 1) {
        const cursor = this.reserveCursor(cursorBase, reservations);
        const start = cursor % readyEntries.length;
        const ordered = [...readyEntries.slice(start), ...readyEntries.slice(0, start)];
        return [...ordered.map(entry => ({ ...entry, cursorKey: cursorBase })), ...unreadyEntries];
      }
      return readyEntries.length === 1 ? [...readyEntries, ...unreadyEntries] : layer;
    }
    return layer
      .map((entry) => ({ entry, rank: rank(entry) }))
      .sort((a, b) => (a.rank === b.rank ? 0 : a.rank - b.rank))
      .map(({ entry }) => entry);
  }

  private orderCandidates(
    entries: CandidateEntry[],
    strategy: GatewayGroupStrategy,
    cursorBase: string,
    protocol: GatewayProtocol,
    readyIds: ReadonlySet<string>,
    rank: (entry: CandidateEntry) => number,
    reservations?: CursorReservations,
  ): CandidateEntry[] {
    if (entries.length <= 1 || strategy === "priority") return entries;
    const native = entries.filter((e) => e.provider?.protocol === protocol);
    const bridged = entries.filter((e) => !e.provider || e.provider.protocol !== protocol);
    const orderedNative = this.orderLayer(native, strategy, groupAffinityKey(cursorBase, "native"), readyIds, rank, reservations);
    const orderedBridged = this.orderLayer(bridged, strategy, groupAffinityKey(cursorBase, "bridged"), readyIds, rank, reservations);
    return [...orderedNative, ...orderedBridged];
  }

  async evaluatePoolEntries(entries: readonly GatewayPoolEntryInput[], now = Date.now()): Promise<{ entries: GatewayPoolEntryEvaluation[] }> {
    const inputs = entries.map(entry => ({ ...entry, policy: normalizeThresholdPolicy(entry.policy) }));
    const catalog = await this.gateways.readProviderMap();
    const catalogRows = [...catalog.values()];
    const choices = inputs.map(input => {
      const { gatewayId, lockedModelId, sessionAffinityKey } = input;
      const gateway = catalog.get(gatewayId);
      const binding = sessionAffinityKey === undefined ? undefined
        : this.affinity.hotBinding(gatewayId, sessionKey(lockedModelId, sessionAffinityKey), now);
      let protocol: GatewayProtocol = "openai-chat";
      let strategy: GatewayGroupStrategy = "priority";
      let cursorBase = gatewayId;
      let routes: CandidateEntry[] = [];
      if (gateway && isGatewayGroup(gateway) && collectGroupModelIds(gateway, catalogRows).includes(lockedModelId)) {
        protocol = binding?.protocol ?? deriveGroupProtocol(gateway, catalog);
        const virtual = gateway.virtualModels?.find(model => model.id === lockedModelId && isAvailableVirtualModel(model));
        strategy = virtual?.strategy ?? gateway.strategy ?? "priority";
        if (virtual) cursorBase = groupAffinityKey(gatewayId, virtual.id);
        routes = groupCandidates(gateway, catalog, protocol, lockedModelId, lockedModelId, virtual)
          .filter(entry => entry.provider && (virtual || matchesModel(entry)));
      } else if (gateway && isProviderGateway(gateway) && collectProviderModels(gateway).some(model => model.id === lockedModelId)) {
        const provider = projectGroupRoute(gateway, gateway.protocol, lockedModelId);
        routes = [{ route: { gatewayId }, provider, savedProvider: gateway, upstreamModel: selectModel(provider, lockedModelId).upstreamModel }];
      }
      return { input, routes, protocol, strategy, cursorBase, binding };
    });
    const providers = new Map(choices.flatMap(({ routes }) => routes.flatMap(({ savedProvider }) =>
      savedProvider ? [[savedProvider.id, savedProvider] as const] : [])));
    const ready = await this.gateways.readyProviderIds([...providers.values()], true);
    const evaluations: GatewayPoolEntryEvaluation[] = choices.map(({ input, routes, protocol, strategy, cursorBase, binding }) => {
      const assessed = routes.flatMap(entry => {
        const provider = entry.savedProvider;
        if (!provider) return [];
        const snapshot = this.quota.peekProviderSnapshot(provider, now);
        const health = this.health.evaluateRoute(provider.id, now, entry.upstreamModel);
        const authorized = ready.has(provider.id) && this.authHealthy(provider.id, now);
        const assessment = assessRouteQuota(snapshot, health, input.policy, now, authorized);
        return [{ entry, provider, snapshot, assessment }];
      });
      const { entryId } = input;
      const byRoute = new Map(assessed.map(route => [route.entry.route, route]));
      const order = (rows: typeof assessed) => this.orderCandidates(rows.map(row => row.entry), strategy, cursorBase, protocol, ready,
        entry => smartResetRank(byRoute.get(entry.route)?.snapshot, now)).map(entry => byRoute.get(entry.route)!);
      const available = assessed.filter(route => route.assessment.available);
      const preferred = input.policy.mode === "enforced"
        ? available.filter(route => route.assessment.band === "above-soft") : available;
      const reserved = assessed.filter(route => route.assessment.reason === "all_below_hard");
      const active = assessed.find(route => route.provider.id === binding?.gatewayId)
        ?? order(preferred.length ? preferred : available.length ? available : reserved.length ? reserved : assessed)[0];
      if (!active) return {
        entryId, available: false, band: "unavailable", quotaClass: "unknown-observation",
        hasAlternativeInGroup: false, unavailableReason: "route_unavailable",
      };
      const unblockAt = available.length ? undefined : earliestRouteRecovery(assessed.map(route => route.assessment));
      return {
        entryId, available: available.length > 0, band: active.assessment.band, quotaClass: active.assessment.quotaClass,
        activeRoute: { providerId: active.provider.id, providerName: active.provider.name, snapshot: active.snapshot },
        hasAlternativeInGroup: available.some(route => route.entry !== active.entry && route.assessment.band !== "below-hard"),
        ...(unblockAt !== undefined && { unblockAt: new Date(unblockAt).toISOString() }),
        ...(!available.length && { unavailableReason: reserved.length ? "all_below_hard" : active.assessment.reason }),
      };
    });
    return { entries: evaluations };
  }

  async routeGroupRequest(ctx: GroupRouteContext): Promise<void> {
    const parent = responseParent(ctx.protocol, ctx.body);
    const externalKeyId = ctx.attribution.externalKeyId;
    const header = explicitSession(ctx.req, ctx.body);
    const explicit = header && (externalKeyId === undefined ? header : JSON.stringify([externalKeyId, header]));
    const stableSession = ctx.sessionAffinityKey ?? explicit;
    const queueKey = stableSession !== undefined ? sessionKey(undefined, stableSession)
      : parent !== undefined ? responseKey(undefined, parent)
      : externalKeyId === undefined ? undefined : externalSessionKey(externalKeyId, undefined, ctx.body);
    const run = (release?: () => void) => this.dispatchGroup(ctx, explicit, parent, release);
    if (queueKey !== undefined) {
      await this.untilAssigned(groupAffinityKey(ctx.group.id, queueKey), run);
    } else {
      await run();
    }
  }

  private async untilAssigned(key: string, dispatch: (release: () => void) => Promise<void>): Promise<void> {
    let routed!: Promise<void>;
    await this.sessions.run(key, () => new Promise<void>(release => {
      routed = dispatch(release);
      void routed.then(release, release);
    }));
    await routed;
  }

  private async dispatchGroup(
    ctx: GroupRouteContext, explicit: string | undefined, previousResponseId: string | undefined, release?: () => void,
  ): Promise<void> {
    const { protocol, leaseToken, body, sessionAffinityKey } = ctx;
    const poolLease = ctx.lockedModelId !== undefined || sessionAffinityKey !== undefined;
    if (ctx.clientSignal.aborted) return;
    if (!ctx.isLeaseActive()) {
      sendGroupError(ctx, this.usage, 401, "UNAUTHORIZED", "The local gateway token was revoked.");
      return;
    }
    const providers = await this.gateways.readProviderMap();
    if (ctx.clientSignal.aborted) return;
    if (!ctx.isLeaseActive()) {
      sendGroupError(ctx, this.usage, 401, "UNAUTHORIZED", "The local gateway token was revoked.");
      return;
    }
    const group = providers.get(ctx.group.id);
    if (!group || !isGatewayGroup(group)) {
      sendGroupError(ctx, this.usage, 404, "GATEWAY_GROUP_NO_READY_ROUTE", "模型组已不可用。");
      return;
    }
    ctx = { ...ctx, group };
    const requestedModel = typeof body.model === "string" ? body.model.trim() || undefined : undefined;
    const virtualModels = group.virtualModels?.length ? group.virtualModels.filter(isAvailableVirtualModel) : undefined;
    const effectiveModel = requestedModel ?? (virtualModels
      ? defaultVirtualModel(virtualModels.map(({ id }) => id), group.defaultModel) : group.defaultModel);
    const virtualModel = virtualModels?.find(model => model.id === effectiveModel);
    if (virtualModels && !virtualModel) {
      sendGroupError(ctx, this.usage, 404, "GATEWAY_MODEL_NOT_SUPPORTED", "选择的虚拟模型不可用。");
      return;
    }
    const strategy = virtualModel?.strategy ?? group.strategy ?? "priority";
    const cursorBase = virtualModel ? groupAffinityKey(group.id, virtualModel.id) : group.id;
    const safeLogical = effectiveModel && !effectiveModel.includes(leaseToken) ? effectiveModel : undefined;
    this.quota.setCatalog(providers);
    const enabledEntries = groupCandidates(group, providers, protocol, effectiveModel, requestedModel, virtualModel);
    if (ctx.lockedModelId !== undefined && !virtualModel && !collectGroupModelIds(group, [...providers.values()]).includes(ctx.lockedModelId)) {
      sendGroupError(ctx, this.usage, 404, "GATEWAY_MODEL_NOT_SUPPORTED", "租约锁定的模型已不在该网关中公开。");
      return;
    }
    const externalKeyId = ctx.attribution.externalKeyId;
    const chain = protocol === "openai-responses"
      ? this.affinity.chain(group.id, previousResponseId, effectiveModel, sessionAffinityKey, explicit, externalKeyId, leaseToken)
      : undefined;
    const link = chain?.findParent();
    const pinnedGatewayId = link?.gatewayId;
    const anchor = sessionAffinityKey === undefined ? undefined : sessionKey(effectiveModel, sessionAffinityKey);
    const key = explicit !== undefined ? sessionKey(effectiveModel, explicit)
      : previousResponseId !== undefined ? link?.affinityKey
      : anchor ?? (externalKeyId === undefined ? undefined : externalSessionKey(externalKeyId, effectiveModel, body));
    const anchoredBinding = this.affinity.hotBinding(group.id, anchor);
    const binding = this.affinity.hotBinding(group.id, key);
    const assignment: GroupAssignment = { key, anchor, binding, chain, release };
    if (binding || pinnedGatewayId) release?.();
    const now = Date.now();
    const policy = ctx.policy();
    const routeHealth = (entry: CandidateEntry) => this.health.evaluateRoute(entry.route.gatewayId, now, entry.upstreamModel);
    const routeQuota = (entry: CandidateEntry, decision: RouteHealthDecision, authorized = true) => {
      const snapshot = entry.savedProvider && this.quota.peekRouteQuota(entry.savedProvider, now);
      return snapshot && assessRouteQuota(snapshot, decision, policy, now, authorized);
    };
    const block = (parent?: string, targetGatewayId?: string, unblockAt?: number) => {
      const { status, code, message, reason } = thresholdRouteError(parent);
      sendGroupError(ctx, this.usage, status, code, message, { reason, logicalModel: safeLogical, targetGatewayId,
        retryAfterSec: unblockAt === undefined ? undefined : Math.ceil((unblockAt - now) / 1_000) });
    };
    if (link?.bridged) {
      sendGroupError(ctx, this.usage, 400, RESPONSE_CONTEXT_UNAVAILABLE,
        "该回应来自跨协议桥接，无法跨供应商续接，请提交完整对话。", { logicalModel: safeLogical });
      return;
    }
    if (previousResponseId && !pinnedGatewayId) {
      const bound = enabledEntries.find(entry => entry.route.gatewayId === (anchoredBinding ?? binding)?.gatewayId &&
        (virtualModel || matchesModel(entry)));
      if (bound && policy.mode === "enforced" && policy.hardThresholdPercent > 0 && routeQuota(bound, routeHealth(bound))?.hardReached) {
        block(previousResponseId, bound.route.gatewayId);
        return;
      }
      sendGroupError(ctx, this.usage, 400, RESPONSE_CONTEXT_UNAVAILABLE, responseContextMessage, { logicalModel: safeLogical });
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
      const pinnedEntry = enabledEntries.find(entry => entry.route.gatewayId === pinnedGatewayId && (virtualModel || matchesModel(entry)));
      if (!pinnedEntry?.provider) {
        sendGroupError(
          ctx, this.usage, 503, "GATEWAY_AFFINITY_ROUTE_UNAVAILABLE",
          `会话上下文绑定的供应商「${pinnedGatewayId}」已从模型组移除、停用或不支持当前模型。`,
          { targetGatewayId: pinnedGatewayId, logicalModel: safeLogical },
        );
        return;
      }
      await this.executePlan(ctx, assignment, [pinnedEntry], 1, true,
        requestedModel, effectiveModel, Boolean(virtualModel), strategy);
      return;
    }

    // A2: filter candidates with the effective logical model (requestedModel ?? group.defaultModel).
    const matchingEntries = virtualModel ? enabledEntries : enabledEntries.filter(matchesModel);
    if (matchingEntries.length === 0) {
      sendGroupError(
        ctx, this.usage, 404, "GATEWAY_MODEL_NOT_SUPPORTED",
        `模型组「${group.id}」中没有支持模型「${redactSecrets(effectiveModel ?? "", [leaseToken])}」的启用路线。`, { logicalModel: safeLogical },
      );
      return;
    }

    const healthyBase: CandidateEntry[] = [];
    const lowerPriority: CandidateEntry[] = [];
    const cooldownBase: Array<{ entry: CandidateEntry; cooldownUntil: number }> = [];
    const exhaustedBase: CandidateEntry[] = [];
    const reserved: NonNullable<ReturnType<typeof routeQuota>>[] = [];
    const preferAboveSoft = !binding && policy.mode === "enforced" && policy.softThresholdPercent > 0;
    for (const entry of matchingEntries) {
      const authorized = !poolLease || this.authHealthy(entry.route.gatewayId, now);
      const decision = routeHealth(entry);
      const assessment = routeQuota(entry, decision, authorized);
      if (poolLease && (!authorized || assessment?.reason === "auth_unavailable")) continue;
      if (assessment?.thresholdBlocked) {
        reserved.push(assessment);
        continue;
      }
      if (decision.state === "cooldown" || assessment?.reason === "cooldown") {
        cooldownBase.push({ entry, cooldownUntil: assessment?.unblockAt ??
          (decision.state === "cooldown" ? decision.cooldownUntil : Infinity) });
      } else if (decision.state === "exhausted" || assessment?.reason === "exhausted") {
        exhaustedBase.push(entry);
      } else if (preferAboveSoft && (assessment?.band === "below-soft" || assessment?.band === "below-hard")) {
        lowerPriority.push(entry);
      } else {
        healthyBase.push(entry);
      }
    }
    cooldownBase.sort((a, b) => a.cooldownUntil - b.cooldownUntil);
    const probeFallbackOrder = [...cooldownBase.map((c) => c.entry), ...exhaustedBase];

    if (healthyBase.length + lowerPriority.length > 0) {
      const ready = strategy === "round-robin"
        ? await this.gateways.readyProviderIds([...healthyBase, ...lowerPriority].flatMap(entry => entry.savedProvider ?? []), poolLease)
        : new Set<string>();
      const rank = (entry: CandidateEntry) => this.quota.smartResetRank(entry.route.gatewayId, now);
      if (!binding && strategy === "round-robin") assignment.reservations = new Map();
      try {
        const runnable = [...this.orderCandidates(healthyBase, strategy, cursorBase, protocol, ready, rank, assignment.reservations),
          ...this.orderCandidates(lowerPriority, strategy, cursorBase, protocol, ready, rank, assignment.reservations)];
        const sticky = runnable.findIndex(entry => entry.route.gatewayId === binding?.gatewayId);
        if (sticky > 0) runnable.unshift(...runnable.splice(sticky, 1));
        const maxAttempts = Math.min(runnable.length, group.failover?.maxAttempts ?? (virtualModel ? runnable.length : 3));
        const primaryBypassedUnhealthy = strategy === "priority" && !binding && !preferAboveSoft &&
          reserved.length === 0 && runnable[0].route !== matchingEntries[0].route;
        const outcome = await this.executePlan(
          ctx, assignment, runnable, maxAttempts, false, requestedModel, effectiveModel, Boolean(virtualModel), strategy, primaryBypassedUnhealthy, false,
          probeFallbackOrder.length > 0,
        );
        if (outcome !== "fallback_probe") return;
        const forcedCandidates = [...probeFallbackOrder, ...runnable];
        const forcedMax = Math.min(forcedCandidates.length, group.failover?.maxAttempts ?? (virtualModel ? forcedCandidates.length : 3));
        await this.executePlan(
          ctx, assignment, forcedCandidates, forcedMax, false, requestedModel, effectiveModel, Boolean(virtualModel), strategy, false, true, false,
        );
      } finally {
        this.releaseReservations(assignment.reservations);
      }
      return;
    }

    if (reserved.length && (reserved.some(route => route.reason === "all_below_hard") || probeFallbackOrder.length === 0)) {
      block(undefined, undefined, earliestRouteRecovery(reserved));
      return;
    }
    const forcedMax = Math.min(probeFallbackOrder.length, group.failover?.maxAttempts ?? (virtualModel ? probeFallbackOrder.length : 3));
    await this.executePlan(
      ctx, assignment, probeFallbackOrder, forcedMax, false, requestedModel, effectiveModel, Boolean(virtualModel), strategy, false, true,
    );
  }

  private async executePlan(
    ctx: GroupRouteContext,
    assignment: GroupAssignment,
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
    const lateBlocks: Array<{ unblockAt?: number }> = [];
    const poolLease = ctx.lockedModelId !== undefined || ctx.sessionAffinityKey !== undefined;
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
        upstreamModel?: string; retryAfterSec?: number; withAttempts?: boolean; reason?: string;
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
        const { route, matchModel, cursorKey } = candidates[i];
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
          const responseRoute = prepareResponseRoute(assignment.chain, provider, protocol, search, upstreamModel, quotaCurrent);
          if (responseRoute && !responseRoute.valid()) {
            failPlan(400, RESPONSE_CONTEXT_UNAVAILABLE, responseContextMessage, { targetGatewayId: targetId });
            return "done";
          }
          const policy = ctx.policy();
          const now = Date.now();
          const decision = this.health.evaluateRoute(targetId, now, upstreamModel);
          const probeRoute = forcedProbe || (pinned && (decision.state === "cooldown" || decision.state === "exhausted"));
          const enforceThresholds = policy.enabled && policy.mode === "enforced";
          const snapshot = (enforceThresholds || poolLease) ? this.quota.peekRouteQuota(gateway, now) : undefined;
          if (!pinned && poolLease && (!this.authHealthy(targetId, now) || snapshot?.errorKind === "auth")) continue;
          const assessment = enforceThresholds && snapshot && assessRouteQuota(snapshot, decision, policy, now);
          if (assessment && (assessment.thresholdBlocked || (pinned && assessment.hardReached))) {
            if (pinned) {
              const { status, code, message, reason } = thresholdRouteError(assessment.hardReached ? assignment.chain?.parent : undefined);
              const retryAfterSec = assessment.unblockAt === undefined ? undefined : Math.ceil((assessment.unblockAt - now) / 1_000);
              failPlan(status, code, message, { reason, targetGatewayId: targetId, retryAfterSec });
              return "done";
            }
            lateBlocks.push(assessment);
            continue;
          }
          if (!probeRoute) {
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
          const canRemember = () => !clientSignal.aborted && isLeaseActive() && quotaCurrent();
          const rememberResponse = (id: string, bridged: boolean) => {
            if (canRemember()) responseRoute?.remember(id, bridged, assignment.key ?? responseKey(effectiveModel, id));
          };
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
            waitForBody: !pinned && !assignment.binding && (virtual || (assignment.key !== undefined && canFailoverMore)),
            forcedProbe: probeRoute,
            sameRouteRetryDelayMs: this.sameRouteRetryDelayMs,
            groupId: group.id,
            attemptCount: upstreamAttempts,
            failoverUsed: upstreamAttempts > 1,
            attribution: ctx.attribution,
            startedAt: ctx.startedAt,
            retryableStatuses: retryable,
            virtual,
            responseRoute,
            rememberResponseId: responseRoute && (id => rememberResponse(id, false)),
            rememberBridgedResponseId: responseRoute && (id => rememberResponse(id, true)),
            onResponseStart: () => {
              if (canRemember()) {
                const committedCursor = cursorKey !== undefined && assignment.reservations?.has(cursorKey) ? cursorKey : undefined;
                if (assignment.key !== undefined) {
                  this.affinity.bind(group.id, assignment.key, assignment.anchor, assignment.binding, {
                    gatewayId: targetId, lastTurnAtMs: Date.now(), protocol,
                    cacheTtlMs: cacheTtl(provider, [effectiveModel, upstreamModel], body),
                  }, committedCursor);
                } else if (committedCursor !== undefined) this.affinity.advanceCursor(committedCursor);
              }
              this.releaseReservations(assignment.reservations);
              assignment.release?.();
            },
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
      if (lateBlocks.length && upstreamAttempts === 0) {
        const { status, code, message, reason } = thresholdRouteError(undefined);
        const unblockAt = earliestRouteRecovery(lateBlocks);
        const retryAfterSec = unblockAt === undefined ? undefined : Math.max(0, Math.ceil((unblockAt - Date.now()) / 1_000));
        failPlan(status, code, message, { reason, retryAfterSec, withAttempts: true });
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
