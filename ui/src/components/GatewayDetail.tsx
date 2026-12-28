import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from "react";
import type { GatewayAuthStatus, GatewayRemoteModel, UnifiedQuotaSnapshot } from "@hikoo-core/ai-law-contracts";
import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import {
  ActionMenu,
  AdvancedSection,
  Avatar,
  Button,
  ConfigSectionCard,
  ConfigSubTabPanel,
  ConfigSubTabs,
  DetailBar,
  MarketCategoryList,
  PageSaveBar,
  PropList,
  QuotaMetricGrid,
  UserTagEditor,
  focusFormField,
  usePaperToast,
  useUiLocale,
  validateHikooIdInput,
  type AdvancedSummaryItem,
  type ConfigSubTabItem,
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
  summarizeGroupRoutes,
  validateGroupRoutesForSave,
  validateProviderEndpointsForSave,
  type GatewayDraft,
  type GatewayListItem,
  type GatewayModelInUseReference,
  type GatewaySection,
  type GroupRouteValidationError,
  type ProviderAdapterInfo,
  type SubscriptionTargetInfo,
} from "../gateway-draft.js";

function GatewaySaveBar(props: PageSaveBarProps) {
  return <PageSaveBar {...props} />;
}
import { gt } from "../i18n.js";
import type { NetworkRoutingConfig } from "../network-types.js";
import type { SubscriptionBusyAction } from "../useGatewaySubscription.js";
import { DiagnosticsUsageSection, TestResultDialog, type GatewayTestResultView } from "./DiagnosticsUsageSection.js";
import { ExternalGatewayReadonlyDetail } from "./ExternalGatewayReadonlyDetail.js";
import { GatewayConnectionAuthForm, type DraftUpdater } from "./GatewayConnectionAuthForm.js";
import {
  GatewayDetailNotices,
  buildGatewayDirtySections,
  buildGatewayPropItems,
} from "./GatewayDetailChrome.js";
import { GatewayHeadersModelsForm } from "./GatewayHeadersModelsForm.js";
import { GatewayProxySection } from "./GatewayProxySection.js";
import { ModelGroupForm } from "./ModelGroupForm.js";
import { ModelGroupExportTabPanel, ModelGroupStatusStrip } from "./ModelGroupStatusStrip.js";
import { ProtocolEndpointsCard } from "./ProtocolEndpointsCard.js";
import { ProviderHealthBanner } from "./ProviderHealthBanner.js";
import { ProviderPresetWall } from "./ProviderPresetWall.js";
import { buildGroupPoolInlineItems, canQueryProviderQuota, resolveProviderQuotaView } from "../quota-adapter.js";
import type { DraftGatewayPayload } from "./RemoteModelsPanel.js";

type ProviderSubTab = "conn" | "routing" | "meta";
type GroupSubTab = "routes" | "export" | "diagnostics";

