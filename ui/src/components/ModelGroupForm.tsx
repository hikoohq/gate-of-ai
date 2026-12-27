import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type { GatewayRemoteModel } from "@hikoo-core/ai-law-contracts";
import type { GatewayGroupStrategy } from "@hikoo-core/ai-scroll-spec";
import {
  CascadingModelSelect,
  ConfigSectionCard,
  Field,
  HelpTip,
  ResourceIdField,
  Select,
  useUiBridge,
  useUiLocale,
  type SelectOptionItem,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  collectProviderCachedModels,
  getStrategyOptions,
  type GatewayDraft,
  type GatewayListItem,
  type GroupRouteValidationError,
  type ProviderAdapterInfo,
  type RouteRow,
  type VirtualModelDraft,
} from "../gateway-draft.js";
import {
  remapPrefixedRecord,
  reorderItemsByIndices,
  resolveTrackedDefaultVmIdx,
  resolveVmDefaultOnEdit,
  shiftTrackedIndexOnMove,
  shiftTrackedIndexOnRemove,
} from "../gate-validation.js";
import { gt } from "../i18n.js";
import { BatchImportModelsDialog } from "./BatchImportModelsDialog.js";
import type { DraftUpdater } from "./GatewayConnectionAuthForm.js";
import { ModelGroupAdvancedPolicySection } from "./ModelGroupAdvancedPolicySection.js";
import { ModelGroupHealthBanner } from "./ModelGroupHealthBanner.js";
import { ModelGroupVirtualModelsSection } from "./ModelGroupVirtualModelsSection.js";
import {
  buildGroupDefaultModelOptions,
  parseMatrixRowIndex,
  reconcileGroupDefault,
} from "./model-group-routes-model.js";

export {
  buildGroupDefaultModelOptions,
  buildModelGroupAdvancedSummary,
  buildRouteModelOptions,
  isRouteModelBlockedForTarget,
} from "./model-group-routes-model.js";

export interface ModelGroupFormProps {
  creating: boolean;
  dirty?: boolean;
  basicDirty?: boolean;
  routesDirty?: boolean;
  advancedDirty?: boolean;
  failoverDirty?: boolean;
  tagsDirty?: boolean;
  tagsSlot?: ReactNode;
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
  /** Each increase unfolds the models and routes with errors again. */
  revealErrorsSeq?: number;
  testing?: boolean;
  quotaRefreshingIds: ReadonlySet<string>;
  onDraftChange: DraftUpdater;
  onRefreshProviderQuota: (providerId: string) => void | Promise<unknown>;
  onRefreshPoolProviders: (providerIds: readonly string[]) => void | Promise<unknown>;
  onHealthResetDone: () => void;
  onHealthError: (message: string) => void;
}

