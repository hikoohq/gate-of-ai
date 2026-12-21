import { useCallback, useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { GatewayProviderHealth, UiBridge } from "@hikoo-core/ai-law-contracts";
import type { GatewayQuotaQueryResult } from "../../src/contract.js";
import { expireElapsedCooldowns, type GatewayListItem, type GatewaysListResponse } from "./gateway-draft.js";
import {
  clearExpiredPeriodicQuota,
  clearExpiredRateLimitQuota,
  isExpiredPeriodicExhaustion,
  resolvePeriodicExhaustionResetMs,
  resolveRateLimitRecoveryMs,
} from "./quota-presentation.js";

export interface UseGatewayCooldownTimerParams {
  bridge: UiBridge | null;
  gateways: readonly GatewayListItem[];
  mountedRef: MutableRefObject<boolean>;
  creatingRef: MutableRefObject<boolean>;
  deletedExternallyRef: MutableRefObject<boolean>;
  setListState: Dispatch<SetStateAction<GatewaysListResponse>>;
  setSelected: Dispatch<SetStateAction<GatewayListItem | undefined>>;
  applySnapshots: (
    snapshots: GatewayQuotaQueryResult["snapshots"],
    options?: { healthById?: ReadonlyMap<string, GatewayProviderHealth> },
  ) => void;
}

export function useGatewayCooldownTimer({
  bridge,
  gateways,
  mountedRef,
  creatingRef,
  deletedExternallyRef,
  setListState,
  setSelected,
  applySnapshots,
}: UseGatewayCooldownTimerParams) {
  useEffect(() => {
    let nextUntil = Infinity;
    const nowStart = Date.now();
    for (const gw of gateways) {
      if (gw.health?.status === "cooldown" && gw.health.cooldownUntil !== undefined && gw.health.cooldownUntil < nextUntil) {
        nextUntil = gw.health.cooldownUntil;
      }
      const rateLimitMs = resolveRateLimitRecoveryMs(gw.quota, gw.health, nowStart);
      if (rateLimitMs !== undefined && nowStart + rateLimitMs < nextUntil) {
        nextUntil = nowStart + rateLimitMs;
      }
      const periodicMs = resolvePeriodicExhaustionResetMs(gw.quota, gw.health, nowStart);
      if (periodicMs !== undefined && nowStart + periodicMs < nextUntil) {
        nextUntil = nowStart + periodicMs;
      }
    }
    if (!Number.isFinite(nextUntil)) return;
    const timer = setTimeout(() => {
      const now = Date.now();
      const { expiredIds } = expireElapsedCooldowns([...gateways], now);
      setListState((prev) => {
        const res = expireElapsedCooldowns(prev.gateways, now);
        return res.changed ? { ...prev, gateways: res.gateways } : prev;
      });
      setSelected((prev) => {
        if (!prev || deletedExternallyRef.current) return prev;
        const res = expireElapsedCooldowns([prev], now);
        return res.changed ? res.gateways[0] : prev;
      });
      if (bridge && expiredIds.length > 0) {
        void Promise.all(
          expiredIds.map((id) =>
            bridge.invoke<GatewayListItem>("gateways.get", { id, autoRefresh: false }).catch(() => null),
          ),
        ).then((items) => {
          if (!mountedRef.current) return;
          const snapshots: GatewayQuotaQueryResult["snapshots"] = [];
          const healthById = new Map<string, GatewayProviderHealth>();
          for (const item of items) {
            if (!item) continue;
            if (item.health) healthById.set(item.id, item.health);
            if (item.quota) snapshots.push(item.quota);
          }
          if (snapshots.length > 0) {
            applySnapshots(snapshots, { healthById });
          } else if (healthById.size > 0) {
            setListState((prev) => ({
              ...prev,
              gateways: prev.gateways.map((gw) => {
                const nextHealth = healthById.get(gw.id);
                return nextHealth ? { ...gw, health: nextHealth } : gw;
              }),
            }));
            setSelected((prev) => {
              if (creatingRef.current || deletedExternallyRef.current || !prev) return prev;
              const nextHealth = healthById.get(prev.id);
              return nextHealth ? { ...prev, health: nextHealth } : prev;
            });
          }
        });
      }
    }, Math.max(50, nextUntil - Date.now() + 50));
    return () => clearTimeout(timer);
  }, [applySnapshots, bridge, creatingRef, deletedExternallyRef, gateways, mountedRef, setListState, setSelected]);

  const handleCooldownExpired = useCallback(
    (id: string) => {
      const now = Date.now();
      const healthy: GatewayProviderHealth = { status: "healthy", consecutiveFailures: 0 };
      const reconcile = (gw: GatewayListItem): GatewayListItem => {
        const periodicElapsed = isExpiredPeriodicExhaustion(gw.quota, gw.health, now);
        const nextHealth =
          gw.health?.status === "cooldown" ||
          (periodicElapsed && gw.health?.status === "exhausted" && gw.health.lastHttpStatus !== 402)
            ? healthy
            : gw.health;
        const afterRate = clearExpiredRateLimitQuota(gw.quota, now);
        const nextQuota = periodicElapsed ? clearExpiredPeriodicQuota(afterRate, now) : afterRate;
        if (nextHealth === gw.health && nextQuota === gw.quota) return gw;
        return {
          ...gw,
          ...(nextHealth ? { health: nextHealth } : {}),
          ...(nextQuota !== gw.quota ? { quota: nextQuota } : {}),
        };
      };
      setListState((prev) => ({
        ...prev,
        gateways: prev.gateways.map((gw) => (gw.id === id ? reconcile(gw) : gw)),
      }));
      setSelected((prev) => (!creatingRef.current && !deletedExternallyRef.current && prev?.id === id ? reconcile(prev) : prev));
      if (bridge) {
        void bridge
          .invoke<GatewayListItem>("gateways.get", { id, autoRefresh: false })
          .then((item) => {
            if (!mountedRef.current || !item) return;
            const healthById = item.health ? new Map([[item.id, item.health]]) : undefined;
            if (item.quota) {
              applySnapshots([item.quota], { healthById });
            } else if (item.health) {
              setListState((prev) => ({
                ...prev,
                gateways: prev.gateways.map((gw) => (gw.id === id ? { ...gw, health: item.health } : gw)),
              }));
              setSelected((prev) =>
                !creatingRef.current && !deletedExternallyRef.current && prev?.id === id
                  ? { ...prev, health: item.health }
                  : prev,
              );
            }
          })
          .catch(() => undefined);
      }
    },
    [applySnapshots, bridge, creatingRef, deletedExternallyRef, mountedRef, setListState, setSelected],
  );

  return { handleCooldownExpired };
}