const PROTO_TAB_PREFIX = "conn:proto:";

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
  backendGroupError?: GroupRouteValidationError | null;
  backendModelInUseRefs?: readonly GatewayModelInUseReference[];
  onOpenIdentity?: (identityId: string) => void;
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
  onSubscriptionSaved?: (gatewayId: string, snapshot: UnifiedQuotaSnapshot | null) => void;
  apiKeyEditSeq: number;
  apiKeyClearedByDestChange?: boolean;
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
    backendGroupError = null,
    backendModelInUseRefs = [],
    onOpenIdentity,
    sectionDirty, draftChangeToken, routing,
    adapters, subscriptionTargets, subscriptionStatus, subscriptionLoading, subscriptionBusy,
    onSubscriptionStart, onSubscriptionCancel, onSubscriptionLogout,
    diagnostics, proxyStatus, testResult, onDismissTestResult, saving, testing, testingProtocol, quotaRefreshing, quotaRefreshingIds, diagnosticsLoading = false, onRefreshQuota, onRefreshProviderQuota, onRefreshPoolProviders, onSubscriptionSaved, apiKeyEditSeq, apiKeyClearedByDestChange = false, proxyCredEditSeq, presetResetTick = 0, inspectorRef,
    onOpenGlobalProxy, onOpenUsageTab, onBack, onCancelCreate, onReset, onTest, onSave, onOpenPublish,
    onDelete, onDraftChange, onAdapterChange, onSelectPreset, onSelectSubscriptionPreset, onSwitchSourceMode, onOpenAdapterLibrary, collectRemoteDraft, onModelsFetched, onPickDefault,
    onPickMapping, onAutoAssignModels, onViewDefaultGroup, onDeriveCustomGroup, onStatus, onHealthResetDone, onCooldownExpired, onHealthError,
  } = props;

  const locale = useUiLocale();
  const toast = usePaperToast();
  const subtabPrefix = useId();
  const idFieldId = `${subtabPrefix}-resource-id`;
  const shellElRef = useRef<HTMLDivElement | null>(null);
  const configStackRef = useRef<HTMLDivElement | null>(null);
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
  useEffect(() => {
    if (configStackRef.current) {
      configStackRef.current.inert = Boolean(saving);
    }
  }, [saving]);

  const [subTab, setSubTab] = useState<ProviderSubTab>("conn");
  const [groupSubTab, setGroupSubTab] = useState<GroupSubTab>("routes");
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [endpointUrlTouched, setEndpointUrlTouched] = useState(false);
  // Every blocked save unfolds the models with errors again: a folded one has no fields to focus.
  const [revealErrorsSeq, setRevealErrorsSeq] = useState(0);
  const [endpointUrlError, setEndpointUrlError] = useState<{
    protocol: GatewayProtocol;
    message: string;
    seq: number;
  } | null>(null);

  const existingGatewayIds = useMemo(
    () => new Set(allGateways.map((g) => g.id)),
    [allGateways],
  );

  useEffect(() => {
    setSubTab("conn");
    setGroupSubTab("routes");
    setSubmitAttempted(false);
    setEndpointUrlTouched(false);
    setEndpointUrlError(null);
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
    if (urlErr.code === "dashscope_hk_workspace_required" && draft.pendingRegionId === "hk") {
      setSubmitAttempted(true);
      setEndpointUrlError(null);
      if (!creating) setSubTab("conn");
      toast.push({ tone: "error", text: urlErr.message });
      queueMicrotask(() => focusFormField("gate-dashscope-hk-workspace"));
      return false;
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

  const handleGuardedTest = (protocol?: GatewayProtocol) => {
    if (!isGroup && !validateEndpointsOrFocus()) return;
    onTest(protocol);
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
    if (!validateEndpointsOrFocus()) return;
    onSave();
  };

  const handleEditSave = () => {
    if (groupExternalBlocked || saving) return;
    if (isGroup && groupRouteErrors.length > 0) {
      setSubmitAttempted(true);
      setGroupSubTab("routes");
      toast.push({ tone: "error", text: groupRouteErrors[0].message });
      focusFormField(groupRouteErrors[0].fieldId);
      return;
    }
    if (!validateEndpointsOrFocus()) return;
    onSave();
  };

  const handleReset = () => {
    setEndpointUrlError(null);
    setEndpointUrlTouched(false);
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
  const avatarStatus: StatusTone | "" = creating || !selected ? "" : gatewayTone(selected, allGateways);
  const groupSummary = isGroup && selected ? summarizeGroupRoutes(selected, allGateways) : undefined;

  const connDirty = !creating && (sectionDirty.connBasic || sectionDirty.connAuth || sectionDirty.models);
  const routingDirty = !creating && (sectionDirty.proxy || sectionDirty.headers);
  const metaDirty = !creating && sectionDirty.tags;

  const isPendingDashscopeHk = draft.adapter === "dashscope" && draft.pendingRegionId === "hk";
  const liveEndpointUrlError = useMemo(() => validateProviderEndpointsForSave(draft), [draft]);
  const showLiveEndpointUrlError = creating
    ? submitAttempted || endpointUrlTouched
    : dirty || submitAttempted || endpointUrlTouched || Boolean(liveEndpointUrlError?.disabled);
  const effectiveUrlError = useMemo(
    () =>
      endpointUrlError ??
      (liveEndpointUrlError && showLiveEndpointUrlError && !(isPendingDashscopeHk && liveEndpointUrlError.code === "dashscope_hk_workspace_required")
        ? { protocol: liveEndpointUrlError.protocol, message: liveEndpointUrlError.message, seq: 0 }
        : null),
    [endpointUrlError, isPendingDashscopeHk, liveEndpointUrlError, showLiveEndpointUrlError],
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
    const merged: GroupRouteValidationError[] = [...validateGroupRoutesForSave(draft)];
    if (!backendGroupError) return merged;
    if (merged.some((item) => item.fieldId === backendGroupError.fieldId)) return merged;
    return [backendGroupError, ...merged];
  }, [backendGroupError, draft, isGroup]);

  useEffect(() => {
    if (!backendGroupError) return;
    setSubmitAttempted(true);
    if (!creating) {
      if (isGroup) setGroupSubTab("routes");
      else setSubTab("conn");
    }
    window.requestAnimationFrame(() => focusFormField(backendGroupError.fieldId));
  }, [backendGroupError, creating, isGroup]);
  const groupExternalBlocked = isGroup && externalRouteRefs.length > 0;
  const groupExternalBlockedMessage = useMemo(() => {
    if (!groupExternalBlocked) return "";
    const sep = locale.toLowerCase().startsWith("zh") ? "、" : ", ";
    const list = externalRouteRefs.map((g) => (g.name !== g.id ? `${g.name} (${g.id})` : g.id)).join(sep);
    return gt("gate.group.externalBlockedNotice", { list });
  }, [externalRouteRefs, groupExternalBlocked, locale]);

  const validationIssues = useMemo<PageSaveValidationIssue[]>(() => {
    void locale;
    const cleanIssue = (msg: string) => msg.replace(/[。.]$/, "");
    const list: PageSaveValidationIssue[] = [];
    if (creating && !liveIdCheck.valid) {
      const idLabel = isGroup ? gt("gate.group.id.label") : gt("gate.conn.id.label");
      list.push({
        fieldId: idFieldId,
        label: idLabel,
        message: cleanIssue(liveIdCheck.message.replace(/资源 ID/g, idLabel)),
        tabId: isGroup ? undefined : "conn",
      });
    }
    if (!isGroup && liveEndpointUrlError && (creating || dirty || liveEndpointUrlError.disabled)) {
      if (isPendingDashscopeHk && liveEndpointUrlError.code === "dashscope_hk_workspace_required") {
        list.push({
          fieldId: "gate-dashscope-hk-workspace",
          label: gt("gate.region.dashscopeHk.label"),
          message: cleanIssue(liveEndpointUrlError.message),
          tabId: creating ? undefined : "conn",
        });
      } else {
        list.push({
          fieldId: `${subtabPrefix}-url-${liveEndpointUrlError.protocol}`,
          label: liveEndpointUrlError.disabled
            ? gt("gate.proto.disabledUrlLabel", { proto: PROTOCOL_SHORT[liveEndpointUrlError.protocol] })
            : gt("gate.proto.urlLabel", { proto: PROTOCOL_SHORT[liveEndpointUrlError.protocol] }),
          message: cleanIssue(liveEndpointUrlError.message),
          tabId: `${PROTO_TAB_PREFIX}${liveEndpointUrlError.protocol}`,
        });
      }
    }
    if (!isGroup && backendGroupError) {
      list.push({
        fieldId: backendGroupError.fieldId,
        label: backendGroupError.label,
        message: cleanIssue(backendGroupError.message),
        tabId: creating ? undefined : "conn",
      });
    }
    if (groupExternalBlocked) {
      list.push({
        fieldId: "gateway-editor",
        label: gt("gate.group.card2.title"),
        message: cleanIssue(groupExternalBlockedMessage),
        tabId: creating ? undefined : "routes",
      });
    }
    if (isGroup && (creating || dirty || submitAttempted || Boolean(backendGroupError))) {
      for (const issue of groupRouteErrors) {
        list.push({
          fieldId: issue.fieldId,
          label: issue.label,
          message: cleanIssue(issue.message),
          tabId: "routes",
        });
      }
    }
    return list;
  }, [backendGroupError, creating, dirty, groupExternalBlocked, groupExternalBlockedMessage, groupRouteErrors, idFieldId, isGroup, isPendingDashscopeHk, liveEndpointUrlError, liveIdCheck, locale, submitAttempted, subtabPrefix]);

  const connHasError =
    (submitAttempted || Boolean(endpointUrlError) || dirty) &&
    validationIssues.some((issue) => issue.tabId === "conn" || Boolean(issue.tabId?.startsWith(PROTO_TAB_PREFIX)));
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

  const groupRoutesTabDirty =
    !creating &&
    (sectionDirty.groupBasic || sectionDirty.groupRoutes || sectionDirty.groupFailover || sectionDirty.tags);
  const groupRoutesHasError =
    isGroup &&
    (submitAttempted || dirty || Boolean(backendGroupError)) &&
    (groupRouteErrors.length > 0 || groupExternalBlocked);
  const groupSubTabs = useMemo<readonly ConfigSubTabItem<GroupSubTab>[]>(
    () => [
      {
        id: "routes",
        label: gt("gate.detail.groupTab.routes"),
        dirty: groupRoutesTabDirty,
        badge: groupRoutesHasError ? "!" : undefined,
        badgeTone: groupRoutesHasError ? "error" : undefined,
      },
      { id: "export", label: gt("gate.detail.groupTab.export") },
      {
        id: "diagnostics",
        label: gt("gate.detail.groupTab.diagnostics"),
        badge: selected
          ? diagnostics.filter((d) => d.gatewayId === selected.id).length || undefined
          : undefined,
      },
    ],
    [diagnostics, groupRoutesHasError, groupRoutesTabDirty, locale, selected],
  );

  const providerCreateAdvSummary = useMemo<AdvancedSummaryItem[]>(() => {
    void locale;
    const items: AdvancedSummaryItem[] = [];
    if (draft.proxyMode === "direct") items.push({ key: "proxy", label: gt("gate.adv.sum.direct") });
    else if (draft.proxyMode === "node" && draft.proxyNodeId) items.push({ key: "proxy", label: gt("gate.adv.sum.proxyFixed") });
    else if (draft.proxyMode === "custom") items.push({ key: "proxy", label: gt("gate.adv.sum.proxyCustom") });
    if (draft.headers.some((h) => h.key.trim())) {
      items.push({ key: "headers", label: gt("gate.adv.sum.headers", { count: draft.headers.filter((h) => h.key.trim()).length }) });
    }
    if (draft.draftUserTags.length > 0) {
      items.push({ key: "tags", label: gt("gate.adv.sum.tags", { count: draft.draftUserTags.length }) });
    }
    return items;
  }, [draft.draftUserTags.length, draft.headers, draft.proxyMode, draft.proxyNodeId, locale]);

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

  const fullPropItems = buildGatewayPropItems({
    isGroup,
    creating,
    selected,
    draft,
    detailId,
    enabledProtos,
    groupNativeProtos,
    groupSummary,
    groupPoolInlineItems,
  });

  const fromMarket = Boolean(!creating && selected?.fromMarket);

  const dirtySections = useMemo(() => {
    void locale;
    return buildGatewayDirtySections({
      creating,
      isGroup,
      authMode: draft.authMode,
      sectionDirty,
      onSelectSubTab: setSubTab,
    });
  }, [creating, draft.authMode, isGroup, locale, sectionDirty]);

  const groupTagsSlot = (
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
  );

  const tagsCard = (
    <ConfigSectionCard
      className={justCreated ? "spc-unlock-enter" : undefined}
      title={gt("gate.detail.tags.title")}
      dirty={creating ? draft.draftUserTags.length > 0 : sectionDirty.tags}
    >
      {groupTagsSlot}
    </ConfigSectionCard>
  );

  const diagnosticsCard = !creating && selected ? (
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
            <Button size="small" data-action="test" busy={testing && !testingProtocol} onClick={() => handleGuardedTest()}>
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
        }
      />

      {isGroup && !creating && selected ? (
        <ModelGroupStatusStrip
          selected={selected}
          detailId={detailId}
          groupSummary={groupSummary}
          groupPoolInlineItems={groupPoolInlineItems}
          groupNativeProtos={groupNativeProtos}
        />
      ) : !isGroup ? (
        <PropList items={fullPropItems} />
      ) : null}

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
            subscriptionTarget={
              selected && selected.entryKind !== "external"
                ? {
                    scope: "gateway",
                    scopeId: selected.id,
                    subjectName: selected.name || selected.id,
                    onSaved: (snap) => onSubscriptionSaved?.(selected.id, snap),
                  }
                : undefined
            }
            variant="overview"
            showHonestEmpty
          />
        </div>
      )}

      <GatewayDetailNotices
        groupExternalBlocked={groupExternalBlocked}
        groupExternalBlockedMessage={groupExternalBlockedMessage}
        modelInUseReferences={isGroup ? backendModelInUseRefs : undefined}
        onOpenIdentity={onOpenIdentity}
      />

      {!creating && (
        <div className={`gate-subtabs-bar${justCreated ? " spc-unlock-enter" : ""}`}>
          {isGroup ? (
            <ConfigSubTabs
              idPrefix={`${subtabPrefix}-grp`}
              ariaLabel={gt("gate.detail.groupTab.aria")}
              dirtyLabel={gt("gate.detail.pill.dirty")}
              items={groupSubTabs}
              value={groupSubTab}
              onChange={setGroupSubTab}
            />
          ) : (
            <ConfigSubTabs
              idPrefix={subtabPrefix}
              ariaLabel={gt("gate.detail.subtabs.aria")}
              dirtyLabel={gt("gate.detail.pill.dirty")}
              items={providerSubTabs}
              value={subTab}
              onChange={setSubTab}
            />
          )}
        </div>
      )}

      <div ref={configStackRef} className="gate-config-stack" aria-busy={saving || undefined}>
        {isGroup ? (
          creating ? (
            <ModelGroupForm
              key={editorKey}
              creating
              dirty={dirty}
              basicDirty={dirty}
              routesDirty={dirty}
              failoverDirty={dirty}
              tagsDirty={draft.draftUserTags.length > 0}
              tagsSlot={groupTagsSlot}
              selected={selected}
              draft={draft}
              allGateways={allGateways}
              existingGatewayIds={existingGatewayIds}
              adapters={adapters}
              idFieldId={idFieldId}
              showIdEmptyError={submitAttempted}
              idResetKey={`${editorKey}:${presetResetTick}`}
              routeErrors={groupRouteErrors}
              showRouteErrors={submitAttempted || dirty || Boolean(backendGroupError)}
              revealErrorsSeq={revealErrorsSeq}
              testing={testing}
              quotaRefreshingIds={quotaRefreshingIds}
              onRefreshProviderQuota={onRefreshProviderQuota}
              onRefreshPoolProviders={onRefreshPoolProviders}
              onDraftChange={onDraftChange}
              onHealthResetDone={onHealthResetDone}
              onHealthError={onHealthError}
            />
          ) : (
            <>
              <ConfigSubTabPanel
                id="routes"
                activeValue={groupSubTab}
                idPrefix={`${subtabPrefix}-grp`}
                keepMounted
                className="gate-subtab-panel"
              >
                <ModelGroupForm
                  key={editorKey}
                  creating={false}
                  dirty={dirty}
                  basicDirty={sectionDirty.groupBasic}
                  routesDirty={sectionDirty.groupRoutes}
                  failoverDirty={sectionDirty.groupFailover}
                  tagsDirty={sectionDirty.tags}
                  tagsSlot={groupTagsSlot}
                  selected={selected}
                  draft={draft}
                  allGateways={allGateways}
                  existingGatewayIds={existingGatewayIds}
                  adapters={adapters}
                  showIdEmptyError={submitAttempted}
                  idResetKey={editorKey}
                  routeErrors={groupRouteErrors}
                  showRouteErrors={submitAttempted || dirty || Boolean(backendGroupError)}
                  revealErrorsSeq={revealErrorsSeq}
                  testing={testing}
                  quotaRefreshingIds={quotaRefreshingIds}
                  onRefreshProviderQuota={onRefreshProviderQuota}
                  onRefreshPoolProviders={onRefreshPoolProviders}
                  onDraftChange={onDraftChange}
                  onHealthResetDone={onHealthResetDone}
                  onHealthError={onHealthError}
                />
              </ConfigSubTabPanel>

              <ConfigSubTabPanel
                id="export"
                activeValue={groupSubTab}
                idPrefix={`${subtabPrefix}-grp`}
                keepMounted
                className="gate-subtab-panel"
              >
                {selected && (
                  <ModelGroupExportTabPanel
                    selected={selected}
                    allGateways={allGateways}
                    active={active && groupSubTab === "export"}
                    proxyStatus={proxyStatus}
                    onJumpPortConfig={onOpenGlobalProxy}
                    onStatus={onStatus}
                  />
                )}
              </ConfigSubTabPanel>

              <ConfigSubTabPanel
                id="diagnostics"
                activeValue={groupSubTab}
                idPrefix={`${subtabPrefix}-grp`}
                keepMounted
                className="gate-subtab-panel"
              >
                {diagnosticsCard}
              </ConfigSubTabPanel>
            </>
          )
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
              timeoutError={!isGroup && backendGroupError?.fieldId === "gate-provider-timeout" ? backendGroupError.message : undefined}
              showHkWorkspaceError={Boolean(isPendingDashscopeHk && (submitAttempted || (!creating && dirty)))}
              apiKeyClearedByDestChange={apiKeyClearedByDestChange}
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
              onClearUrlError={() => setEndpointUrlError(null)}
              onUrlBlur={() => setEndpointUrlTouched(true)}
              onDraftChange={onDraftChange}
              onTestProtocol={(proto) => handleGuardedTest(proto)}
              collectRemoteDraft={collectRemoteDraft}
              onModelsFetched={onModelsFetched}
              onPickDefault={onPickDefault}
              onPickMapping={onPickMapping}
              onAutoAssignModels={onAutoAssignModels}
              onStatus={onStatus}
            />
            <AdvancedSection
              id="gate-provider-create-advanced"
              title={gt("gate.adv.providerCreate")}
              summaryItems={providerCreateAdvSummary}
            >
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
                onDraftChange={onDraftChange}
              />
              {tagsCard}
            </AdvancedSection>
          </>
        ) : (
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
                timeoutError={!isGroup && backendGroupError?.fieldId === "gate-provider-timeout" ? backendGroupError.message : undefined}
                showHkWorkspaceError={Boolean(isPendingDashscopeHk && (submitAttempted || dirty))}
                apiKeyClearedByDestChange={apiKeyClearedByDestChange}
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
                onClearUrlError={() => setEndpointUrlError(null)}
                onUrlBlur={() => setEndpointUrlTouched(true)}
                onDraftChange={onDraftChange}
                onTestProtocol={(proto) => handleGuardedTest(proto)}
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
      </div>

      <GatewaySaveBar
        mode={creating ? "create" : "edit"}
        dirty={dirty}
        saving={saving}
        canSave={!(creating && createExiting)}
        dirtySections={dirtySections}
        validationIssues={validationIssues}
        onValidationBlocked={() => {
          setSubmitAttempted(true);
          setRevealErrorsSeq((n) => n + 1);
        }}
        onSwitchTab={
          isGroup
            ? () => {
                if (!creating) setGroupSubTab("routes");
              }
            : (tabId) => {
                if (tabId.startsWith(PROTO_TAB_PREFIX)) {
                  const proto = tabId.slice(PROTO_TAB_PREFIX.length) as GatewayProtocol;
                  const targetErr = liveEndpointUrlError ?? effectiveUrlError;
                  if (!creating) setSubTab("conn");
                  if (targetErr?.protocol === proto) {
                    setEndpointUrlError((prev) => ({
                      protocol: proto,
                      message: targetErr.message,
                      seq: (prev?.seq ?? 0) + 1,
                    }));
                  }
                  return;
                }
                if (!creating) setSubTab(tabId as ProviderSubTab);
              }
        }
        errorText={
          groupExternalBlocked
            ? groupExternalBlockedMessage
            : isGroup && (submitAttempted || dirty || Boolean(backendGroupError)) && groupRouteErrors[0]
              ? groupRouteErrors[0].message
              : effectiveUrlError?.message
        }
        changeToken={draftChangeToken}
        saveLabel={creating ? (isGroup ? gt("gate.common.createGroup") : gt("gate.common.createProvider")) : undefined}
        cancelLabel={creating ? gt("gate.common.cancel") : undefined}
        onCancel={creating ? onCancelCreate : undefined}
        onReset={!creating ? handleReset : undefined}
        onSave={creating ? handleCreateSave : handleEditSave}
      />

      <TestResultDialog testResult={testResult} onClose={onDismissTestResult} />
    </div>
  );
}
