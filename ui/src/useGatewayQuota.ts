import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import {
  CORE_QUOTA_CHANGED_EVENT,
  type GatewayProviderHealth,
  type QuotaChangedEvent,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import {
  hasSubscriptionMetadataChanged,
  isFreshValidQuotaSnapshot,
  isSnapshotAutoRefreshSkippable,
  resolveAutoRefreshResetsAt,
  useAutoQuotaRefresh,
  useUiBridge,
  useUiEvent,
  type AutoQuotaRefreshTarget,
  type NoticeTone,
  type QuotaRefreshResult,
} from "@hikoo-core/ai-weaver-ui/react";
import type { GatewayQuotaQueryResult, GatewayQuotaSnapshot, ProviderAdapterInfo } from "../../src/contract.js";
import { errorText, isProviderCredentialReady, type GatewayListItem, type GatewaysListResponse } from "./gateway-summary.js";
import { gt } from "./i18n.js";
import { canQueryProviderQuota, localizeBackendQuotaMessage } from "./quota-adapter.js";
import { formatQuotaShortLabel, resolveQuotaDisplayState } from "./quota-presentation.js";

const MAX_QUOTA_QUERY_BATCH = 200;
const MAX_AUTO_GATEWAY_CONCURRENCY = 4;

export interface UseGatewayQuotaOptions {
  active?: boolean;
  selected: GatewayListItem | undefined;
  gateways: readonly GatewayListItem[];
  adapters?: readonly ProviderAdapterInfo[];
  creatingRef: MutableRefObject<boolean>;
  dirtyRef: MutableRefObject<boolean>;
  setListState: Dispatch<SetStateAction<GatewaysListResponse>>;
  setSelected: Dispatch<SetStateAction<GatewayListItem | undefined>>;
  setStatus: (text: string, isError?: boolean) => void;
  setActionNotice: (notice: { tone: NoticeTone; text: string } | null) => void;
}

export function resolveGatewayAutoCheckedAt(quota?: GatewayQuotaSnapshot): string | null {
  const raw = quota?.checkedAt?.trim();
  return raw ? raw : null;
}

export function selectAutoRefreshGatewayProviders(
  gateways: readonly GatewayListItem[],
  adapters?: readonly ProviderAdapterInfo[],
): GatewayListItem[] {
  const hasAdapters = Boolean(adapters && adapters.length > 0);
  return gateways.filter((gw) => {
    if (gw.entryKind === "external" || gw.entryKind === "group") return false;
    if (gw.authMode === "subscription") return false;
    if (!isProviderCredentialReady(gw)) return false;
    if (isSnapshotAutoRefreshSkippable(gw.quota)) return false;
    if (hasAdapters && !canQueryProviderQuota(gw, adapters!)) return false;
    return true;
  });
}

export type GatewayQuotaRefreshOutcome = "fresh" | "stale" | "unchanged" | "error" | "unsupported" | "missing";

export function classifyGatewayRefreshSnapshot(
  snap?: GatewayQuotaSnapshot,
  prevCheckedAt?: string | null,
): GatewayQuotaRefreshOutcome {
  if (!snap) return "missing";
  if (snap.state === "unsupported") return "unsupported";
  if (snap.stale || snap.errorKind === "transient") return "stale";
  if (snap.errorKind || snap.state === "unknown") return "error";
  if (!isFreshValidQuotaSnapshot(snap, prevCheckedAt)) return "unchanged";
  return "fresh";
}

function gatewayQuotaDegradationRank(snap: GatewayQuotaSnapshot): number {
  if (snap.errorKind && !snap.stale && snap.errorKind !== "transient") return 3;
  if (snap.state === "exhausted") return 2;
  if (snap.stale || snap.errorKind === "transient") return 1;
  return 0;
}

function isGatewayQuotaClearPayload(snapshot: GatewayQuotaSnapshot): boolean {
  return (
    snapshot.checkedAt === "" &&
    (snapshot.state === "unknown" || snapshot.state === "unsupported") &&
    snapshot.remaining === undefined &&
    snapshot.limit === undefined &&
    (!snapshot.windows || snapshot.windows.length === 0) &&
    snapshot.errorKind === undefined &&
    !snapshot.subscriptionExpiresAt &&
    !snapshot.subscriptionOverride
  );
}

function unifiedToGatewaySnapshot(
  gatewayId: string,
  snapshot: UnifiedQuotaSnapshot,
): GatewayQuotaSnapshot {
  const { scope: _scope, scopeId: _scopeId, ...rest } = snapshot;
  return {
    ...rest,
    gatewayId,
  } as GatewayQuotaSnapshot;
}

/**
 * #170: Unified per-key quota snapshot arbitration shared by
 * `quota.changed` events and manual/auto `gateways.quota.get` RPCs within the same catalog generation.
 * Strictly rejects checkedAt regressions; on equal checkedAt allows one-way degradation or
 * subscription metadata updates without degrading quota state.
 */
function shouldAdoptGatewayQuotaSnapshot(
  current: GatewayQuotaSnapshot | undefined,
  incoming: GatewayQuotaSnapshot,
): boolean {
  if (!current) return true;
  const prevMs = Date.parse(current.checkedAt ?? "");
  const nextMs = Date.parse(incoming.checkedAt ?? "");
  if (Number.isFinite(prevMs)) {
    if (!Number.isFinite(nextMs) || nextMs < prevMs) return false;
    if (nextMs === prevMs) {
      const prevRank = gatewayQuotaDegradationRank(current);
      const nextRank = gatewayQuotaDegradationRank(incoming);
      return (
        nextRank > prevRank ||
        (nextRank === 3 && prevRank === 3 && incoming.errorKind !== current.errorKind) ||
        (nextRank >= prevRank && hasSubscriptionMetadataChanged(current, incoming))
      );
    }
    return true;
  }
  return true;
}

function pickNewerQuotaSnapshot(
  current: GatewayQuotaSnapshot | undefined,
  incoming: GatewayQuotaSnapshot,
): GatewayQuotaSnapshot {
  return shouldAdoptGatewayQuotaSnapshot(current, incoming) ? incoming : current!;
}

function reconcileHealthWithSnapshot(
  currentHealth: GatewayProviderHealth | undefined,
  snap: GatewayQuotaSnapshot,
): GatewayProviderHealth | undefined {
  // Match backend src/quota.ts:963-969 — fresh non-stale ok/low adapter query clears prior exhausted health.
  if (
    snap.source === "adapter-query" &&
    !snap.stale &&
    !snap.errorKind &&
    (snap.state === "ok" || snap.state === "low") &&
    currentHealth?.status === "exhausted"
  ) {
    return { status: "healthy", consecutiveFailures: 0 };
  }
  return currentHealth;
}

export function useGatewayQuota({
  active = true,
  selected,
  gateways,
  adapters,
  creatingRef,
  dirtyRef,
  setListState,
  setSelected,
  setStatus,
  setActionNotice,
}: UseGatewayQuotaOptions) {
  const bridge = useUiBridge();
  const [refreshingIds, setRefreshingIds] = useState<ReadonlySet<string>>(() => new Set());
  const sessionGenRef = useRef(0);
  const flightTokensRef = useRef<Map<string, number>>(new Map());
  const nextTokenRef = useRef(0);
  const mutationSeqRef = useRef(0);
  const observedVersionRef = useRef<Map<string, number>>(new Map());
  const latestQuotaByIdRef = useRef<Map<string, GatewayQuotaSnapshot>>(new Map());
  const activeManualFlightsRef = useRef<
    Set<{ ids: ReadonlySet<string>; observed: Map<string, GatewayQuotaSnapshot> }>
  >(new Set());
  const mountedRef = useRef(true);
  const gatewaysRef = useRef(gateways);
  gatewaysRef.current = gateways;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const syncRefreshingSet = useCallback(() => {
    setRefreshingIds(new Set(flightTokensRef.current.keys()));
  }, []);

  // External catalog mutation barrier (called by useGatewayController on gateways.list / config save)
  const markObservedIds = useCallback((ids: Iterable<string>) => {
    const seq = ++mutationSeqRef.current;
    for (const id of ids) {
      observedVersionRef.current.set(id, seq);
      latestQuotaByIdRef.current.delete(id);
    }
  }, []);

  const beginRefreshIds = useCallback(
    (ids: readonly string[]): { tokens: Map<string, number>; startVersions: Map<string, number> } => {
      const tokens = new Map<string, number>();
      const startVersions = new Map<string, number>();
      for (const id of ids) {
        const token = ++nextTokenRef.current;
        flightTokensRef.current.set(id, token);
        tokens.set(id, token);
        startVersions.set(id, observedVersionRef.current.get(id) ?? 0);
      }
      syncRefreshingSet();
      return { tokens, startVersions };
    },
    [syncRefreshingSet],
  );

  const endRefreshIds = useCallback(
    (tokens: ReadonlyMap<string, number>) => {
      let changed = false;
      for (const [id, token] of tokens) {
        if (flightTokensRef.current.get(id) === token) {
          flightTokensRef.current.delete(id);
          changed = true;
        }
      }
      if (changed && mountedRef.current) syncRefreshingSet();
    },
    [syncRefreshingSet],
  );

  const applySnapshots = useCallback(
    (
      snapshots: readonly GatewayQuotaSnapshot[],
      options?: {
        startVersions?: ReadonlyMap<string, number>;
        healthById?: ReadonlyMap<string, GatewayProviderHealth>;
      },
    ): GatewayQuotaSnapshot[] => {
      if (snapshots.length === 0) return [];
      const acceptedById = new Map<string, GatewayQuotaSnapshot>();
      for (const item of snapshots) {
        if (options?.startVersions) {
          const startedAt = options.startVersions.get(item.gatewayId);
          const latest = observedVersionRef.current.get(item.gatewayId) ?? 0;
          if (startedAt !== undefined && latest > startedAt) {
            continue;
          }
        }
        const current =
          latestQuotaByIdRef.current.get(item.gatewayId) ??
          gatewaysRef.current.find((gw) => gw.id === item.gatewayId)?.quota;
        if (!shouldAdoptGatewayQuotaSnapshot(current, item)) {
          continue;
        }
        latestQuotaByIdRef.current.set(item.gatewayId, item);
        acceptedById.set(item.gatewayId, item);
      }
      if (acceptedById.size === 0) return [];

      const accepted = [...acceptedById.values()];
      const healthOverrides = options?.healthById;

      setListState((prev) => ({
        ...prev,
        gateways: prev.gateways.map((gw) => {
          const next = acceptedById.get(gw.id);
          if (!next) return gw;
          const nextHealth = healthOverrides?.get(gw.id) ?? reconcileHealthWithSnapshot(gw.health, next);
          return nextHealth && nextHealth !== gw.health ? { ...gw, quota: next, health: nextHealth } : { ...gw, quota: next };
        }),
      }));
      setSelected((prev) => {
        if (creatingRef.current || !prev) return prev;
        const next = acceptedById.get(prev.id);
        if (!next) return prev;
        const nextHealth = healthOverrides?.get(prev.id) ?? reconcileHealthWithSnapshot(prev.health, next);
        return nextHealth && nextHealth !== prev.health ? { ...prev, quota: next, health: nextHealth } : { ...prev, quota: next };
      });
      return accepted;
    },
    [creatingRef, setListState, setSelected],
  );

  const clearGatewayQuota = useCallback(
    (gatewayId: string) => {
      latestQuotaByIdRef.current.delete(gatewayId);
      setListState((prev) => ({
        ...prev,
        gateways: prev.gateways.map((gw) => (gw.id === gatewayId ? { ...gw, quota: undefined } : gw)),
      }));
      setSelected((prev) => {
        if (creatingRef.current || !prev || prev.id !== gatewayId) return prev;
        return { ...prev, quota: undefined };
      });
    },
    [creatingRef, setListState, setSelected],
  );

  const applySubscriptionSnapshot = useCallback(
    (gatewayId: string, snapshot: UnifiedQuotaSnapshot | null) => {
      if (!gatewayId) return;
      if (!snapshot) {
        clearGatewayQuota(gatewayId);
        return;
      }
      const next = unifiedToGatewaySnapshot(gatewayId, snapshot);
      latestQuotaByIdRef.current.set(gatewayId, next);
      setListState((prev) => ({
        ...prev,
        gateways: prev.gateways.map((gw) => (gw.id === gatewayId ? { ...gw, quota: next } : gw)),
      }));
      setSelected((prev) => {
        if (creatingRef.current || !prev || prev.id !== gatewayId) return prev;
        return { ...prev, quota: next };
      });
    },
    [clearGatewayQuota, creatingRef, setListState, setSelected],
  );

  useUiEvent<{ gatewayId?: unknown; snapshot?: GatewayQuotaSnapshot | null }>(
    "hikoo.gate-of-ai.quota.changed",
    (payload) => {
      if (!payload || typeof payload !== "object") return;
      const { gatewayId, snapshot } = payload;
      if (typeof gatewayId !== "string") return;
      if (snapshot === null) {
        clearGatewayQuota(gatewayId);
        return;
      }
      if (!snapshot || typeof snapshot !== "object") return;
      const normalized = { ...snapshot, gatewayId };
      if (isGatewayQuotaClearPayload(normalized)) {
        clearGatewayQuota(gatewayId);
        return;
      }
      const adopted = applySnapshots([normalized]);
      if (adopted.length === 0) return;
      const effective = adopted[0]!;
      for (const flight of activeManualFlightsRef.current) {
        if (flight.ids.has(gatewayId)) {
          flight.observed.set(gatewayId, pickNewerQuotaSnapshot(flight.observed.get(gatewayId), effective));
        }
      }
    },
  );

  useUiEvent<Partial<QuotaChangedEvent>>(CORE_QUOTA_CHANGED_EVENT, (payload) => {
    if (!payload || payload.scope !== "gateway" || !payload.scopeId) return;
    if (payload.snapshot === null) {
      clearGatewayQuota(payload.scopeId);
      return;
    }
    if (!payload.snapshot) return;
    applySnapshots([unifiedToGatewaySnapshot(payload.scopeId, payload.snapshot)]);
  });

  const resetQuotaUi = useCallback(() => {
    sessionGenRef.current += 1;
    mutationSeqRef.current += 1;
    latestQuotaByIdRef.current.clear();
    if (flightTokensRef.current.size > 0) {
      flightTokensRef.current.clear();
      setRefreshingIds(new Set());
    }
  }, []);

  const autoQuotaTargets = useMemo<AutoQuotaRefreshTarget[]>(() => {
    if (!bridge) return [];
    return selectAutoRefreshGatewayProviders(gateways, adapters).map((gw) => ({
      key: `gateway:${gw.id}`,
      tier: "online",
      checkedAt: resolveGatewayAutoCheckedAt(gw.quota),
      resetsAt: resolveAutoRefreshResetsAt(gw.quota),
      refresh: async () => {
        const sessionGen = sessionGenRef.current;
        const startVersions = new Map<string, number>([
          [gw.id, observedVersionRef.current.get(gw.id) ?? 0],
        ]);
        const res = await bridge.invoke<GatewayQuotaQueryResult>("gateways.quota.get", {
          ids: [gw.id],
          refresh: true,
          auto: true,
        });
        if (!mountedRef.current || sessionGen !== sessionGenRef.current) return null;
        const snap = res?.snapshots?.find((s) => s.gatewayId === gw.id);
        if (res?.snapshots?.length) {
          const changed = res.snapshots.filter((item) => {
            const cur = gatewaysRef.current.find((g) => g.id === item.gatewayId)?.quota;
            return (
              !cur ||
              cur.checkedAt !== item.checkedAt ||
              cur.state !== item.state ||
              hasSubscriptionMetadataChanged(cur, item)
            );
          });
          if (changed.length > 0) {
            applySnapshots(changed, { startVersions });
          }
        }
        return snap?.checkedAt ?? null;
      },
    }));
  }, [adapters, applySnapshots, bridge, gateways]);

  const autoQuota = useAutoQuotaRefresh({
    active,
    targets: autoQuotaTargets,
    maxConcurrency: MAX_AUTO_GATEWAY_CONCURRENCY,
  });

  const handleRefreshProviderQuota = useCallback(
    async (providerId: string): Promise<QuotaRefreshResult> => {
      if (!bridge || !providerId) return "unchanged";
      const target = gatewaysRef.current.find((gw) => gw.id === providerId);
      if (!target || target.entryKind === "group" || target.entryKind === "external") return "unchanged";
      const prevCheckedAt = resolveGatewayAutoCheckedAt(target.quota);
      const sessionGen = sessionGenRef.current;
      const flight = { ids: new Set([providerId]), observed: new Map<string, GatewayQuotaSnapshot>() };
      activeManualFlightsRef.current.add(flight);
      const { tokens, startVersions } = beginRefreshIds([providerId]);
      try {
        const res = await bridge.invoke<GatewayQuotaQueryResult>("gateways.quota.get", {
          ids: [providerId],
          refresh: true,
        });
        if (!mountedRef.current || sessionGen !== sessionGenRef.current) return "unchanged";
        const rpcSnap = res.snapshots.find((s) => s.gatewayId === providerId);
        // Check catalog-level mutation barrier before reading unified arbitrated snapshot
        const startedAt = startVersions.get(providerId) ?? 0;
        const catalogSuperseded = (observedVersionRef.current.get(providerId) ?? 0) > startedAt;
        applySnapshots(res.snapshots, { startVersions });
        const eventSnap = flight.observed.get(providerId);
        if (catalogSuperseded && !eventSnap) return "unchanged";
        const snap =
          rpcSnap && eventSnap
            ? pickNewerQuotaSnapshot(rpcSnap, eventSnap)
            : (eventSnap ?? rpcSnap);

        if (!snap) {
          const msg = gt("gate.quota.hook.missing");
          setStatus(msg, true);
          setActionNotice({ tone: "warn", text: msg });
          throw notifiedError(msg);
        }

        const latestGateway = gatewaysRef.current.find((gw) => gw.id === providerId) ?? target;
        const effectiveHealth = reconcileHealthWithSnapshot(latestGateway.health, snap);
        const locale = i18n.get();
        const localizedMsg = localizeBackendQuotaMessage(snap.message, locale);
        const name = latestGateway.name || latestGateway.id;
        const outcome = classifyGatewayRefreshSnapshot(snap, prevCheckedAt);
        const short = formatQuotaShortLabel(snap, effectiveHealth);
        const displayState = resolveQuotaDisplayState(snap, effectiveHealth);

        if (outcome === "stale") {
          const msg = localizedMsg || gt("gate.quota.singleStale", { name, short });
          setStatus(msg, true);
          setActionNotice({ tone: "warn", text: msg });
          throw notifiedError(msg);
        }
        if (outcome === "unchanged") {
          const msg = gt("gate.quota.singleStale", { name, short });
          setStatus(msg, true);
          setActionNotice({ tone: "warn", text: msg });
          return "unchanged";
        }
        if (outcome === "error") {
          const msg = localizedMsg || gt("gate.quota.hook.unknown");
          setStatus(msg, true);
          setActionNotice({ tone: "warn", text: msg });
          throw notifiedError(msg);
        }
        if (outcome === "unsupported") {
          autoQuota.markRefreshed(`gateway:${providerId}`);
          const msg = gt("gate.quota.hook.unsupported");
          setStatus(msg);
          setActionNotice({ tone: "info", text: msg });
          return "unchanged";
        }
        autoQuota.markRefreshed(`gateway:${providerId}`);
        if (displayState === "exhausted") {
          const msg = localizedMsg || gt("gate.quota.hook.exhausted");
          setStatus(msg, true);
          setActionNotice({ tone: "error", text: msg });
        } else if (displayState === "rate_limited" || displayState === "low") {
          const msg = gt("gate.quota.singleRefreshed", { name, short });
          setStatus(msg);
          setActionNotice({ tone: "warn", text: msg });
        } else {
          const msg = gt("gate.quota.singleRefreshed", { name, short });
          setStatus(msg);
          setActionNotice({ tone: "ok", text: msg });
        }
        return "refreshed";
      } catch (error) {
        if (!mountedRef.current || sessionGen !== sessionGenRef.current) return "unchanged";
        if (!resAlreadyNotified(error)) {
          const msg = gt("gate.quota.hook.fail", { err: errorText(error) });
          setStatus(msg, true);
          setActionNotice({ tone: "error", text: msg });
        }
        throw error;
      } finally {
        activeManualFlightsRef.current.delete(flight);
        endRefreshIds(tokens);
      }
    },
    [applySnapshots, autoQuota, beginRefreshIds, bridge, endRefreshIds, setActionNotice, setStatus],
  );

  const handleRefreshQuota = useCallback(async (): Promise<QuotaRefreshResult> => {
    if (!bridge || creatingRef.current || !selected) return "unchanged";
    if (dirtyRef.current) {
      const msg = gt("gate.quota.hook.dirty");
      setStatus(msg, true);
      setActionNotice({ tone: "warn", text: msg });
      return "unchanged";
    }
    return handleRefreshProviderQuota(selected.id);
  }, [bridge, creatingRef, dirtyRef, handleRefreshProviderQuota, selected, setActionNotice, setStatus]);

  const handleRefreshPoolProviders = useCallback(
    async (providerIds: readonly string[]): Promise<QuotaRefreshResult> => {
      if (!bridge) return "unchanged";
      const validIds = [
        ...new Set(
          providerIds.filter((id) => {
            const gw = gatewaysRef.current.find((item) => item.id === id);
            return Boolean(gw && gw.entryKind !== "group" && gw.entryKind !== "external");
          }),
        ),
      ];
      if (validIds.length === 0) {
        const msg = gt("gate.quota.noQueryableRoutes");
        setStatus(msg);
        setActionNotice({ tone: "info", text: msg });
        return "unchanged";
      }
      const prevCheckedById = new Map<string, string | null>(
        validIds.map((id) => [
          id,
          resolveGatewayAutoCheckedAt(gatewaysRef.current.find((item) => item.id === id)?.quota),
        ]),
      );
      const sessionGen = sessionGenRef.current;
      const flight = { ids: new Set(validIds), observed: new Map<string, GatewayQuotaSnapshot>() };
      activeManualFlightsRef.current.add(flight);
      const { tokens, startVersions } = beginRefreshIds(validIds);
      try {
        const rpcFallbackById = new Map<string, GatewayQuotaSnapshot>();
        for (let offset = 0; offset < validIds.length; offset += MAX_QUOTA_QUERY_BATCH) {
          const batch = validIds.slice(offset, offset + MAX_QUOTA_QUERY_BATCH);
          const res = await bridge.invoke<GatewayQuotaQueryResult>("gateways.quota.get", {
            ids: batch,
            refresh: true,
          });
          if (!mountedRef.current || sessionGen !== sessionGenRef.current) return "unchanged";
          if (res?.snapshots?.length) {
            applySnapshots(res.snapshots, { startVersions });
            for (const item of res.snapshots) {
              const startedAt = startVersions.get(item.gatewayId) ?? 0;
              if ((observedVersionRef.current.get(item.gatewayId) ?? 0) > startedAt) continue;
              rpcFallbackById.set(item.gatewayId, pickNewerQuotaSnapshot(rpcFallbackById.get(item.gatewayId), item));
            }
          }
        }

        let freshCount = 0;
        let staleCount = 0;
        let unchangedCount = 0;
        let failedCount = 0;
        let missingCount = 0;
        let unsupportedCount = 0;

        for (const id of validIds) {
          const eventSnap = flight.observed.get(id);
          const rpcSnap = rpcFallbackById.get(id);
          const effectiveSnap =
            rpcSnap && eventSnap
              ? pickNewerQuotaSnapshot(rpcSnap, eventSnap)
              : (eventSnap ?? rpcSnap);
          const latestGw = gatewaysRef.current.find((item) => item.id === id);
          const effectiveHealth = effectiveSnap ? reconcileHealthWithSnapshot(latestGw?.health, effectiveSnap) : latestGw?.health;
          const isPoolExhausted = Boolean(
            effectiveSnap &&
              (effectiveSnap.state === "exhausted" || resolveQuotaDisplayState(effectiveSnap, effectiveHealth) === "exhausted"),
          );
          const outcome = classifyGatewayRefreshSnapshot(effectiveSnap, prevCheckedById.get(id));
          if (isPoolExhausted) {
            failedCount += 1;
          } else if (outcome === "fresh") {
            freshCount += 1;
            autoQuota.markRefreshed(`gateway:${id}`);
          } else if (outcome === "stale") staleCount += 1;
          else if (outcome === "unchanged") unchangedCount += 1;
          else if (outcome === "error") failedCount += 1;
          else if (outcome === "unsupported") {
            unsupportedCount += 1;
            autoQuota.markRefreshed(`gateway:${id}`);
          } else missingCount += 1;
        }

        const retainedCount = staleCount + unchangedCount;
        const stalePart = retainedCount > 0 ? gt("gate.quota.poolStalePart", { n: retainedCount }) : "";
        const failedPart = failedCount > 0 ? gt("gate.quota.poolFailedPart", { n: failedCount }) : "";
        const missingPart = missingCount > 0 ? gt("gate.quota.poolMissingPart", { n: missingCount }) : "";

        if (freshCount === 0) {
          if (unsupportedCount > 0 && retainedCount === 0 && failedCount === 0 && missingCount === 0) {
            const msg = gt("gate.quota.hook.unsupported");
            setStatus(msg);
            setActionNotice({ tone: "info", text: msg });
            return "unchanged";
          }
          const detail = [stalePart, failedPart, missingPart].join("").replace(/^[，,\s]+/, "") || gt("gate.quota.hook.missing");
          const msg = gt("gate.quota.poolNoneRefreshed", { detail });
          setStatus(msg, true);
          setActionNotice({ tone: "warn", text: msg });
          if (unchangedCount > 0 && staleCount === 0 && failedCount === 0 && missingCount === 0) {
            return "unchanged";
          }
          throw notifiedError(msg);
        }

        if (retainedCount > 0 || failedCount > 0 || missingCount > 0) {
          const msg = gt("gate.quota.poolPartialSummary", {
            ok: freshCount,
            stale: stalePart,
            failed: failedPart,
            missing: missingPart,
          });
          setStatus(msg, true);
          setActionNotice({ tone: "warn", text: msg });
          return "unchanged";
        }
        const msg = gt("gate.quota.poolRefreshed", { count: freshCount, partial: "" });
        setStatus(msg);
        setActionNotice({ tone: "ok", text: msg });
        return "refreshed";
      } catch (error) {
        if (!mountedRef.current || sessionGen !== sessionGenRef.current) return "unchanged";
        if (!resAlreadyNotified(error)) {
          const msg = gt("gate.quota.hook.fail", { err: errorText(error) });
          setStatus(msg, true);
          setActionNotice({ tone: "error", text: msg });
        }
        throw error;
      } finally {
        activeManualFlightsRef.current.delete(flight);
        endRefreshIds(tokens);
      }
    },
    [applySnapshots, autoQuota, beginRefreshIds, bridge, endRefreshIds, setActionNotice, setStatus],
  );

  return {
    quotaRefreshing: Boolean(selected && refreshingIds.has(selected.id)),
    quotaRefreshingIds: refreshingIds,
    applySnapshots,
    applySubscriptionSnapshot,
    markObservedIds,
    handleRefreshQuota,
    handleRefreshProviderQuota,
    handleRefreshPoolProviders,
    resetQuotaUi,
  };
}

const NOTIFIED_TAG = Symbol("quota-notified-error");

function notifiedError(message: string): Error {
  const err = new Error(message);
  (err as unknown as Record<symbol, boolean>)[NOTIFIED_TAG] = true;
  return err;
}

function resAlreadyNotified(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as Record<symbol, boolean>)[NOTIFIED_TAG]);
}
