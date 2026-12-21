import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from "react";
import type { GatewayAuthStatus, GatewayRemoteModel } from "@hikoo-core/ai-law-contracts";
import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import {
  ActionMenu,
  Avatar,
  Button,
  ConfigSectionCard,
  ConfigSubTabPanel,
  ConfigSubTabs,
  CreateGuideBanner,
  DetailBar,
  LockedPreviewGrid,
  MarketCategoryList,
  Notice,
  PageSaveBar,
  PropList,
  QuotaInlineBadge,
  QuotaMetricGrid,
  StatusBadge,
  UserTagEditor,
  focusFormField,
  usePaperToast,
  useUiLocale,
  validateHikooIdInput,
  type ConfigSubTabItem,
  type LockedPreviewItem,
  type PageSaveBarDirtySection,
  type PageSaveBarProps,
  type PageSaveValidationIssue,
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
  shortUpstreamHost,
  getDraftEnabledProtocols,
  marketSourceLabel,
  readGatewayMarketCategories,
  resolveGroupModelNativeProtocols,
  summarizeGroupRoutes,
  validateGatewayPolicyForSave,
  validateGroupRoutesForSave,
  validateProviderEndpointsForSave,
  type GatewayDraft,
  type GatewayListItem,
  type GatewaySection,
  type GroupRouteValidationError,
  type ProviderAdapterInfo,
  type SubscriptionTargetInfo,
} from "../gateway-draft.js";