export function ModelGroupForm({
  creating,
  dirty = false,
  basicDirty,
  routesDirty,
  advancedDirty,
  failoverDirty,
  tagsDirty = false,
  tagsSlot,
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
  revealErrorsSeq = 0,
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
  const [expandedVms, setExpandedVms] = useState<Record<number, boolean>>(() => ({ 0: true }));
  const [expandedRowIds, setExpandedRowIds] = useState<Record<string, boolean>>({});
  const [cachedByProvider, setCachedByProvider] = useState<Record<string, GatewayRemoteModel[]>>({});
  const [batchImportOpen, setBatchImportOpen] = useState(false);
  const fetchedKeysRef = useRef(new Set<string>());
  const inFlightKeysRef = useRef(new Map<string, number>());
  const fetchSeqRef = useRef(0);
  const trackedDefaultVmIdxRef = useRef<number | null>(null);

  useEffect(() => {
    setExpandedRowIds({});
    trackedDefaultVmIdxRef.current = null;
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
        if (err.routeIndex !== undefined) rowKeys.add(`vm:${err.virtualModelIndex}:${err.routeIndex}`);
      } else if (err.routeIndex !== undefined) {
        rowKeys.add(`legacy:${err.routeIndex}`);
      }
    }
    if (vmIndices.size > 0) {
      setExpandedVms((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const idx of vmIndices) if (!next[idx]) { next[idx] = true; changed = true; }
        return changed ? next : prev;
      });
    }
    if (rowKeys.size > 0) {
      setExpandedRowIds((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const key of rowKeys) if (!next[key]) { next[key] = true; changed = true; }
        return changed ? next : prev;
      });
    }
  }, [revealErrorsSeq, routeErrors, showRouteErrors]);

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
  const fallbackExistingIds = useMemo(
    () => (existingGatewayIdsProp ? undefined : new Set(allGateways.map((g) => g.id))),
    [allGateways, existingGatewayIdsProp],
  );
  const existingGatewayIds = existingGatewayIdsProp ?? fallbackExistingIds;
  const resolvedIdFieldId = idFieldId ?? `${idPrefix}-id`;
  const allProviders = useMemo(
    () => allGateways.filter((g) => g.entryKind !== "group" && g.entryKind !== "external"),
    [allGateways],
  );

  const referencedRoutes = [...draft.routes, ...draft.virtualModels.flatMap((vm) => vm.routes)];
  const routeProviderKey = referencedRoutes
    .map((r) => {
      const target = byId.get(r.gatewayId);
      return target?.cachedModelsMeta ? `${target.id}@${target.cachedModelsMeta.fetchedAt}` : "";
    })
    .filter(Boolean)
    .join("|");

  useEffect(() => {
    if (!bridge || !routeProviderKey) return;
    let cancelled = false;
    const started: Array<{ key: string; token: number }> = [];
    for (const token of routeProviderKey.split("|")) {
      const idx = token.indexOf("@");
      const id = token.slice(0, idx);
      if (fetchedKeysRef.current.has(token) || inFlightKeysRef.current.has(token)) continue;
      const reqToken = ++fetchSeqRef.current;
      inFlightKeysRef.current.set(token, reqToken);
      started.push({ key: token, token: reqToken });
      void bridge
        .invoke<GatewayListItem>("gateways.get", { id, autoRefresh: false })
        .then((full) => {
          if (inFlightKeysRef.current.get(token) === reqToken) inFlightKeysRef.current.delete(token);
          if (cancelled) return;
          fetchedKeysRef.current.add(token);
          const models = collectProviderCachedModels(full);
          if (models) setCachedByProvider((prev) => ({ ...prev, [id]: models }));
        })
        .catch(() => {
          if (inFlightKeysRef.current.get(token) === reqToken) inFlightKeysRef.current.delete(token);
        });
    }
    return () => {
      cancelled = true;
      for (const { key, token } of started) {
        if (inFlightKeysRef.current.get(key) === token) inFlightKeysRef.current.delete(key);
      }
    };
  }, [bridge, routeProviderKey]);

  const existingVmIds = useMemo(
    () => new Set(draft.virtualModels.map((vm) => vm.id.trim()).filter(Boolean)),
    [draft.virtualModels],
  );
  const isVirtualMode = draft.virtualModels.length > 0;
  const groupDefaultOptions = useMemo(
    () => buildGroupDefaultModelOptions({ virtualModels: draft.virtualModels, routes: draft.routes, defaultModel: draft.defaultModel, byId }),
    [draft.virtualModels, draft.routes, draft.defaultModel, byId],
  );

  const remapExpandedForPrefix = (prefix: string, prevLen: number, mapOldIdx: (oldIdx: number) => number | null) => {
    setExpandedRowIds((prev) => remapPrefixedRecord(prev, prefix, prevLen, mapOldIdx));
  };

  const reorderRouteList = (prefix: string, routes: readonly RouteRow[], orderedIds: readonly string[]): RouteRow[] | null => {
    const indices = orderedIds.map(parseMatrixRowIndex);
    const reordered = reorderItemsByIndices(routes, indices);
    if (!reordered) return null;
    remapExpandedForPrefix(prefix, routes.length, (oldIdx) => reordered.oldToNew.get(oldIdx) ?? null);
    return reordered.next;
  };

  const handleBatchImportModels = (imported: VirtualModelDraft[]) => {
    if (imported.length === 0) return;
    setExpandedVms((prev) => ({ ...prev, [draft.virtualModels.length]: true }));
    onDraftChange((prev) => {
      const nextVirtualModels = [...prev.virtualModels, ...imported];
      return { ...prev, virtualModels: nextVirtualModels, defaultModel: reconcileGroupDefault(prev.defaultModel, nextVirtualModels), routes: [] };
    }, { invalidateTest: true });
  };

  const addVirtualModel = () => {
    const nextIdx = draft.virtualModels.length;
    const defaultProvider = allProviders[0];
    setExpandedVms((prev) => ({ ...prev, [nextIdx]: true }));
    onDraftChange((prev) => ({
      ...prev,
      virtualModels: [
        ...prev.virtualModels,
        {
          id: nextIdx === 0 && prev.defaultModel.trim() ? prev.defaultModel.trim() : "",
          displayName: "",
          exposed: true,
          strategy: "",
          routes: defaultProvider ? [{ gatewayId: defaultProvider.id, model: "", enabled: true }] : [],
        },
      ],
    }), { invalidateTest: true });
  };

  const updateVm = (vmIdx: number, patch: Partial<VirtualModelDraft>) => {
    onDraftChange((prev) => {
      const nextVirtualModels = prev.virtualModels.map((vm, i) => (i === vmIdx ? { ...vm, ...patch } : vm));
      const follow = resolveVmDefaultOnEdit({ virtualModels: prev.virtualModels, defaultModel: prev.defaultModel, vmIdx, nextId: patch.id, trackedDefaultIdx: trackedDefaultVmIdxRef.current });
      trackedDefaultVmIdxRef.current = follow.nextTrackedDefaultIdx;
      if (patch.exposed === false) {
        const reconciled = reconcileGroupDefault(follow.nextDefaultModel, nextVirtualModels);
        trackedDefaultVmIdxRef.current = resolveTrackedDefaultVmIdx(nextVirtualModels, reconciled, follow.nextTrackedDefaultIdx);
        return { ...prev, virtualModels: nextVirtualModels, defaultModel: reconciled };
      }
      return { ...prev, virtualModels: nextVirtualModels, ...(follow.shouldFollowDefault ? { defaultModel: follow.nextDefaultModel } : {}) };
    }, { invalidateTest: true });
  };

  const moveVm = (vmIdx: number, delta: -1 | 1) => {
    const nextIdx = vmIdx + delta;
    if (nextIdx < 0 || nextIdx >= draft.virtualModels.length) return;
    setExpandedRowIds({});
    const baseTracked = resolveTrackedDefaultVmIdx(draft.virtualModels, draft.defaultModel, trackedDefaultVmIdxRef.current);
    trackedDefaultVmIdxRef.current = shiftTrackedIndexOnMove(baseTracked, vmIdx, nextIdx);
    onDraftChange((prev) => {
      const copy = [...prev.virtualModels];
      const [item] = copy.splice(vmIdx, 1);
      copy.splice(nextIdx, 0, item);
      return { ...prev, virtualModels: copy };
    }, { invalidateTest: true });
  };

  const removeVm = (vmIdx: number) => {
    setExpandedRowIds({});
    const baseTracked = resolveTrackedDefaultVmIdx(draft.virtualModels, draft.defaultModel, trackedDefaultVmIdxRef.current);
    const shiftedTracked = shiftTrackedIndexOnRemove(baseTracked, vmIdx);
    onDraftChange((prev) => {
      const nextVirtualModels = prev.virtualModels.filter((_, i) => i !== vmIdx);
      const nextDefault = reconcileGroupDefault(prev.defaultModel, nextVirtualModels);
      trackedDefaultVmIdxRef.current = resolveTrackedDefaultVmIdx(nextVirtualModels, nextDefault, shiftedTracked);
      return { ...prev, virtualModels: nextVirtualModels, defaultModel: nextDefault };
    }, { invalidateTest: true });
  };

  const addVmRoute = (vmIdx: number) => {
    const vm = draft.virtualModels[vmIdx];
    const used = new Set(vm.routes.map((r) => r.gatewayId));
    const suggested = allProviders.find((p) => !used.has(p.id)) ?? allProviders[0];
    setExpandedRowIds((prev) => ({ ...prev, [`vm:${vmIdx}:${vm.routes.length}`]: true }));
    updateVm(vmIdx, { routes: [...vm.routes, { gatewayId: suggested?.id ?? "", model: "", enabled: true }] });
  };

  const updateVmRoute = (vmIdx: number, rIdx: number, patch: Partial<RouteRow>) => {
    updateVm(vmIdx, { routes: draft.virtualModels[vmIdx].routes.map((r, i) => (i === rIdx ? { ...r, ...patch } : r)) });
  };

  const setPrimaryVmRoute = (vmIdx: number, rIdx: number) => {
    const vm = draft.virtualModels[vmIdx];
    if (rIdx < 0 || rIdx >= vm.routes.length) return;
    const copy = [...vm.routes];
    const [item] = copy.splice(rIdx, 1);
    copy.unshift({ ...item, enabled: true });
    remapExpandedForPrefix(`vm:${vmIdx}`, vm.routes.length, (oldIdx) => (oldIdx === rIdx ? 0 : oldIdx < rIdx ? oldIdx + 1 : oldIdx));
    updateVm(vmIdx, { routes: copy });
  };

  const reorderVmRoutes = (vmIdx: number, orderedIds: readonly string[]) => {
    const next = reorderRouteList(`vm:${vmIdx}`, draft.virtualModels[vmIdx].routes, orderedIds);
    if (next) updateVm(vmIdx, { routes: next });
  };

  const removeVmRoute = (vmIdx: number, rIdx: number) => {
    const vm = draft.virtualModels[vmIdx];
    remapExpandedForPrefix(`vm:${vmIdx}`, vm.routes.length, (oldIdx) => (oldIdx === rIdx ? null : oldIdx > rIdx ? oldIdx - 1 : oldIdx));
    updateVm(vmIdx, { routes: vm.routes.filter((_, i) => i !== rIdx) });
  };

  const convertLegacyToVirtual = () => {
    const id = draft.defaultModel.trim() || `${draft.id.trim() || "default"}-model`;
    setExpandedVms({ 0: true });
    setExpandedRowIds({});
    onDraftChange((prev) => ({
      ...prev,
      virtualModels: [{ id, displayName: "", exposed: true, strategy: "", routes: prev.routes.length > 0 ? prev.routes : [] }],
      routes: [],
    }), { invalidateTest: true });
  };

  const updateLegacyRoute = (idx: number, patch: Partial<RouteRow>) => {
    onDraftChange((prev) => ({ ...prev, routes: prev.routes.map((row, i) => (i === idx ? { ...row, ...patch } : row)) }), { invalidateTest: true });
  };

  const setPrimaryLegacyRoute = (idx: number) => {
    if (idx < 0 || idx >= draft.routes.length) return;
    remapExpandedForPrefix("legacy", draft.routes.length, (oldIdx) => (oldIdx === idx ? 0 : oldIdx < idx ? oldIdx + 1 : oldIdx));
    onDraftChange((prev) => {
      const copy = [...prev.routes];
      const [item] = copy.splice(idx, 1);
      copy.unshift({ ...item, enabled: true });
      return { ...prev, routes: copy };
    }, { invalidateTest: true });
  };

  const reorderLegacyRoutes = (orderedIds: readonly string[]) => {
    const next = reorderRouteList("legacy", draft.routes, orderedIds);
    if (next) onDraftChange((prev) => ({ ...prev, routes: next }), { invalidateTest: true });
  };

  const removeLegacyRoute = (idx: number) => {
    remapExpandedForPrefix("legacy", draft.routes.length, (oldIdx) => (oldIdx === idx ? null : oldIdx > idx ? oldIdx - 1 : oldIdx));
    onDraftChange((prev) => ({ ...prev, routes: prev.routes.filter((_, i) => i !== idx) }), { invalidateTest: true });
  };

  const addLegacyRoute = () => {
    const usedIds = new Set(draft.routes.map((r) => r.gatewayId));
    const suggested = allProviders.find((p) => !usedIds.has(p.id)) ?? allProviders[0];
    setExpandedRowIds((prev) => ({ ...prev, [`legacy:${draft.routes.length}`]: true }));
    onDraftChange((prev) => ({ ...prev, routes: [...prev.routes, { gatewayId: suggested?.id ?? "", model: "", enabled: true }] }), { invalidateTest: true });
  };

  const isBasicDirty = basicDirty ?? dirty;
  const isRoutesDirty = routesDirty ?? dirty;
  const isAdvancedDirty = advancedDirty ?? Boolean((failoverDirty ?? dirty) || tagsDirty);

  return (
    <>
      <ModelGroupHealthBanner
        creating={creating}
        formDirty={dirty}
        selected={selected}
        referencedRoutes={referencedRoutes}
        byId={byId}
        onHealthResetDone={onHealthResetDone}
        onHealthError={onHealthError}
      />

      <ConfigSectionCard title={gt("gate.group.card1.titleShort")} tone={creating ? "highlight" : "default"} dirty={isBasicDirty}>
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
              hint=""
              placeholder={gt("gate.group.id.ph")}
              resetKey={idResetKey ?? (creating ? "create-group" : (selected?.id ?? ""))}
              reserveMessageSlot={creating ? 2 : false}
            />
          </div>

          <div className="sp-form-row">
            <Field
              label={gt("gate.group.strat.label")}
              helpTip={<HelpTip fieldLabel={gt("gate.group.strat.label")} content={gt("gate.tip.group.strategy")} />}
              htmlFor={`${idPrefix}-strategy`}
            >
              <Select
                id={`${idPrefix}-strategy`}
                ariaLabel={gt("gate.group.strat.label")}
                options={strategyOptions}
                value={draft.strategy}
                onChange={(value) => onDraftChange((prev) => ({ ...prev, strategy: value as GatewayGroupStrategy }))}
              />
            </Field>

            <Field
              label={gt("gate.group.defModel.labelShort")}
              helpTip={<HelpTip fieldLabel={gt("gate.group.defModel.labelShort")} content={gt("gate.tip.group.defModel")} />}
              htmlFor="gate-group-default-model"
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
                ariaLabel={gt("gate.group.defModel.labelShort")}
                onChange={(value) => {
                  trackedDefaultVmIdxRef.current = resolveTrackedDefaultVmIdx(draft.virtualModels, value, null);
                  onDraftChange((prev) => ({ ...prev, defaultModel: value }), { invalidateTest: true });
                }}
              />
            </Field>
          </div>
        </div>
      </ConfigSectionCard>

      <ModelGroupVirtualModelsSection
        idPrefix={idPrefix}
        draft={draft}
        isRoutesDirty={isRoutesDirty}
        allProviders={allProviders}
        byId={byId}
        adapters={adapters}
        cachedByProvider={cachedByProvider}
        expandedVms={expandedVms}
        expandedRowIds={expandedRowIds}
        routeErrorByField={routeErrorByField}
        vmStrategyOptions={vmStrategyOptions}
        testing={testing}
        quotaRefreshingIds={quotaRefreshingIds}
        onToggleVm={(vmIdx, nextOpen) => setExpandedVms((prev) => ({ ...prev, [vmIdx]: nextOpen }))}
        onToggleRow={(rowId, nextOpen) => setExpandedRowIds((prev) => ({ ...prev, [rowId]: nextOpen }))}
        onAddVirtualModel={addVirtualModel}
        onUpdateVm={updateVm}
        onMoveVm={moveVm}
        onRemoveVm={removeVm}
        onAddVmRoute={addVmRoute}
        onUpdateVmRoute={updateVmRoute}
        onSetPrimaryVmRoute={setPrimaryVmRoute}
        onReorderVmRoutes={reorderVmRoutes}
        onRemoveVmRoute={removeVmRoute}
        onConvertLegacyToVirtual={convertLegacyToVirtual}
        onAddLegacyRoute={addLegacyRoute}
        onUpdateLegacyRoute={updateLegacyRoute}
        onSetPrimaryLegacyRoute={setPrimaryLegacyRoute}
        onReorderLegacyRoutes={reorderLegacyRoutes}
        onRemoveLegacyRoute={removeLegacyRoute}
        onOpenBatchImport={() => setBatchImportOpen(true)}
        onRefreshProviderQuota={onRefreshProviderQuota}
        onRefreshPoolProviders={onRefreshPoolProviders}
        onHealthError={onHealthError}
      />

      <ModelGroupAdvancedPolicySection
        idPrefix={idPrefix}
        draft={draft}
        dirty={isAdvancedDirty}
        routeErrors={routeErrors}
        tagsSlot={tagsSlot}
        onDraftChange={onDraftChange}
      />

      <BatchImportModelsDialog
        open={batchImportOpen}
        providers={allProviders}
        existingModelIds={existingVmIds}
        cachedByProvider={cachedByProvider}
        passthroughRouteCount={draft.virtualModels.length === 0 ? draft.routes.length : 0}
        onCacheLoaded={(providerId, models) => setCachedByProvider((prev) => ({ ...prev, [providerId]: models }))}
        onClose={() => setBatchImportOpen(false)}
        onImport={handleBatchImportModels}
      />
    </>
  );
}
