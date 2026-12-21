import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type { GatewayRemoteModel } from "@hikoo-core/ai-law-contracts";
import type { GatewayGroupStrategy, GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import {
  AnimatedCollapse,
  Button,
  CascadingModelSelect,
  ConfigSectionCard,
  Field,
  Notice,
  QuotaPoolMatrix,
  ResourceIdField,
  Select,
  StatusBadge,
  formatVortexError,
  useUiBridge,
  useUiLocale,
  type CascadingModelOption,
  type SelectOptionItem,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  collectProviderCachedModels,
  collectProviderCatalogModels,
  findCatalogModelByIdOrRequest,
  findDisallowedRetryCodes,
  formatGatewayProtocolsShort,
  getProviderEnabledProtocols,
  getStrategyOptions,
  hasMixedRouteProtocolsForModel,
  isCachedModelSafelyRoutable,
  isProviderCredentialReady,
  isRemoteModelCompatibleWithProtocol,
  resolveRemoteModelExecutableProtocols,
  type GatewayDraft,
  type GatewayListItem,
  type GroupRouteValidationError,
  type ProviderAdapterInfo,
  type RouteRow,
  type VirtualModelDraft,
} from "../gateway-draft.js";
import {
  FAILOVER_COOLDOWN_MAX_MS,
  FAILOVER_COOLDOWN_MIN_MS,
  FAILOVER_MAX_ATTEMPTS_MAX,
  FAILOVER_MAX_ATTEMPTS_MIN,
  GATEWAY_TIMEOUT_MAX_MS,
  GATEWAY_TIMEOUT_MIN_MS,
  resolveVmDefaultOnEdit,
  shiftTrackedIndexOnMove,
  shiftTrackedIndexOnRemove,
  validateOptionalIntRange,
  validateRetryableStatusesInput,
} from "../gate-validation.js";
import { gt } from "../i18n.js";
import {
  buildRouteMatrixRows,
  canQueryProviderQuota,
} from "../quota-adapter.js";
import {
  formatGroupRateLimitedGuidance,
  isOutageCooldownHealth,
  isProviderHardExhausted,
  isProviderRateLimited,
  resolveGroupEarliestRecoveryMs,
  resolveRateLimitRecoveryMs,
} from "../quota-presentation.js";
import { BatchImportModelsDialog } from "./BatchImportModelsDialog.js";
import type { DraftUpdater } from "./GatewayConnectionAuthForm.js";

export interface ModelGroupFormProps {
  creating: boolean;
  dirty?: boolean;
  basicDirty?: boolean;
  routesDirty?: boolean;
  failoverDirty?: boolean;
  selected?: GatewayListItem;
  draft: GatewayDraft;
  allGateways: GatewayListItem[];
  existingGatewayIds?: ReadonlySet<string> | readonly string[];
  adapters: readonly ProviderAdapterInfo[];
  idFieldId?: string;
  showIdEmptyError?: boolean;
  idResetKey?: string | number;
  routeErrors?: readonly GroupRouteValidationError[];
  showRouteErrors?: boolean;
  testing?: boolean;
  quotaRefreshingIds: ReadonlySet<string>;
  onDraftChange: DraftUpdater;
  onRefreshProviderQuota: (providerId: string) => void | Promise<unknown>;
  onRefreshPoolProviders: (providerIds: readonly string[]) => void | Promise<unknown>;
  onHealthResetDone: () => void;
  onHealthError: (message: string) => void;
}

function parseMatrixRowIndex(rowId: string): number {
  const sep = rowId.lastIndexOf(":");
  const parsed = Number.parseInt(sep >= 0 ? rowId.slice(sep + 1) : rowId, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : -1;
}

export function buildRouteModelOptions(
  target: GatewayListItem | undefined,
  remoteModels: readonly GatewayRemoteModel[] | undefined,
  groupProtocol?: GatewayProtocol,
): CascadingModelOption[] {
  if (!target) return [];
  const remote = remoteModels ?? collectProviderCachedModels(target) ?? [];
  const byUpstream = new Map<string, CascadingModelOption>();
  const blockedDeclaredIds = new Set<string>();
  for (const m of collectProviderCatalogModels(target)) {
    const upstreamId = m.requestModel?.trim() || m.id;
    const catalogMatch = findCatalogModelByIdOrRequest(m, remote);
    if (catalogMatch) {
      const compatible = m.protocols.filter((p) => isRemoteModelCompatibleWithProtocol(catalogMatch, p));
      if (compatible.length === 0) {
        blockedDeclaredIds.add(upstreamId);
        blockedDeclaredIds.add(m.id);
        continue;
      }
    }
    if (!byUpstream.has(upstreamId)) {
      byUpstream.set(upstreamId, {
        id: upstreamId,
        ...(m.requestModel && m.requestModel !== m.id ? { description: m.id } : {}),
        ...(m.contextLength ? { contextLength: m.contextLength } : {}),
        ...(m.isDefault ? { isDefault: true } : {}),
      });
    }
  }
  for (const rm of remote) {
    if (byUpstream.has(rm.id) || blockedDeclaredIds.has(rm.id)) continue;
    const execProtos = resolveRemoteModelExecutableProtocols(rm);
    if (execProtos !== null && execProtos.length === 0) continue;
    if (execProtos !== null && !isCachedModelSafelyRoutable(rm, target, groupProtocol)) continue;
    byUpstream.set(rm.id, {
      id: rm.id,
      ...(rm.name && rm.name !== rm.id ? { label: rm.name } : {}),
      ...(rm.contextLength ? { contextLength: rm.contextLength } : {}),
    });
  }
  return Array.from(byUpstream.values());
}

export function isRouteModelBlockedForTarget(
  modelId: string,
  target: GatewayListItem | undefined,
  remoteModels: readonly GatewayRemoteModel[] | undefined,
  groupProtocol?: GatewayProtocol,
): "non-executable" | "unmapped" | null {
  const trimmed = modelId.trim();
  if (!trimmed || !target) return null;
  const remote = remoteModels ?? collectProviderCachedModels(target) ?? [];
  if (remote.length === 0) return null;
  const declared = collectProviderCatalogModels(target);
  const matchingDeclared = declared.filter((m) => m.id === trimmed || (m.requestModel?.trim() || m.id) === trimmed);
  if (matchingDeclared.length > 0) {
    for (const m of matchingDeclared) {
      const match = findCatalogModelByIdOrRequest(m, remote);
      if (!match) return null;
      const compatible = m.protocols.filter((p) => isRemoteModelCompatibleWithProtocol(match, p));
      if (compatible.length > 0) return null;
      const exec = resolveRemoteModelExecutableProtocols(match);
      return exec !== null && exec.length === 0 ? "non-executable" : "unmapped";
    }
  }
  const catalogMatch = remote.find((rm) => rm.id === trimmed);
  if (!catalogMatch) return null;
  const exec = resolveRemoteModelExecutableProtocols(catalogMatch);
  if (exec !== null && exec.length === 0) return "non-executable";
  if (exec !== null && !isCachedModelSafelyRoutable(catalogMatch, target, groupProtocol)) return "unmapped";
  return null;
}

/**
 * Builds public routable model options for a model group's `defaultModel` field.
 * - Virtual model mode: exposed virtual models only (matches `collectGroupModelIds` / `buildGatewayPayload`).
 * - Legacy routes mode: pinned `route.model` or target provider's public catalog `m.id` (NEVER upstream `requestModel`),
 *   matching `collectGroupModels` and `canRunModel`.
 */
export function buildGroupDefaultModelOptions(input: {
  virtualModels: readonly VirtualModelDraft[];
  routes: readonly RouteRow[];
  defaultModel: string;
  byId: ReadonlyMap<string, GatewayListItem>;
}): CascadingModelOption[] {
  const { virtualModels, routes, defaultModel, byId } = input;
  const currentDefault = defaultModel.trim();
  const byModelId = new Map<string, CascadingModelOption>();

  if (virtualModels.length > 0) {
    for (const vm of virtualModels) {
      const vmId = vm.id.trim();
      if (!vm.exposed || !vmId || byModelId.has(vmId)) continue;
      const primaryRoute = vm.routes.find((r) => r.enabled && r.gatewayId);
      const providerName = primaryRoute ? byId.get(primaryRoute.gatewayId)?.name?.trim() : undefined;
      byModelId.set(vmId, {
        id: vmId,
        ...(vm.displayName.trim() && vm.displayName.trim() !== vmId ? { label: vm.displayName.trim() } : {}),
        ...(providerName ? { group: providerName } : {}),
        ...(currentDefault === vmId ? { isDefault: true } : {}),
      });
    }
    return Array.from(byModelId.values());
  }

  for (const route of routes) {
    if (!route.enabled || !route.gatewayId) continue;
    const target = byId.get(route.gatewayId);
    if (!target || target.entryKind === "group" || target.entryKind === "external") continue;
    const providerName = target.name?.trim();
    const pinned = route.model.trim();
    if (pinned) {
      if (byModelId.has(pinned)) continue;
      const match = collectProviderCatalogModels(target).find(
        (m) => m.id === pinned || m.requestModel === pinned,
      );
      byModelId.set(pinned, {
        id: pinned,
        ...(providerName ? { group: providerName } : {}),
        ...(match?.contextLength ? { contextLength: match.contextLength } : {}),
        ...(currentDefault === pinned ? { isDefault: true } : {}),
      });
      continue;
    }
    for (const m of collectProviderCatalogModels(target)) {
      const id = m.id.trim();
      if (!id || byModelId.has(id)) continue;
      byModelId.set(id, {
        id,
        ...(providerName ? { group: providerName } : {}),
        ...(m.contextLength ? { contextLength: m.contextLength } : {}),
        ...(currentDefault === id ? { isDefault: true } : {}),
      });
    }
  }
  return Array.from(byModelId.values());
}

function summarizeVmRoutes(vm: VirtualModelDraft, byId: ReadonlyMap<string, GatewayListItem>): string {
  const active = vm.routes.filter((r) => r.enabled && r.gatewayId);
  if (active.length === 0) return gt("gate.group.route.noneSummary");
  const names = active.map((r) => byId.get(r.gatewayId)?.name ?? r.gatewayId);
  return gt("gate.group.route.summary", { count: active.length, names: names.join(" → ") });
}

export function ModelGroupForm({
  creating,
  dirty = false,
  basicDirty,
  routesDirty,
  failoverDirty,
  selected,
  draft,
  allGateways,
  existingGatewayIds: existingGatewayIdsProp,
  adapters,
  idFieldId,
  showIdEmptyError = false,
  idResetKey,
  routeErrors = [],
  showRouteErrors = false,
  testing = false,
  quotaRefreshingIds,
  onDraftChange,
  onRefreshProviderQuota,
  onRefreshPoolProviders,
  onHealthResetDone,
  onHealthError,
}: ModelGroupFormProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const idPrefix = useId();
  const [resetting, setResetting] = useState(false);
  const [expandedVms, setExpandedVms] = useState<Record<number, boolean>>(() => ({ 0: true }));
  const [expandedRowIds, setExpandedRowIds] = useState<Record<string, boolean>>({});
  const [cachedByProvider, setCachedByProvider] = useState<Record<string, GatewayRemoteModel[]>>({});
  const [batchImportOpen, setBatchImportOpen] = useState(false);
  const fetchedKeysRef = useRef(new Set<string>());
  const inFlightKeysRef = useRef(new Map<string, number>());
  const fetchSeqRef = useRef(0);

  useEffect(() => {
    setExpandedRowIds({});
  }, [selected?.id, creating]);

  const routeErrorByField = useMemo(() => {
    const map = new Map<string, GroupRouteValidationError>();
    if (!showRouteErrors) return map;
    for (const err of routeErrors) map.set(err.fieldId, err);
    return map;
  }, [routeErrors, showRouteErrors]);

  useEffect(() => {
    if (!showRouteErrors || routeErrors.length === 0) return;
    const vmIndices = new Set<number>();
    const rowKeys = new Set<string>();
    for (const err of routeErrors) {
      if (err.virtualModelIndex !== undefined) {
        vmIndices.add(err.virtualModelIndex);
        if (err.routeIndex !== undefined) {
          rowKeys.add(`vm:${err.virtualModelIndex}:${err.routeIndex}`);
        }
      } else if (err.routeIndex !== undefined) {
        rowKeys.add(`legacy:${err.routeIndex}`);
      }
    }
    if (vmIndices.size > 0) {
      setExpandedVms((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const idx of vmIndices) {
          if (!next[idx]) {
            next[idx] = true;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
    if (rowKeys.size > 0) {
      setExpandedRowIds((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const key of rowKeys) {
          if (!next[key]) {
            next[key] = true;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
  }, [routeErrors, showRouteErrors]);

  const strategyOptions = useMemo(() => getStrategyOptions(), [locale]);
  const vmStrategyOptions = useMemo<SelectOptionItem[]>(
    () => [
      { value: "", label: gt("gate.group.vmStrat.inherit") },
      { value: "priority", label: gt("gate.group.vmStrat.priority") },
      { value: "round-robin", label: gt("gate.group.vmStrat.rr") },
      { value: "smart-reset", label: gt("gate.group.vmStrat.smartReset") },
    ],
    [locale],
  );

  const byId = useMemo(() => new Map(allGateways.map((g) => [g.id, g])), [allGateways]);
  const fallbackExistingGatewayIds = useMemo(
    () => (existingGatewayIdsProp ? undefined : new Set(allGateways.map((g) => g.id))),
    [allGateways, existingGatewayIdsProp],
  );
  const existingGatewayIds = existingGatewayIdsProp ?? fallbackExistingGatewayIds;
  const resolvedIdFieldId = idFieldId ?? `${idPrefix}-id`;
  const allProviders = useMemo(
    () => allGateways.filter((g) => g.entryKind !== "group" && g.entryKind !== "external"),
    [allGateways],
  );

  const referencedRoutes = [
    ...draft.routes,
    ...draft.virtualModels.flatMap((vm) => vm.routes),
  ];
  const routeProviderKey = referencedRoutes
    .map((r) => {
      const t = byId.get(r.gatewayId);
      return t?.cachedModelsMeta ? `${t.id}@${t.cachedModelsMeta.fetchedAt}` : "";
    })
    .filter(Boolean)
    .join("|");

  useEffect(() => {
    if (!bridge || !routeProviderKey) return;
    let cancelled = false;
    const started: Array<{ key: string; token: number }> = [];
    const targets = routeProviderKey.split("|").map((token) => {
      const idx = token.indexOf("@");
      return { id: token.slice(0, idx), key: token };
    });
    for (const { id, key } of targets) {
      if (fetchedKeysRef.current.has(key) || inFlightKeysRef.current.has(key)) continue;
      const reqToken = ++fetchSeqRef.current;
      inFlightKeysRef.current.set(key, reqToken);
      started.push({ key, token: reqToken });
      void bridge
        .invoke<GatewayListItem>("gateways.get", { id, autoRefresh: false })
        .then((full) => {
          if (inFlightKeysRef.current.get(key) === reqToken) {
            inFlightKeysRef.current.delete(key);
          }
          if (cancelled) return;
          fetchedKeysRef.current.add(key);
          const models = collectProviderCachedModels(full);
          if (!models) return;
          setCachedByProvider((prev) => ({ ...prev, [id]: models }));
        })
        .catch(() => {
          if (inFlightKeysRef.current.get(key) === reqToken) {
            inFlightKeysRef.current.delete(key);
          }
        });
    }
    return () => {
      cancelled = true;
      for (const { key, token } of started) {
        if (inFlightKeysRef.current.get(key) === token) {
          inFlightKeysRef.current.delete(key);
        }
      }
    };
  }, [bridge, routeProviderKey]);

  const enabledRoutes = referencedRoutes.filter((r) => r.enabled && r.gatewayId);
  const abnormalRoutes = enabledRoutes.filter((r) => {
    const t = byId.get(r.gatewayId);
    return isProviderHardExhausted(t) || isProviderRateLimited(t) || isOutageCooldownHealth(t?.health);
  });
  const readyEnabledRoutes = enabledRoutes.filter((r) => {
    const t = byId.get(r.gatewayId);
    return Boolean(
      t &&
        t.entryKind !== "group" &&
        t.entryKind !== "external" &&
        isProviderCredentialReady(t) &&
        !isProviderHardExhausted(t) &&
        !isProviderRateLimited(t) &&
        !isOutageCooldownHealth(t.health),
    );
  });
  const exhaustedRoutes = abnormalRoutes.filter((r) => isProviderHardExhausted(byId.get(r.gatewayId)));
  const rateLimitedRoutes = abnormalRoutes.filter((r) => isProviderRateLimited(byId.get(r.gatewayId)));
  const outageRoutes = abnormalRoutes.filter((r) => isOutageCooldownHealth(byId.get(r.gatewayId)?.health));
  const allEnabledRateLimited =
    enabledRoutes.length > 0 &&
    exhaustedRoutes.length === 0 &&
    outageRoutes.length === 0 &&
    rateLimitedRoutes.length === enabledRoutes.length;
  const outageOnlyAbnormal =
    abnormalRoutes.length > 0 &&
    exhaustedRoutes.length === 0 &&
    rateLimitedRoutes.length === 0 &&
    outageRoutes.length === abnormalRoutes.length;
  const allEnabledBlocked = enabledRoutes.length > 0 && readyEnabledRoutes.length === 0;
  const earliestGroupRecoveryMs = resolveGroupEarliestRecoveryMs(
    rateLimitedRoutes.map((r) => {
      const t = byId.get(r.gatewayId);
      return resolveRateLimitRecoveryMs(t?.quota, t?.health);
    }),
  );

  // Guard J5 / R4: gateways.resetHealth operates on saved group members on disk.
  // Disable group reset when draft route members diverge from saved members so we never wipe another provider.
  const hasUnsavedRouteMemberDiff = useMemo(() => {
    if (creating || !selected) return false;
    const savedRoutes = [
      ...(selected.routes ?? []),
      ...(selected.virtualModels ?? []).flatMap((vm) => vm.routes ?? []),
    ];
    const savedSig = [
      ...new Set(savedRoutes.filter((r) => r.enabled !== false && r.gatewayId).map((r) => r.gatewayId)),
    ]
      .sort()
      .join(",");
    const draftSig = [...new Set(enabledRoutes.map((r) => r.gatewayId))].sort().join(",");
    return savedSig !== draftSig;
  }, [creating, enabledRoutes, selected]);

  const disallowedCodes = findDisallowedRetryCodes(draft.failoverRetryableStatuses);

  const handleResetGroupHealth = async () => {
    if (!bridge || !selected || resetting || hasUnsavedRouteMemberDiff) return;
    setResetting(true);
    try {
      await bridge.invoke("gateways.resetHealth", { id: selected.id });
      onHealthResetDone();
    } catch (error) {
      onHealthError(gt("gate.group.resetFail", { err: formatVortexError(error) }));
    } finally {
      setResetting(false);
    }
  };

  const existingVmIds = useMemo(
    () => new Set(draft.virtualModels.map((vm) => vm.id.trim()).filter(Boolean)),
    [draft.virtualModels],
  );

  const isVirtualMode = draft.virtualModels.length > 0;
  const groupDefaultOptions = useMemo(
    () =>
      buildGroupDefaultModelOptions({
        virtualModels: draft.virtualModels,
        routes: draft.routes,
        defaultModel: draft.defaultModel,
        byId,
      }),
    [draft.virtualModels, draft.routes, draft.defaultModel, byId],
  );

  const reconcileGroupDefault = (
    prevDefault: string,
    nextVirtualModels: readonly VirtualModelDraft[],
  ): string => {
    const cur = prevDefault.trim();
    if (!cur || nextVirtualModels.length === 0) return prevDefault;
    const exposedIds = nextVirtualModels.filter((vm) => vm.exposed && vm.id.trim()).map((vm) => vm.id.trim());
    if (exposedIds.includes(cur)) return prevDefault;
    return exposedIds[0] ?? "";
  };

  const handleBatchImportModels = (imported: VirtualModelDraft[]) => {
    if (imported.length === 0) return;
    const baseIdx = draft.virtualModels.length;
    setExpandedVms((prev) => ({ ...prev, [baseIdx]: true }));
    onDraftChange(
      (prev) => {
        const nextVirtualModels = [...prev.virtualModels, ...imported];
        return {
          ...prev,
          virtualModels: nextVirtualModels,
          defaultModel: reconcileGroupDefault(prev.defaultModel, nextVirtualModels),
          routes: [],
        };
      },
      { invalidateTest: true },
    );
  };

  const providerOptionsFor = (currentId: string): SelectOptionItem[] => {
    const opts: SelectOptionItem[] = [];
    if (currentId && !allProviders.some((p) => p.id === currentId)) {
      const target = byId.get(currentId);
      opts.push({
        value: currentId,
        label:
          target?.entryKind === "external"
            ? gt("gate.group.route.externalUnsupportedOpt", { name: target.name })
            : gt("gate.group.route.removed", { name: target ? target.name : currentId }),
      });
    }
    for (const p of allProviders) {
      const enabledProtos = getProviderEnabledProtocols(p);
      const protoTag = enabledProtos.length > 0 ? formatGatewayProtocolsShort(enabledProtos) : "";
      const subTag = p.authMode === "subscription" ? gt("gate.group.route.subTag") : "";
      const meta = [p.id, subTag, protoTag].filter(Boolean).join(" · ");
      opts.push({ value: p.id, label: `${p.name} (${meta})` });
    }
    return opts.length ? opts : [{ value: "", label: gt("gate.group.route.noProvidersOpt") }];
  };

  const addVirtualModel = () => {
    const nextIndex = draft.virtualModels.length;
    const defaultProvider = allProviders[0];
    const nextVm: VirtualModelDraft = {
      id: nextIndex === 0 && draft.defaultModel.trim() ? draft.defaultModel.trim() : "",
      displayName: "",
      exposed: true,
      strategy: "",
      routes: defaultProvider ? [{ gatewayId: defaultProvider.id, model: "", enabled: true }] : [],
    };
    setExpandedVms((prev) => ({ ...prev, [nextIndex]: true }));
    onDraftChange(
      (prev) => ({
        ...prev,
        virtualModels: [...prev.virtualModels, nextVm],
      }),
      { invalidateTest: true },
    );
  };

  const trackedDefaultVmIdxRef = useRef<number | null>(null);
  useEffect(() => {
    trackedDefaultVmIdxRef.current = null;
  }, [selected?.id, creating]);

  const updateVm = (vmIdx: number, patch: Partial<VirtualModelDraft>) => {
    onDraftChange(
      (prev) => {
        const nextVirtualModels = prev.virtualModels.map((vm, i) => (i === vmIdx ? { ...vm, ...patch } : vm));
        const follow = resolveVmDefaultOnEdit({
          virtualModels: prev.virtualModels,
          defaultModel: prev.defaultModel,
          vmIdx,
          nextId: patch.id,
          trackedDefaultIdx: trackedDefaultVmIdxRef.current,
        });
        trackedDefaultVmIdxRef.current = follow.nextTrackedDefaultIdx;
        if (patch.exposed === false) {
          const reconciled = reconcileGroupDefault(follow.nextDefaultModel, nextVirtualModels);
          const matchedIdx = reconciled.trim()
            ? nextVirtualModels.findIndex((vm) => vm.id.trim() === reconciled.trim())
            : -1;
          trackedDefaultVmIdxRef.current = matchedIdx >= 0 ? matchedIdx : null;
          return {
            ...prev,
            virtualModels: nextVirtualModels,
            defaultModel: reconciled,
          };
        }
        return {
          ...prev,
          virtualModels: nextVirtualModels,
          ...(follow.shouldFollowDefault ? { defaultModel: follow.nextDefaultModel } : {}),
        };
      },
      { invalidateTest: true },
    );
  };

  const moveVm = (vmIdx: number, delta: -1 | 1) => {
    const nextIdx = vmIdx + delta;
    if (nextIdx < 0 || nextIdx >= draft.virtualModels.length) return;
    setExpandedRowIds({});
    trackedDefaultVmIdxRef.current = shiftTrackedIndexOnMove(trackedDefaultVmIdxRef.current, vmIdx, nextIdx);
    onDraftChange(
      (prev) => {
        const copy = [...prev.virtualModels];
        const [item] = copy.splice(vmIdx, 1);
        copy.splice(nextIdx, 0, item);
        return { ...prev, virtualModels: copy };
      },
      { invalidateTest: true },
    );
  };

  const removeVm = (vmIdx: number) => {
    setExpandedRowIds({});
    trackedDefaultVmIdxRef.current = shiftTrackedIndexOnRemove(trackedDefaultVmIdxRef.current, vmIdx);
    onDraftChange(
      (prev) => {
        const nextVirtualModels = prev.virtualModels.filter((_, i) => i !== vmIdx);
        return {
          ...prev,
          virtualModels: nextVirtualModels,
          defaultModel: reconcileGroupDefault(prev.defaultModel, nextVirtualModels),
        };
      },
      { invalidateTest: true },
    );
  };

  const remapExpandedForPrefix = (
    prefix: string,
    prevLength: number,
    mapOldIndex: (oldIdx: number) => number | null,
  ) => {
    setExpandedRowIds((prev) => {
      const next: Record<string, boolean> = {};
      const token = `${prefix}:`;
      for (const [key, val] of Object.entries(prev)) {
        if (!key.startsWith(token)) next[key] = val;
      }
      for (let i = 0; i < prevLength; i++) {
        const oldKey = `${token}${i}`;
        if (oldKey in prev) {
          const nextIdx = mapOldIndex(i);
          if (nextIdx !== null) next[`${token}${nextIdx}`] = prev[oldKey];
        }
      }
      return next;
    });
  };

  const reorderRouteList = (
    prefix: string,
    routes: readonly RouteRow[],
    orderedIndices: readonly number[],
  ): RouteRow[] | null => {
    if (orderedIndices.length !== routes.length) return null;
    const seen = new Set<number>();
    const next: RouteRow[] = [];
    const oldToNew = new Map<number, number>();
    for (let newIdx = 0; newIdx < orderedIndices.length; newIdx++) {
      const oldIdx = orderedIndices[newIdx];
      if (oldIdx < 0 || oldIdx >= routes.length || seen.has(oldIdx)) return null;
      seen.add(oldIdx);
      next.push(routes[oldIdx]);
      oldToNew.set(oldIdx, newIdx);
    }
    remapExpandedForPrefix(prefix, routes.length, (oldIdx) => oldToNew.get(oldIdx) ?? null);
    return next;
  };

  const addVmRoute = (vmIdx: number) => {
    const vm = draft.virtualModels[vmIdx];
    const used = new Set(vm.routes.map((r) => r.gatewayId));
    const suggested = allProviders.find((p) => !used.has(p.id)) ?? allProviders[0];
    const nextIdx = vm.routes.length;
    setExpandedRowIds((prev) => ({ ...prev, [`vm:${vmIdx}:${nextIdx}`]: true }));
    updateVm(vmIdx, { routes: [...vm.routes, { gatewayId: suggested?.id ?? "", model: "", enabled: true }] });
  };

  const updateVmRoute = (vmIdx: number, rIdx: number, patch: Partial<RouteRow>) => {
    const vm = draft.virtualModels[vmIdx];
    updateVm(vmIdx, { routes: vm.routes.map((r, i) => (i === rIdx ? { ...r, ...patch } : r)) });
  };

  const setPrimaryVmRoute = (vmIdx: number, rIdx: number) => {
    const vm = draft.virtualModels[vmIdx];
    if (rIdx < 0 || rIdx >= vm.routes.length) return;
    const copy = [...vm.routes];
    const [item] = copy.splice(rIdx, 1);
    copy.unshift({ ...item, enabled: true });
    remapExpandedForPrefix(`vm:${vmIdx}`, vm.routes.length, (oldIdx) =>
      oldIdx === rIdx ? 0 : oldIdx < rIdx ? oldIdx + 1 : oldIdx,
    );
    updateVm(vmIdx, { routes: copy });
  };

  const reorderVmRoutes = (vmIdx: number, orderedIds: readonly string[]) => {
    const vm = draft.virtualModels[vmIdx];
    const next = reorderRouteList(`vm:${vmIdx}`, vm.routes, orderedIds.map(parseMatrixRowIndex));
    if (next) updateVm(vmIdx, { routes: next });
  };

  const removeVmRoute = (vmIdx: number, rIdx: number) => {
    const vm = draft.virtualModels[vmIdx];
    remapExpandedForPrefix(`vm:${vmIdx}`, vm.routes.length, (oldIdx) =>
      oldIdx === rIdx ? null : oldIdx > rIdx ? oldIdx - 1 : oldIdx,
    );
    updateVm(vmIdx, { routes: vm.routes.filter((_, i) => i !== rIdx) });
  };

  const convertLegacyToVirtual = () => {
    const id = draft.defaultModel.trim() || `${draft.id.trim() || "default"}-model`;
    setExpandedVms({ 0: true });
    setExpandedRowIds({});
    onDraftChange(
      (prev) => ({
        ...prev,
        virtualModels: [
          {
            id,
            displayName: "",
            exposed: true,
            strategy: "",
            routes: prev.routes.length > 0 ? prev.routes : [],
          },
        ],
        routes: [],
      }),
      { invalidateTest: true },
    );
  };

  const updateLegacyRoute = (idx: number, patch: Partial<RouteRow>) => {
    onDraftChange(
      (prev) => ({ ...prev, routes: prev.routes.map((row, i) => (i === idx ? { ...row, ...patch } : row)) }),
      { invalidateTest: true },
    );
  };

  const setPrimaryLegacyRoute = (idx: number) => {
    if (idx < 0 || idx >= draft.routes.length) return;
    remapExpandedForPrefix("legacy", draft.routes.length, (oldIdx) =>
      oldIdx === idx ? 0 : oldIdx < idx ? oldIdx + 1 : oldIdx,
    );
    onDraftChange(
      (prev) => {
        const copy = [...prev.routes];
        const [item] = copy.splice(idx, 1);
        copy.unshift({ ...item, enabled: true });
        return { ...prev, routes: copy };
      },
      { invalidateTest: true },
    );
  };

  const reorderLegacyRoutes = (orderedIds: readonly string[]) => {
    const next = reorderRouteList("legacy", draft.routes, orderedIds.map(parseMatrixRowIndex));
    if (!next) return;
    onDraftChange((prev) => ({ ...prev, routes: next }), { invalidateTest: true });
  };

  const removeLegacyRoute = (idx: number) => {
    remapExpandedForPrefix("legacy", draft.routes.length, (oldIdx) =>
      oldIdx === idx ? null : oldIdx > idx ? oldIdx - 1 : oldIdx,
    );
    onDraftChange((prev) => ({ ...prev, routes: prev.routes.filter((_, i) => i !== idx) }), { invalidateTest: true });
  };

  const addLegacyRoute = () => {
    const usedIds = new Set(draft.routes.map((r) => r.gatewayId));
    const suggested = allProviders.find((p) => !usedIds.has(p.id)) ?? allProviders[0];
    const nextIdx = draft.routes.length;
    setExpandedRowIds((prev) => ({ ...prev, [`legacy:${nextIdx}`]: true }));
    onDraftChange(
      (prev) => ({ ...prev, routes: [...prev.routes, { gatewayId: suggested?.id ?? "", model: "", enabled: true }] }),
      { invalidateTest: true },
    );
  };

  const isBasicDirty = basicDirty ?? dirty;
  const isRoutesDirty = routesDirty ?? dirty;
  const isFailoverDirty = failoverDirty ?? dirty;

  const renderRouteMatrix = (
    prefix: string,
    routes: readonly RouteRow[],
    effectiveStrategy: GatewayGroupStrategy,
    handlers: {
      isVirtualModel: boolean;
      modelId?: string;
      refreshAllLabel?: string;
      onUpdate: (idx: number, patch: Partial<RouteRow>) => void;
      onSetPrimary: (idx: number) => void;
      onReorder: (orderedIds: readonly string[]) => void;
      onRemove: (idx: number) => void;
      footer?: ReactNode;
    },
  ) => {
    const rows = buildRouteMatrixRows({
      rowIdPrefix: prefix,
      routes,
      strategy: effectiveStrategy,
      byId,
      adapters,
      isVirtualModel: handlers.isVirtualModel,
      modelId: handlers.modelId,
      isDraftDirty: isRoutesDirty,
      testing,
      refreshingIds: quotaRefreshingIds,
      expandedRowIds,
      locale,
    });
    const queryableProviderIds = [
      ...new Set(
        routes
          .filter((r) => {
            if (!r.enabled || !r.gatewayId) return false;
            const target = byId.get(r.gatewayId);
            return Boolean(target && canQueryProviderQuota(target, adapters));
          })
          .map((r) => r.gatewayId),
      ),
    ];
    const canRefreshAll = queryableProviderIds.length > 0;
    const refreshingAll = queryableProviderIds.some((id) => quotaRefreshingIds.has(id));
    const strategyText =
      effectiveStrategy === "round-robin"
        ? gt("gate.group.vmStrat.rr")
        : effectiveStrategy === "smart-reset"
          ? gt("gate.group.vmStrat.smartReset")
          : gt("gate.group.vmStrat.priority");

    return (
      <QuotaPoolMatrix
        kind="routes"
        title={gt("gate.group.route.matrixTitle")}
        strategyLabel={strategyText}
        rows={rows}
        emptyText={gt("gate.group.route.emptyMatrix")}
        canRefreshAll={canRefreshAll}
        refreshingAll={refreshingAll}
        refreshAllLabel={handlers.refreshAllLabel ?? gt("gate.quota.refreshAllPool")}
        onRefreshAll={
          canRefreshAll ? () => onRefreshPoolProviders(queryableProviderIds) : undefined
        }
        onRefreshRow={(rowId) => {
          const idx = parseMatrixRowIndex(rowId);
          const gwId = routes[idx]?.gatewayId;
          if (gwId) return onRefreshProviderQuota(gwId);
        }}
        onReorderRows={(orderedIds) => handlers.onReorder(orderedIds)}
        onSetPrimary={
          effectiveStrategy === "priority"
            ? (rowId) => {
                const idx = parseMatrixRowIndex(rowId);
                if (idx >= 0) handlers.onSetPrimary(idx);
              }
            : undefined
        }
        onToggleEnabled={(rowId, enabled) => {
          const idx = parseMatrixRowIndex(rowId);
          if (idx >= 0) handlers.onUpdate(idx, { enabled });
        }}
        onRemoveRow={(rowId) => {
          const idx = parseMatrixRowIndex(rowId);
          if (idx >= 0) handlers.onRemove(idx);
        }}
        onToggleExpandRow={(rowId) => {
          const idx = parseMatrixRowIndex(rowId);
          const currentOpen = expandedRowIds[rowId] ?? !routes[idx]?.gatewayId;
          setExpandedRowIds((prev) => ({ ...prev, [rowId]: !currentOpen }));
        }}
        renderRowEditor={(row, idx) => {
          if (!row.expanded) return null;
          const route = routes[idx];
          if (!route) return null;
          const target = route.gatewayId ? byId.get(route.gatewayId) : undefined;
          const targetRemote = target ? (cachedByProvider[target.id] ?? collectProviderCachedModels(target)) : undefined;
          const effectiveGroupProto = handlers.isVirtualModel ? undefined : draft.protocol;
          const modelOptions = buildRouteModelOptions(target, targetRemote, effectiveGroupProto);
          const providerFieldId = prefix.startsWith("vm:")
            ? `gate-group-vm-${prefix.slice(3)}-route-${idx}-provider`
            : `gate-group-legacy-route-${idx}-provider`;
          const providerErr = routeErrorByField.get(providerFieldId);
          return (
            <div
              className={`gate-chain-fields${providerErr ? " has-route-error" : ""}`}
              data-route-editor={row.id}
            >
              <div data-route-provider-select="">
                <Select
                  id={providerFieldId}
                  ariaLabel={gt("gate.group.route.providerAria", { n: idx + 1 })}
                  options={providerOptionsFor(route.gatewayId)}
                  value={route.gatewayId}
                  invalid={Boolean(providerErr)}
                  ariaDescribedBy={providerErr ? `${providerFieldId}-err` : undefined}
                  onChange={(value) => handlers.onUpdate(idx, { gatewayId: value })}
                />
                {providerErr && (
                  <p id={`${providerFieldId}-err`} className="gate-route-field-error" role="alert">
                    {providerErr.message}
                  </p>
                )}
              </div>
              <div className="gate-chain-model-input">
                <CascadingModelSelect
                  ariaLabel={gt("gate.group.route.modelAria", { n: idx + 1 })}
                  value={route.model}
                  options={modelOptions}
                  grouping="none"
                  mono
                  clearable
                  placeholder={gt("gate.group.route.modelPh")}
                  onChange={(val) => {
                    const blockedReason = isRouteModelBlockedForTarget(val, target, targetRemote, effectiveGroupProto);
                    if (blockedReason) {
                      onHealthError(
                        gt(
                          blockedReason === "non-executable"
                            ? "gate.group.route.modelNonExecBlocked"
                            : "gate.group.route.modelUnmappedBlocked",
                          { model: val.trim() },
                        ),
                      );
                      return;
                    }
                    handlers.onUpdate(idx, { model: val });
                  }}
                />
              </div>
            </div>
          );
        }}
        footer={handlers.footer}
      />
    );
  };

  const hasLegacyOnly = draft.virtualModels.length === 0 && draft.routes.length > 0;

  return (
    <>
      {!creating && selected && abnormalRoutes.length > 0 && (() => {
        const bannerTitle = outageOnlyAbnormal
          ? gt("gate.group.outageOnlyTitle", { count: outageRoutes.length })
          : allEnabledRateLimited
            ? gt("gate.group.allRateLimitedTitle")
            : allEnabledBlocked
              ? gt("gate.group.allBlockedTitle", { count: abnormalRoutes.length })
              : gt("gate.group.abnormalTitle", { count: abnormalRoutes.length });
        const baseText = outageOnlyAbnormal
          ? gt("gate.group.outageOnlyText")
          : allEnabledRateLimited
            ? formatGroupRateLimitedGuidance(earliestGroupRecoveryMs)
            : allEnabledBlocked
              ? (rateLimitedRoutes.length > 0
                  ? `${formatGroupRateLimitedGuidance(earliestGroupRecoveryMs, {
                      counts: {
                        enabledCount: enabledRoutes.length,
                        rateLimitedCount: rateLimitedRoutes.length,
                        outageCooldownCount: outageRoutes.length,
                        exhaustedCount: exhaustedRoutes.length,
                        unreadyCount: Math.max(0, enabledRoutes.length - abnormalRoutes.length),
                      },
                    })} ${gt("gate.group.allBlockedText")}`
                  : gt("gate.group.allBlockedText"))
              : gt("gate.group.abnormalText");
        const bannerText = hasUnsavedRouteMemberDiff
          ? `${baseText} ${gt("gate.group.resetUnsavedHint")}`
          : baseText;
        return (
          <div className="gate-health-banner" aria-live="polite">
            <Notice
              tone={exhaustedRoutes.length > 0 ? "error" : "warn"}
              title={bannerTitle}
              text={bannerText}
              actions={
                <Button
                  size="small"
                  data-action="reset-health"
                  busy={resetting}
                  disabled={hasUnsavedRouteMemberDiff}
                  title={hasUnsavedRouteMemberDiff ? gt("gate.group.resetUnsavedHint") : undefined}
                  onClick={() => void handleResetGroupHealth()}
                >
                  {resetting ? gt("gate.health.resetting") : gt("gate.group.resetAllBtn")}
                </Button>
              }
            />
          </div>
        );
      })()}

      <ConfigSectionCard
        title={gt("gate.group.card1.title")}
        subtitle={gt("gate.group.card1.sub")}
        tone={creating ? "highlight" : "default"}
        dirty={isBasicDirty}
      >
        <div className="sp-form">
          <div className="sp-form-row">
            <Field label={gt("gate.conn.name.label")} htmlFor={`${idPrefix}-name`}>
              <input
                id={`${idPrefix}-name`}
                className="sp-input"
                name="name"
                value={draft.name}
                placeholder={gt("gate.group.name.ph")}
                onChange={(event) => onDraftChange((prev) => ({ ...prev, name: event.target.value }))}
              />
            </Field>
            <ResourceIdField
              id={resolvedIdFieldId}
              name="id"
              label={gt("gate.group.id.label")}
              value={draft.id}
              onChange={(nextId) => onDraftChange((prev) => ({ ...prev, id: nextId }))}
              sourceName={creating ? draft.name : undefined}
              fallbackPrefix="group"
              existingIds={creating ? existingGatewayIds : undefined}
              required={creating}
              readOnly={!creating}
              showEmptyError={showIdEmptyError}
              hint={creating ? gt("gate.conn.id.hint") : undefined}
              placeholder={gt("gate.group.id.ph")}
              resetKey={idResetKey ?? (creating ? "create-group" : (selected?.id ?? ""))}
              reserveMessageSlot={creating ? 2 : false}
            />
          </div>

          <div className="sp-form-row">
            <Field label={gt("gate.group.strat.label")} htmlFor={`${idPrefix}-strategy`}>
              <Select
                id={`${idPrefix}-strategy`}
                ariaLabel={gt("gate.group.strat.label")}
                options={strategyOptions}
                value={draft.strategy}
                onChange={(value) => onDraftChange((prev) => ({ ...prev, strategy: value as GatewayGroupStrategy }))}
              />
            </Field>
            <Field
              label={gt("gate.group.timeout.label")}
              htmlFor="gate-group-timeout"
              hint={gt("gate.group.timeout.hint")}
              error={
                validateOptionalIntRange(draft.timeoutMs, GATEWAY_TIMEOUT_MIN_MS, GATEWAY_TIMEOUT_MAX_MS) === "invalid"
                  ? gt("gate.val.timeoutRange")
                  : undefined
              }
              reserveMessageSlot
            >
              <input
                id="gate-group-timeout"
                className="sp-input sp-input--mono"
                type="number"
                min={5000}
                max={600000}
                step={1000}
                name="timeoutMs"
                value={draft.timeoutMs}
                aria-invalid={
                  validateOptionalIntRange(draft.timeoutMs, GATEWAY_TIMEOUT_MIN_MS, GATEWAY_TIMEOUT_MAX_MS) === "invalid"
                    ? "true"
                    : undefined
                }
                placeholder={gt("gate.group.timeout.ph")}
                onChange={(event) => onDraftChange((prev) => ({ ...prev, timeoutMs: event.target.value }))}
              />
            </Field>
          </div>

          <div className="sp-form-row">
            <Field
              label={gt("gate.group.defModel.label")}
              htmlFor="gate-group-default-model"
              hint={gt("gate.group.defModel.hint")}
              error={routeErrorByField.get("gate-group-default-model")?.message}
              reserveMessageSlot
            >
              <CascadingModelSelect
                id="gate-group-default-model"
                name="defaultModel"
                value={draft.defaultModel}
                options={groupDefaultOptions}
                grouping="provider"
                allowCustom={!isVirtualMode}
                mono
                clearable
                placeholder={gt("gate.group.defModel.ph")}
                ariaLabel={gt("gate.group.defModel.label")}
                onChange={(value) => {
                  const matchedIdx = value.trim()
                    ? draft.virtualModels.findIndex((vm) => vm.id.trim() === value.trim())
                    : -1;
                  trackedDefaultVmIdxRef.current = matchedIdx >= 0 ? matchedIdx : null;
                  onDraftChange((prev) => ({ ...prev, defaultModel: value }), { invalidateTest: true });
                }}
              />
            </Field>
            <Field label={gt("gate.conn.desc.label")} htmlFor={`${idPrefix}-desc`}>
              <input
                id={`${idPrefix}-desc`}
                className="sp-input"
                name="description"
                value={draft.description}
                placeholder={gt("gate.group.desc.ph")}
                onChange={(event) => onDraftChange((prev) => ({ ...prev, description: event.target.value }))}
              />
            </Field>
          </div>

          <p className="sp-field-hint" style={{ margin: 0 }}>{gt("gate.group.anyProtoDesc")}</p>
        </div>
      </ConfigSectionCard>

      <ConfigSectionCard
        title={gt("gate.group.card2.title")}
        subtitle={gt("gate.group.card2.sub")}
        count={draft.virtualModels.length || draft.routes.length}
        dirty={isRoutesDirty}
      >
        <div className="sp-form" id="gate-group-routes-card" tabIndex={-1}>
          {routeErrorByField.get("gate-group-routes-card") && (
            <Notice tone="error" text={routeErrorByField.get("gate-group-routes-card")!.message} />
          )}
          {allProviders.length === 0 && (
            <Notice tone="warn" text={gt("gate.group.noProvidersWarn")} />
          )}

          {hasLegacyOnly ? (
            <>
              <Notice
                tone="info"
                title={gt("gate.group.legacyTitle")}
                text={gt("gate.group.legacyText")}
                actions={
                  <Button size="small" variant="primary" onClick={convertLegacyToVirtual}>
                    {gt("gate.group.upgradeVmBtn")}
                  </Button>
                }
              />
              {hasMixedRouteProtocolsForModel(draft.routes, byId, draft.defaultModel) && (
                <Notice
                  tone="info"
                  title={gt("gate.group.mixedProtoTitle")}
                  text={
                    draft.strategy === "round-robin" || draft.strategy === "smart-reset"
                      ? `${gt("gate.group.mixedProtoText")} ${gt("gate.group.mixedProtoLayeredText")}`
                      : gt("gate.group.mixedProtoText")
                  }
                />
              )}
              {renderRouteMatrix("legacy", draft.routes, draft.strategy, {
                isVirtualModel: false,
                modelId: draft.defaultModel.trim() || undefined,
                onUpdate: updateLegacyRoute,
                onSetPrimary: setPrimaryLegacyRoute,
                onReorder: reorderLegacyRoutes,
                onRemove: removeLegacyRoute,
                footer: (
                  <div className="gate-matrix-footer-actions">
                    <Button size="small" data-action="add-route" onClick={addLegacyRoute}>
                      <svg className="icon" aria-hidden="true"><use href="#i-plus" /></svg>
                      <span>{gt("gate.group.addLegacyRoute")}</span>
                    </Button>
                    {allProviders.length > 0 && (
                      <Button size="small" variant="quiet" data-action="batch-import-models" onClick={() => setBatchImportOpen(true)}>
                        {gt("gate.group.batchImportBtn")}
                      </Button>
                    )}
                  </div>
                ),
              })}
            </>
          ) : (
            <>
              <div className="gate-vm-list">
                {draft.virtualModels.length === 0 ? (
                  <p className="sp-field-hint">{gt("gate.group.emptyVmHint")}</p>
                ) : (
                  draft.virtualModels.map((vm, vmIdx) => {
                    const isOpen = expandedVms[vmIdx] ?? vmIdx === 0;
                    const vmMixedProtos = hasMixedRouteProtocolsForModel(vm.routes, byId, vm.id);
                    const effectiveStrat = vm.strategy || draft.strategy;
                    const stratLabel =
                      vm.strategy === "round-robin"
                        ? gt("gate.group.vmStratShort.rr")
                        : vm.strategy === "smart-reset"
                          ? gt("gate.group.vmStratShort.smartReset")
                          : vm.strategy === "priority"
                            ? gt("gate.group.vmStratShort.priority")
                            : gt("gate.group.vmStratShort.inherit");

                    return (
                      <div className={`gate-vm-card${vm.exposed ? "" : " is-hidden-model"}`} key={vmIdx}>
                        <div className="gate-vm-head">
                          <label className="sp-check gate-vm-expose" title={gt("gate.group.exposeTitle")}>
                            <input
                              type="checkbox"
                              checked={vm.exposed}
                              onChange={(e) => updateVm(vmIdx, { exposed: e.target.checked })}
                            />
                            <span>{gt("gate.group.exposeLabel")}</span>
                          </label>
                          <button
                            type="button"
                            className="gate-vm-toggle"
                            aria-expanded={isOpen}
                            onClick={() => setExpandedVms((prev) => ({ ...prev, [vmIdx]: !isOpen }))}
                          >
                            <strong className="sp-mono">
                              {vm.id.trim() || gt("gate.group.unnamedVm", { n: vmIdx + 1 })}
                            </strong>
                            <span className="gate-vm-strat">{stratLabel}</span>
                            {vmMixedProtos && (
                              <StatusBadge tone="idle" plain>
                                {gt("gate.diag.bridgedTag")}
                              </StatusBadge>
                            )}
                            <span className="gate-vm-summary">{summarizeVmRoutes(vm, byId)}</span>
                          </button>
                          <div className="gate-route-btns">
                            <Button size="small" variant="quiet" onClick={() => setExpandedVms((prev) => ({ ...prev, [vmIdx]: !isOpen }))}>
                              {isOpen ? gt("gate.common.collapse") : gt("gate.common.expand")}
                            </Button>
                            <Button size="small" disabled={vmIdx === 0} title={gt("gate.common.moveUp")} onClick={() => moveVm(vmIdx, -1)}>↑</Button>
                            <Button size="small" disabled={vmIdx === draft.virtualModels.length - 1} title={gt("gate.common.moveDown")} onClick={() => moveVm(vmIdx, 1)}>↓</Button>
                            <Button size="small" title={gt("gate.group.deleteVm")} aria-label={gt("gate.group.deleteVm")} onClick={() => removeVm(vmIdx)}>
                              <svg className="icon" aria-hidden="true"><use href="#i-trash" /></svg>
                            </Button>
                          </div>
                        </div>

                        <AnimatedCollapse open={isOpen}>
                          <div className="gate-vm-body" id={`gate-group-vm-routes-${vmIdx}`} tabIndex={-1}>
                            {routeErrorByField.get(`gate-group-vm-routes-${vmIdx}`) && (
                              <Notice tone="error" text={routeErrorByField.get(`gate-group-vm-routes-${vmIdx}`)!.message} />
                            )}
                            <div className="gate-vm-meta-grid">
                              <Field
                                label={gt("gate.group.vmIdLabel")}
                                htmlFor={`gate-group-vm-id-${vmIdx}`}
                                required
                                error={routeErrorByField.get(`gate-group-vm-id-${vmIdx}`)?.message}
                                messageId={`gate-group-vm-id-${vmIdx}-err`}
                              >
                                <input
                                  id={`gate-group-vm-id-${vmIdx}`}
                                  className="sp-input sp-input--mono"
                                  value={vm.id}
                                  aria-invalid={routeErrorByField.has(`gate-group-vm-id-${vmIdx}`) ? "true" : undefined}
                                  aria-describedby={routeErrorByField.has(`gate-group-vm-id-${vmIdx}`) ? `gate-group-vm-id-${vmIdx}-err` : undefined}
                                  placeholder={gt("gate.group.defModel.ph")}
                                  onChange={(e) => updateVm(vmIdx, { id: e.target.value })}
                                />
                              </Field>
                              <Field label={gt("gate.group.vmNameLabel")} htmlFor={`${idPrefix}-vm-name-${vmIdx}`}>
                                <input
                                  id={`${idPrefix}-vm-name-${vmIdx}`}
                                  className="sp-input"
                                  value={vm.displayName}
                                  placeholder={gt("gate.group.vmNamePh")}
                                  onChange={(e) => updateVm(vmIdx, { displayName: e.target.value })}
                                />
                              </Field>
                              <Field label={gt("gate.group.vmStratLabel")} htmlFor={`${idPrefix}-vm-strat-${vmIdx}`}>
                                <Select
                                  id={`${idPrefix}-vm-strat-${vmIdx}`}
                                  ariaLabel={gt("gate.group.vmStratLabel")}
                                  options={vmStrategyOptions}
                                  value={vm.strategy}
                                  onChange={(val) => updateVm(vmIdx, { strategy: val as "" | GatewayGroupStrategy })}
                                />
                              </Field>
                            </div>

                            {vmMixedProtos && (
                              <Notice
                                tone="info"
                                title={gt("gate.group.mixedProtoTitle")}
                                text={
                                  effectiveStrat === "round-robin" || effectiveStrat === "smart-reset"
                                    ? `${gt("gate.group.mixedProtoText")} ${gt("gate.group.mixedProtoLayeredText")}`
                                    : gt("gate.group.mixedProtoText")
                                }
                              />
                            )}

                            {renderRouteMatrix(`vm:${vmIdx}`, vm.routes, effectiveStrat, {
                              isVirtualModel: true,
                              modelId: vm.id.trim() || undefined,
                              refreshAllLabel:
                                draft.virtualModels.length > 1
                                  ? gt("gate.quota.refreshModelPool")
                                  : gt("gate.quota.refreshAllPool"),
                              onUpdate: (rIdx, patch) => updateVmRoute(vmIdx, rIdx, patch),
                              onSetPrimary: (rIdx) => setPrimaryVmRoute(vmIdx, rIdx),
                              onReorder: (orderedIds) => reorderVmRoutes(vmIdx, orderedIds),
                              onRemove: (rIdx) => removeVmRoute(vmIdx, rIdx),
                              footer: (
                                <div className="gate-matrix-footer-actions">
                                  <Button size="small" data-action={`add-vm-route-${vmIdx}`} onClick={() => addVmRoute(vmIdx)}>
                                    <svg className="icon" aria-hidden="true"><use href="#i-plus" /></svg>
                                    <span>{gt("gate.group.addVmRoute")}</span>
                                  </Button>
                                </div>
                              ),
                            })}
                          </div>
                        </AnimatedCollapse>
                      </div>
                    );
                  })
                )}
              </div>

              <div className="gate-kv-actions">
                <Button size="small" variant="primary" data-action="add-virtual-model" onClick={addVirtualModel}>
                  <svg className="icon" aria-hidden="true"><use href="#i-plus" /></svg>
                  <span>{gt("gate.group.addVm")}</span>
                </Button>
                <Button
                  size="small"
                  data-action="batch-import-models"
                  disabled={allProviders.length === 0}
                  onClick={() => setBatchImportOpen(true)}
                >
                  {gt("gate.group.batchImportBtn")}
                </Button>
                {draft.virtualModels.length === 0 && allProviders.length > 0 && (
                  <Button size="small" variant="quiet" data-action="add-route" onClick={addLegacyRoute}>
                    <svg className="icon" aria-hidden="true"><use href="#i-plus" /></svg>
                    <span>{gt("gate.group.addLegacyRoute")}</span>
                  </Button>
                )}
              </div>
              <span className="sp-field-hint">{gt("gate.group.chainFootHint")}</span>
            </>
          )}
        </div>
      </ConfigSectionCard>

      <ConfigSectionCard
        title={gt("gate.group.card3.title")}
        subtitle={gt("gate.group.card3.sub")}
        dirty={isFailoverDirty}
      >
        <div className="sp-form">
          <div className="sp-form-row">
            <Field
              label={gt("gate.group.cooldownLabel")}
              htmlFor="gate-group-cooldown"
              hint={gt("gate.group.cooldownHint")}
              error={
                validateOptionalIntRange(
                  draft.failoverCooldownMs,
                  FAILOVER_COOLDOWN_MIN_MS,
                  FAILOVER_COOLDOWN_MAX_MS,
                ) === "invalid"
                  ? gt("gate.val.cooldownRange")
                  : undefined
              }
              reserveMessageSlot
            >
              <input
                id="gate-group-cooldown"
                className="sp-input sp-input--mono"
                type="number"
                min={5000}
                max={600000}
                step={1000}
                value={draft.failoverCooldownMs}
                aria-invalid={
                  validateOptionalIntRange(
                    draft.failoverCooldownMs,
                    FAILOVER_COOLDOWN_MIN_MS,
                    FAILOVER_COOLDOWN_MAX_MS,
                  ) === "invalid"
                    ? "true"
                    : undefined
                }
                placeholder={gt("gate.group.cooldownPh")}
                onChange={(event) => onDraftChange((prev) => ({ ...prev, failoverCooldownMs: event.target.value }))}
              />
            </Field>
            <Field
              label={gt("gate.group.maxAttLabel")}
              htmlFor="gate-group-maxattempts"
              hint={gt("gate.group.maxAttHint")}
              error={
                validateOptionalIntRange(
                  draft.failoverMaxAttempts,
                  FAILOVER_MAX_ATTEMPTS_MIN,
                  FAILOVER_MAX_ATTEMPTS_MAX,
                ) === "invalid"
                  ? gt("gate.val.maxAttemptsRange")
                  : undefined
              }
              reserveMessageSlot
            >
              <input
                id="gate-group-maxattempts"
                className="sp-input sp-input--mono"
                type="number"
                min={1}
                max={10}
                step={1}
                value={draft.failoverMaxAttempts}
                aria-invalid={
                  validateOptionalIntRange(
                    draft.failoverMaxAttempts,
                    FAILOVER_MAX_ATTEMPTS_MIN,
                    FAILOVER_MAX_ATTEMPTS_MAX,
                  ) === "invalid"
                    ? "true"
                    : undefined
                }
                placeholder={gt("gate.group.maxAttPh")}
                onChange={(event) => onDraftChange((prev) => ({ ...prev, failoverMaxAttempts: event.target.value }))}
              />
            </Field>
          </div>

          {(() => {
            const retryCheck = validateRetryableStatusesInput(
              draft.failoverRetryableStatuses,
              new Set(disallowedCodes),
            );
            const retryError =
              retryCheck.invalidTokens.length > 0
                ? gt("gate.val.retryStatusesInvalid", { items: retryCheck.invalidTokens.slice(0, 5).join(", ") })
                : disallowedCodes.length > 0
                  ? gt("gate.group.disallowedWarn", { codes: Array.from(new Set(disallowedCodes)).join(", ") })
                  : undefined;
            return (
              <Field
                label={gt("gate.group.retryLabel")}
                htmlFor="gate-group-retrycodes"
                hint={gt("gate.group.retryHint")}
                error={retryError}
                messageId="gate-group-retrycodes-msg"
                reserveMessageSlot
              >
                <input
                  id="gate-group-retrycodes"
                  className="sp-input sp-input--mono"
                  value={draft.failoverRetryableStatuses}
                  aria-invalid={retryError ? "true" : undefined}
                  aria-describedby="gate-group-retrycodes-msg"
                  placeholder="402, 408, 429, 500, 502, 503, 504, 529"
                  onChange={(event) => onDraftChange((prev) => ({ ...prev, failoverRetryableStatuses: event.target.value }))}
                />
              </Field>
            );
          })()}
        </div>
      </ConfigSectionCard>

      <BatchImportModelsDialog
        open={batchImportOpen}
        providers={allProviders}
        existingModelIds={existingVmIds}
        cachedByProvider={cachedByProvider}
        passthroughRouteCount={draft.virtualModels.length === 0 ? draft.routes.length : 0}
        onCacheLoaded={(providerId, models) =>
          setCachedByProvider((prev) => ({ ...prev, [providerId]: models }))
        }
        onClose={() => setBatchImportOpen(false)}
        onImport={handleBatchImportModels}
      />
    </>
  );
}
