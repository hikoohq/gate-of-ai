import { useEffect, useId, useMemo, useState, type RefObject } from "react";
import type { GatewayAuthStatus } from "@hikoo-core/ai-law-contracts";
import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import {
  ActionMenu,
  Avatar,
  Button,
  CardSaveBar,
  ConfigSectionCard,
  ConfigSubTabPanel,
  ConfigSubTabs,
  CreateGuideBanner,
  DetailBar,
  LockedPreviewGrid,
  MarketCategoryList,
  Notice,
  PropList,
  QuotaInlineBadge,
  QuotaMetricGrid,
  SaveBoundaryPill,
  StatusBadge,
  UserTagEditor,
  focusFormField,
  usePaperToast,
  useUiLocale,
  validateHikooIdInput,
  type ConfigSubTabItem,
  type LockedPreviewItem,
  type StatusTone,
} from "@hikoo-core/ai-weaver-ui/react";
import type {
  GatewayCachedModels,
  GatewayDiagnosticEntry,
  GatewayRuntimeStatus,
} from "../../../src/contract.js";
import {
  PROTOCOL_SHORT,
  collectGroupNativeProtocols,
  findExternalRouteGateways,
  formatGatewayProtocolsShort,
  gatewayTone,
  getDraftEnabledProtocols,
  marketSourceLabel,
  readGatewayMarketCategories,
  readGatewayUserTags,
  resolveGroupModelNativeProtocols,
  summarizeGroupRoutes,
  type GatewayDraft,
  type GatewayListItem,
  type GatewaySection,
  type ProviderAdapterInfo,
  type SubscriptionTargetInfo,
} from "../gateway-draft.js";
import { gt } from "../i18n.js";
import type { NetworkRoutingConfig } from "../network-types.js";
import type { SubscriptionBusyAction } from "../useGatewaySubscription.js";
import { DiagnosticsUsageSection, TestResultDialog, type GatewayTestResultView } from "./DiagnosticsUsageSection.js";
import { ExternalGatewayReadonlyDetail } from "./ExternalGatewayReadonlyDetail.js";
import { GatewayConnectionAuthForm, type DraftUpdater } from "./GatewayConnectionAuthForm.js";
import { GatewayHeadersModelsForm } from "./GatewayHeadersModelsForm.js";
import { GatewayProxySection } from "./GatewayProxySection.js";
import { collectGroupModelIds } from "../external-config-model.js";
import { GroupExportKeysSection } from "./GroupExportKeysSection.js";
import { ModelGroupForm } from "./ModelGroupForm.js";
import { ProtocolEndpointsCard } from "./ProtocolEndpointsCard.js";
import { ProviderHealthBanner } from "./ProviderHealthBanner.js";
import { ProviderPresetWall } from "./ProviderPresetWall.js";
import { buildGroupPoolInlineItems, canQueryProviderQuota, resolveProviderQuotaView } from "../quota-adapter.js";
import type { DraftGatewayPayload } from "./RemoteModelsPanel.js";

type ProviderSubTab = "conn" | "routing" | "meta";

export interface GatewayDetailProps {
  active: boolean;
  secretResetTick: number;
  editorKey: string;
  creating: boolean;
  createExiting?: boolean;
  justCreated?: boolean;
  selected?: GatewayListItem;
  allGateways: GatewayListItem[];
  allUserTags: string[];
  draft: GatewayDraft;
  dirty: boolean;
  sectionDirty: Record<GatewaySection, boolean>;
  savingSection: GatewaySection | "create" | null;
  draftChangeToken: number;
  routing: NetworkRoutingConfig;
  adapters: ProviderAdapterInfo[];
  subscriptionTargets: readonly SubscriptionTargetInfo[];
  subscriptionStatus: GatewayAuthStatus | null;
  subscriptionLoading: boolean;
  subscriptionBusy: SubscriptionBusyAction;
  onSubscriptionStart: () => void;
  onSubscriptionCancel: () => void;
  onSubscriptionLogout: () => void;
  diagnostics: GatewayDiagnosticEntry[];
  proxyStatus: GatewayRuntimeStatus;
  testResult: GatewayTestResultView | null;
  onDismissTestResult: () => void;
  saving: boolean;
  testing: boolean;
  testingProtocol: GatewayProtocol | null;
  quotaRefreshing: boolean;
  quotaRefreshingIds: ReadonlySet<string>;
  onRefreshQuota: () => void | Promise<unknown>;
  onRefreshProviderQuota: (providerId: string) => void | Promise<unknown>;
  onRefreshPoolProviders: (providerIds: readonly string[]) => void | Promise<unknown>;
  apiKeyEditSeq: number;
  proxyCredEditSeq: number;
  presetResetTick?: number;
  inspectorRef?: RefObject<HTMLDivElement | null>;
  onOpenGlobalProxy: () => void;
  onOpenUsageTab: (gatewayId?: string) => void;
  onBack?: () => void;
  onCancelCreate?: () => void;
  onReset?: () => void;
  onResetSection: (section: GatewaySection) => void;
  onTest: (protocol?: GatewayProtocol) => void;
  onSave: () => void;
  onSaveSection: (section: GatewaySection) => void;
  onSaveUserTags: (id: string, tags: string[]) => Promise<void>;
  onOpenPublish?: () => void;
  onDelete: () => void;
  onDraftChange: DraftUpdater;
  onAdapterChange: (adapterId: string) => void;
  onSelectPreset?: (adapterId: string) => void;
  onSelectSubscriptionPreset?: (targetId: string) => void;
  onSwitchSourceMode?: (mode: "api" | "subscription") => void;
  onOpenAdapterLibrary?: (mode: import("./LocalAdapterLibraryDialog.js").AdapterLibraryLaunchMode) => void;
  collectRemoteDraft: () => DraftGatewayPayload;
  onModelsFetched: (cached: GatewayCachedModels, protocol?: GatewayProtocol) => void;
  onPickDefault: (modelId: string, protocol?: GatewayProtocol) => void;
  onPickMapping: (modelId: string, protocol?: GatewayProtocol, contextLength?: number, maxOutputTokens?: number) => void;
  onViewDefaultGroup?: (provider: GatewayListItem) => void;
  onDeriveCustomGroup?: (provider: GatewayListItem) => void;
  onStatus: (text: string, isError?: boolean) => void;
  onHealthResetDone: () => void;
  onCooldownExpired: (gatewayId: string) => void;
  onHealthError: (message: string) => void;
}

