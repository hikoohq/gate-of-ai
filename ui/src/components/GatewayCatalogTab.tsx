import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { GatewayEntryKind } from "@hikoo-core/ai-scroll-spec";
import {
  ActionableErrorNotice,
  Avatar,
  Button,
  EMPTY_FILTER_STATE,
  EmptyState,
  FilterBar,
  ListDetailLayout,
  Notice,
  PaperDraftCard,
  PopoverPortal,
  WorkbenchList,
  useCardDensity,
  usePaperToast,
  useUiLocale,
  useViewportTier,
  type FilterState,
  type ListDetailMode,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  buildDefaultModelGroupCardProps,
  buildGatewayCardProps,
  buildGatewayFilterFields,
  filterAndSortGateways,
  getCatalogSorts,
} from "../gateway-cards.js";
import { gateErrorOverrides, gatewayDisplayName, PROTOCOL_SHORT, type GatewayListItem } from "../gateway-draft.js";
import { gt } from "../i18n.js";
import { isReducedMotionActive, type GatewayController } from "../useGatewayController.js";
import { DefaultModelGroupDetail } from "./DefaultModelGroupDetail.js";
import { GatewayDetail } from "./GatewayDetail.js";
import type { AdapterLibraryLaunchMode } from "./LocalAdapterLibraryDialog.js";
import { ProviderMergeDialog } from "./ProviderMergeDialog.js";

interface FlipRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface PendingFlipState {
  id: string;
  name: string;
  meta: string;
  from: FlipRect;
}

interface FlipGhostState extends PendingFlipState {
  to: FlipRect;
}

export interface GatewayCatalogTabProps {
  entryKind: GatewayEntryKind;
  active: boolean;
  ctrl: GatewayController;
  onStartNew: (kind: GatewayEntryKind) => void;
  onOpenMarket?: () => void;
  onOpenProxyTab: () => void;
  onOpenUsageTab: (gatewayId?: string) => void;
  onOpenPublish?: (gw: GatewayListItem) => void;
  onOpenAdapterLibrary?: (mode: AdapterLibraryLaunchMode) => void;
  onViewDefaultGroup?: (provider: GatewayListItem) => void;
  onDeriveCustomGroup?: (provider: GatewayListItem) => void;
  onEditUnderlyingProvider?: (provider: GatewayListItem) => void;
}