function GatewaySaveBar(props: PageSaveBarProps) {
  return <PageSaveBar {...props} />;
}
import {
  formatGatewaySectionLabels,
  type GatewayExternalConflictState,
} from "../gateway-concurrency.js";
import {
  validateDuplicateVirtualModels,
  validateGatewayHeadersForSave,
} from "../gateway-validation.js";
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
  deletedExternally?: boolean;
  externalConflict?: GatewayExternalConflictState | null;
  onAdoptExternal?: () => void;
  onKeepLocalOverExternal?: () => void;
  onSaveDeletedAsNew?: () => void;
  onDiscardDeleted?: () => void;
  backendGroupError?: GroupRouteValidationError | null;
  sectionDirty: Record<GatewaySection, boolean>;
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
  /** True while the initial gateway list is still loading; renders skeleton rows in diagnostics. */
  diagnosticsLoading?: boolean;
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
  onTest: (protocol?: GatewayProtocol) => void;
  onSave: () => void;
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
  onPickDefault: (model: GatewayRemoteModel, protocol?: GatewayProtocol) => void;
  onPickMapping: (model: GatewayRemoteModel, protocol?: GatewayProtocol) => void;
  onAutoAssignModels?: (models: readonly GatewayRemoteModel[]) => void;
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
    deletedExternally = false, externalConflict = null, onAdoptExternal, onKeepLocalOverExternal, onSaveDeletedAsNew, onDiscardDeleted,
    backendGroupError = null,
    sectionDirty, draftChangeToken, routing,
    adapters, subscriptionTargets, subscriptionStatus, subscriptionLoading, subscriptionBusy,
    onSubscriptionStart, onSubscriptionCancel, onSubscriptionLogout,
    diagnostics, proxyStatus, testResult, onDismissTestResult, saving, testing, testingProtocol, quotaRefreshing, quotaRefreshingIds, diagnosticsLoading = false, onRefreshQuota, onRefreshProviderQuota, onRefreshPoolProviders, apiKeyEditSeq, proxyCredEditSeq, presetResetTick = 0, inspectorRef,
    onOpenGlobalProxy, onOpenUsageTab, onBack, onCancelCreate, onReset, onTest, onSave, onOpenPublish,
    onDelete, onDraftChange, onAdapterChange, onSelectPreset, onSelectSubscriptionPreset, onSwitchSourceMode, onOpenAdapterLibrary, collectRemoteDraft, onModelsFetched, onPickDefault,
    onPickMapping, onAutoAssignModels, onViewDefaultGroup, onDeriveCustomGroup, onStatus, onHealthResetDone, onCooldownExpired, onHealthError,
  } = props;

  const locale = useUiLocale();
  const toast = usePaperToast();
  const subtabPrefix = useId();
  const idFieldId = `${subtabPrefix}-resource-id`;
  const shellElRef = useRef<HTMLDivElement | null>(null);
  const setShellRef = useCallback(
    (el: HTMLDivElement | null) => {
      shellElRef.current = el;
      if (inspectorRef) {
        (inspectorRef as { current: HTMLDivElement | null }).current = el;
      }
    },
    [inspectorRef],
  );
  useEffect(() => {
    if (shellElRef.current) {
      shellElRef.current.inert = Boolean(creating && createExiting);
    }
  }, [createExiting, creating]);

  const [subTab, setSubTab] = useState<ProviderSubTab>("conn");
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [endpointUrlError, setEndpointUrlError] = useState<{
    protocol: GatewayProtocol;
    message: string;
    seq: number;
  } | null>(null);
  const [headerErrorFocus, setHeaderErrorFocus] = useState<{
    protocol: GatewayProtocol;
    fieldId: string;
    seq: number;
  } | null>(null);

  const existingGatewayIds = useMemo(
    () => new Set(allGateways.map((g) => g.id)),
    [allGateways],
  );

  useEffect(() => {
    setSubTab("conn");
    setSubmitAttempted(false);
    setEndpointUrlError(null);
    setHeaderErrorFocus(null);
  }, [selected?.id, creating, editorKey]);

  useEffect(() => {
    if (!endpointUrlError) return;
    if (!validateProviderEndpointsForSave(draft)) {
      setEndpointUrlError(null);
    }
  }, [draft, endpointUrlError]);

  const validateEndpointsOrFocus = (): boolean => {
    const urlErr = validateProviderEndpointsForSave(draft);
    if (!urlErr) {
      setEndpointUrlError(null);
      return true;
    }
    setEndpointUrlError((prev) => ({
      protocol: urlErr.protocol,
      message: urlErr.message,
      seq: (prev?.seq ?? 0) + 1,
    }));
    if (!creating) setSubTab("conn");
    toast.push({ tone: "error", text: urlErr.message });
    return false;
  };

  const handleCreateSave = () => {
    if (createExiting || groupExternalBlocked || saving) return;
    setSubmitAttempted(true);
    const idCheck = validateHikooIdInput(draft.id, { required: true, existingIds: existingGatewayIds });
    if (!idCheck.valid) {
      toast.push({ tone: "error", text: idCheck.message });
      focusFormField(idFieldId);
      return;
    }
    if (isGroup && groupRouteErrors.length > 0) {
      toast.push({ tone: "error", text: groupRouteErrors[0].message });
      focusFormField(groupRouteErrors[0].fieldId);
      return;
    }
    if (policyErrors.length > 0) {
      const first = policyErrors[0];
      if (!isGroup && first.tabId) setSubTab(first.tabId);
      toast.push({ tone: "error", text: first.message });
      window.requestAnimationFrame(() => focusFormField(first.fieldId));
      return;
    }
    if (!isGroup && headerErrors.length > 0) {
      const first = headerErrors[0];
      if (first.scope === "endpoint" && first.protocol) {
        setHeaderErrorFocus((prev) => ({ protocol: first.protocol!, fieldId: first.fieldId, seq: (prev?.seq ?? 0) + 1 }));
      }
      toast.push({ tone: "error", text: first.message });
      window.requestAnimationFrame(() => focusFormField(first.fieldId));
      return;
    }
    if (!validateEndpointsOrFocus()) return;
    onSave();
  };

  const handleEditSave = () => {
    if (groupExternalBlocked || deletedExternally || saving) return;
    if (isGroup && groupRouteErrors.length > 0) {
      setSubmitAttempted(true);
      toast.push({ tone: "error", text: groupRouteErrors[0].message });
      focusFormField(groupRouteErrors[0].fieldId);
      return;
    }
    if (policyErrors.length > 0) {
      setSubmitAttempted(true);
      const first = policyErrors[0];
      if (!isGroup && first.tabId) setSubTab(first.tabId);
      toast.push({ tone: "error", text: first.message });
      window.requestAnimationFrame(() => focusFormField(first.fieldId));
      return;
    }
    if (!isGroup && headerErrors.length > 0) {
      setSubmitAttempted(true);
      const first = headerErrors[0];
      setSubTab(first.tabId);
      if (first.scope === "endpoint" && first.protocol) {
        setHeaderErrorFocus((prev) => ({ protocol: first.protocol!, fieldId: first.fieldId, seq: (prev?.seq ?? 0) + 1 }));
      }
      toast.push({ tone: "error", text: first.message });
      window.requestAnimationFrame(() => focusFormField(first.fieldId));
      return;
    }
    if (!validateEndpointsOrFocus()) return;
    onSave();
  };

  const handleReset = () => {
    setEndpointUrlError(null);
    setSubmitAttempted(false);
    onReset?.();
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
  // Subtitle summarises protocol + upstream host instead of leading with the raw machine ID.
  const subtitleHost = shortUpstreamHost(creating ? draft.upstreamUrl : (selected?.upstreamUrl ?? draft.upstreamUrl));
  const subtitleText = creating
    ? [protoShort, subtitleHost, draft.id.trim() || (isGroup ? gt("gate.detail.pendingGroupId") : gt("gate.detail.pendingProviderId"))]
        .filter(Boolean)
        .join(" · ")
    : (subtitleHost ? `${protoShort} · ${subtitleHost}` : protoShort);
  const detailId = creating ? draft.id : (selected?.id ?? draft.id);
  const avatarStatus: StatusTone | "" = creating || !selected ? "" : deletedExternally ? "error" : gatewayTone(selected, allGateways);
  const groupSummary = isGroup && selected && !deletedExternally ? summarizeGroupRoutes(selected, allGateways) : undefined;

  const connDirty = !creating && (sectionDirty.connBasic || sectionDirty.connAuth || sectionDirty.models);
  const routingDirty = !creating && (sectionDirty.proxy || sectionDirty.headers);
  const metaDirty = !creating && sectionDirty.tags;

  const liveEndpointUrlError = useMemo(() => validateProviderEndpointsForSave(draft), [draft]);
  const effectiveUrlError = useMemo(
    () =>
      endpointUrlError ??
      (liveEndpointUrlError && (creating || dirty)
        ? { protocol: liveEndpointUrlError.protocol, message: liveEndpointUrlError.message, seq: 0 }
        : null),
    [creating, dirty, endpointUrlError, liveEndpointUrlError],
  );
  const liveIdCheck = useMemo(
    () => (creating ? validateHikooIdInput(draft.id, { required: true, existingIds: existingGatewayIds }) : { valid: true as const, message: "" }),
    [creating, draft.id, existingGatewayIds],
  );
  // D1-9: Model groups cannot route to external gateways in v1; block save & show explicit named error.
  const externalRouteRefs = useMemo(
    () => (isGroup ? findExternalRouteGateways(draft, allGateways) : []),
    [allGateways, draft, isGroup],
  );
  const groupRouteErrors = useMemo(() => {
    if (!isGroup) return [];
    const local = validateGroupRoutesForSave(draft);
    const dupVm = validateDuplicateVirtualModels(draft);
    const merged: GroupRouteValidationError[] = [...local];
    for (const item of dupVm) {
      if (!merged.some((existing) => existing.fieldId === item.fieldId)) merged.push(item);
    }
    if (!backendGroupError) return merged;
    if (merged.some((item) => item.fieldId === backendGroupError.fieldId)) return merged;
    return [backendGroupError, ...merged];
  }, [backendGroupError, draft, isGroup]);

  const policyErrors = useMemo(() => {
    void locale;
    return validateGatewayPolicyForSave(draft);
  }, [draft, locale]);

  const headerErrors = useMemo(() => {
    void locale;
    return validateGatewayHeadersForSave(draft);
  }, [draft, locale]);

  const authHeaderError =
    (creating || dirty || submitAttempted)
      ? headerErrors.find((issue) => issue.scope === "authHeader")?.message
      : undefined;

  useEffect(() => {
    if (!isGroup || !backendGroupError) return;
    setSubmitAttempted(true);
    focusFormField(backendGroupError.fieldId);
  }, [backendGroupError, isGroup]);
  const groupExternalBlocked = isGroup && externalRouteRefs.length > 0;
  const groupExternalBlockedMessage = useMemo(() => {
    if (!groupExternalBlocked) return "";
    const sep = locale.toLowerCase().startsWith("zh") ? "、" : ", ";
    const list = externalRouteRefs.map((g) => (g.name !== g.id ? `${g.name} (${g.id})` : g.id)).join(sep);
    return gt("gate.group.externalBlockedNotice", { list });
  }, [externalRouteRefs, groupExternalBlocked, locale]);

  const validationIssues = useMemo<PageSaveValidationIssue[]>(() => {
    void locale;
    const list: PageSaveValidationIssue[] = [];
    if (creating && !liveIdCheck.valid) {
      list.push({
        fieldId: idFieldId,
        label: isGroup ? gt("gate.group.id.label") : gt("gate.conn.id.label"),
        message: liveIdCheck.message,
        tabId: isGroup ? undefined : "conn",
      });
    }
    if (!isGroup && liveEndpointUrlError && (creating || dirty)) {
      list.push({
        fieldId: `${subtabPrefix}-url-${liveEndpointUrlError.protocol}`,
        label: gt("gate.proto.urlLabel", { proto: PROTOCOL_SHORT[liveEndpointUrlError.protocol] }),
        message: liveEndpointUrlError.message,
        tabId: "conn",
      });
    }
    if (creating || dirty || submitAttempted) {
      for (const issue of policyErrors) {
        list.push({
          fieldId: issue.fieldId,
          label: issue.label,
          message: issue.message,
          ...(issue.tabId ? { tabId: issue.tabId } : {}),
        });
      }
      if (!isGroup) {
        for (const issue of headerErrors) {
          list.push({
            fieldId: issue.fieldId,
            label: issue.label,
            message: issue.message,
            tabId: issue.tabId,
          });
        }
      }
    }
    if (groupExternalBlocked) {
      list.push({
        fieldId: "gateway-editor",
        label: gt("gate.group.card2.title"),
        message: groupExternalBlockedMessage,
      });
    }
    if (isGroup && (creating || dirty || submitAttempted || Boolean(backendGroupError))) {
      for (const issue of groupRouteErrors) {
        list.push({
          fieldId: issue.fieldId,
          label: issue.label,
          message: issue.message,
        });
      }
    }
    return list;
  }, [backendGroupError, creating, dirty, groupExternalBlocked, groupExternalBlockedMessage, groupRouteErrors, headerErrors, idFieldId, isGroup, liveEndpointUrlError, liveIdCheck, locale, policyErrors, submitAttempted, subtabPrefix]);

  const connHasError =
    (submitAttempted || Boolean(endpointUrlError) || dirty) &&
    validationIssues.some((issue) => issue.tabId === "conn");
  const routingHasError =
    (submitAttempted || dirty) &&
    validationIssues.some((issue) => issue.tabId === "routing");

  const providerSubTabs = useMemo<readonly ConfigSubTabItem<ProviderSubTab>[]>(
    () => [
      {
        id: "conn",
        label: gt("gate.detail.subtab.conn"),
        dirty: connDirty,
        badge: connHasError ? "!" : undefined,
        badgeTone: connHasError ? "error" : undefined,
      },
      {
        id: "routing",
        label: gt("gate.proto.subtabRouting"),
        dirty: routingDirty,
        badge: routingHasError ? "!" : undefined,
        badgeTone: routingHasError ? "error" : undefined,
      },
      { id: "meta", label: gt("gate.detail.subtab.meta"), dirty: metaDirty },
    ],
    [connDirty, connHasError, locale, metaDirty, routingDirty, routingHasError],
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
      !isGroup && !creating && !deletedExternally && selected
        ? resolveProviderQuotaView(selected, adapters, { locale })
        : null,
    [adapters, creating, deletedExternally, isGroup, locale, selected],
  );

  const groupPoolInlineItems = useMemo(
    () =>
      isGroup && !creating && !deletedExternally && selected
        ? buildGroupPoolInlineItems(selected, allGateways, adapters, { locale })
        : [],
    [adapters, allGateways, creating, deletedExternally, isGroup, locale, selected],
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
      ) : deletedExternally ? (
        <StatusBadge tone="error">{gt("gate.concurrency.deletedBadge")}</StatusBadge>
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
          value: deletedExternally ? (
            <StatusBadge tone="error">{gt("gate.concurrency.deletedBadge")}</StatusBadge>
          ) : creating || !groupSummary ? (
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
        { label: gt("gate.detail.prop.id"), value: detailId, mono: true },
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
          value: deletedExternally ? (
            <StatusBadge tone="error">{gt("gate.concurrency.deletedBadge")}</StatusBadge>
          ) : creating || !selected ? (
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
        { label: gt("gate.detail.prop.id"), value: detailId, mono: true },
        { label: gt("gate.detail.prop.entry"), value: gt("gate.detail.prop.entryVal") },
      ];

  const fromMarket = Boolean(!creating && selected?.fromMarket);
  const fullPropItems = propItems;

  const dirtySections = useMemo<PageSaveBarDirtySection[]>(() => {
    void locale;
    if (creating) return [];
    const out: PageSaveBarDirtySection[] = [];
    if (isGroup) {
      if (sectionDirty.groupBasic) out.push({ id: "groupBasic", label: gt("gate.group.card1.title") });
      if (sectionDirty.groupRoutes) out.push({ id: "groupRoutes", label: gt("gate.group.card2.title") });
      if (sectionDirty.groupFailover) out.push({ id: "groupFailover", label: gt("gate.group.card3.title") });
      if (sectionDirty.tags) out.push({ id: "tags", label: gt("gate.detail.tags.title") });
      return out;
    }
    if (sectionDirty.connBasic) {
      out.push({ id: "connBasic", label: gt("gate.conn.card1.title"), onJump: () => setSubTab("conn") });
    }
    if (sectionDirty.connAuth) {
      out.push({ id: "connAuth", label: gt("gate.conn.card2.title"), onJump: () => setSubTab("conn") });
    }
    if (sectionDirty.models) {
      out.push({
        id: "models",
        label: draft.authMode === "subscription" ? gt("gate.models.card.title") : gt("gate.proto.cardTitle"),
        onJump: () => setSubTab("conn"),
      });
    }
    if (sectionDirty.proxy) {
      out.push({ id: "proxy", label: gt("gate.proxySec.title"), onJump: () => setSubTab("routing") });
    }
    if (sectionDirty.headers) {
      out.push({ id: "headers", label: gt("gate.proto.sharedHeadersTitle"), onJump: () => setSubTab("routing") });
    }
    if (sectionDirty.tags) {
      out.push({ id: "tags", label: gt("gate.detail.tags.title"), onJump: () => setSubTab("meta") });
    }
    return out;
  }, [creating, draft.authMode, isGroup, locale, sectionDirty]);

  const tagsCard = (
    <ConfigSectionCard
      className={justCreated ? "spc-unlock-enter" : undefined}
      title={gt("gate.detail.tags.title")}
      subtitle={creating ? gt("gate.detail.tags.subCreate") : gt("gate.detail.tags.subEdit")}
      dirty={creating ? draft.draftUserTags.length > 0 : sectionDirty.tags}
    >
      <div className="sp-form">
        <UserTagEditor
          itemKey={creating || !selected ? editorKey : `gateway:${selected.id}`}
          userTags={draft.draftUserTags}
          suggestions={allUserTags}
          onChange={(draftUserTags) => onDraftChange((prev) => ({ ...prev, draftUserTags }))}
        />
        {!creating && selected && fromMarket && (
          <MarketCategoryList
            categories={readGatewayMarketCategories(selected)}
            sourceLabel={marketSourceLabel()}
            hideWhenEmpty
          />
        )}
      </div>
    </ConfigSectionCard>
  );

  const diagnosticsCard = !creating && !deletedExternally && selected ? (
    <DiagnosticsUsageSection
      className={justCreated ? "spc-unlock-enter" : undefined}
      selectedId={selected.id}
      diagnostics={diagnostics}
      gateways={allGateways}
      loading={diagnosticsLoading}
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
      ref={setShellRef}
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
        actions={
          deletedExternally ? undefined : (
          <>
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
            {!creating && (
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
          )
        }
      />

      <PropList items={fullPropItems} />

      {!isGroup && !creating && !deletedExternally && providerQuotaView && (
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

      {deletedExternally && !creating && (
        <div className="gate-inspector-notices" data-gate-deleted-externally="true">
          <Notice
            tone="error"
            text={gt("gate.concurrency.deletedNotice")}
            actions={
              <>
                {onSaveDeletedAsNew && (
                  <Button size="small" variant="primary" data-action="save-deleted-as-new" onClick={onSaveDeletedAsNew}>
                    {gt("gate.concurrency.saveAsNew")}
                  </Button>
                )}
                {onDiscardDeleted && (
                  <Button size="small" variant="quiet" data-action="discard-deleted" onClick={onDiscardDeleted}>
                    {gt("gate.concurrency.discardClose")}
                  </Button>
                )}
              </>
            }
          />
        </div>
      )}

      {!deletedExternally && !creating && externalConflict && externalConflict.gatewayId === selected?.id && (
        <div className="gate-inspector-notices" data-gate-external-conflict="true">
          <Notice
            tone="warn"
            text={gt("gate.concurrency.conflictNotice", {
              sections: formatGatewaySectionLabels(externalConflict.conflictedSections, draft, locale),
            })}
            actions={
              <>
                {onAdoptExternal && (
                  <Button size="small" variant="primary" data-action="adopt-external" onClick={onAdoptExternal}>
                    {gt("gate.concurrency.adoptExternal")}
                  </Button>
                )}
                {onKeepLocalOverExternal && (
                  <Button size="small" variant="quiet" data-action="keep-local-overwrite" onClick={onKeepLocalOverExternal}>
                    {gt("gate.concurrency.keepLocal")}
                  </Button>
                )}
              </>
            }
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
              routeErrors={groupRouteErrors}
              showRouteErrors={submitAttempted || dirty || Boolean(backendGroupError)}
              testing={testing}
              quotaRefreshingIds={quotaRefreshingIds}
              onRefreshProviderQuota={onRefreshProviderQuota}
              onRefreshPoolProviders={onRefreshPoolProviders}
              onDraftChange={onDraftChange}
              onHealthResetDone={onHealthResetDone}
              onHealthError={onHealthError}
            />
            {!creating && !deletedExternally && selected && (() => {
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
              authHeaderError={authHeaderError}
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
              urlError={effectiveUrlError}
              urlFieldIdPrefix={subtabPrefix}
              headerErrors={headerErrors}
              showHeaderErrors={creating || dirty || submitAttempted}
              headerErrorFocus={headerErrorFocus}
              onClearUrlError={() => setEndpointUrlError(null)}
              onDraftChange={onDraftChange}
              onTestProtocol={(proto) => onTest(proto)}
              collectRemoteDraft={collectRemoteDraft}
              onModelsFetched={onModelsFetched}
              onPickDefault={onPickDefault}
              onPickMapping={onPickMapping}
              onAutoAssignModels={onAutoAssignModels}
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
              dirty={dirty}
              draft={draft}
              headerErrors={headerErrors}
              showErrors={creating || dirty || submitAttempted}
              onDraftChange={onDraftChange}
            />
            {tagsCard}
          </>
        ) : (
          <>
            {!deletedExternally && (
              <ProviderHealthBanner
                gatewayId={selected?.id}
                providerName={selected?.name}
                health={selected?.health}
                quota={selected?.quota}
                onResetDone={onHealthResetDone}
                onCooldownExpired={onCooldownExpired}
                onError={onHealthError}
              />
            )}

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
                authHeaderError={authHeaderError}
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
                creating={false}
                dirty={sectionDirty.models}
                selected={selected}
                draft={draft}
                adapters={adapters}
                testingProtocol={testingProtocol}
                testingAll={testing}
                apiKeyEditSeq={apiKeyEditSeq}
                proxyCredEditSeq={proxyCredEditSeq}
                urlError={effectiveUrlError}
                urlFieldIdPrefix={subtabPrefix}
                headerErrors={headerErrors}
                showHeaderErrors={dirty || submitAttempted}
                headerErrorFocus={headerErrorFocus}
                onClearUrlError={() => setEndpointUrlError(null)}
                onDraftChange={onDraftChange}
                onTestProtocol={(proto) => onTest(proto)}
                collectRemoteDraft={collectRemoteDraft}
                onModelsFetched={onModelsFetched}
                onPickDefault={onPickDefault}
                onPickMapping={onPickMapping}
                onAutoAssignModels={onAutoAssignModels}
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
                onDraftChange={onDraftChange}
                onOpenGlobalProxy={onOpenGlobalProxy}
              />
              <GatewayHeadersModelsForm
                dirty={sectionDirty.headers}
                draft={draft}
                headerErrors={headerErrors}
                showErrors={dirty || submitAttempted}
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
        )}

        {creating && (
          <LockedPreviewGrid
            ariaLabel={gt("gate.detail.locked.aria")}
            lockedLabel={gt("gate.detail.pill.locked")}
            items={lockedItems}
          />
        )}
      </div>

      {!deletedExternally && (
        <GatewaySaveBar
          mode={creating ? "create" : "edit"}
          dirty={dirty}
          saving={saving}
          canSave={!(creating && createExiting)}
          dirtySections={dirtySections}
          validationIssues={validationIssues}
          onValidationBlocked={() => setSubmitAttempted(true)}
          onSwitchTab={!isGroup && !creating ? (tabId) => setSubTab(tabId as ProviderSubTab) : undefined}
          errorText={
            groupExternalBlocked
              ? groupExternalBlockedMessage
              : isGroup && (submitAttempted || dirty || Boolean(backendGroupError)) && groupRouteErrors[0]
                ? groupRouteErrors[0].message
                : (submitAttempted || dirty) && policyErrors[0]
                  ? policyErrors[0].message
                  : !isGroup && (submitAttempted || dirty || creating) && headerErrors[0]
                    ? headerErrors[0].message
                    : effectiveUrlError?.message
          }
          changeToken={draftChangeToken}
          saveLabel={creating ? (isGroup ? gt("gate.common.createGroup") : gt("gate.common.createProvider")) : undefined}
          cancelLabel={creating ? gt("gate.common.cancel") : undefined}
          onCancel={creating ? onCancelCreate : undefined}
          onReset={!creating ? handleReset : undefined}
          onSave={creating ? handleCreateSave : handleEditSave}
        />
      )}

      <TestResultDialog testResult={testResult} onClose={onDismissTestResult} />
    </div>
  );
}