export function GatewayDetail(props: GatewayDetailProps) {
  const {
    active, secretResetTick, editorKey, creating, createExiting = false, justCreated = false, selected, allGateways, allUserTags, draft, dirty,
    sectionDirty, savingSection, draftChangeToken, routing,
    adapters, subscriptionTargets, subscriptionStatus, subscriptionLoading, subscriptionBusy,
    onSubscriptionStart, onSubscriptionCancel, onSubscriptionLogout,
    diagnostics, proxyStatus, testResult, onDismissTestResult, saving, testing, testingProtocol, quotaRefreshing, quotaRefreshingIds, onRefreshQuota, onRefreshProviderQuota, onRefreshPoolProviders, apiKeyEditSeq, proxyCredEditSeq, presetResetTick = 0, inspectorRef,
    onOpenGlobalProxy, onOpenUsageTab, onBack, onCancelCreate, onResetSection, onTest, onSave, onSaveSection, onSaveUserTags, onOpenPublish,
    onDelete, onDraftChange, onAdapterChange, onSelectPreset, onSelectSubscriptionPreset, onSwitchSourceMode, onOpenAdapterLibrary, collectRemoteDraft, onModelsFetched, onPickDefault,
    onPickMapping, onViewDefaultGroup, onDeriveCustomGroup, onStatus, onHealthResetDone, onCooldownExpired, onHealthError,
  } = props;

  const locale = useUiLocale();
  const toast = usePaperToast();
  const subtabPrefix = useId();
  const idFieldId = `${subtabPrefix}-resource-id`;
  const [subTab, setSubTab] = useState<ProviderSubTab>("conn");
  const [submitAttempted, setSubmitAttempted] = useState(false);

  const existingGatewayIds = useMemo(
    () => new Set(allGateways.map((g) => g.id)),
    [allGateways],
  );

  useEffect(() => {
    setSubTab("conn");
    setSubmitAttempted(false);
  }, [selected?.id, creating, editorKey]);

  const handleCreateSave = () => {
    if (groupExternalBlocked || saving) return;
    setSubmitAttempted(true);
    const idCheck = validateHikooIdInput(draft.id, { required: true, existingIds: existingGatewayIds });
    if (!idCheck.valid) {
      toast.push({ tone: "error", text: idCheck.message });
      focusFormField(idFieldId);
      return;
    }
    onSave();
  };

  useEffect(() => {
    if (!creating || !onCancelCreate) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || saving) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"], .paper-popover, [role="listbox"]')) return;
      event.preventDefault();
      onCancelCreate();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [creating, onCancelCreate, saving]);

  const isGroup = draft.entryKind === "group";
  const displayName = creating
    ? (draft.name.trim() || (isGroup ? gt("gate.detail.newGroup") : gt("gate.detail.newProvider")))
    : (selected?.name ?? (isGroup ? gt("gate.detail.newGroup") : gt("gate.detail.newProvider")));
  const enabledProtos = useMemo(() => getDraftEnabledProtocols(draft), [draft]);
  const groupNativeProtos = useMemo(
    () => (isGroup && selected ? collectGroupNativeProtocols(selected, allGateways) : []),
    [allGateways, isGroup, selected],
  );
  const protoShort = isGroup
    ? gt("gate.group.anyProtoShort")
    : enabledProtos.length > 1
      ? formatGatewayProtocolsShort(enabledProtos)
      : (PROTOCOL_SHORT[draft.protocol] ?? draft.protocol);
  const subtitleText = creating
    ? `${draft.id.trim() || (isGroup ? gt("gate.detail.pendingGroupId") : gt("gate.detail.pendingProviderId"))} · ${protoShort}`
    : `${selected?.id ?? draft.id} · ${protoShort}`;
  const avatarStatus: StatusTone | "" = creating || !selected ? "" : gatewayTone(selected, allGateways);
  const groupSummary = isGroup && selected ? summarizeGroupRoutes(selected, allGateways) : undefined;

  const connDirty = !creating && (sectionDirty.connBasic || sectionDirty.connAuth || sectionDirty.models);
  const routingDirty = !creating && (sectionDirty.proxy || sectionDirty.headers);

  const providerSubTabs = useMemo<readonly ConfigSubTabItem<ProviderSubTab>[]>(
    () => [
      { id: "conn", label: gt("gate.detail.subtab.conn"), dirty: connDirty },
      { id: "routing", label: gt("gate.proto.subtabRouting"), dirty: routingDirty },
      { id: "meta", label: gt("gate.detail.subtab.meta") },
    ],
    [connDirty, locale, routingDirty],
  );

  const lockedItems = useMemo<readonly LockedPreviewItem[]>(
    () =>
      isGroup
        ? [
            {
              id: "group-health",
              title: gt("gate.detail.locked.group.health.title"),
              description: gt("gate.detail.locked.group.health.desc"),
            },
            {
              id: "group-diag",
              title: gt("gate.detail.locked.group.diag.title"),
              description: gt("gate.detail.locked.group.diag.desc"),
            },
            {
              id: "group-market",
              title: gt("gate.detail.locked.group.market.title"),
              description: gt("gate.detail.locked.group.market.desc"),
            },
          ]
        : [
            {
              id: "provider-auth",
              title: gt("gate.detail.locked.provider.auth.title"),
              description: gt("gate.detail.locked.provider.auth.desc"),
            },
            {
              id: "provider-quota",
              title: gt("gate.detail.locked.provider.quota.title"),
              description: gt("gate.detail.locked.provider.quota.desc"),
            },
            {
              id: "provider-diag",
              title: gt("gate.detail.locked.provider.diag.title"),
              description: gt("gate.detail.locked.provider.diag.desc"),
            },
          ],
    [isGroup, locale],
  );

  const providerQuotaView = useMemo(
    () =>
      !isGroup && !creating && selected
        ? resolveProviderQuotaView(selected, adapters, { locale })
        : null,
    [adapters, creating, isGroup, locale, selected],
  );

  const groupPoolInlineItems = useMemo(
    () =>
      isGroup && !creating && selected
        ? buildGroupPoolInlineItems(selected, allGateways, adapters, { locale })
        : [],
    [adapters, allGateways, creating, isGroup, locale, selected],
  );

  // R8: Deduplicated union of all enabled queryable providers across every virtual model / flat route.
  const groupQueryableProviderIds = useMemo(() => {
    if (!isGroup || creating) return [];
    const byId = new Map(allGateways.map((g) => [g.id, g]));
    const draftRoutes =
      draft.virtualModels.length > 0
        ? draft.virtualModels.flatMap((vm) => vm.routes)
        : draft.routes;
    return [
      ...new Set(
        draftRoutes
          .filter((r) => {
            if (!r.enabled || !r.gatewayId) return false;
            const target = byId.get(r.gatewayId);
            return Boolean(target && canQueryProviderQuota(target, adapters));
          })
          .map((r) => r.gatewayId),
      ),
    ];
  }, [adapters, allGateways, creating, draft.routes, draft.virtualModels, isGroup]);
  const groupQuotaRefreshing = groupQueryableProviderIds.some((id) => quotaRefreshingIds.has(id));

  const groupQuotaItem = {
    label: gt("gate.detail.prop.quota"),
    value:
      creating || !selected ? (
        <StatusBadge tone="idle">{gt("gate.quota.saveFirst")}</StatusBadge>
      ) : (
        <QuotaInlineBadge
          mode="pool"
          items={groupPoolInlineItems}
          emptyLabel={gt("gate.card.group.noRoutes")}
          hoverSummaryTitle={selected.name || selected.id}
          showHoverCard
        />
      ),
  };

  const propItems = isGroup
    ? [
        { label: gt("gate.detail.prop.type"), value: <StatusBadge tone="ok">{gt("gate.common.group")}</StatusBadge> },
        { label: gt("gate.group.propIngress"), value: gt("gate.group.anyProtoDesc") },
        ...(groupNativeProtos.length > 0
          ? [
              {
                label: gt("gate.group.propUpstreamProtos"),
                value: (
                  <span className="gate-proto-badges-row">
                    {groupNativeProtos.map((p) => (
                      <StatusBadge key={p} tone="ok">{PROTOCOL_SHORT[p] ?? p}</StatusBadge>
                    ))}
                  </span>
                ),
              },
            ]
          : []),
        {
          label: gt("gate.detail.prop.routeStatus"),
          value: creating || !groupSummary ? (
            <StatusBadge tone="idle">{gt("gate.detail.prop.pendingSave")}</StatusBadge>
          ) : groupSummary.enabledCount === 0 ? (
            <StatusBadge tone="error">{gt("gate.card.group.noRoutes")}</StatusBadge>
          ) : groupSummary.readyCount === groupSummary.enabledCount ? (
            <StatusBadge tone="ok">
              {groupSummary.virtualModelCount > 0
                ? gt("gate.detail.prop.groupVmReady", {
                    exposed: groupSummary.exposedModelCount,
                    ready: groupSummary.readyCount,
                    enabled: groupSummary.enabledCount,
                  })
                : gt("gate.detail.prop.groupReady", {
                    ready: groupSummary.readyCount,
                    enabled: groupSummary.enabledCount,
                  })}
            </StatusBadge>
          ) : groupSummary.readyCount > 0 ? (
            <StatusBadge tone="waiting">
              {gt("gate.detail.prop.groupReady", {
                ready: groupSummary.readyCount,
                enabled: groupSummary.enabledCount,
              })}
            </StatusBadge>
          ) : (
            <StatusBadge tone="error">
              {gt("gate.detail.prop.groupNone", { enabled: groupSummary.enabledCount })}
            </StatusBadge>
          ),
        },
        groupQuotaItem,
        { label: gt("gate.detail.prop.entry"), value: gt("gate.detail.prop.entryVal") },
      ]
    : [
        {
          label: enabledProtos.length > 1 ? gt("gate.proto.propEnabled") : gt("gate.detail.prop.proto"),
          value:
            enabledProtos.length > 1 ? (
              <span className="gate-proto-badges-row">
                {enabledProtos.map((p) => (
                  <StatusBadge key={p} tone="ok">
                    {PROTOCOL_SHORT[p] ?? p}
                    {p === draft.protocol ? ` · ${gt("gate.proto.primaryTag")}` : ""}
                  </StatusBadge>
                ))}
              </span>
            ) : (
              draft.protocol
            ),
          mono: enabledProtos.length <= 1,
        },
        {
          label: gt("gate.detail.prop.credIso"),
          value: creating || !selected ? (
            <StatusBadge tone="idle">{gt("gate.detail.prop.pendingSave")}</StatusBadge>
          ) : selected.authMode === "none" ? (
            <StatusBadge tone="ok">{gt("gate.detail.prop.noKeyLocal")}</StatusBadge>
          ) : selected.authMode === "subscription" ? (
            selected.subscriptionAuthorized ? (
              <StatusBadge tone="ok">{gt("gate.detail.prop.subAuthed")}</StatusBadge>
            ) : (
              <StatusBadge tone="waiting">{gt("gate.detail.prop.subPending")}</StatusBadge>
            )
          ) : selected.apiKeyConfigured ? (
            <StatusBadge tone="ok">{gt("gate.detail.prop.vaultSaved")}</StatusBadge>
          ) : (
            <StatusBadge tone="waiting">{gt("gate.detail.prop.keyPending")}</StatusBadge>
          ),
        },
        { label: gt("gate.detail.prop.entry"), value: gt("gate.detail.prop.entryVal") },
      ];

  const fromMarket = Boolean(!creating && selected?.fromMarket);
  const fullPropItems = propItems;
  // D1-9: Model groups cannot route to external gateways in v1; block save & show explicit named error.
  const externalRouteRefs = useMemo(
    () => (isGroup ? findExternalRouteGateways(draft, allGateways) : []),
    [allGateways, draft, isGroup],
  );
  const groupExternalBlocked = isGroup && externalRouteRefs.length > 0;
  const groupExternalBlockedMessage = useMemo(() => {
    if (!groupExternalBlocked) return "";
    const sep = locale.toLowerCase().startsWith("zh") ? "、" : ", ";
    const list = externalRouteRefs.map((g) => (g.name !== g.id ? `${g.name} (${g.id})` : g.id)).join(sep);
    return gt("gate.group.externalBlockedNotice", { list });
  }, [externalRouteRefs, groupExternalBlocked, locale]);

  const createFootActions = (
    <CardSaveBar
      mode="create"
      dirty={dirty}
      saving={saving}
      canSave={!groupExternalBlocked}
      saveLabel={gt("gate.common.saveAndCreate")}
      onSave={handleCreateSave}
      onCancel={onCancelCreate}
    />
  );

  const createFootHint = groupExternalBlocked ? groupExternalBlockedMessage : gt("gate.detail.foot.createHint");

  const sectionFoot = (section: GatewaySection) => {
    const isDirty = sectionDirty[section];
    return {
      hint: groupExternalBlocked
        ? groupExternalBlockedMessage
        : isDirty
          ? gt("gate.detail.foot.dirtyHint")
          : gt("gate.detail.foot.savedHint"),
      actions: (
        <CardSaveBar
          dirty={isDirty}
          saving={savingSection === section}
          canSave={!groupExternalBlocked && (savingSection === null || savingSection === section)}
          onSave={() => onSaveSection(section)}
          onReset={() => onResetSection(section)}
          changeToken={draftChangeToken}
        />
      ),
    };
  };

  const tagsCard = (
    <ConfigSectionCard
      className={justCreated ? "spc-unlock-enter" : undefined}
      title={gt("gate.detail.tags.title")}
      subtitle={creating ? gt("gate.detail.tags.subCreate") : gt("gate.detail.tags.subEdit")}
      badge={
        creating ? (
          <SaveBoundaryPill state="pending" label={gt("gate.detail.pill.withMainSave")} />
        ) : (
          <SaveBoundaryPill state="instant" label={gt("gate.detail.pill.localInstant")} />
        )
      }
      dirty={creating && draft.draftUserTags.length > 0}
    >
      <div className="sp-form">
        {creating || !selected ? (
          <UserTagEditor
            itemKey={editorKey}
            userTags={draft.draftUserTags}
            suggestions={allUserTags}
            hint={gt("gate.detail.tags.hintCreate")}
            onChange={(draftUserTags) => onDraftChange((prev) => ({ ...prev, draftUserTags }))}
          />
        ) : (
          <>
            <UserTagEditor
              itemKey={`gateway:${selected.id}`}
              userTags={readGatewayUserTags(selected)}
              suggestions={allUserTags}
              hint={gt("gate.detail.tags.hintEdit")}
              onSave={(next) => onSaveUserTags(selected.id, next)}
            />
            {fromMarket && (
              <MarketCategoryList
                categories={readGatewayMarketCategories(selected)}
                sourceLabel={marketSourceLabel()}
                hideWhenEmpty
              />
            )}
          </>
        )}
      </div>
    </ConfigSectionCard>
  );

  const diagnosticsCard = !creating && selected ? (
    <DiagnosticsUsageSection
      className={justCreated ? "spc-unlock-enter" : undefined}
      selectedId={selected.id}
      diagnostics={diagnostics}
      onOpenUsageTab={onOpenUsageTab}
    />
  ) : null;

  if (!creating && selected?.entryKind === "external") {
    return (
      <ExternalGatewayReadonlyDetail
        gateway={selected}
        inspectorRef={inspectorRef}
        onBack={onBack}
        onStatus={onStatus}
      />
    );
  }

  return (
    <div
      ref={inspectorRef}
      className={`sp-inspector${creating ? " paper-create-shell" : ""}`}
      data-exiting={creating && createExiting ? "true" : undefined}
      id="gateway-editor"
    >
      <DetailBar
        leading={
          <Avatar
            name={displayName}
            size="m"
            tone={isGroup ? "seal" : "gold"}
            status={avatarStatus}
          />
        }
        title={displayName}
        subtitle={subtitleText}
        onBack={onBack}
        meta={
          creating ? (
            <SaveBoundaryPill state="pending" label={gt("gate.detail.pill.draft")} />
          ) : (
            <SaveBoundaryPill state={dirty ? "dirty" : "active"} />
          )
        }
        actions={
          <>
            {creating && onCancelCreate && (
              <Button
                size="small"
                variant="quiet"
                data-action="cancel-create"
                disabled={saving}
                onClick={onCancelCreate}
              >
                {gt("gate.common.cancel")}
              </Button>
            )}
            {!isGroup && !creating && selected && selected.entryKind !== "external" && onViewDefaultGroup && (
              <Button
                size="small"
                variant="quiet"
                data-action="view-default-group"
                onClick={() => onViewDefaultGroup(selected)}
              >
                {gt("gate.defaultGroup.viewDefaultGroupBtn")}
              </Button>
            )}
            {isGroup && !creating && groupQueryableProviderIds.length > 0 && (
              <Button
                size="small"
                variant="quiet"
                data-action="refresh-group-quota"
                busy={groupQuotaRefreshing}
                onClick={() =>
                  void Promise.resolve(onRefreshPoolProviders(groupQueryableProviderIds)).catch(() => undefined)
                }
              >
                {gt("gate.quota.refreshGroupAll")}
              </Button>
            )}
            <Button size="small" data-action="test" busy={testing && !testingProtocol} onClick={() => onTest()}>
              <svg className="icon" aria-hidden="true"><use href="#i-zap" /></svg>
              <span>
                {isGroup
                  ? gt("gate.detail.btn.probeGroup")
                  : enabledProtos.length > 1
                    ? gt("gate.proto.testAllBtn")
                    : gt("gate.detail.btn.testConn")}
              </span>
            </Button>
            {creating ? (
              <Button
                size="small"
                variant="primary"
                data-action="save"
                busy={saving}
                disabled={groupExternalBlocked}
                onClick={handleCreateSave}
              >
                {gt("gate.common.saveAndCreate")}
              </Button>
            ) : (
              <ActionMenu
                ariaLabel={gt("gate.common.moreActions")}
                items={[
                  ...(isGroup
                    ? ([
                        "openai-chat",
                        "openai-responses",
                        "anthropic-messages",
                      ] as const).map((proto) => ({
                        id: `probe-${proto}`,
                        label: gt("gate.detail.btn.probeAsProto", { proto: PROTOCOL_SHORT[proto] }),
                        onSelect: () => onTest(proto),
                      }))
                    : []),
                  ...(!isGroup && selected && selected.entryKind !== "external" && onDeriveCustomGroup
                    ? [
                        {
                          id: "derive-group",
                          label: gt("gate.defaultGroup.deriveBtn"),
                          onSelect: () => onDeriveCustomGroup(selected),
                        },
                      ]
                    : []),
                  ...(onOpenPublish
                    ? [
                        {
                          id: "publish",
                          label: gt("gate.detail.btn.publish"),
                          onSelect: onOpenPublish,
                        },
                      ]
                    : []),
                  {
                    id: "delete",
                    label: gt("gate.common.deleteEllipsis"),
                    danger: true,
                    separatorBefore: Boolean(
                      isGroup || onOpenPublish || (!isGroup && selected && selected.entryKind !== "external" && onDeriveCustomGroup),
                    ),
                    onSelect: onDelete,
                  },
                ]}
              />
            )}
          </>
        }
      />

      <PropList items={fullPropItems} />

      {!isGroup && !creating && providerQuotaView && (
        <div className="gate-detail-quota-slot" data-gate-quota-grid="provider">
          <QuotaMetricGrid
            snapshot={providerQuotaView.snapshot}
            title={gt("gate.quota.gridTitle")}
            sourceLabel={providerQuotaView.sourceLabel}
            showSourceBadge={Boolean(providerQuotaView.sourceLabel)}
            canRefresh={providerQuotaView.canRefresh}
            refreshing={quotaRefreshing}
            refreshDisabled={dirty}
            refreshDisabledReason={dirty ? gt("gate.quota.tipDirty") : gt("gate.quota.tipProvider")}
            refreshLabel={dirty ? gt("gate.quota.saveFirst") : gt("gate.quota.queryBtn")}
            onRefresh={onRefreshQuota}
            variant="overview"
            showHonestEmpty
          />
        </div>
      )}

      {groupExternalBlocked && (
        <div className="gate-inspector-notices">
          <Notice tone="error" text={groupExternalBlockedMessage} />
        </div>
      )}

      {!isGroup && !creating && (
        <div className={`gate-subtabs-bar${justCreated ? " spc-unlock-enter" : ""}`}>
          <ConfigSubTabs
            idPrefix={subtabPrefix}
            ariaLabel={gt("gate.detail.subtabs.aria")}
            dirtyLabel={gt("gate.detail.pill.dirty")}
            items={providerSubTabs}
            value={subTab}
            onChange={setSubTab}
          />
        </div>
      )}

      <div className="gate-config-stack">
        {creating && (
          <CreateGuideBanner>
            {isGroup ? gt("gate.detail.guide.group") : gt("gate.detail.guide.provider")}
          </CreateGuideBanner>
        )}

        {isGroup ? (
          (() => {
            const gBasicFoot = creating ? undefined : sectionFoot("groupBasic");
            const gRoutesFoot = creating ? undefined : sectionFoot("groupRoutes");
            const gFailoverFoot = creating ? undefined : sectionFoot("groupFailover");
            return (
              <>
                <ModelGroupForm
                  key={editorKey}
                  creating={creating}
                  dirty={dirty}
                  basicDirty={creating ? dirty : sectionDirty.groupBasic}
                  routesDirty={creating ? dirty : sectionDirty.groupRoutes}
                  failoverDirty={creating ? dirty : sectionDirty.groupFailover}
                  selected={selected}
                  draft={draft}
                  allGateways={allGateways}
                  existingGatewayIds={existingGatewayIds}
                  adapters={adapters}
                  idFieldId={creating ? idFieldId : undefined}
                  showIdEmptyError={submitAttempted}
                  idResetKey={creating ? `${editorKey}:${presetResetTick}` : editorKey}
                  testing={testing}
                  quotaRefreshingIds={quotaRefreshingIds}
                  onRefreshProviderQuota={onRefreshProviderQuota}
                  onRefreshPoolProviders={onRefreshPoolProviders}
                  footHint={creating ? createFootHint : undefined}
                  footActions={creating ? createFootActions : undefined}
                  basicFootHint={gBasicFoot?.hint}
                  basicFootActions={gBasicFoot?.actions}
                  routesFootHint={gRoutesFoot?.hint}
                  routesFootActions={gRoutesFoot?.actions}
                  failoverFootHint={gFailoverFoot?.hint}
                  failoverFootActions={gFailoverFoot?.actions}
                  onDraftChange={onDraftChange}
                  onHealthResetDone={onHealthResetDone}
                  onHealthError={onHealthError}
                />
                {!creating && selected && (() => {
                  const groupAvailableModels = collectGroupModelIds(selected, allGateways);
                  const preferredDefault =
                    selected.defaultModel && groupAvailableModels.includes(selected.defaultModel)
                      ? selected.defaultModel
                      : (groupAvailableModels[0] ?? selected.defaultModel);
                  const defaultModelNativeProtos = resolveGroupModelNativeProtocols(
                    selected,
                    allGateways,
                    preferredDefault,
                  );
                  return (
                    <GroupExportKeysSection
                      groupId={selected.id}
                      groupName={selected.name}
                      routeNativeProtocols={defaultModelNativeProtos}
                      defaultModel={preferredDefault}
                      availableModels={groupAvailableModels}
                      active={active}
                      proxyStatus={proxyStatus}
                      onJumpPortConfig={onOpenGlobalProxy}
                      onStatus={onStatus}
                    />
                  );
                })()}
                {tagsCard}
                {diagnosticsCard}
              </>
            );
          })()
        ) : creating ? (
          <>
            <ProviderPresetWall
              adapters={adapters}
              selectedAdapterId={draft.adapter}
              sourceMode={draft.authMode === "subscription" ? "subscription" : "api"}
              subscriptionTargets={subscriptionTargets}
              selectedSubscriptionTarget={draft.subscriptionTarget}
              onSelectSourceMode={onSwitchSourceMode}
              onSelectSubscriptionTarget={onSelectSubscriptionPreset}
              onSelectPreset={onSelectPreset ?? onAdapterChange}
              onCreateLocalAdapter={
                onOpenAdapterLibrary
                  ? () => onOpenAdapterLibrary({ view: "create", onCreatedApply: "preset" })
                  : undefined
              }
            />
            <GatewayConnectionAuthForm
              active={active}
              secretResetTick={secretResetTick}
              creating={creating}
              dirty={dirty}
              selected={selected}
              draft={draft}
              adapters={adapters}
              existingGatewayIds={existingGatewayIds}
              idFieldId={idFieldId}
              showIdEmptyError={submitAttempted}
              idResetKey={`${editorKey}:${presetResetTick}`}
              subscriptionTargets={subscriptionTargets}
              subscriptionStatus={subscriptionStatus}
              subscriptionLoading={subscriptionLoading}
              subscriptionBusy={subscriptionBusy}
              onSubscriptionStart={onSubscriptionStart}
              onSubscriptionCancel={onSubscriptionCancel}
              onSubscriptionLogout={onSubscriptionLogout}
              onDraftChange={onDraftChange}
              onAdapterChange={onAdapterChange}
              onSwitchSourceMode={onSwitchSourceMode}
              onSelectSubscriptionPreset={onSelectSubscriptionPreset}
              onCreateLocalAdapter={
                onOpenAdapterLibrary
                  ? () => onOpenAdapterLibrary({ view: "create", onCreatedApply: "select" })
                  : undefined
              }
              onManageLocalAdapters={
                onOpenAdapterLibrary ? () => onOpenAdapterLibrary({ view: "list" }) : undefined
              }
              onEditLocalAdapter={
                onOpenAdapterLibrary
                  ? (adapterId) => onOpenAdapterLibrary({ view: "edit", adapterId })
                  : undefined
              }
            />
            <ProtocolEndpointsCard
              key={editorKey}
              creating={creating}
              dirty={dirty}
              selected={selected}
              draft={draft}
              adapters={adapters}
              testingProtocol={testingProtocol}
              testingAll={testing}
              apiKeyEditSeq={apiKeyEditSeq}
              proxyCredEditSeq={proxyCredEditSeq}
              onDraftChange={onDraftChange}
              onTestProtocol={(proto) => onTest(proto)}
              collectRemoteDraft={collectRemoteDraft}
              onModelsFetched={onModelsFetched}
              onPickDefault={onPickDefault}
              onPickMapping={onPickMapping}
              onStatus={onStatus}
            />
            <GatewayProxySection
              active={active}
              secretResetTick={secretResetTick}
              creating={creating}
              dirty={dirty}
              selected={selected}
              draft={draft}
              routing={routing}
              onDraftChange={onDraftChange}
              onOpenGlobalProxy={onOpenGlobalProxy}
            />
            <GatewayHeadersModelsForm
              creating={creating}
              dirty={dirty}
              draft={draft}
              footHint={createFootHint}
              footActions={createFootActions}
              onDraftChange={onDraftChange}
            />
            {tagsCard}
          </>
        ) : (
          (() => {
            const connBasicFoot = sectionFoot("connBasic");
            const connAuthFoot = sectionFoot("connAuth");
            const proxyFoot = sectionFoot("proxy");
            const modelsFoot = sectionFoot("models");
            const headersFoot = sectionFoot("headers");
            return (
              <>
                <ProviderHealthBanner
                  gatewayId={selected?.id}
                  providerName={selected?.name}
                  health={selected?.health}
                  quota={selected?.quota}
                  onResetDone={onHealthResetDone}
                  onCooldownExpired={onCooldownExpired}
                  onError={onHealthError}
                />

                <ConfigSubTabPanel
                  id="conn"
                  activeValue={subTab}
                  idPrefix={subtabPrefix}
                  keepMounted
                  className="gate-subtab-panel"
                >
                  <GatewayConnectionAuthForm
                    active={active && subTab === "conn"}
                    secretResetTick={secretResetTick}
                    creating={false}
                    dirty={sectionDirty.connBasic || sectionDirty.connAuth}
                    basicDirty={sectionDirty.connBasic}
                    authDirty={sectionDirty.connAuth}
                    selected={selected}
                    draft={draft}
                    adapters={adapters}
                    subscriptionTargets={subscriptionTargets}
                    subscriptionStatus={subscriptionStatus}
                    subscriptionLoading={subscriptionLoading}
                    subscriptionBusy={subscriptionBusy}
                    basicFootHint={connBasicFoot.hint}
                    basicFootActions={connBasicFoot.actions}
                    authFootHint={connAuthFoot.hint}
                    authFootActions={connAuthFoot.actions}
                    onSubscriptionStart={onSubscriptionStart}
                    onSubscriptionCancel={onSubscriptionCancel}
                    onSubscriptionLogout={onSubscriptionLogout}
                    onDraftChange={onDraftChange}
                    onAdapterChange={onAdapterChange}
                    onSwitchSourceMode={onSwitchSourceMode}
                    onSelectSubscriptionPreset={onSelectSubscriptionPreset}
                    onCreateLocalAdapter={
                      onOpenAdapterLibrary
                        ? () => onOpenAdapterLibrary({ view: "create", onCreatedApply: "select" })
                        : undefined
                    }
                    onManageLocalAdapters={
                      onOpenAdapterLibrary ? () => onOpenAdapterLibrary({ view: "list" }) : undefined
                    }
                    onEditLocalAdapter={
                      onOpenAdapterLibrary
                        ? (adapterId) => onOpenAdapterLibrary({ view: "edit", adapterId })
                        : undefined
                    }
                  />
                  <ProtocolEndpointsCard
                    key={editorKey}
                    creating={false}
                    dirty={sectionDirty.models}
                    selected={selected}
                    draft={draft}
                    adapters={adapters}
                    testingProtocol={testingProtocol}
                    testingAll={testing}
                    apiKeyEditSeq={apiKeyEditSeq}
                    proxyCredEditSeq={proxyCredEditSeq}
                    footHint={modelsFoot.hint}
                    footActions={modelsFoot.actions}
                    onDraftChange={onDraftChange}
                    onTestProtocol={(proto) => onTest(proto)}
                    collectRemoteDraft={collectRemoteDraft}
                    onModelsFetched={onModelsFetched}
                    onPickDefault={onPickDefault}
                    onPickMapping={onPickMapping}
                    onStatus={onStatus}
                  />
                </ConfigSubTabPanel>

                <ConfigSubTabPanel
                  id="routing"
                  activeValue={subTab}
                  idPrefix={subtabPrefix}
                  keepMounted
                  className="gate-subtab-panel"
                >
                  <GatewayProxySection
                    active={active && subTab === "routing"}
                    secretResetTick={secretResetTick}
                    creating={false}
                    dirty={sectionDirty.proxy}
                    selected={selected}
                    draft={draft}
                    routing={routing}
                    footHint={proxyFoot.hint}
                    footActions={proxyFoot.actions}
                    onDraftChange={onDraftChange}
                    onOpenGlobalProxy={onOpenGlobalProxy}
                  />
                  <GatewayHeadersModelsForm
                    creating={false}
                    dirty={sectionDirty.headers}
                    headersDirty={sectionDirty.headers}
                    draft={draft}
                    headersFootHint={headersFoot.hint}
                    headersFootActions={headersFoot.actions}
                    onDraftChange={onDraftChange}
                  />
                </ConfigSubTabPanel>

                <ConfigSubTabPanel
                  id="meta"
                  activeValue={subTab}
                  idPrefix={subtabPrefix}
                  keepMounted
                  className="gate-subtab-panel"
                >
                  {tagsCard}
                  {diagnosticsCard}
                </ConfigSubTabPanel>
              </>
            );
          })()
        )}

        {creating && (
          <LockedPreviewGrid
            ariaLabel={gt("gate.detail.locked.aria")}
            lockedLabel={gt("gate.detail.pill.locked")}
            items={lockedItems}
          />
        )}
      </div>

      <TestResultDialog testResult={testResult} onClose={onDismissTestResult} />
    </div>
  );
}
