import type { ReactNode } from "react";
import type { GatewayRemoteModel } from "@hikoo-core/ai-law-contracts";
import type { GatewayGroupStrategy } from "@hikoo-core/ai-scroll-spec";
import {
  AnimatedCollapse,
  Button,
  CascadingModelSelect,
  ConfigSectionCard,
  Field,
  HelpTip,
  Notice,
  QuotaPoolMatrix,
  Select,
  StatusBadge,
  useUiLocale,
  type SelectOptionItem,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  collectProviderCachedModels,
  formatGatewayProtocolsShort,
  getProviderEnabledProtocols,
  hasMixedRouteProtocolsForModel,
  type GatewayDraft,
  type GatewayListItem,
  type GroupRouteValidationError,
  type ProviderAdapterInfo,
  type RouteRow,
  type VirtualModelDraft,
} from "../gateway-draft.js";
import { gt } from "../i18n.js";
import { buildRouteMatrixRows, canQueryProviderQuota } from "../quota-adapter.js";
import {
  buildRouteModelOptions,
  isRouteModelBlockedForTarget,
  parseMatrixRowIndex,
  summarizeVmRoutes,
} from "./model-group-routes-model.js";

export interface ModelGroupVirtualModelsSectionProps {
  idPrefix: string;
  draft: GatewayDraft;
  isRoutesDirty: boolean;
  allProviders: readonly GatewayListItem[];
  byId: ReadonlyMap<string, GatewayListItem>;
  adapters: readonly ProviderAdapterInfo[];
  cachedByProvider: Record<string, GatewayRemoteModel[]>;
  expandedVms: Record<number, boolean>;
  expandedRowIds: Record<string, boolean>;
  routeErrorByField: ReadonlyMap<string, GroupRouteValidationError>;
  vmStrategyOptions: readonly SelectOptionItem[];
  testing: boolean;
  quotaRefreshingIds: ReadonlySet<string>;
  onToggleVm: (vmIdx: number, nextOpen: boolean) => void;
  onToggleRow: (rowId: string, nextOpen: boolean) => void;
  onAddVirtualModel: () => void;
  onUpdateVm: (vmIdx: number, patch: Partial<VirtualModelDraft>) => void;
  onMoveVm: (vmIdx: number, delta: -1 | 1) => void;
  onRemoveVm: (vmIdx: number) => void;
  onAddVmRoute: (vmIdx: number) => void;
  onUpdateVmRoute: (vmIdx: number, rIdx: number, patch: Partial<RouteRow>) => void;
  onSetPrimaryVmRoute: (vmIdx: number, rIdx: number) => void;
  onReorderVmRoutes: (vmIdx: number, orderedIds: readonly string[]) => void;
  onRemoveVmRoute: (vmIdx: number, rIdx: number) => void;
  onConvertLegacyToVirtual: () => void;
  onAddLegacyRoute: () => void;
  onUpdateLegacyRoute: (idx: number, patch: Partial<RouteRow>) => void;
  onSetPrimaryLegacyRoute: (idx: number) => void;
  onReorderLegacyRoutes: (orderedIds: readonly string[]) => void;
  onRemoveLegacyRoute: (idx: number) => void;
  onOpenBatchImport: () => void;
  onRefreshProviderQuota: (providerId: string) => void | Promise<unknown>;
  onRefreshPoolProviders: (providerIds: readonly string[]) => void | Promise<unknown>;
  onHealthError: (message: string) => void;
}

/** Drawn only while its model is unfolded: a batch import can add hundreds of models. */
function VmBody({ render }: { render: () => ReactNode }) {
  return render();
}

