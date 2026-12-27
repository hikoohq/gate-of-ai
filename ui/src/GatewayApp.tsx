import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GatewayEntryKind } from "@hikoo-core/ai-scroll-spec";
import {
  MarketPanel,
  Button,
  ConfirmDialog,
  GuideTriggerButton,
  IdentityWorkbench,
  openMarketPublishOverlay,
  PaperTabs,
  PaperToastProvider,
  ProgressiveGuidePanel,
  StandaloneSettingsPanel,
  SubPageShell,
  useHostSurface,
  usePaperToast,
  usePersistedSubView,
  useProgressiveGuideState,
  useUiBridge,
  useUiEvent,
  useUiLocale,
  type GuideStep,
  type IdentityQuickLaunchResult,
  type IdentityWorkbenchFocusRequest,
  type PaperTabItem,
  type UsageDimensionGroupBy,
} from "@hikoo-core/ai-weaver-ui/react";
import { CliWorkbench } from "@hikoo-core/ai-weaver-ui/terminal";
import { DeleteGatewayDrawer } from "./components/DeleteGatewayDrawer.js";
import { GatewayCatalogTab } from "./components/GatewayCatalogTab.js";
import { KeyReuseConfirmDialog } from "./components/KeyReuseConfirmDialog.js";
import { LocalAdapterLibraryDialog, type AdapterLibraryLaunchMode } from "./components/LocalAdapterLibraryDialog.js";
import { ProxyTabView } from "./components/ProxyTabView.js";
import { UsageDiagnosticsTabView } from "./components/UsageDiagnosticsTabView.js";
import type { GatewayUsageRange } from "../../src/contract.js";
import type { GatewayListItem } from "./gateway-draft.js";
import { gt } from "./i18n.js";
import { useGatewayController } from "./useGatewayController.js";

type GateTabId = "providers" | "groups" | "proxy" | "usage" | "identities" | "cli-workbench" | "settings";
type GateMarketView = "closed" | "open";
const GATE_TABS: readonly GateTabId[] = ["providers", "groups", "proxy", "usage", "identities", "cli-workbench", "settings"];
const GATE_MARKET_VIEWS: readonly GateMarketView[] = ["closed", "open"];

export function GatewayApp() {
  return (
    <PaperToastProvider>
      <GatewayAppInner />
    </PaperToastProvider>
  );
}