export function GatewayCatalogTab({
  entryKind,
  active,
  ctrl,
  onStartNew,
  onOpenMarket,
  onOpenProxyTab,
  onOpenUsageTab,
  onOpenPublish,
  onOpenAdapterLibrary,
  onViewDefaultGroup,
  onDeriveCustomGroup,
  onEditUnderlyingProvider,
}: GatewayCatalogTabProps) {
  const locale = useUiLocale();
  const tier = useViewportTier();
  const toast = usePaperToast();

  const meta = useMemo(
    () =>
      entryKind === "group"
        ? {
            title: gt("gate.catalog.group.title"),
            createLabel: gt("gate.catalog.group.create"),
            createAction: "new-group",
            searchPlaceholder: gt("gate.catalog.group.search"),
            emptyTitle: gt("gate.catalog.group.emptyTitle"),
            emptyText: gt("gate.catalog.group.emptyText"),
          }
        : {
            title: gt("gate.catalog.provider.title"),
            createLabel: gt("gate.catalog.provider.create"),
            createAction: "new",
            searchPlaceholder: gt("gate.catalog.provider.search"),
            emptyTitle: gt("gate.catalog.provider.emptyTitle"),
            emptyText: gt("gate.catalog.provider.emptyText"),
          },
    [entryKind, locale],
  );

  const sorts = useMemo(() => getCatalogSorts(entryKind), [entryKind, locale]);

  const [filter, setFilter] = useState<FilterState>(() => ({ ...EMPTY_FILTER_STATE, sort: "name" }));
  const [justCreatedId, setJustCreatedId] = useState<string | null>(null);
  const [flipGhost, setFlipGhost] = useState<FlipGhostState | null>(null);
  const [dupMergeOpen, setDupMergeOpen] = useState(false);
  const [dismissedMergeSig, setDismissedMergeSig] = useState<string | null>(null);
  const listWrapRef = useRef<HTMLDivElement | null>(null);
  const inspectorRef = useRef<HTMLDivElement | null>(null);
  const flipGhostWrapRef = useRef<HTMLDivElement | null>(null);
  const pendingFlipRef = useRef<PendingFlipState | null>(null);
  const justCreatedTimerRef = useRef<number | null>(null);

  const view: ListDetailMode = tier === "mobile" ? ctrl.mobileView : ctrl.desktopMode;
  const { density, setDensity } = useCardDensity(view);

  const allGateways = ctrl.listState.gateways;
  const proxy = ctrl.listState.proxy;

  const kindItems = useMemo(
    () =>
      allGateways.filter((g) =>
        entryKind === "group" ? g.entryKind !== "external" : g.entryKind !== "group",
      ),
    [allGateways, entryKind],
  );
  const filterFields = useMemo(
    () => buildGatewayFilterFields(entryKind, kindItems, allGateways),
    [allGateways, entryKind, kindItems, locale],
  );
  const visibleItems = useMemo(
    () => filterAndSortGateways(kindItems, filter, allGateways),
    [allGateways, filter, kindItems],
  );
  const visibleCustomGroups = useMemo(
    () => (entryKind === "group" ? visibleItems.filter((g) => g.entryKind === "group") : []),
    [entryKind, visibleItems],
  );
  const visibleDefaultGroups = useMemo(
    () => (entryKind === "group" ? visibleItems.filter((g) => g.entryKind !== "group" && g.entryKind !== "external") : []),
    [entryKind, visibleItems],
  );

  const isCreatingHere = ctrl.creating && ctrl.draft.entryKind === entryKind;
  const selectedHere =
    !ctrl.creating &&
    ctrl.selected &&
    (entryKind === "group" ? ctrl.selected.entryKind !== "external" : ctrl.selected.entryKind !== "group")
      ? ctrl.selected
      : undefined;
  const selectedId = selectedHere?.id ?? null;

  useEffect(
    () => () => {
      pendingFlipRef.current = null;
      if (justCreatedTimerRef.current !== null) window.clearTimeout(justCreatedTimerRef.current);
    },
    [],
  );

  useLayoutEffect(() => {
    const pending = pendingFlipRef.current;
    if (!pending || isCreatingHere) return;
    if (selectedId !== pending.id) {
      pendingFlipRef.current = null;
      return;
    }
    if (!visibleItems.some((item) => item.id === pending.id)) return;
    pendingFlipRef.current = null;
    if (isReducedMotionActive()) return;
    const wrap = listWrapRef.current;
    if (!wrap) return;
    const cells = wrap.querySelectorAll<HTMLElement>(".paper-cardlist-cell[data-card-key]");
    let targetCell: HTMLElement | null = null;
    for (const cell of cells) {
      if (cell.dataset.cardKey === pending.id) {
        targetCell = cell;
        break;
      }
    }
    if (!targetCell) return;
    const panel = wrap.closest<HTMLElement>(".sld-list-panel") ?? wrap;
    if (panel.getAttribute("aria-hidden") === "true") return;
    const panelRect = panel.getBoundingClientRect();
    const targetRect = targetCell.getBoundingClientRect();
    const visibleInList =
      targetRect.width > 0 &&
      targetRect.height > 0 &&
      panelRect.width > 0 &&
      panelRect.height > 0 &&
      targetRect.bottom > panelRect.top &&
      targetRect.top < panelRect.bottom &&
      targetRect.right > panelRect.left &&
      targetRect.left < panelRect.right;
    if (!visibleInList) return;
    setFlipGhost({
      ...pending,
      to: {
        left: targetRect.left,
        top: targetRect.top,
        width: targetRect.width,
        height: targetRect.height,
      },
    });
  }, [isCreatingHere, selectedId, visibleItems]);

  useLayoutEffect(() => {
    if (!flipGhost) return;
    const el = flipGhostWrapRef.current?.querySelector<HTMLElement>("[data-draft-ghost]");
    if (!el || typeof el.animate !== "function") {
      setFlipGhost(null);
      return;
    }
    const dx = flipGhost.to.left - flipGhost.from.left;
    const dy = flipGhost.to.top - flipGhost.from.top;
    const sx = Math.max(0.25, flipGhost.to.width / Math.max(1, flipGhost.from.width));
    const sy = Math.max(0.4, flipGhost.to.height / Math.max(1, flipGhost.from.height));
    const anim = el.animate(
      [
        { transform: "translate3d(0, 0, 0) scale(1, 1)", opacity: 0.96 },
        { transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`, opacity: 0.14 },
      ],
      {
        duration: 300,
        easing: "cubic-bezier(0.23, 1, 0.32, 1)",
        fill: "forwards",
      },
    );
    let cancelled = false;
    void anim.finished.catch(() => undefined).finally(() => {
      if (!cancelled) setFlipGhost(null);
    });
    return () => {
      cancelled = true;
      anim.cancel();
      setFlipGhost(null);
    };
  }, [flipGhost]);

  const requestCancelCreate = useCallback(() => {
    if (!isCreatingHere || ctrl.createExiting) return;
    ctrl.withDiscardGuard(() => {
      pendingFlipRef.current = null;
      ctrl.cancelCreate();
    });
  }, [ctrl, isCreatingHere]);

  const handleSaveDetail = useCallback(() => {
    const sourceRect =
      isCreatingHere
        ? (inspectorRef.current?.querySelector<HTMLElement>(".sp-bar")?.getBoundingClientRect() ??
          inspectorRef.current?.getBoundingClientRect() ??
          null)
        : null;
    void ctrl.handleSave({
      onCreated: (saved) => {
        const protoShort =
          saved.entryKind === "group"
            ? gt("gate.group.anyProtoShort")
            : saved.protocol
              ? (PROTOCOL_SHORT[saved.protocol] ?? saved.protocol)
              : "";
        const savedLabel = gatewayDisplayName(saved);
        if (!isReducedMotionActive() && sourceRect && sourceRect.width > 0) {
          pendingFlipRef.current = {
            id: saved.id,
            name: savedLabel,
            meta: protoShort ? `${protoShort} · ${savedLabel}` : savedLabel,
            from: {
              left: sourceRect.left,
              top: sourceRect.top,
              width: sourceRect.width,
              height: Math.min(sourceRect.height, 84),
            },
          };
        }
        if (filter.query.trim() || Object.keys(filter.values).length > 0) {
          setFilter((prev) => ({ ...EMPTY_FILTER_STATE, sort: prev.sort ?? "name" }));
        }
        setJustCreatedId(saved.id);
        if (justCreatedTimerRef.current !== null) window.clearTimeout(justCreatedTimerRef.current);
        justCreatedTimerRef.current = window.setTimeout(() => {
          justCreatedTimerRef.current = null;
          if (pendingFlipRef.current?.id === saved.id) pendingFlipRef.current = null;
          setJustCreatedId(null);
        }, 550);
        toast.push({
          tone: "ok",
          title: saved.entryKind === "group" ? gt("gate.catalog.createdGroupTitle") : gt("gate.catalog.createdProviderTitle"),
          text: gt("gate.catalog.createdText", { name: savedLabel }),
          sound: false,
        });
      },
    });
  }, [ctrl, filter.query, filter.values, isCreatingHere, toast]);

  const isSelectedVisible =
    !selectedId || ctrl.dirty || ctrl.deletedExternally || kindItems.length === 0 || visibleItems.some((item) => item.id === selectedId);
  const effectiveSelected = isSelectedVisible ? selectedHere : undefined;
  const prevSelectedIdRef = useRef<string | null>(selectedId);

  useEffect(() => {
    const selectionChanged = selectedId !== prevSelectedIdRef.current;
    prevSelectedIdRef.current = selectedId;
    if (!active || !selectedId || kindItems.length === 0) return;
    if (visibleItems.some((item) => item.id === selectedId)) return;
    if (selectionChanged && kindItems.some((item) => item.id === selectedId)) {
      setFilter((prev) => ({ ...EMPTY_FILTER_STATE, sort: prev.sort ?? "name" }));
      return;
    }
    if (!ctrl.dirty && !ctrl.deletedExternally) {
      ctrl.clearSelection();
    }
  }, [active, ctrl, kindItems, selectedId, visibleItems]);

  const kindIssues = useMemo(
    () => (entryKind === "provider" ? ctrl.listState.issues : []),
    [ctrl.listState.issues, entryKind],
  );
  const providerMergeCandidates = entryKind === "provider" ? ctrl.mergeCandidates : [];
  const mergeCandidateSig = useMemo(
    () => providerMergeCandidates.map((c) => `${c.targetId}:${c.sourceIds.join(",")}`).join("|"),
    [providerMergeCandidates],
  );
  const showMergeBanner =
    entryKind === "provider" &&
    providerMergeCandidates.length > 0 &&
    dismissedMergeSig !== mergeCandidateSig;

  const showDetail = isCreatingHere || Boolean(effectiveSelected);
  const draftTone = entryKind === "group" ? "seal" : "gold";
  const draftTitle = ctrl.draft.name.trim() || meta.createLabel;
  const draftMeta =
    entryKind === "group"
      ? `${gt("gate.group.anyProtoShort")} · ${ctrl.draft.id.trim() || gt("gate.detail.pendingGroupId")}`
      : `${PROTOCOL_SHORT[ctrl.draft.protocol] ?? ctrl.draft.protocol} · ${ctrl.draft.id.trim() || gt("gate.detail.pendingProviderId")}`;
  const draftCardNode = isCreatingHere ? (
    <PaperDraftCard
      title={draftTitle}
      meta={draftMeta}
      leading={<Avatar name={draftTitle} size="m" tone={draftTone} />}
      exiting={ctrl.createExiting}
      onClick={() => {
        if (ctrl.desktopMode === "list") ctrl.setDesktopMode("split");
        ctrl.setMobileView("detail");
      }}
    />
  ) : undefined;
  const groupKindValues = filter.values.groupKind ?? [];
  const showCustomSection = groupKindValues.length === 0 || groupKindValues.includes("custom");
  const showDefaultSection = groupKindValues.length === 0 || groupKindValues.includes("default");
  const isDefaultGroupSelected = Boolean(
    !isCreatingHere && entryKind === "group" && effectiveSelected && effectiveSelected.entryKind !== "group",
  );
  // C1/C2: first `gateways.list` response not yet received — show skeletons instead of empty-state flashes.
  const initialLoading = !ctrl.loadedOnce;
  const initialLoadingText = gt("gate.catalog.loading", { title: meta.title });

  return (
    <div className="paper-scroll-body gate-panel-body gate-panel-body--workbench">
      <div className="sp-instrument gate-instrument">
        <ListDetailLayout
          workbench
          className={
            entryKind === "provider"
              ? "gate-catalog-layout gate-catalog-layout--provider"
              : "gate-catalog-layout"
          }
          persistKey={`hikoo.split.gate.${entryKind}`}
          splitShare={tier === "tablet" ? 41 : 34}
          compactBreakpoint={entryKind === "provider" ? 560 : 380}
          mode={ctrl.desktopMode}
          onModeChange={ctrl.setDesktopMode}
          mobileView={showDetail ? ctrl.mobileView : "list"}
          listLoading={initialLoading}
          detailLoading={initialLoading}
          listLoadingLabel={initialLoadingText}
          detailLoadingLabel={initialLoadingText}
          detailSwapKey={
            isCreatingHere
              ? `new-${ctrl.draft.entryKind}`
              : effectiveSelected
                ? `${entryKind}:${effectiveSelected.id}`
                : "empty"
          }
          listTitle={meta.title}
          listCount={
            visibleItems.length === kindItems.length
              ? String(kindItems.length)
              : `${visibleItems.length}/${kindItems.length}`
          }
          listActions={
            <>
              <Button
                size="small"
                variant="primary"
                data-action={meta.createAction}
                onClick={() => {
                  setJustCreatedId(null);
                  onStartNew(entryKind);
                }}
              >
                {meta.createLabel}
              </Button>
              {entryKind === "provider" && onOpenMarket && (
                <Button
                  size="small"
                  data-action="open-provider-market"
                  onClick={onOpenMarket}
                >
                  <span>{gt("gate.market.installFromMarket")}</span>
                </Button>
              )}
              {entryKind === "provider" && onOpenAdapterLibrary && (
                <Button
                  size="small"
                  variant="quiet"
                  data-action="open-adapter-library"
                  title={gt("gate.localAdapter.openTip")}
                  onClick={() => onOpenAdapterLibrary({ view: "list" })}
                >
                  <span>{gt("gate.localAdapter.openBtn")}</span>
                  {ctrl.localAdapterCount > 0 && (
                    <span className="gate-lad-btn-count">{ctrl.localAdapterCount}</span>
                  )}
                  {ctrl.localAdapterIssues.length > 0 && (
                    <span
                      className="gate-lad-btn-warn-dot"
                      aria-label={gt("gate.localAdapter.issuesTitle", { count: ctrl.localAdapterIssues.length })}
                    />
                  )}
                </Button>
              )}
              <Button
                size="small"
                variant="quiet"
                iconOnly
                data-action="refresh"
                aria-label={gt("gate.catalog.refreshTip")}
                title={gt("gate.catalog.refreshTip")}
                busy={ctrl.refreshing}
                onClick={() => {
                  ctrl.bumpSecretResetTick();
                  void ctrl.refresh(true);
                }}
              >
                <svg className="icon" aria-hidden="true"><use href="#i-refresh" /></svg>
              </Button>
            </>
          }
          listToolbar={
            <FilterBar
              state={filter}
              onChange={setFilter}
              fields={filterFields}
              sorts={sorts}
              resultCount={visibleItems.length}
              searchPlaceholder={meta.searchPlaceholder}
              density={density}
              onDensityChange={setDensity}
            />
          }
          list={
            <div ref={listWrapRef} className="gate-ux-list-wrap">
              {ctrl.listLoadError != null && (
                <div className="gate-list-notice">
                  <ActionableErrorNotice
                    error={ctrl.listLoadError}
                    overrides={gateErrorOverrides()}
                    onRetry={() => void ctrl.refresh(true)}
                  />
                </div>
              )}
              {kindIssues.length > 0 && (
                <div className="gate-list-notice">
                  <Notice
                    tone="warn"
                    title={gt("gate.catalog.issuesTitle", { count: kindIssues.length })}
                    text={kindIssues.map((i) => `${i.id || i.path}: ${i.message}`).join("; ")}
                  />
                </div>
              )}
              {showMergeBanner && (
                <div className="gate-merge-banner" data-merge-banner="true" role="status">
                  <div className="gate-merge-banner-title">
                    {gt("gate.dupMerge.bannerTitle", { count: providerMergeCandidates.length })}
                  </div>
                  <p className="gate-merge-banner-text">
                    {gt("gate.dupMerge.bannerText", { sample: providerMergeCandidates[0].name })}
                  </p>
                  <div className="gate-merge-banner-actions">
                    <Button
                      size="small"
                      variant="primary"
                      data-action="open-dup-merge"
                      onClick={() => ctrl.withDiscardGuard(() => setDupMergeOpen(true))}
                    >
                      {gt("gate.dupMerge.openBtn")}
                    </Button>
                    <Button
                      size="small"
                      variant="quiet"
                      data-action="dismiss-dup-merge"
                      onClick={() => setDismissedMergeSig(mergeCandidateSig)}
                    >
                      {gt("gate.dupMerge.dismissBtn")}
                    </Button>
                  </div>
                </div>
              )}
              {entryKind === "group" ? (
                visibleItems.length === 0 && !isCreatingHere ? (
                  kindItems.length > 0 ? (
                    <EmptyState
                      center
                      title={gt("gate.catalog.noMatchTitle", { title: meta.title })}
                      text={gt("gate.catalog.noMatchText")}
                    />
                  ) : (
                    <EmptyState
                      center
                      title={gt("gate.catalog.noneTitle", { title: meta.title })}
                      text={gt("gate.catalog.noneText", { action: meta.createLabel })}
                    />
                  )
                ) : (
                  <div className="gate-group-sections">
                    {showCustomSection && (
                      <section className="gate-group-section" data-group-section="custom">
                        <div className="gate-group-section-head">
                          <h3 className="gate-group-section-title">{gt("gate.group.sectionCustomTitle")}</h3>
                          <span className="gate-group-section-count">{visibleCustomGroups.length}</span>
                        </div>
                        {visibleCustomGroups.length > 0 || isCreatingHere ? (
                          <WorkbenchList
                            items={visibleCustomGroups}
                            getKey={(item) => item.id}
                            card={(item) =>
                              buildGatewayCardProps(
                                item,
                                allGateways,
                                ctrl.networkRouting,
                                ctrl.adapters,
                                locale,
                                () => {
                                  setJustCreatedId(null);
                                  ctrl.handleSelectGateway(item);
                                },
                              )
                            }
                            selectedKey={
                              isCreatingHere
                                ? null
                                : effectiveSelected?.entryKind === "group"
                                  ? effectiveSelected.id
                                  : null
                            }
                            justCreatedKey={justCreatedId}
                            density={density}
                            ariaLabel={gt("gate.group.sectionCustomTitle")}
                            draft={draftCardNode}
                            onOpen={(item) => {
                              setJustCreatedId(null);
                              ctrl.handleSelectGateway(item);
                            }}
                          />
                        ) : (
                          <p className="gate-group-section-empty">{gt("gate.group.sectionCustomEmpty")}</p>
                        )}
                      </section>
                    )}

                    {showDefaultSection && (
                      <section className="gate-group-section" data-group-section="default">
                        <div className="gate-group-section-head">
                          <h3 className="gate-group-section-title">{gt("gate.group.sectionDefaultTitle")}</h3>
                          <span className="gate-group-section-count">{visibleDefaultGroups.length}</span>
                        </div>
                        <p className="gate-group-section-sub">{gt("gate.group.sectionDefaultSub")}</p>
                        {visibleDefaultGroups.length > 0 ? (
                          <WorkbenchList
                            items={visibleDefaultGroups}
                            getKey={(item) => item.id}
                            card={(item) =>
                              buildDefaultModelGroupCardProps(
                                item,
                                allGateways,
                                ctrl.adapters,
                                locale,
                                () => {
                                  setJustCreatedId(null);
                                  ctrl.handleSelectGateway(item);
                                },
                              )
                            }
                            selectedKey={
                              isCreatingHere
                                ? null
                                : effectiveSelected && effectiveSelected.entryKind !== "group"
                                  ? effectiveSelected.id
                                  : null
                            }
                            density={density}
                            ariaLabel={gt("gate.group.sectionDefaultTitle")}
                            onOpen={(item) => {
                              setJustCreatedId(null);
                              ctrl.handleSelectGateway(item);
                            }}
                          />
                        ) : (
                          <p className="gate-group-section-empty">{gt("gate.group.sectionDefaultEmpty")}</p>
                        )}
                      </section>
                    )}
                  </div>
                )
              ) : (
                <WorkbenchList
                  items={visibleItems}
                  getKey={(item) => item.id}
                  card={(item) =>
                    buildGatewayCardProps(
                      item,
                      allGateways,
                      ctrl.networkRouting,
                      ctrl.adapters,
                      locale,
                      () => {
                        setJustCreatedId(null);
                        ctrl.handleSelectGateway(item);
                      },
                    )
                  }
                  selectedKey={isCreatingHere ? null : (effectiveSelected?.id ?? null)}
                  justCreatedKey={justCreatedId}
                  density={density}
                  ariaLabel={gt("gate.catalog.listAria", { title: meta.title })}
                  draft={draftCardNode}
                  onOpen={(item) => {
                    setJustCreatedId(null);
                    ctrl.handleSelectGateway(item);
                  }}
                  empty={
                    kindItems.length > 0 ? (
                      <EmptyState
                        center
                        title={gt("gate.catalog.noMatchTitle", { title: meta.title })}
                        text={gt("gate.catalog.noMatchText")}
                      />
                    ) : (
                      <EmptyState
                        center
                        title={gt("gate.catalog.noneTitle", { title: meta.title })}
                        text={gt("gate.catalog.noneText", { action: meta.createLabel })}
                        actions={
                          entryKind === "provider" && onOpenMarket ? (
                            <Button
                              size="small"
                              data-action="open-provider-market"
                              onClick={onOpenMarket}
                            >
                              <span>{gt("gate.market.installFromMarket")}</span>
                            </Button>
                          ) : undefined
                        }
                      />
                    )
                  }
                />
              )}
            </div>
          }
          detail={
            showDetail ? (
              isDefaultGroupSelected && effectiveSelected ? (
                <DefaultModelGroupDetail
                  active={active}
                  provider={effectiveSelected}
                  allGateways={allGateways}
                  adapters={ctrl.adapters}
                  diagnostics={proxy.diagnostics ?? []}
                  proxyStatus={proxy}
                  testResult={ctrl.testResult}
                  onDismissTestResult={ctrl.clearTestResult}
                  testing={ctrl.testing}
                  quotaRefreshing={ctrl.quotaRefreshing}
                  diagnosticsLoading={initialLoading}
                  inspectorRef={inspectorRef}
                  onBack={tier === "mobile" ? () => ctrl.setMobileView("list") : undefined}
                  onTest={() => void ctrl.handleTest()}
                  onRefreshQuota={() => ctrl.handleRefreshQuota()}
                  onDeriveCustomGroup={(provider) => onDeriveCustomGroup?.(provider)}
                  onEditProvider={(provider) => onEditUnderlyingProvider?.(provider)}
                  onOpenGlobalProxy={onOpenProxyTab}
                  onOpenUsageTab={onOpenUsageTab}
                  onStatus={ctrl.setStatus}
                  onHealthResetDone={() => {
                    ctrl.setActionNotice(null);
                    const msg = gt("gate.ctrl.healthReset");
                    toast.push({ tone: "ok", text: msg });
                    ctrl.setStatus(msg);
                    void ctrl.refresh(true);
                  }}
                  onCooldownExpired={ctrl.handleCooldownExpired}
                  onHealthError={(message) => {
                    ctrl.setActionNotice({ tone: "error", text: message });
                    ctrl.setStatus(message, true);
                  }}
                />
              ) : (
              <GatewayDetail
                active={active}
                secretResetTick={ctrl.secretResetTick}
                editorKey={`${ctrl.editorGen}-${isCreatingHere ? `new-${ctrl.draft.entryKind}` : (effectiveSelected?.id ?? "")}`}
                creating={isCreatingHere}
                createExiting={ctrl.createExiting}
                justCreated={Boolean(effectiveSelected && justCreatedId === effectiveSelected.id)}
                selected={effectiveSelected}
                allGateways={allGateways}
                allUserTags={ctrl.allUserTags}
                draft={ctrl.draft}
                dirty={ctrl.dirty}
                deletedExternally={ctrl.deletedExternally}
                externalConflict={ctrl.externalConflict}
                onAdoptExternal={ctrl.handleAdoptExternalGateway}
                onKeepLocalOverExternal={ctrl.handleKeepLocalOverExternal}
                onSaveDeletedAsNew={ctrl.handleSaveDeletedAsNew}
                onDiscardDeleted={ctrl.handleDiscardDeleted}
                backendGroupError={ctrl.backendGroupError}
                sectionDirty={ctrl.sectionDirty}
                draftChangeToken={ctrl.draftChangeToken}
                routing={ctrl.networkRouting}
                adapters={ctrl.adapters}
                subscriptionTargets={ctrl.subscriptionTargets}
                subscriptionStatus={ctrl.subscriptionStatus}
                subscriptionLoading={ctrl.subscriptionLoading}
                subscriptionBusy={ctrl.subscriptionBusy}
                onSubscriptionStart={() => void ctrl.handleSubscriptionStart()}
                onSubscriptionCancel={() => void ctrl.handleSubscriptionCancel()}
                onSubscriptionLogout={() => void ctrl.handleSubscriptionLogout()}
                diagnostics={proxy.diagnostics ?? []}
                proxyStatus={proxy}
                testResult={ctrl.testResult}
                onDismissTestResult={ctrl.clearTestResult}
                saving={ctrl.saving}
                testing={ctrl.testing}
                testingProtocol={ctrl.testingProtocol}
                quotaRefreshing={ctrl.quotaRefreshing}
                quotaRefreshingIds={ctrl.quotaRefreshingIds}
                diagnosticsLoading={initialLoading}
                onRefreshQuota={() => ctrl.handleRefreshQuota()}
                onRefreshProviderQuota={(providerId) => ctrl.handleRefreshProviderQuota(providerId)}
                onRefreshPoolProviders={(providerIds) => ctrl.handleRefreshPoolProviders(providerIds)}
                apiKeyEditSeq={ctrl.apiKeyEditSeq}
                proxyCredEditSeq={ctrl.proxyCredEditSeq}
                presetResetTick={ctrl.presetResetTick}
                inspectorRef={inspectorRef}
                onOpenGlobalProxy={onOpenProxyTab}
                onOpenUsageTab={onOpenUsageTab}
                onBack={
                  tier === "mobile"
                    ? () => {
                        if (isCreatingHere) {
                          ctrl.withDiscardGuard(() => {
                            pendingFlipRef.current = null;
                            ctrl.cancelCreate(() => ctrl.setMobileView("list"));
                          });
                          return;
                        }
                        ctrl.setMobileView("list");
                      }
                    : undefined
                }
                onCancelCreate={isCreatingHere ? requestCancelCreate : undefined}
                onReset={ctrl.handleResetDraft}
                onTest={(proto) => void ctrl.handleTest(proto)}
                onSave={handleSaveDetail}
                onOpenPublish={
                  onOpenPublish && effectiveSelected && effectiveSelected.entryKind !== "external"
                    ? () => onOpenPublish(effectiveSelected)
                    : undefined
                }
                onDelete={() =>
                  ctrl.withDiscardGuard(() => {
                    if (!effectiveSelected || effectiveSelected.entryKind === "external") return;
                    ctrl.setDeleteTarget(effectiveSelected);
                  })
                }
                onDraftChange={ctrl.handleDraftChange}
                onAdapterChange={ctrl.handleAdapterChange}
                onSelectPreset={ctrl.handleSelectPreset}
                onSelectSubscriptionPreset={ctrl.handleSelectSubscriptionPreset}
                onSwitchSourceMode={ctrl.handleSwitchSourceMode}
                onOpenAdapterLibrary={entryKind === "provider" ? onOpenAdapterLibrary : undefined}
                collectRemoteDraft={ctrl.collectRemoteDraft}
                onModelsFetched={ctrl.handleModelsFetched}
                onPickDefault={ctrl.handlePickDefault}
                onPickMapping={ctrl.handlePickMapping}
                onAutoAssignModels={ctrl.handleAutoAssignModels}
                onViewDefaultGroup={onViewDefaultGroup}
                onDeriveCustomGroup={onDeriveCustomGroup}
                onStatus={ctrl.setStatus}
                onHealthResetDone={() => {
                  ctrl.setActionNotice(null);
                  const msg = gt("gate.ctrl.healthReset");
                  toast.push({ tone: "ok", text: msg });
                  ctrl.setStatus(msg);
                  void ctrl.refresh(true);
                }}
                onCooldownExpired={ctrl.handleCooldownExpired}
                onHealthError={(message) => {
                  ctrl.setActionNotice({ tone: "error", text: message });
                  ctrl.setStatus(message, true);
                }}
              />
              )
            ) : (
              <div className="gate-empty-center">
                <EmptyState
                  center
                  title={meta.emptyTitle}
                  text={meta.emptyText}
                  actions={
                    <>
                      <Button
                        size="small"
                        variant="primary"
                        data-action={meta.createAction}
                        onClick={() => onStartNew(entryKind)}
                      >
                        <svg className="icon" aria-hidden="true"><use href="#i-plus" /></svg>
                        <span>{meta.createLabel}</span>
                      </Button>
                      {entryKind === "provider" && onOpenMarket && (
                        <Button
                          size="small"
                          data-action="open-provider-market"
                          onClick={onOpenMarket}
                        >
                          <svg className="icon" aria-hidden="true"><use href="#i-store" /></svg>
                          <span>{gt("gate.market.installFromMarket")}</span>
                        </Button>
                      )}
                    </>
                  }
                />
              </div>
            )
          }
        />
      </div>

      {entryKind === "provider" && (
        <ProviderMergeDialog
          open={dupMergeOpen && providerMergeCandidates.length > 0}
          candidates={providerMergeCandidates}
          allGateways={allGateways}
          onClose={() => setDupMergeOpen(false)}
          onMerged={(result) => {
            setDupMergeOpen(false);
            const migratedKeys = result.migratedExportKeyIds?.length ?? 0;
            toast.push({
              tone: "ok",
              title: gt("gate.dupMerge.toastTitle"),
              text:
                migratedKeys > 0
                  ? gt("gate.dupMerge.toastTextWithKeys", {
                      name: result.gateway.name,
                      sources: result.mergedSourceIds.length,
                      identities: result.updatedIdentityIds.length,
                      groups: result.updatedGroupIds.length,
                      keys: migratedKeys,
                    })
                  : gt("gate.dupMerge.toastText", {
                      name: result.gateway.name,
                      sources: result.mergedSourceIds.length,
                      identities: result.updatedIdentityIds.length,
                      groups: result.updatedGroupIds.length,
                    }),
            });
            void ctrl.handleMergedProviders(result);
          }}
        />
      )}

      {flipGhost && (
        <PopoverPortal>
          <div ref={flipGhostWrapRef} style={{ display: "contents" }}>
            <PaperDraftCard
              ghost
              variant={density}
              title={flipGhost.name}
              meta={flipGhost.meta}
              leading={<Avatar name={flipGhost.name} size="m" tone={draftTone} />}
              style={{
                left: `${flipGhost.from.left}px`,
                top: `${flipGhost.from.top}px`,
                width: `${flipGhost.from.width}px`,
                height: `${flipGhost.from.height}px`,
              }}
            />
          </div>
        </PopoverPortal>
      )}
    </div>
  );
}