export function ModelGroupVirtualModelsSection(props: ModelGroupVirtualModelsSectionProps) {
  const locale = useUiLocale();
  const {
    idPrefix, draft, isRoutesDirty, allProviders, byId, adapters, cachedByProvider,
    expandedVms, expandedRowIds, routeErrorByField, vmStrategyOptions, testing, quotaRefreshingIds,
    onToggleVm, onToggleRow, onAddVirtualModel, onUpdateVm, onMoveVm, onRemoveVm,
    onAddVmRoute, onUpdateVmRoute, onSetPrimaryVmRoute, onReorderVmRoutes, onRemoveVmRoute,
    onConvertLegacyToVirtual, onAddLegacyRoute, onUpdateLegacyRoute, onSetPrimaryLegacyRoute,
    onReorderLegacyRoutes, onRemoveLegacyRoute, onOpenBatchImport,
    onRefreshProviderQuota, onRefreshPoolProviders, onHealthError,
  } = props;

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
        onRefreshAll={canRefreshAll ? () => onRefreshPoolProviders(queryableProviderIds) : undefined}
        onRefreshRow={(rowId) => {
          const gwId = routes[parseMatrixRowIndex(rowId)]?.gatewayId;
          if (gwId) return onRefreshProviderQuota(gwId);
        }}
        onReorderRows={(orderedIds) => handlers.onReorder(orderedIds)}
        onSetPrimary={effectiveStrategy === "priority" ? (rowId) => {
          const idx = parseMatrixRowIndex(rowId);
          if (idx >= 0) handlers.onSetPrimary(idx);
        } : undefined}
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
          onToggleRow(rowId, !(expandedRowIds[rowId] ?? !routes[idx]?.gatewayId));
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
            <div className={`gate-chain-fields${providerErr ? " has-route-error" : ""}`} data-route-editor={row.id}>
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
                {providerErr && <p id={`${providerFieldId}-err`} className="gate-route-field-error" role="alert">{providerErr.message}</p>}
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
                      onHealthError(gt(blockedReason === "non-executable" ? "gate.group.route.modelNonExecBlocked" : "gate.group.route.modelUnmappedBlocked", { model: val.trim() }));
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
    <ConfigSectionCard
      title={
        <>
          {gt("gate.group.card2.title")}
          <HelpTip fieldLabel={gt("gate.group.card2.title")} content={gt("gate.tip.group.routes")} />
        </>
      }
      count={draft.virtualModels.length || draft.routes.length}
      dirty={isRoutesDirty}
    >
      <div className="sp-form" id="gate-group-routes-card" tabIndex={-1}>
        {routeErrorByField.get("gate-group-routes-card") && <Notice tone="error" text={routeErrorByField.get("gate-group-routes-card")!.message} />}
        {allProviders.length === 0 && <Notice tone="warn" text={gt("gate.group.noProvidersWarn")} />}

        {hasLegacyOnly ? (
          <>
            <Notice
              tone="info"
              title={gt("gate.group.legacyTitle")}
              text={gt("gate.group.legacyText")}
              actions={<Button size="small" variant="primary" onClick={onConvertLegacyToVirtual}>{gt("gate.group.upgradeVmBtn")}</Button>}
            />
            {hasMixedRouteProtocolsForModel(draft.routes, byId, draft.defaultModel) && (
              <Notice
                tone="info"
                title={gt("gate.group.mixedProtoTitle")}
                text={draft.strategy === "round-robin" || draft.strategy === "smart-reset" ? `${gt("gate.group.mixedProtoText")} ${gt("gate.group.mixedProtoLayeredText")}` : gt("gate.group.mixedProtoText")}
              />
            )}
            {renderRouteMatrix("legacy", draft.routes, draft.strategy, {
              isVirtualModel: false,
              modelId: draft.defaultModel.trim() || undefined,
              onUpdate: onUpdateLegacyRoute,
              onSetPrimary: onSetPrimaryLegacyRoute,
              onReorder: onReorderLegacyRoutes,
              onRemove: onRemoveLegacyRoute,
              footer: (
                <div className="gate-matrix-footer-actions">
                  <Button size="small" data-action="add-route" onClick={onAddLegacyRoute}>
                    <svg className="icon" aria-hidden="true"><use href="#i-plus" /></svg>
                    <span>{gt("gate.group.addLegacyRoute")}</span>
                  </Button>
                  {allProviders.length > 0 && (
                    <Button size="small" variant="quiet" data-action="batch-import-models" onClick={onOpenBatchImport}>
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
                <p className="sp-field-hint">{gt("gate.group.emptyVmConcise")}</p>
              ) : (
                draft.virtualModels.map((vm, vmIdx) => {
                  const isOpen = expandedVms[vmIdx] ?? vmIdx === 0;
                  const vmMixedProtos = hasMixedRouteProtocolsForModel(vm.routes, byId, vm.id);
                  const hasEnabledRoute = vm.routes.some((r) => r.enabled && Boolean(r.gatewayId.trim()));
                  const exposedMissingRoute = vm.exposed && !hasEnabledRoute;
                  const vmRoutesErr = routeErrorByField.get(`gate-group-vm-routes-${vmIdx}`);
                  const effectiveStrat = vm.strategy || draft.strategy;
                  const stratLabel =
                    vm.strategy === "round-robin" ? gt("gate.group.vmStratShort.rr")
                      : vm.strategy === "smart-reset" ? gt("gate.group.vmStratShort.smartReset")
                        : vm.strategy === "priority" ? gt("gate.group.vmStratShort.priority")
                          : gt("gate.group.vmStratShort.inherit");
                  return (
                    <div className={`gate-vm-card${vm.exposed ? "" : " is-hidden-model"}`} key={vmIdx}>
                      <div className="gate-vm-head">
                        <label className="sp-check gate-vm-expose" title={gt("gate.group.exposeTitle")}>
                          <input type="checkbox" checked={vm.exposed} onChange={(e) => onUpdateVm(vmIdx, { exposed: e.target.checked })} />
                          <span>{gt("gate.group.exposeLabel")}</span>
                        </label>
                        <button type="button" className="gate-vm-toggle" aria-expanded={isOpen} onClick={() => onToggleVm(vmIdx, !isOpen)}>
                          <strong className="sp-mono">{vm.id.trim() || gt("gate.group.unnamedVm", { n: vmIdx + 1 })}</strong>
                          <span className="gate-vm-strat">{stratLabel}</span>
                          {exposedMissingRoute && <StatusBadge tone="error" plain>{gt("gate.group.vmNoEnabledRouteBadge")}</StatusBadge>}
                          {vmMixedProtos && <StatusBadge tone="idle" plain>{gt("gate.diag.bridgedTag")}</StatusBadge>}
                          {!exposedMissingRoute && <span className="gate-vm-summary">{summarizeVmRoutes(vm, byId)}</span>}
                        </button>
                        <div className="gate-route-btns">
                          <Button size="small" variant="quiet" onClick={() => onToggleVm(vmIdx, !isOpen)}>{isOpen ? gt("gate.common.collapse") : gt("gate.common.expand")}</Button>
                          <Button size="small" disabled={vmIdx === 0} title={gt("gate.common.moveUp")} onClick={() => onMoveVm(vmIdx, -1)}>↑</Button>
                          <Button size="small" disabled={vmIdx === draft.virtualModels.length - 1} title={gt("gate.common.moveDown")} onClick={() => onMoveVm(vmIdx, 1)}>↓</Button>
                          <Button size="small" title={gt("gate.group.deleteVm")} aria-label={gt("gate.group.deleteVm")} onClick={() => onRemoveVm(vmIdx)}>
                            <svg className="icon" aria-hidden="true"><use href="#i-trash" /></svg>
                          </Button>
                        </div>
                      </div>
                      <AnimatedCollapse open={isOpen} unmountOnExit>
                        <VmBody render={() => (
                          <div className="gate-vm-body" id={`gate-group-vm-routes-${vmIdx}`} tabIndex={-1}>
                            {vmRoutesErr ? (
                              <Notice tone="error" text={vmRoutesErr.message} />
                            ) : exposedMissingRoute ? (
                              <Notice tone="warn" text={gt("gate.group.vmNoEnabledRouteHint")} />
                            ) : null}
                            <div className="gate-vm-meta-grid">
                              <Field label={gt("gate.group.vmIdLabel")} htmlFor={`gate-group-vm-id-${vmIdx}`} required error={routeErrorByField.get(`gate-group-vm-id-${vmIdx}`)?.message} messageId={`gate-group-vm-id-${vmIdx}-err`}>
                                <input
                                  id={`gate-group-vm-id-${vmIdx}`}
                                  className="sp-input sp-input--mono"
                                  value={vm.id}
                                  aria-invalid={routeErrorByField.has(`gate-group-vm-id-${vmIdx}`) ? "true" : undefined}
                                  aria-describedby={routeErrorByField.has(`gate-group-vm-id-${vmIdx}`) ? `gate-group-vm-id-${vmIdx}-err` : undefined}
                                  placeholder={gt("gate.group.defModel.ph")}
                                  onChange={(e) => onUpdateVm(vmIdx, { id: e.target.value })}
                                />
                              </Field>
                              <Field label={gt("gate.group.vmNameLabelShort")} htmlFor={`${idPrefix}-vm-name-${vmIdx}`}>
                                <input id={`${idPrefix}-vm-name-${vmIdx}`} className="sp-input" value={vm.displayName} placeholder={gt("gate.group.vmNamePh")} onChange={(e) => onUpdateVm(vmIdx, { displayName: e.target.value })} />
                              </Field>
                              <Field label={gt("gate.group.vmStratLabel")} htmlFor={`${idPrefix}-vm-strat-${vmIdx}`}>
                                <Select id={`${idPrefix}-vm-strat-${vmIdx}`} ariaLabel={gt("gate.group.vmStratLabel")} options={vmStrategyOptions} value={vm.strategy} onChange={(val) => onUpdateVm(vmIdx, { strategy: val as "" | GatewayGroupStrategy })} />
                              </Field>
                            </div>
                            {vmMixedProtos && (
                              <Notice
                                tone="info"
                                title={gt("gate.group.mixedProtoTitle")}
                                text={effectiveStrat === "round-robin" || effectiveStrat === "smart-reset" ? `${gt("gate.group.mixedProtoText")} ${gt("gate.group.mixedProtoLayeredText")}` : gt("gate.group.mixedProtoText")}
                              />
                            )}
                            {renderRouteMatrix(`vm:${vmIdx}`, vm.routes, effectiveStrat, {
                              isVirtualModel: true,
                              modelId: vm.id.trim() || undefined,
                              refreshAllLabel: draft.virtualModels.length > 1 ? gt("gate.quota.refreshModelPool") : gt("gate.quota.refreshAllPool"),
                              onUpdate: (rIdx, patch) => onUpdateVmRoute(vmIdx, rIdx, patch),
                              onSetPrimary: (rIdx) => onSetPrimaryVmRoute(vmIdx, rIdx),
                              onReorder: (orderedIds) => onReorderVmRoutes(vmIdx, orderedIds),
                              onRemove: (rIdx) => onRemoveVmRoute(vmIdx, rIdx),
                              footer: (
                                <div className="gate-matrix-footer-actions">
                                  <Button size="small" data-action={`add-vm-route-${vmIdx}`} onClick={() => onAddVmRoute(vmIdx)}>
                                    <svg className="icon" aria-hidden="true"><use href="#i-plus" /></svg>
                                    <span>{gt("gate.group.addVmRoute")}</span>
                                  </Button>
                                </div>
                              ),
                            })}
                          </div>
                        )} />
                      </AnimatedCollapse>
                    </div>
                  );
                })
              )}
            </div>

            <div className="gate-kv-actions">
              <Button size="small" variant="primary" data-action="add-virtual-model" onClick={onAddVirtualModel}>
                <svg className="icon" aria-hidden="true"><use href="#i-plus" /></svg>
                <span>{gt("gate.group.addVm")}</span>
              </Button>
              <Button size="small" data-action="batch-import-models" disabled={allProviders.length === 0} onClick={onOpenBatchImport}>
                {gt("gate.group.batchImportBtn")}
              </Button>
              {draft.virtualModels.length === 0 && allProviders.length > 0 && (
                <Button size="small" variant="quiet" data-action="add-route" onClick={onAddLegacyRoute}>
                  <svg className="icon" aria-hidden="true"><use href="#i-plus" /></svg>
                  <span>{gt("gate.group.addLegacyRoute")}</span>
                </Button>
              )}
            </div>
          </>
        )}
      </div>
    </ConfigSectionCard>
  );
}
