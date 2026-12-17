import { useCallback, useMemo, useRef, useState } from "react";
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
  StatusBar,
  useHostSurface,
  usePaperToast,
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
import {
  globalProxySummaryText,
  type GatewayListItem,
} from "./gateway-draft.js";
import { gt } from "./i18n.js";
import { useGatewayController } from "./useGatewayController.js";

type GateTabId = "providers" | "groups" | "proxy" | "usage" | "market" | "identities" | "cli-workbench" | "settings";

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
  const [tab, setTab] = useState<GateTabId>("providers");
  const [identityFocus, setIdentityFocus] = useState<IdentityWorkbenchFocusRequest | null>(null);
  const handleOpenPendingIdentity = useCallback(
    (identityId: string) => {
      const targetId = identityId.trim();
      if (!targetId) return;
      if (surface === "standalone") {
        setIdentityFocus((prev) => ({ seq: (prev?.seq ?? 0) + 1, ref: { identity: targetId } }));
        setTab("identities");
        return;
      }
      void bridge
        ?.invoke("shell.navigate", { pageId: "plugin-hikoo-path-of-ai", itemId: targetId })
        .catch(() => undefined);
    },
    [bridge, surface],
  );
  const ctrl = useGatewayController({
    autoQuotaActive: tab === "providers" || tab === "groups" || tab === "usage",
    onOpenIdentity: handleOpenPendingIdentity,
  });
  const [viewVisible, setViewVisible] = useState(true);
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
  const actualPort = proxy.actualPort ?? proxy.port;

  useUiEvent<{ visible?: unknown }>("shell.visibility", (payload) => {
    if (payload && typeof payload === "object" && typeof payload.visible === "boolean") {
      setViewVisible(payload.visible);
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
    [ctrl],
  );

  const handleTabChange = useCallback(
    (nextId: string) => {
      if (nextId === "cloudstone") {
        nextId = "market";
      }
      const next = nextId as GateTabId;
      if (next === tab) return;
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
    [applyTabChange, ctrl, tab, withAnyDiscardGuard],
  );

  const startNew = useCallback(
    (kind: GatewayEntryKind) => {
      const targetTab: GateTabId = kind === "group" ? "groups" : "providers";
      if (tab === targetTab && ctrl.creating && ctrl.draft.entryKind === kind && !ctrl.createExiting) {
        if (ctrl.desktopMode === "list") ctrl.setDesktopMode("split");
        ctrl.setMobileView("detail");
        return;
      }
      withAnyDiscardGuard(() => {
        setTab(targetTab);
        ctrl.openEditor(undefined, kind);
      });
    },
    [ctrl, tab, withAnyDiscardGuard],
  );

  const handleJumpProviderFromProxy = useCallback(
    (gw: GatewayListItem) => {
      withAnyDiscardGuard(() => {
        setTab("providers");
        ctrl.handleSelectGateway(gw);
      });
    },
    [ctrl, withAnyDiscardGuard],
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
        setTab(gw.entryKind === "group" ? "groups" : "providers");
        ctrl.handleSelectGateway(gw);
      });
    },
    [ctrl, withAnyDiscardGuard],
  );

  const handleViewDefaultGroup = useCallback(
    (provider: GatewayListItem) => {
      withAnyDiscardGuard(() => {
        setTab("groups");
        ctrl.handleSelectGateway(provider);
      });
    },
    [ctrl, withAnyDiscardGuard],
  );

  const handleDeriveCustomGroup = useCallback(
    (provider: GatewayListItem) => {
      withAnyDiscardGuard(() => {
        setTab("groups");
        ctrl.startDerivedGroup(provider);
      });
    },
    [ctrl, withAnyDiscardGuard],
  );

  const handleEditUnderlyingProvider = useCallback(
    (provider: GatewayListItem) => {
      withAnyDiscardGuard(() => {
        setTab("providers");
        ctrl.handleSelectGateway(provider);
      });
    },
    [ctrl, withAnyDiscardGuard],
  );

  useUiEvent<{ itemId?: string; tab?: string; workspaceId?: string; action?: string }>("shell.focus", (focus) => {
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
    const targetId = focus?.itemId;
    if (!targetId) return;
    const found = ctrl.listState.gateways.find((g) => g.id === targetId);
    if (found) {
      handleJumpLocalGateway(found);
    } else {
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
          active={viewVisible && tab === "providers"}
          ctrl={ctrl}
          onStartNew={startNew}
          onOpenMarket={() => handleTabChange("market")}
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
          active={viewVisible && tab === "groups"}
          ctrl={ctrl}
          onStartNew={startNew}
          onOpenProxyTab={() => handleTabChange("proxy")}
          onOpenUsageTab={handleOpenUsageTab}
          onOpenAdapterLibrary={setAdapterLibraryLaunch}
          onDeriveCustomGroup={handleDeriveCustomGroup}
          onEditUnderlyingProvider={handleEditUnderlyingProvider}
        />
      ),
    },
    {
      id: "proxy",
      label: gt("gate.tab.proxy"),
      icon: <svg className="icon" aria-hidden="true"><use href="#i-globe" /></svg>,
      content: (
        <ProxyTabView
          active={tab === "proxy"}
          revealActive={viewVisible && tab === "proxy"}
          secretResetTick={ctrl.secretResetTick}
          resetSeq={proxyResetSeq}
          proxyStatus={proxy}
          routing={ctrl.networkRouting}
          routingLoaded={ctrl.networkRoutingLoaded}
          routingError={ctrl.networkRoutingError}
          onRetryRouting={() => void ctrl.refreshNetworkRouting()}
          egressPresets={ctrl.egressPresets}
          gateways={ctrl.listState.gateways}
          gatewaysLoading={ctrl.refreshing && !ctrl.loadedOnce}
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
          initialLoading={ctrl.refreshing && !ctrl.loadedOnce}
          onRefresh={() => void ctrl.refresh(false)}
          onStatus={ctrl.setStatus}
        />
      ),
    },
    {
      id: "market",
      label: gt("gate.common.marketTab"),
      icon: <svg className="icon" aria-hidden="true"><use href="#i-store" /></svg>,
      content: (
        <div className="gate-market-source">
          <MarketPanel
            bookmark="gate"
            active={viewVisible && tab === "market"}
            surface={surface}
            onBack={() => handleTabChange("providers")}
            backLabel={gt("gate.market.backToProviders")}
            onInstalled={async ({ target }) => {
              const ids = target.targets.filter(item => item.kind === "gateway").map(item => item.id);
              if (!ids.length) throw new Error(gt("gate.market.noReceiptTarget"));
              try {
                await ctrl.refresh(false, ids);
              } catch {
                const warn = gt("gate.market.installRefreshWarn");
                ctrl.setStatus(warn, true);
                ctrl.setActionNotice({ tone: "warn", text: warn });
              }
            }}
            onViewLocal={target => {
              const local = ctrl.listState.gateways.find(gateway => gateway.id === target.id);
              if (target.kind === "gateway" && local) handleJumpLocalGateway(local);
            }}
            onUninstallLocal={async target => {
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
                            setTab("providers");
                            void ctrl.refresh(false, [target.id]);
                          });
                        }
                      }}
                    >
                      {gt("gate.market.configureLocal") || "前往万径通配置密钥并启用"}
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
        </div>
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
        <PaperTabs
          className="gate-tabgroup"
          ariaLabel={gt("gate.tab.navLabel")}
          tabs={tabsWithGuide}
          activeId={tab}
          onChange={handleTabChange}
          trailing={<GuideTriggerButton open={guide.open} onToggle={guide.toggle} attention={gateEmpty} />}
        />
        <div className="gate-statusbar-wrap">
          <StatusBar
            start={
              <>
                <span>{gt("gate.status.counts", { providers: ctrl.providerCount, groups: ctrl.groupCount })}</span>
                <span className="gate-status-extra">
                  {proxy.running ? gt("gate.status.running") : gt("gate.status.stopped")}
                </span>
                {actualPort > 0 && (
                  <button
                    type="button"
                    className={`gate-status-port${proxy.portFallback ? " is-fallback" : ""}`}
                    title={
                      proxy.portFallback
                        ? gt("gate.status.portFallbackTip", { port: proxy.configuredPort ?? 18321 })
                        : gt("gate.status.portConfigTip")
                    }
                    onClick={() => handleTabChange("proxy")}
                  >
                    127.0.0.1:{actualPort}{proxy.portFallback ? gt("gate.status.portFallbackSuffix") : ""}
                  </button>
                )}
                <span className="gate-status-extra">
                  {gt("gate.status.leases", { leases: proxy.activeLeases, inFlight: proxy.inFlight })}
                </span>
                <span className="gate-status-extra">
                  {globalProxySummaryText(ctrl.networkRouting)}
                </span>
                {ctrl.statusMessage && (
                  <span
                    className={ctrl.statusIsError ? "gate-status-msg sp-statusbar-warn" : "gate-status-msg"}
                    title={ctrl.statusMessage}
                  >
                    {ctrl.statusMessage}
                  </span>
                )}
              </>
            }
            end={<span className="gate-status-end">{gt("gate.status.vaultOnly")}</span>}
            clock={ctrl.lastSync}
            clockLabel={gt("gate.status.syncClock")}
          />
        </div>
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