function GatewayAppInner() {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const surface = useHostSurface();
  const toast = usePaperToast();
  const [tab, setTab] = usePersistedSubView<GateTabId>("hikoo.subview.gate.tab", GATE_TABS, "providers");
  const [marketOpen, setMarketOpen] = usePersistedSubView<GateMarketView>("hikoo.subview.gate.market", GATE_MARKET_VIEWS, "closed");
  const [identityFocus, setIdentityFocus] = useState<IdentityWorkbenchFocusRequest | null>(null);
  const handleOpenPendingIdentity = useCallback(
    (identityId: string) => {
      const targetId = identityId.trim();
      if (!targetId) return;
      if (surface === "standalone") {
        setMarketOpen("closed");
        setIdentityFocus((prev) => ({ seq: (prev?.seq ?? 0) + 1, ref: { identity: targetId } }));
        setTab("identities");
        return;
      }
      void bridge
        ?.invoke("shell.navigate", { pageId: "plugin-hikoo-path-of-ai", itemId: targetId })
        .catch(() => undefined);
    },
    [bridge, setMarketOpen, setTab, surface],
  );
  const [viewVisible, setViewVisible] = useState(
    () => typeof document === "undefined" || document.documentElement.dataset.spViewHidden !== "true",
  );
  const [documentHidden, setDocumentHidden] = useState(
    () => typeof document !== "undefined" && document.hidden === true,
  );
  const pageVisible = viewVisible && !documentHidden;
  const ctrl = useGatewayController({
    visible: pageVisible,
    autoQuotaActive: marketOpen === "closed" && (tab === "providers" || tab === "groups" || tab === "usage"),
    onOpenIdentity: handleOpenPendingIdentity,
  });
  const { handleShellVisibility, handleDocumentHidden } = ctrl;
  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = () => {
      const hidden = document.hidden === true;
      setDocumentHidden(hidden);
      handleDocumentHidden(hidden);
    };
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, [handleDocumentHidden]);
  const [proxyDirty, setProxyDirty] = useState(false);
  const [pendingProxyDiscard, setPendingProxyDiscard] = useState<(() => void) | null>(null);
  const [proxyResetSeq, setProxyResetSeq] = useState(0);
  const [usageJump, setUsageJump] = useState<{
    gatewayId?: string;
    workspaceId?: string;
    groupBy?: UsageDimensionGroupBy;
    range?: GatewayUsageRange;
    seq: number;
  }>({ seq: 0 });
  const [adapterLibraryLaunch, setAdapterLibraryLaunch] = useState<AdapterLibraryLaunchMode | null>(null);
  const [cliRunningCount, setCliRunningCount] = useState(0);
  const [cliFocusTerminalId, setCliFocusTerminalId] = useState<string | null>(null);
  const proxyDirtyRef = useRef(false);
  proxyDirtyRef.current = proxyDirty;
  const proxy = ctrl.listState.proxy;

  useUiEvent<{ visible?: unknown }>("shell.visibility", (payload) => {
    if (payload && typeof payload === "object" && typeof payload.visible === "boolean") {
      setViewVisible(payload.visible);
      handleShellVisibility(payload.visible);
    }
  });

  const withAnyDiscardGuard = useCallback(
    (next: () => void) => {
      if (tab === "proxy" && proxyDirtyRef.current) {
        setPendingProxyDiscard(() => next);
        return;
      }
      ctrl.withDiscardGuard(next);
    },
    [ctrl, tab],
  );

  const handleConfirmProxyDiscard = useCallback(() => {
    const action = pendingProxyDiscard;
    setPendingProxyDiscard(null);
    setProxyDirty(false);
    setProxyResetSeq((n) => n + 1);
    action?.();
  }, [pendingProxyDiscard]);

  const applyTabChange = useCallback(
    (next: GateTabId) => {
      setMarketOpen("closed");
      setTab(next);
      ctrl.setStatus("");
      if (next === "providers" || next === "groups") {
        const targetKind: GatewayEntryKind = next === "groups" ? "group" : "provider";
        const hasDetailHere =
          (ctrl.creating && ctrl.draft.entryKind === targetKind) ||
          (!ctrl.creating &&
            Boolean(ctrl.selected) &&
            (targetKind === "group"
              ? ctrl.selected?.entryKind !== "external"
              : ctrl.selected?.entryKind !== "group"));
        if (!hasDetailHere) ctrl.setMobileView("list");
      }
      if (next === "usage") {
        ctrl.setUsageRefreshSeq((n) => n + 1);
        void ctrl.refresh(false);
      }
    },
    [ctrl, setMarketOpen, setTab],
  );

  const openMarketSubPage = useCallback(() => {
    const enter = () => {
      setTab("providers");
      setMarketOpen("open");
    };
    if (tab === "proxy" && proxyDirtyRef.current) {
      withAnyDiscardGuard(enter);
      return;
    }
    if ((tab === "providers" || tab === "groups") && ctrl.creating) {
      ctrl.withDiscardGuard(() => {
        ctrl.cancelCreate(enter);
      });
      return;
    }
    withAnyDiscardGuard(enter);
  }, [ctrl, setMarketOpen, setTab, tab, withAnyDiscardGuard]);

  const handleTabChange = useCallback(
    (nextId: string) => {
      if (nextId === "cloudstone" || nextId === "market") {
        openMarketSubPage();
        return;
      }
      const next = nextId as GateTabId;
      if (next === tab && marketOpen === "closed") return;
      if (tab === "proxy" && proxyDirtyRef.current) {
        withAnyDiscardGuard(() => applyTabChange(next));
        return;
      }
      if ((tab === "providers" || tab === "groups") && ctrl.creating) {
        ctrl.withDiscardGuard(() => {
          ctrl.cancelCreate(() => applyTabChange(next));
        });
        return;
      }
      applyTabChange(next);
    },
    [applyTabChange, ctrl, marketOpen, openMarketSubPage, tab, withAnyDiscardGuard],
  );

  const startNew = useCallback(
    (kind: GatewayEntryKind) => {
      const targetTab: GateTabId = kind === "group" ? "groups" : "providers";
      if (marketOpen === "closed" && tab === targetTab && ctrl.creating && ctrl.draft.entryKind === kind && !ctrl.createExiting) {
        if (ctrl.desktopMode === "list") ctrl.setDesktopMode("split");
        ctrl.setMobileView("detail");
        return;
      }
      withAnyDiscardGuard(() => {
        setMarketOpen("closed");
        setTab(targetTab);
        ctrl.openEditor(undefined, kind);
      });
    },
    [ctrl, marketOpen, setMarketOpen, setTab, tab, withAnyDiscardGuard],
  );

  const handleJumpProviderFromProxy = useCallback(
    (gw: GatewayListItem) => {
      withAnyDiscardGuard(() => {
        setMarketOpen("closed");
        setTab("providers");
        ctrl.handleSelectGateway(gw);
      });
    },
    [ctrl, setMarketOpen, setTab, withAnyDiscardGuard],
  );

  const handleOpenUsageTab = useCallback(
    (gatewayId?: string) => {
      withAnyDiscardGuard(() => {
        setUsageJump((prev) => ({ gatewayId, seq: prev.seq + 1 }));
        applyTabChange("usage");
      });
    },
    [applyTabChange, withAnyDiscardGuard],
  );

  const handleOpenPublish = useCallback(
    (gw: GatewayListItem) => {
      if (surface === "standalone" || gw.entryKind === "group" || gw.entryKind === "external") return;
      withAnyDiscardGuard(() => {
        void openMarketPublishOverlay(bridge, {
          mode: "provider_preset",
          localId: gw.id,
          allowedTypes: ["provider_preset"],
          returnPageId: "plugin-hikoo-gate-of-ai",
          onFallback: () => {
            const msg = gt("gate.publish.overlayUnavailable");
            ctrl.setStatus(msg, true);
            toast.push({ tone: "warn", text: msg });
          },
        });
      });
    },
    [bridge, ctrl, surface, toast, withAnyDiscardGuard],
  );

  const handleJumpLocalGateway = useCallback(
    (gw: GatewayListItem) => {
      withAnyDiscardGuard(() => {
        setMarketOpen("closed");
        setTab(gw.entryKind === "group" ? "groups" : "providers");
        ctrl.handleSelectGateway(gw);
      });
    },
    [ctrl, setMarketOpen, setTab, withAnyDiscardGuard],
  );

  const handleViewDefaultGroup = useCallback(
    (provider: GatewayListItem) => {
      withAnyDiscardGuard(() => {
        setMarketOpen("closed");
        setTab("groups");
        ctrl.handleSelectGateway(provider);
      });
    },
    [ctrl, setMarketOpen, setTab, withAnyDiscardGuard],
  );

  const handleDeriveCustomGroup = useCallback(
    (provider: GatewayListItem) => {
      withAnyDiscardGuard(() => {
        setMarketOpen("closed");
        setTab("groups");
        ctrl.startDerivedGroup(provider);
      });
    },
    [ctrl, setMarketOpen, setTab, withAnyDiscardGuard],
  );

  const handleEditUnderlyingProvider = useCallback(
    (provider: GatewayListItem) => {
      withAnyDiscardGuard(() => {
        setMarketOpen("closed");
        setTab("providers");
        ctrl.handleSelectGateway(provider);
      });
    },
    [ctrl, setMarketOpen, setTab, withAnyDiscardGuard],
  );

  useUiEvent<{ itemId?: string; tab?: string; workspaceId?: string; action?: string }>("shell.focus", (focus) => {
    if (focus?.tab === "market" || focus?.tab === "cloudstone") {
      openMarketSubPage();
      return;
    }
    if (focus?.tab === "usage") {
      const targetWorkspaceId = focus.workspaceId?.trim() || undefined;
      const actionRangeMatch = focus.action?.trim().match(/^range:(today|24h|7d|30d|90d)$/);
      const targetRange: GatewayUsageRange | undefined = actionRangeMatch
        ? (actionRangeMatch[1] as GatewayUsageRange)
        : targetWorkspaceId
          ? "90d"
          : undefined;
      withAnyDiscardGuard(() => {
        setUsageJump((prev) => ({
          gatewayId: focus.itemId?.trim() || undefined,
          workspaceId: targetWorkspaceId,
          groupBy: targetWorkspaceId ? "member" : undefined,
          range: targetRange,
          seq: prev.seq + 1,
        }));
        applyTabChange("usage");
      });
      return;
    }
    if (focus?.tab === "providers" || focus?.tab === "groups" || focus?.tab === "proxy") {
      if (!focus.itemId) {
        handleTabChange(focus.tab);
        return;
      }
    }
    const targetId = focus?.itemId;
    if (!targetId) return;
    const found = ctrl.listState.gateways.find((g) => g.id === targetId);
    if (found) {
      handleJumpLocalGateway(found);
    } else {
      setMarketOpen("closed");
      void ctrl.refresh(false, [targetId]);
    }
  });

  const tabs: PaperTabItem[] = [
    {
      id: "providers",
      label: gt("gate.tab.providers"),
      icon: <svg className="icon" aria-hidden="true"><use href="#i-server" /></svg>,
      content: (
        <GatewayCatalogTab
          entryKind="provider"
          active={viewVisible && marketOpen === "closed" && tab === "providers"}
          ctrl={ctrl}
          onStartNew={startNew}
          onOpenMarket={openMarketSubPage}
          onOpenProxyTab={() => handleTabChange("proxy")}
          onOpenUsageTab={handleOpenUsageTab}
          onOpenPublish={surface !== "standalone" ? handleOpenPublish : undefined}
          onOpenAdapterLibrary={setAdapterLibraryLaunch}
          onViewDefaultGroup={handleViewDefaultGroup}
          onDeriveCustomGroup={handleDeriveCustomGroup}
        />
      ),
    },
    {
      id: "groups",
      label: gt("gate.tab.groups"),
      icon: <svg className="icon" aria-hidden="true"><use href="#i-layers" /></svg>,
      content: (
        <GatewayCatalogTab
          entryKind="group"
          active={viewVisible && marketOpen === "closed" && tab === "groups"}
          ctrl={ctrl}
          onStartNew={startNew}
          onOpenProxyTab={() => handleTabChange("proxy")}
          onOpenUsageTab={handleOpenUsageTab}
          onOpenAdapterLibrary={setAdapterLibraryLaunch}
          onDeriveCustomGroup={handleDeriveCustomGroup}
          onEditUnderlyingProvider={handleEditUnderlyingProvider}
          onOpenIdentity={handleOpenPendingIdentity}
        />
      ),
    },
    {
      id: "proxy",
      label: gt("gate.tab.proxy"),
      icon: <svg className="icon" aria-hidden="true"><use href="#i-globe" /></svg>,
      content: (
        <ProxyTabView
          active={marketOpen === "closed" && tab === "proxy"}
          revealActive={viewVisible && marketOpen === "closed" && tab === "proxy"}
          secretResetTick={ctrl.secretResetTick}
          resetSeq={proxyResetSeq}
          proxyStatus={proxy}
          routing={ctrl.networkRouting}
          routingLoaded={ctrl.networkRoutingLoaded}
          routingError={ctrl.networkRoutingError}
          onRetryRouting={() => void ctrl.refreshNetworkRouting()}
          egressPresets={ctrl.egressPresets}
          gateways={ctrl.listState.gateways}
          gatewaysLoading={!ctrl.loadedOnce}
          nodeTags={ctrl.listState.nodeTags ?? {}}
          onProxyStatusChange={ctrl.handleProxyStatusUpdated}
          onRoutingSaved={ctrl.handleNetworkRoutingSaved}
          onJumpProvider={handleJumpProviderFromProxy}
          onDirtyChange={setProxyDirty}
        />
      ),
    },
    {
      id: "usage",
      label: gt("gate.tab.usage"),
      icon: <svg className="icon" aria-hidden="true"><use href="#i-activity" /></svg>,
      content: (
        <UsageDiagnosticsTabView
          gateways={ctrl.listState.gateways}
          proxyStatus={proxy}
          initialGatewayId={usageJump.gatewayId}
          initialWorkspaceId={usageJump.workspaceId}
          initialGroupBy={usageJump.groupBy}
          initialRange={usageJump.range}
          jumpSeq={usageJump.seq}
          usageRefreshSeq={ctrl.usageRefreshSeq}
          refreshing={ctrl.refreshing}
          initialLoading={!ctrl.loadedOnce}
          onRefresh={() => void ctrl.refresh(false)}
          onStatus={ctrl.setStatus}
        />
      ),
    },
    {
      id: "identities",
      label: gt("gate.tab.identities"),
      icon: <svg className="icon" aria-hidden="true"><use href="#i-id-card" /></svg>,
      align: "end",
      standaloneOnly: true,
      content: (
        <div className="paper-scroll-body gate-panel-body gate-panel-body--workbench">
          <div className="sp-instrument gate-instrument">
            <IdentityWorkbench
              surface="standalone"
              active={tab === "identities"}
              focusRequest={identityFocus}
              onLaunched={(result: IdentityQuickLaunchResult) => {
                if (result.mode === "desktop") {
                  const name = result.identityName || result.identityRef.identity || result.identityRef.harness || "Desktop";
                  ctrl.setStatus(
                    result.directoryApplied === false
                      ? gt("gate.launch.desktopMainDone", { name })
                      : gt("gate.launch.desktopDone", { name }),
                  );
                  return;
                }
                if (result.mode !== "embedded") return;
                if (surface === "standalone") {
                  if (result.terminalId) setCliFocusTerminalId(result.terminalId);
                  setTab("cli-workbench");
                } else {
                  void bridge
                    ?.invoke("shell.navigate", {
                      pageId: "cli-workbench",
                      ...(result.terminalId ? { itemId: result.terminalId } : {}),
                    })
                    .catch(() => undefined);
                }
              }}
            />
          </div>
        </div>
      ),
    },
    {
      id: "cli-workbench",
      label: gt("gate.tab.cliWorkbench"),
      icon: <svg className="icon" aria-hidden="true"><use href="#i-terminal" /></svg>,
      badge: cliRunningCount > 0 ? cliRunningCount : undefined,
      align: "end",
      standaloneOnly: true,
      content: (
        <div className="gate-panel-body gate-panel-body--cli">
          <CliWorkbench
            surface="standalone"
            active={tab === "cli-workbench"}
            focusTerminalId={cliFocusTerminalId}
            onRunningCountChange={setCliRunningCount}
            onOpenIdentities={() => setTab("identities")}
          />
        </div>
      ),
    },
    {
      id: "settings",
      label: gt("gate.tab.settings"),
      icon: <svg className="icon" aria-hidden="true"><use href="#i-sliders" /></svg>,
      align: "end",
      standaloneOnly: true,
      content: <StandaloneSettingsPanel className="gate-panel-body" />,
    },
  ];

  const gateEmpty = ctrl.lastSync !== null && ctrl.listState.gateways.length === 0;
  const guide = useProgressiveGuideState("hikoo.guide.gate", gateEmpty);

  const firstGateway = ctrl.listState.gateways[0] ?? null;
  const guideSteps = useMemo<GuideStep[]>(
    () => [
      {
        id: "provider",
        title: gt("gate.guide.s.provider.title"),
        detail: gt("gate.guide.s.provider.detail"),
        status: ctrl.providerCount > 0 || ctrl.groupCount > 0 ? "ready" : "pending",
        actionLabel: gt("gate.guide.s.provider.action"),
        onAction: () => startNew("provider"),
      },
      {
        id: "export",
        title: gt("gate.guide.s.export.title"),
        detail: gt("gate.guide.s.export.detail"),
        status: firstGateway ? "ready" : "pending",
        actionLabel: gt("gate.guide.s.export.action"),
        onAction: () => {
          if (firstGateway) handleJumpLocalGateway(firstGateway);
          else handleTabChange("providers");
        },
      },
      {
        id: "proxy",
        title: gt("gate.guide.s.proxy.title"),
        detail: gt("gate.guide.s.proxy.detail"),
        status: ctrl.networkRouting.nodes.length > 0 ? "ready" : "pending",
        actionLabel: gt("gate.guide.s.proxy.action"),
        onAction: () => handleTabChange("proxy"),
      },
    ],
    [ctrl.groupCount, ctrl.networkRouting.nodes.length, ctrl.providerCount, firstGateway, handleJumpLocalGateway, handleTabChange, locale, startNew],
  );

  const guideBand = guide.open ? (
    <ProgressiveGuidePanel
      storageKey="hikoo.guide.gate"
      title={gt("gate.guide.title")}
      subtitle={gt("gate.guide.subtitle")}
      open={guide.open}
      onOpenChange={guide.setOpen}
      hideCollapsedBar
      compact
      questions={[]}
      steps={guideSteps}
    />
  ) : null;

  const tabsWithGuide = tabs.map((item) => ({
    ...item,
    content: (
      <>
        {tab === item.id ? guideBand : null}
        {item.content}
      </>
    ),
  }));

  return (
    <>
      <main
        className="gate-root"
        id="gate-page"
        data-dialog-inert-root=""
      >
        {marketOpen === "open" ? (
          <SubPageShell
            className="gate-market-subpage"
            backLabel={gt("gate.market.backToProviders")}
            onBack={() => setMarketOpen("closed")}
            title={gt("gate.market.subpageTitle")}
          >
            <MarketPanel
              bookmark="gate"
              active={viewVisible && marketOpen === "open"}
              surface={surface}
              onInstalled={async ({ target }) => {
                const ids = target.targets.filter((item) => item.kind === "gateway").map((item) => item.id);
                if (!ids.length) throw new Error(gt("gate.market.noReceiptTarget"));
                try {
                  await ctrl.refresh(false, ids);
                } catch {
                  const warn = gt("gate.market.installRefreshWarn");
                  ctrl.setStatus(warn, true);
                  ctrl.setActionNotice({ tone: "warn", text: warn });
                }
              }}
              onViewLocal={(target) => {
                const local = ctrl.listState.gateways.find((gateway) => gateway.id === target.id);
                if (target.kind === "gateway" && local) handleJumpLocalGateway(local);
              }}
              onUninstallLocal={async (target) => {
                if (!bridge || target.kind !== "gateway") return;
                await bridge.invoke("market.uninstall", { type: "provider_preset", localId: target.id });
                if (ctrl.selected?.id === target.id) {
                  ctrl.clearSelection();
                }
                try {
                  await ctrl.refresh(false, undefined, { throwOnError: true });
                } catch {
                  const warn = gt("gate.market.uninstallRefreshWarn", { id: target.id });
                  ctrl.setStatus(warn, true);
                  ctrl.setActionNotice({ tone: "warn", text: warn });
                }
              }}
              renderPostInstallActions={(pkg) => {
                const gatewayTargets = pkg.targets.filter((item) => item.kind === "gateway");
                return (
                  <>
                    {gatewayTargets.map((target) => (
                      <Button
                        key={`gate-local-${target.id}`}
                        size="small"
                        variant="primary"
                        onClick={() => {
                          const local = ctrl.listState.gateways.find((gateway) => gateway.id === target.id);
                          if (local) {
                            handleJumpLocalGateway(local);
                          } else {
                            withAnyDiscardGuard(() => {
                              setMarketOpen("closed");
                              setTab("providers");
                              void ctrl.refresh(false, [target.id]);
                            });
                          }
                        }}
                      >
                        {gt("gate.market.configureLocal") || "前往网关配置密钥并启用"}
                      </Button>
                    ))}
                    {surface !== "standalone" && (
                      <Button
                        size="small"
                        variant="quiet"
                        onClick={() => {
                          void bridge?.invoke("shell.navigate", { pageId: "written-chat", section: "chat" }).catch(() => undefined);
                        }}
                      >
                        {gt("gate.market.goChat") || "去对话中使用"}
                      </Button>
                    )}
                  </>
                );
              }}
            />
          </SubPageShell>
        ) : (
          <PaperTabs
            className="gate-tabgroup"
            ariaLabel={gt("gate.tab.navLabel")}
            tabs={tabsWithGuide}
            activeId={tab}
            onChange={handleTabChange}
            trailing={<GuideTriggerButton open={guide.open} onToggle={guide.toggle} attention={gateEmpty} />}
          />
        )}
      </main>

      <DeleteGatewayDrawer
        target={ctrl.deleteTarget}
        busy={ctrl.deleting}
        onClose={() => {
          ctrl.setDeleteTarget(null);
        }}
        onConfirm={() => void ctrl.handleConfirmDelete()}
      />

      <ConfirmDialog
        open={Boolean(ctrl.pendingDiscard)}
        title={ctrl.creating ? gt("gate.discard.titleCreate") : gt("gate.discard.titleEdit")}
        text={ctrl.creating ? gt("gate.discard.textCreate") : gt("gate.discard.textEdit")}
        confirmLabel={ctrl.creating ? gt("gate.discard.confirmCreate") : gt("gate.discard.confirmEdit")}
        cancelLabel={gt("gate.discard.cancel")}
        danger
        onCancel={() => ctrl.setPendingDiscard(null)}
        onConfirm={ctrl.confirmDiscard}
      />

      <ConfirmDialog
        open={Boolean(pendingProxyDiscard)}
        title={gt("gate.discard.titleEdit")}
        text={gt("gate.discard.textProxy")}
        confirmLabel={gt("gate.discard.confirmEdit")}
        cancelLabel={gt("gate.discard.cancel")}
        danger
        onCancel={() => setPendingProxyDiscard(null)}
        onConfirm={handleConfirmProxyDiscard}
      />

      <KeyReuseConfirmDialog
        open={Boolean(ctrl.pendingKeyReuseConfirm)}
        details={ctrl.pendingKeyReuseConfirm?.details ?? null}
        adapters={ctrl.adapters}
        busy={ctrl.saving}
        onCancel={ctrl.handleCancelKeyReuse}
        onConfirm={() => void ctrl.handleConfirmKeyReuse()}
      />

      <LocalAdapterLibraryDialog
        launch={adapterLibraryLaunch}
        adapters={ctrl.adapters}
        onClose={() => setAdapterLibraryLaunch(null)}
        onAdapterSaved={ctrl.handleLocalAdapterSaved}
        onAdapterDeleted={ctrl.handleLocalAdapterDeleted}
        onIssuesUpdated={ctrl.setLocalAdapterIssues}
      />
    </>
  );
}
