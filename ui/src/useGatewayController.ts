import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GatewayProviderHealth } from "@hikoo-core/ai-law-contracts";
import type { GatewayEntryKind, GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import { sound, usePaperToast, useUiBridge, useUiEvent, useUiPreferences, type ListDetailMode, type NoticeTone } from "@hikoo-core/ai-weaver-ui/react";
import type {
  GatewayCachedModels,
  GatewayQuotaQueryResult,
} from "../../src/contract.js";
import {
  GROUP_SECTIONS,
  PROVIDER_SECTIONS,
  applyAdapterPresetToDraft,
  applySubscriptionTargetToDraft,
  buildGatewayPayload,
  canonicalModelRow,
  copyGatewaySection,
  createDerivedGroupDraftFromProvider,
  createDraftFromGateway,
  createInitialAutoPresetMeta,
  errorDetailsCode,
  errorText,
  expireElapsedCooldowns,
  gatewayNeedsAttention,
  isGatewaySectionDirty,
  isGatewaySectionEqual,
  parseKeyDestinationChangedDetails,
  positiveSafeInt,
  readGatewayUserTags,
  reconcileDraftApiKeyDestination,
  resolveSubscriptionLinkTransition,
  updateProtocolEndpointDraft,
  type AutoPresetMeta,
  type GatewayDraft,
  type GatewayKeyDestinationChangedDetails,
  type GatewayListItem,
  type GatewayMergeCandidateGroup,
  type GatewayMergeCommitResult,
  type GatewayMergePreviewResponse,
  type GatewaySection,
  type GatewaysListResponse,
  type LocalAdapterGatewayRef,
  type LocalAdapterIssue,
  type LocalAdapterRecord,
  type ProviderAdapterInfo,
  type SubscriptionLinkSnapshot,
  type SubscriptionTargetInfo,
} from "./gateway-draft.js";
import { gt } from "./i18n.js";
import { EMPTY_NETWORK_ROUTING, type EgressPreset, type NetworkRoutingConfig } from "./network-types.js";
import {
  clearExpiredPeriodicQuota,
  clearExpiredRateLimitQuota,
  isExpiredPeriodicExhaustion,
  resolvePeriodicExhaustionResetMs,
  resolveRateLimitRecoveryMs,
} from "./quota-presentation.js";
import { formatProbeFailureSummary, formatTestResultSummary, type GatewayTestResultView } from "./components/DiagnosticsUsageSection.js";
import { useGatewayQuota } from "./useGatewayQuota.js";
import { useGatewaySubscription } from "./useGatewaySubscription.js";

export function isReducedMotionActive(): boolean {
  if (typeof window === "undefined") return false;
  if (document.documentElement.getAttribute("data-sp-reduced-motion") === "true") return true;
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

const EMPTY_LIST: GatewaysListResponse = {
  gateways: [],
  issues: [],
  proxy: { running: false, host: "127.0.0.1", port: 0, activeLeases: 0, inFlight: 0, diagnostics: [] },
};

function buildFallbackEgressPresets(): EgressPreset[] {
  return [
    { categoryId: "openai", label: "OpenAI", domains: ["api.openai.com", "auth.openai.com", "chatgpt.com", "*.oaistatic.com"] },
    { categoryId: "anthropic", label: "Anthropic", domains: ["api.anthropic.com", "claude.ai", "console.anthropic.com"] },
    { categoryId: "openrouter", label: "OpenRouter", domains: ["openrouter.ai", "*.openrouter.ai"] },
    { categoryId: "deepseek", label: "DeepSeek", domains: ["api.deepseek.com", "platform.deepseek.com"] },
    { categoryId: "google-gemini", label: "Google Gemini", domains: ["generativelanguage.googleapis.com", "aistudio.google.com"] },
    { categoryId: "ollama", label: gt("gate.preset.ollama"), domains: ["127.0.0.1", "localhost"], defaultRoute: "direct" },
    { categoryId: "channel-telegram", label: gt("gate.preset.telegram"), domains: ["api.telegram.org"] },
    { categoryId: "channel-whatsapp", label: gt("gate.preset.whatsapp"), domains: ["*.whatsapp.net", "*.whatsapp.com"] },
    { categoryId: "channel-line", label: gt("gate.preset.line"), domains: ["api.line.me", "api-data.line.me"] },
    { categoryId: "channel-lark", label: gt("gate.preset.lark"), domains: ["*.feishu.cn", "*.larksuite.com"] },
    { categoryId: "channel-wechat", label: gt("gate.preset.wechat"), domains: ["ilinkai.weixin.qq.com", "*.weixin.qq.com"] },
  ];
}

export interface PendingKeyReuseConfirm {
  gatewayId: string;
  editorGen: number;
  expectedDiskDigest: string;
  expectedConfirmedDigest: string | null;
  expectedAdapter: string;
  expectedApiKeyConfigured: boolean;
  details: GatewayKeyDestinationChangedDetails;
  section: GatewaySection;
  sectionsToCommit: ReadonlySet<GatewaySection>;
  payload: ReturnType<typeof buildGatewayPayload>;
  prevSelected: GatewayListItem;
  prevBase: GatewayDraft;
  submittedDraft: GatewayDraft;
}

export interface UseGatewayControllerOptions {
  autoQuotaActive?: boolean;
}

export function useGatewayController(options: UseGatewayControllerOptions = {}) {
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const { preferences } = useUiPreferences();

  const [listState, setListState] = useState<GatewaysListResponse>(EMPTY_LIST);
  const [adapters, setAdapters] = useState<ProviderAdapterInfo[]>([]);
  const [localAdapterIssues, setLocalAdapterIssues] = useState<LocalAdapterIssue[]>([]);
  const [egressPresets, setEgressPresets] = useState<EgressPreset[]>(() => buildFallbackEgressPresets());
  const [networkRouting, setNetworkRouting] = useState<NetworkRoutingConfig>(EMPTY_NETWORK_ROUTING);
  const [subscriptionTargets, setSubscriptionTargets] = useState<SubscriptionTargetInfo[]>([]);
  const [selected, setSelected] = useState<GatewayListItem | undefined>();
  const [creating, setCreating] = useState(false);
  const [createExiting, setCreateExiting] = useState(false);
  const [draft, setDraft] = useState<GatewayDraft>(() => createDraftFromGateway());
  const [createDirty, setCreateDirty] = useState(false);
  const [draftChangeToken, setDraftChangeToken] = useState(0);
  const [desktopMode, setDesktopMode] = useState<ListDetailMode>("split");
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");

  const [usageRefreshSeq, setUsageRefreshSeq] = useState(0);
  const [secretResetTick, setSecretResetTick] = useState(0);
  const [lastSync, setLastSync] = useState<Date | null>(null);
  const [statusMessage, setStatusMessage] = useState("");
  const [statusIsError, setStatusIsError] = useState(false);
  const setActionNotice = useCallback(
    (next: { tone: NoticeTone; text: string } | null) => {
      if (next) toast.push({ tone: next.tone, text: next.text });
    },
    [toast],
  );
  const [testResult, setTestResult] = useState<GatewayTestResultView | null>(null);
  const clearTestResult = useCallback(() => setTestResult(null), []);

  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savingSection, setSavingSection] = useState<GatewaySection | "create" | null>(null);
  const [testing, setTesting] = useState(false);
  const [testingProtocol, setTestingProtocol] = useState<GatewayProtocol | null>(null);
  const [mergeCandidates, setMergeCandidates] = useState<GatewayMergeCandidateGroup[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<GatewayListItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [pendingDiscard, setPendingDiscard] = useState<(() => void) | null>(null);
  const [pendingKeyReuseConfirm, setPendingKeyReuseConfirm] = useState<PendingKeyReuseConfirm | null>(null);

  const [apiKeyEditSeq, setApiKeyEditSeq] = useState(0);
  const [proxyCredEditSeq, setProxyCredEditSeq] = useState(0);
  const [presetResetTick, setPresetResetTick] = useState(0);
  const [editorGen, setEditorGen] = useState(0);

  const baselineDraft = useMemo(
    () => (creating || !selected ? null : createDraftFromGateway(selected, selected.entryKind)),
    [creating, selected],
  );
  const sectionDirty = useMemo<Record<GatewaySection, boolean>>(() => {
    if (creating || !baselineDraft) {
      return {
        connBasic: false,
        connAuth: false,
        proxy: false,
        models: false,
        headers: false,
        groupBasic: false,
        groupRoutes: false,
        groupFailover: false,
      };
    }
    return {
      connBasic: isGatewaySectionDirty("connBasic", draft, baselineDraft),
      connAuth: isGatewaySectionDirty("connAuth", draft, baselineDraft),
      proxy: isGatewaySectionDirty("proxy", draft, baselineDraft),
      models: isGatewaySectionDirty("models", draft, baselineDraft),
      headers: isGatewaySectionDirty("headers", draft, baselineDraft),
      groupBasic: isGatewaySectionDirty("groupBasic", draft, baselineDraft),
      groupRoutes: isGatewaySectionDirty("groupRoutes", draft, baselineDraft),
      groupFailover: isGatewaySectionDirty("groupFailover", draft, baselineDraft),
    };
  }, [baselineDraft, creating, draft]);
  const activeSections = draft.entryKind === "group" ? GROUP_SECTIONS : PROVIDER_SECTIONS;
  const isReadonlyExternal = !creating && selected?.entryKind === "external";
  const dirty = isReadonlyExternal ? false : creating ? createDirty : activeSections.some((s) => sectionDirty[s]);

  const editorGenRef = useRef(0);
  const createSeqRef = useRef(0);
  const exitTimerRef = useRef<number | null>(null);
  const testGenRef = useRef(0);
  const presetMetaRef = useRef<AutoPresetMeta>(createInitialAutoPresetMeta());
  const listStateRef = useRef(listState); listStateRef.current = listState;
  const draftRef = useRef(draft); draftRef.current = draft;
  const dirtyRef = useRef(dirty); dirtyRef.current = dirty;
  const creatingRef = useRef(creating); creatingRef.current = creating;
  const selectedRef = useRef(selected); selectedRef.current = selected;
  const preCreateRef = useRef<{ id: string; entryKind: GatewayListItem["entryKind"] } | null>(null);
  const subLinkSnapshotRef = useRef<SubscriptionLinkSnapshot | null>(null);
  const deleteTargetRef = useRef(deleteTarget); deleteTargetRef.current = deleteTarget;
  const mountedRef = useRef(true);

  useEffect(() => {
    document.documentElement.lang = preferences.locale || "zh-CN";
    // D1-12: Clear prior-locale transient status/notice strings when locale changes so
    // an earlier Chinese message (e.g. clipboard error) never persists in English mode.
    setStatusMessage("");
    setStatusIsError(false);
    setActionNotice(null);
  }, [preferences.locale]);
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => { if (!dirtyRef.current) return; event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      createSeqRef.current += 1;
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
    };
  }, []);

  const setStatus = useCallback((text: string, isError = false) => { setStatusMessage(text); setStatusIsError(isError); }, []);

  const {
    quotaRefreshing,
    quotaRefreshingIds,
    applySnapshots,
    markObservedIds,
    handleRefreshQuota,
    handleRefreshProviderQuota,
    handleRefreshPoolProviders,
    resetQuotaUi,
  } = useGatewayQuota({
    active: options.autoQuotaActive ?? true,
    selected,
    gateways: listState.gateways,
    adapters,
    creatingRef,
    dirtyRef,
    setListState,
    setSelected,
    setStatus,
    setActionNotice,
  });

  const {
    subscriptionStatus,
    subscriptionLoading,
    subscriptionBusy,
    handleSubscriptionStart,
    handleSubscriptionCancel,
    handleSubscriptionLogout,
    resetSubscriptionUi,
  } = useGatewaySubscription({
    selected, creating, editorGen, creatingRef, dirtyRef, setListState, setSelected, setStatus, setActionNotice,
  });

  const openEditor = useCallback((next?: GatewayListItem, defaultEntryKind: GatewayListItem["entryKind"] = "provider", preserveLayout = false) => {
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    editorGenRef.current += 1;
    createSeqRef.current += 1;
    setEditorGen(editorGenRef.current);
    setCreateExiting(false);
    testGenRef.current += 1;
    resetQuotaUi();
    resetSubscriptionUi();
    if (!next) {
      if (!creatingRef.current) {
        preCreateRef.current =
          selectedRef.current &&
          (defaultEntryKind === "group"
            ? selectedRef.current.entryKind === "group"
            : selectedRef.current.entryKind !== "group")
            ? { id: selectedRef.current.id, entryKind: selectedRef.current.entryKind }
            : null;
      }
    } else {
      preCreateRef.current = null;
    }
    presetMetaRef.current = createInitialAutoPresetMeta();
    subLinkSnapshotRef.current = null;
    dirtyRef.current = false;
    setTesting(false); setTestingProtocol(null); setSelected(next); setCreating(!next);
    setPendingKeyReuseConfirm(null);
    setDraft(createDraftFromGateway(next, defaultEntryKind));
    setCreateDirty(false); setDraftChangeToken((n) => n + 1);
    setActionNotice(null); setTestResult(null);
    setApiKeyEditSeq(0); setProxyCredEditSeq(0);
    if (!preserveLayout) {
      setMobileView("detail");
      setDesktopMode((prev) => (prev === "list" ? "split" : prev));
    }
  }, [resetQuotaUi, resetSubscriptionUi]);

  const startDerivedGroup = useCallback((provider: GatewayListItem) => {
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    editorGenRef.current += 1;
    createSeqRef.current += 1;
    setEditorGen(editorGenRef.current);
    setCreateExiting(false);
    testGenRef.current += 1;
    resetQuotaUi();
    resetSubscriptionUi();
    preCreateRef.current = { id: provider.id, entryKind: provider.entryKind };
    presetMetaRef.current = createInitialAutoPresetMeta();
    subLinkSnapshotRef.current = null;
    const existingIds = new Set(listStateRef.current.gateways.map((g) => g.id));
    const derived = createDerivedGroupDraftFromProvider(
      provider,
      existingIds,
      gt("gate.defaultGroup.deriveSuffix"),
    );
    dirtyRef.current = true;
    draftRef.current = derived;
    setTesting(false);
    setTestingProtocol(null);
    setSelected(undefined);
    setCreating(true);
    setPendingKeyReuseConfirm(null);
    setDraft(derived);
    setCreateDirty(true);
    setDraftChangeToken((n) => n + 1);
    setActionNotice(null);
    setTestResult(null);
    setApiKeyEditSeq(0);
    setProxyCredEditSeq(0);
    setMobileView("detail");
    setDesktopMode((prev) => (prev === "list" ? "split" : prev));
  }, [resetQuotaUi, resetSubscriptionUi]);

  const handleResetDraft = useCallback(() => {
    if (creatingRef.current || !selectedRef.current) return;
    openEditor(selectedRef.current, selectedRef.current.entryKind, true);
  }, [openEditor]);

  const handleResetSection = useCallback((section: GatewaySection) => {
    if (creatingRef.current || !selectedRef.current) return;
    const activeId = selectedRef.current.id;
    const base = createDraftFromGateway(selectedRef.current, selectedRef.current.entryKind);
    const snap = section === "connAuth" ? subLinkSnapshotRef.current : null;
    if (section === "connAuth" && base.authMode !== "subscription") {
      subLinkSnapshotRef.current = null;
    }
    const prev = draftRef.current;
    let candidate = copyGatewaySection(prev, base, section);
    if (
      section === "connAuth" &&
      prev.authMode === "subscription" &&
      base.authMode !== "subscription" &&
      snap &&
      snap.gatewayId === activeId
    ) {
      candidate = {
        ...candidate,
        adapter: prev.adapter === snap.linked.adapter ? snap.prev.adapter : candidate.adapter,
        upstreamUrl: prev.upstreamUrl === snap.linked.upstreamUrl ? snap.prev.upstreamUrl : candidate.upstreamUrl,
        protocol: prev.protocol === snap.linked.protocol ? snap.prev.protocol : candidate.protocol,
      };
    }
    const reconciled = reconcileDraftApiKeyDestination(prev, candidate, {
      forceClearOnAdapterChange: true,
    });
    draftRef.current = reconciled.draft;
    setDraft(reconciled.draft);
    setDraftChangeToken((n) => n + 1);
    if (section === "connAuth" || reconciled.clearedApiKey) {
      setApiKeyEditSeq((n) => n + 1);
      if (reconciled.clearedApiKey) setSecretResetTick((n) => n + 1);
    }
    if (section === "proxy") setProxyCredEditSeq((n) => n + 1);
    setPendingKeyReuseConfirm(null);
    setActionNotice(null);
  }, []);

  const clearSelection = useCallback(() => {
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    editorGenRef.current += 1;
    createSeqRef.current += 1;
    preCreateRef.current = null;
    setEditorGen(editorGenRef.current);
    setCreateExiting(false);
    testGenRef.current += 1;
    resetQuotaUi();
    resetSubscriptionUi();
    presetMetaRef.current = createInitialAutoPresetMeta();
    subLinkSnapshotRef.current = null;
    dirtyRef.current = false;
    setTesting(false);
    setTestingProtocol(null);
    setPendingKeyReuseConfirm(null);
    setSelected(undefined);
    setCreating(false);
    setDraft(createDraftFromGateway());
    setCreateDirty(false);
    setDraftChangeToken((n) => n + 1);
    setActionNotice(null);
    setTestResult(null);
    setApiKeyEditSeq(0); setProxyCredEditSeq(0);
    setMobileView("list");
  }, [resetQuotaUi, resetSubscriptionUi]);

  const cancelCreate = useCallback(
    (after?: () => void) => {
      createSeqRef.current += 1;
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
      const finish = () => {
        const restore = after ? null : preCreateRef.current;
        preCreateRef.current = null;
        if (restore) {
          const prev = listStateRef.current.gateways.find(
            (gw) => gw.id === restore.id && gw.entryKind === restore.entryKind,
          );
          if (prev) {
            openEditor(prev, prev.entryKind, true);
            return;
          }
        }
        clearSelection();
        after?.();
      };
      if (isReducedMotionActive()) {
        finish();
        return;
      }
      setCreateExiting(true);
      exitTimerRef.current = window.setTimeout(() => {
        exitTimerRef.current = null;
        finish();
      }, 150);
    },
    [clearSelection, openEditor],
  );

  const requestDiscard = useCallback((next: () => void) => {
    setPendingDiscard(() => next);
  }, []);

  const withDiscardGuard = useCallback((next: () => void) => {
    if (!dirtyRef.current) next(); else setPendingDiscard(() => next);
  }, []);

  const bumpSecretResetTick = useCallback(() => {
    setSecretResetTick((n) => n + 1);
  }, []);

  const refreshAdapters = useCallback(async () => {
    if (!bridge) return null;
    try {
      const adaptersRes = await bridge.invoke<{
        adapters: ProviderAdapterInfo[];
        subscriptionTargets?: SubscriptionTargetInfo[];
        egressPresets?: EgressPreset[];
        localIssues?: LocalAdapterIssue[];
      }>("gateways.adapters");
      if (!mountedRef.current || !adaptersRes) return null;
      setAdapters(adaptersRes.adapters);
      setSubscriptionTargets(adaptersRes.subscriptionTargets ?? []);
      if (Array.isArray(adaptersRes.egressPresets) && adaptersRes.egressPresets.length > 0) {
        setEgressPresets(adaptersRes.egressPresets);
      }
      setLocalAdapterIssues(Array.isArray(adaptersRes.localIssues) ? adaptersRes.localIssues : []);
      return adaptersRes;
    } catch {
      return null;
    }
  }, [bridge]);

  const refresh = useCallback(async (keepSelection = true, expectedGatewayIds?: readonly string[]) => {
    if (!bridge) {
      if (expectedGatewayIds) throw new Error(gt("gate.host.unavailableText"));
      return;
    }
    const gen = editorGenRef.current;
    const activeId = selectedRef.current?.id;
    setRefreshing(true);
    try {
      const [listRes, adaptersRes, routingRes, mergePreviewRes] = await Promise.all([
        bridge.invoke<GatewaysListResponse>("gateways.list", {
          autoRefresh: false,
        }),
        bridge.invoke<{
          adapters: ProviderAdapterInfo[];
          subscriptionTargets?: SubscriptionTargetInfo[];
          egressPresets?: EgressPreset[];
          localIssues?: LocalAdapterIssue[];
        }>("gateways.adapters").catch(() => null),
        bridge.invoke<NetworkRoutingConfig>("gateway.network.routing.get").catch(() => null),
        bridge.invoke<GatewayMergePreviewResponse>("gateways.merge.preview", {}).catch(() => null),
      ]);
      markObservedIds(listRes.gateways.map((g) => g.id));
      setListState(listRes);
      setMergeCandidates(Array.isArray(mergePreviewRes?.candidates) ? mergePreviewRes.candidates : []);
      const missing = expectedGatewayIds?.find(id => !listRes.gateways.some(gateway => gateway.id === id));
      if (missing) throw new Error(gt("gate.market.localMissing", { id: missing }));
      if (adaptersRes) {
        setAdapters(adaptersRes.adapters);
        setSubscriptionTargets(adaptersRes.subscriptionTargets ?? []);
        if (Array.isArray(adaptersRes.egressPresets) && adaptersRes.egressPresets.length > 0) {
          setEgressPresets(adaptersRes.egressPresets);
        }
        setLocalAdapterIssues(Array.isArray(adaptersRes.localIssues) ? adaptersRes.localIssues : []);
      }
      if (routingRes) {
        setNetworkRouting(routingRes);
      }
      setLastSync(new Date());
      setUsageRefreshSeq((n) => n + 1);

      if (keepSelection && !creatingRef.current && activeId && gen === editorGenRef.current) {
        const current = selectedRef.current;
        const updated = listRes.gateways.find((g) => g.id === activeId);
        if (!updated) {
          if (!dirtyRef.current) clearSelection();
          return;
        }
        if (current) {
          const merged: GatewayListItem = {
            ...updated,
            ...(current.cachedModels && updated.cachedModelsMeta?.fetchedAt === current.cachedModels.fetchedAt
              ? { cachedModels: current.cachedModels }
              : {}),
          };
          const changed =
            JSON.stringify({ ...merged, cachedModels: undefined }) !==
            JSON.stringify({ ...current, cachedModels: undefined });
          setSelected(merged);
          if (changed && !dirtyRef.current) {
            const full = await bridge.invoke<GatewayListItem>("gateways.get", {
              id: merged.id,
              autoRefresh: false,
            }).catch(() => merged);
            if (gen === editorGenRef.current && !dirtyRef.current && !creatingRef.current && selectedRef.current?.id === activeId) {
              openEditor(full);
            }
          }
        }
      }
    } catch (error) {
      const message = errorText(error);
      setStatus(message, true);
      setActionNotice({ tone: "error", text: message });
      if (expectedGatewayIds) throw error;
    } finally {
      setRefreshing(false);
    }
  }, [bridge, clearSelection, markObservedIds, openEditor, setStatus]);

  useEffect(() => { void refresh(false); }, [refresh]);

  useUiEvent<{ kind?: unknown }>("opendata.changed", (payload) => {
    const kind = payload && typeof payload === "object" ? payload.kind : undefined;
    if (kind === undefined || kind === "gateway" || kind === "network-routing") {
      setSecretResetTick((n) => n + 1);
    }
    if (!dirtyRef.current && !deleteTargetRef.current) void refresh(true);
  });

  useUiEvent<{ gatewayId?: unknown; health?: GatewayProviderHealth }>("hikoo.gate-of-ai.health.changed", (payload) => {
    if (!payload || typeof payload !== "object") return;
    const { gatewayId, health } = payload;
    if (typeof gatewayId !== "string" || !health || typeof health !== "object") return;
    setListState((prev) => ({ ...prev, gateways: prev.gateways.map((gw) => (gw.id === gatewayId ? { ...gw, health } : gw)) }));
    setSelected((prev) => (!creatingRef.current && prev?.id === gatewayId ? { ...prev, health } : prev));
  });

  useEffect(() => {
    let nextUntil = Infinity;
    const nowStart = Date.now();
    for (const gw of listState.gateways) {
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
      const { expiredIds } = expireElapsedCooldowns(listState.gateways, now);
      setListState((prev) => {
        const res = expireElapsedCooldowns(prev.gateways, now);
        return res.changed ? { ...prev, gateways: res.gateways } : prev;
      });
      setSelected((prev) => {
        if (!prev) return prev;
        const res = expireElapsedCooldowns([prev], now);
        return res.changed ? res.gateways[0] : prev;
      });
      if (bridge && expiredIds.length > 0) {
        void Promise.all(
          expiredIds.map((id) =>
            bridge.invoke<GatewayListItem>("gateways.get", {
              id,
              autoRefresh: false,
            }).catch(() => null),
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
              if (creatingRef.current || !prev) return prev;
              const nextHealth = healthById.get(prev.id);
              return nextHealth ? { ...prev, health: nextHealth } : prev;
            });
          }
        });
      }
    }, Math.max(50, nextUntil - Date.now() + 50));
    return () => clearTimeout(timer);
  }, [applySnapshots, bridge, listState.gateways]);

  const handleSelectGateway = useCallback((gw: GatewayListItem) => {
    if (!bridge) return;
    if (!creatingRef.current && selectedRef.current?.id === gw.id) {
      setMobileView("detail");
      setDesktopMode((prev) => (prev === "list" ? "split" : prev));
      return;
    }
    const openSelected = () => {
      const gen = (editorGenRef.current += 1);
      createSeqRef.current += 1;
      setEditorGen(gen);
      testGenRef.current += 1;
      setTesting(false);
      setSelected(undefined);
      setCreating(false);
      setCreateExiting(false);
      setActionNotice(null);
      setTestResult(null);
      setMobileView("detail");
      setDesktopMode((prev) => (prev === "list" ? "split" : prev));
      void bridge.invoke<GatewayListItem>("gateways.get", {
        id: gw.id,
        autoRefresh: false,
      }).catch(() => gw).then((full) => {
        if (gen !== editorGenRef.current || dirtyRef.current) return;
        openEditor(full);
      });
    };
    withDiscardGuard(() => {
      if (creatingRef.current) cancelCreate(openSelected);
      else openSelected();
    });
  }, [bridge, cancelCreate, openEditor, withDiscardGuard]);

  const handleDraftChange = useCallback(
    (
      updater: (prev: GatewayDraft) => GatewayDraft,
      options?: {
        invalidateTest?: boolean;
        touchAuth?: boolean;
        bumpApiKeySeq?: boolean;
        bumpProxyCredSeq?: boolean;
        subLink?: "enter" | "leave";
      },
    ) => {
      const prevPresetMeta: AutoPresetMeta = {
        ...presetMetaRef.current,
        generatedHeaderValues: { ...presetMetaRef.current.generatedHeaderValues },
      };
      if (options?.touchAuth) presetMetaRef.current.authTouchedByUser = true;
      if (options?.bumpApiKeySeq) setApiKeyEditSeq((n) => n + 1);
      if (options?.bumpProxyCredSeq) setProxyCredEditSeq((n) => n + 1);
      if (options?.invalidateTest) { testGenRef.current += 1; setTesting(false); setTestingProtocol(null); setTestResult(null); }
      const subLink = options?.subLink;
      const gatewayId = creatingRef.current ? "__create__" : (selectedRef.current?.id ?? "");
      const prev = draftRef.current;
      let rawNext = updater(prev);
      if (subLink) {
        const transitioned = resolveSubscriptionLinkTransition({
          subLink,
          gatewayId,
          prev,
          rawNext,
          prevPresetMeta,
          currentPresetMeta: presetMetaRef.current,
          snapshot: subLinkSnapshotRef.current,
        });
        rawNext = transitioned.draft;
        presetMetaRef.current = transitioned.presetMeta;
        subLinkSnapshotRef.current = transitioned.snapshot;
      }
      const reconciled = reconcileDraftApiKeyDestination(prev, rawNext);
      draftRef.current = reconciled.draft;
      setDraft(reconciled.draft);
      if (reconciled.clearedApiKey) {
        setApiKeyEditSeq((n) => n + 1);
        setSecretResetTick((n) => n + 1);
      }
      setDraftChangeToken((n) => n + 1);
      if (creatingRef.current) setCreateDirty(true);
    },
    [],
  );

  const applyAdapterToDraft = useCallback(
    (nextAdapterId: string, preset: ProviderAdapterInfo | undefined, mode: "select" | "preset") => {
      testGenRef.current += 1;
      setTesting(false);
      setTestResult(null);
      setDraftChangeToken((n) => n + 1);
      if (creatingRef.current) setCreateDirty(true);
      const prev = draftRef.current;
      let candidate: GatewayDraft;
      if (mode === "preset" && preset) {
        subLinkSnapshotRef.current = null;
        const existingIds = new Set(listStateRef.current.gateways.map((g) => g.id));
        const applied = applyAdapterPresetToDraft(prev, preset, presetMetaRef.current, {
          existingIds,
          fromPresetWall: true,
        });
        presetMetaRef.current = applied.meta;
        candidate = applied.draft;
      } else {
        const updated = { ...prev, adapter: nextAdapterId };
        candidate = updated;
        if (creatingRef.current && nextAdapterId && preset) {
          const applied = applyAdapterPresetToDraft(updated, preset, presetMetaRef.current);
          presetMetaRef.current = applied.meta;
          candidate = applied.draft;
        }
      }
      const reconciled = reconcileDraftApiKeyDestination(prev, candidate, {
        forceClearOnAdapterChange: true,
      });
      draftRef.current = reconciled.draft;
      setDraft(reconciled.draft);
      if (creatingRef.current && reconciled.draft.id !== prev.id) {
        setPresetResetTick((n) => n + 1);
      }
      if (reconciled.clearedApiKey || (prev.apiKey && !reconciled.draft.apiKey)) {
        setApiKeyEditSeq((n) => n + 1);
        setSecretResetTick((n) => n + 1);
      }
    },
    [],
  );

  const handleAdapterChange = useCallback(
    (nextAdapterId: string) => {
      const preset = nextAdapterId ? adapters.find((a) => a.id === nextAdapterId) : undefined;
      applyAdapterToDraft(nextAdapterId, preset, "select");
    },
    [adapters, applyAdapterToDraft],
  );

  const handleSelectPreset = useCallback(
    (presetId: string) => {
      if (!creatingRef.current || !presetId) return;
      const preset = adapters.find((a) => a.id === presetId);
      if (!preset) return;
      applyAdapterToDraft(presetId, preset, "preset");
    },
    [adapters, applyAdapterToDraft],
  );

  const handleSelectSubscriptionPreset = useCallback(
    (targetId: string) => {
      if (!targetId) return;
      const target = subscriptionTargets.find((item) => item.targetId === targetId);
      if (!target) return;
      const existingIds = new Set(listStateRef.current.gateways.map((g) => g.id));
      handleDraftChange(
        (prev) => {
          const applied = applySubscriptionTargetToDraft(prev, target, presetMetaRef.current, {
            existingIds,
            fromPresetWall: creatingRef.current,
          });
          presetMetaRef.current = applied.meta;
          if (creatingRef.current && applied.draft.id !== prev.id) {
            setPresetResetTick((n) => n + 1);
          }
          return applied.draft;
        },
        { invalidateTest: true, touchAuth: true, bumpApiKeySeq: true, subLink: "enter" },
      );
    },
    [handleDraftChange, subscriptionTargets],
  );

  const handleSwitchSourceMode = useCallback(
    (mode: "api" | "subscription") => {
      const cur = draftRef.current;
      if (mode === "subscription") {
        if (cur.authMode === "subscription") return;
        const targetId =
          cur.subscriptionTarget && subscriptionTargets.some((t) => t.targetId === cur.subscriptionTarget)
            ? cur.subscriptionTarget
            : subscriptionTargets[0]?.targetId;
        if (targetId) {
          handleSelectSubscriptionPreset(targetId);
        } else {
          handleDraftChange(
            (prev) => ({
              ...prev,
              authMode: "subscription",
              adapter: "",
              apiKey: "",
              clearApiKey: false,
            }),
            { invalidateTest: true, touchAuth: true, bumpApiKeySeq: true, subLink: "enter" },
          );
        }
        return;
      }
      if (cur.authMode !== "subscription") return;
      handleDraftChange(
        (prev) => ({
          ...prev,
          authMode: "api-key",
          subscriptionTarget: "",
        }),
        { invalidateTest: true, touchAuth: true, subLink: "leave" },
      );
    },
    [handleDraftChange, handleSelectSubscriptionPreset, subscriptionTargets],
  );

  const applySectionSaveSuccess = useCallback(
    (
      saved: GatewayListItem,
      prevSelected: GatewayListItem,
      prevBase: GatewayDraft,
      submittedDraft: GatewayDraft,
      sectionsToCommit: ReadonlySet<GatewaySection>,
      stillActive: () => boolean,
    ) => {
      if (sectionsToCommit.has("connAuth") || sectionsToCommit.has("proxy")) {
        setSecretResetTick((n) => n + 1);
      }
      const label = saved.entryKind === "group" ? gt("gate.common.group") : gt("gate.common.providerGateway");
      const savedWithCache: GatewayListItem = {
        ...saved,
        ...(prevSelected.cachedModels && saved.cachedModelsMeta?.fetchedAt === prevSelected.cachedModels.fetchedAt
          ? { cachedModels: prevSelected.cachedModels }
          : {}),
      };
      setListState((prev) => ({
        ...prev,
        gateways: prev.gateways.map((g) => (g.id === saved.id ? savedWithCache : g)),
      }));
      if (!stillActive()) {
        void refresh(false);
        return;
      }
      if (sectionsToCommit.has("connAuth") && saved.authMode === "subscription") {
        subLinkSnapshotRef.current = null;
      }
      const nextBase = createDraftFromGateway(savedWithCache, savedWithCache.entryKind);
      const sections = savedWithCache.entryKind === "group" ? GROUP_SECTIONS : PROVIDER_SECTIONS;
      setSelected(savedWithCache);
      setDraft((prev) => {
        let next = nextBase;
        for (const s of sections) {
          if (sectionsToCommit.has(s)) {
            if (!isGatewaySectionEqual(s, prev, submittedDraft)) {
              next = copyGatewaySection(next, prev, s);
            }
          } else if (isGatewaySectionDirty(s, prev, prevBase)) {
            next = copyGatewaySection(next, prev, s);
          }
        }
        return next;
      });
      setDraftChangeToken((n) => n + 1);
      setActionNotice({ tone: "ok", text: gt("gate.ctrl.savedNotice", { label }) });
      setStatus(gt("gate.ctrl.savedStatus", { label }));
      void refresh(true);
    },
    [refresh, setStatus],
  );

  const handleSave = useCallback(async (options?: { onCreated?: (saved: GatewayListItem) => void }) => {
    if (!bridge || saving) return;
    if (!creating && selected?.entryKind === "external") return;
    const saveGen = editorGenRef.current;
    const wasCreating = creating;
    const createSeq = createSeqRef.current;
    const stillActive = () =>
      wasCreating ? createSeq === createSeqRef.current && creatingRef.current : saveGen === editorGenRef.current;
    setSaving(true);
    setSavingSection("create");
    setActionNotice(null);
    const payload = buildGatewayPayload(draft, selected);
    try {
      const saved = await bridge.invoke<GatewayListItem>("gateways.save", {
        ...payload,
        create: wasCreating,
        ...(wasCreating && draft.draftUserTags.length > 0 ? { userTags: draft.draftUserTags } : {}),
      });
      setSecretResetTick((n) => n + 1);
      const label = saved.entryKind === "group" ? gt("gate.common.group") : gt("gate.common.providerGateway");
      if (!stillActive()) {
        await refresh(false);
        if (wasCreating) setStatus(gt("gate.ctrl.created", { label, name: saved.name }));
        return;
      }
      dirtyRef.current = false;
      setCreateDirty(false);
      await refresh(false);
      if (!stillActive()) {
        if (wasCreating) setStatus(gt("gate.ctrl.created", { label, name: saved.name }));
        return;
      }
      if (wasCreating) options?.onCreated?.(saved);
      openEditor(saved);
      setActionNotice({ tone: "ok", text: gt("gate.ctrl.savedNotice", { label }) });
      setStatus(gt("gate.ctrl.savedStatus", { label }));
    } catch (error) {
      if (!stillActive()) return;
      const rpcCode = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
      const message = errorText(error);
      if (!wasCreating && rpcCode === "NOT_FOUND") void refresh(false);
      setStatus(message, true);
      setActionNotice({ tone: "error", text: message });
    } finally {
      setSaving(false);
      setSavingSection(null);
    }
  }, [bridge, creating, draft, openEditor, refresh, saving, selected, setStatus]);

  const handleSaveSection = useCallback(async (section: GatewaySection) => {
    if (!bridge || saving || creatingRef.current || !selectedRef.current) return;
    if (selectedRef.current.entryKind === "external") return;
    const saveGen = editorGenRef.current;
    const prevSelected = selectedRef.current;
    const prevBase = createDraftFromGateway(prevSelected, prevSelected.entryKind);
    const submittedDraft = draftRef.current;
    const stillActive = () =>
      !creatingRef.current && saveGen === editorGenRef.current && selectedRef.current?.id === prevSelected.id;
    setSaving(true);
    setSavingSection(section);
    setActionNotice(null);
    const DEST_SECTIONS: readonly GatewaySection[] = ["connBasic", "models", "proxy", "headers"];
    const sectionsToCommit = new Set<GatewaySection>([section]);
    let mergedDraft = copyGatewaySection(prevBase, submittedDraft, section);
    if (
      prevSelected.entryKind !== "group" &&
      (section === "connAuth" || DEST_SECTIONS.includes(section))
    ) {
      const dirtyDestSections = DEST_SECTIONS.filter((s) => isGatewaySectionDirty(s, submittedDraft, prevBase));
      const authProvidesKeyDecision =
        isGatewaySectionDirty("connAuth", submittedDraft, prevBase) &&
        (Boolean(submittedDraft.apiKey) || submittedDraft.clearApiKey || submittedDraft.authMode !== "api-key");
      if (dirtyDestSections.length > 0 && authProvidesKeyDecision) {
        for (const s of [...dirtyDestSections, "connAuth" as const]) {
          sectionsToCommit.add(s);
          mergedDraft = copyGatewaySection(mergedDraft, submittedDraft, s);
        }
      }
    }
    const payload = buildGatewayPayload(mergedDraft, prevSelected);
    try {
      const saved = await bridge.invoke<GatewayListItem>("gateways.save", {
        ...payload,
        create: false,
      });
      applySectionSaveSuccess(saved, prevSelected, prevBase, submittedDraft, sectionsToCommit, stillActive);
    } catch (error) {
      if (!stillActive()) return;
      if (errorDetailsCode(error) === "GATEWAY_KEY_DESTINATION_CHANGED") {
        const details = parseKeyDestinationChangedDetails(error);
        if (details) {
          setPendingKeyReuseConfirm({
            gatewayId: prevSelected.id,
            editorGen: saveGen,
            expectedDiskDigest: prevSelected.diskDigest,
            expectedConfirmedDigest: prevSelected.confirmedDigest,
            expectedAdapter: prevSelected.adapter ?? "",
            expectedApiKeyConfigured: prevSelected.apiKeyConfigured,
            details,
            section,
            sectionsToCommit: new Set(sectionsToCommit),
            payload,
            prevSelected,
            prevBase,
            submittedDraft,
          });
          return;
        }
      }
      const rpcCode = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
      const message = errorText(error);
      if (rpcCode === "NOT_FOUND") void refresh(false);
      setStatus(message, true);
      setActionNotice({ tone: "error", text: message });
    } finally {
      setSaving(false);
      setSavingSection(null);
    }
  }, [applySectionSaveSuccess, bridge, refresh, saving, setStatus]);

  const handleConfirmKeyReuse = useCallback(async () => {
    const pending = pendingKeyReuseConfirm;
    if (!bridge || !pending || saving) return;
    const stillActive = () =>
      !creatingRef.current &&
      pending.editorGen === editorGenRef.current &&
      selectedRef.current?.id === pending.gatewayId;
    if (!stillActive()) {
      setPendingKeyReuseConfirm(null);
      return;
    }
    setSaving(true);
    setSavingSection(pending.section);
    setActionNotice(null);
    try {
      const latest = await bridge.invoke<GatewayListItem>("gateways.get", {
        id: pending.gatewayId,
        autoRefresh: false,
      });
      if (!stillActive()) {
        setPendingKeyReuseConfirm(null);
        return;
      }
      const drifted =
        latest.diskDigest !== pending.expectedDiskDigest ||
        latest.confirmedDigest !== pending.expectedConfirmedDigest ||
        (latest.adapter ?? "") !== pending.expectedAdapter ||
        latest.apiKeyConfigured !== pending.expectedApiKeyConfigured;
      if (drifted) {
        setPendingKeyReuseConfirm(null);
        setListState((prev) => ({
          ...prev,
          gateways: prev.gateways.map((g) => (g.id === latest.id ? latest : g)),
        }));
        setSelected(latest);
        const warnMsg = gt("gate.keyReuse.staleDrifted");
        setActionNotice({ tone: "warn", text: warnMsg });
        setStatus(warnMsg, true);
        return;
      }
      const saved = await bridge.invoke<GatewayListItem>("gateways.save", {
        ...pending.payload,
        create: false,
        confirmReuseApiKey: true,
      });
      setPendingKeyReuseConfirm(null);
      applySectionSaveSuccess(
        saved,
        pending.prevSelected,
        pending.prevBase,
        pending.submittedDraft,
        pending.sectionsToCommit,
        stillActive,
      );
    } catch (error) {
      setPendingKeyReuseConfirm(null);
      if (!stillActive()) return;
      const rpcCode = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
      const message = errorText(error);
      if (rpcCode === "NOT_FOUND") void refresh(false);
      setStatus(message, true);
      setActionNotice({ tone: "error", text: message });
    } finally {
      setSaving(false);
      setSavingSection(null);
    }
  }, [applySectionSaveSuccess, bridge, pendingKeyReuseConfirm, refresh, saving, setStatus]);

  const handleCancelKeyReuse = useCallback(() => {
    if (saving) return;
    setPendingKeyReuseConfirm(null);
    const hint = gt("gate.keyReuse.canceledNotice");
    setActionNotice({ tone: "info", text: hint });
    setStatus(hint);
  }, [saving, setStatus]);

  const handleLocalAdapterSaved = useCallback(
    (record: LocalAdapterRecord, applyMode?: "select" | "preset") => {
      const nextInfo = record.info;
      setAdapters((prev) => {
        const idx = prev.findIndex((a) => a.id === nextInfo.id);
        if (idx >= 0) return prev.map((a, i) => (i === idx ? nextInfo : a));
        return [...prev, nextInfo];
      });
      if (applyMode === "preset" && creatingRef.current) {
        applyAdapterToDraft(nextInfo.id, nextInfo, "preset");
      } else if (applyMode === "select") {
        applyAdapterToDraft(nextInfo.id, nextInfo, "select");
      }
      if (!dirtyRef.current && record.referencedBy.length > 0) {
        void refresh(true);
      } else {
        void refreshAdapters();
      }
    },
    [applyAdapterToDraft, refresh, refreshAdapters],
  );

  const handleLocalAdapterDeleted = useCallback(
    (adapterId: string, referencedBy: readonly LocalAdapterGatewayRef[]) => {
      setAdapters((prev) => prev.filter((a) => a.id !== adapterId));
      if (!dirtyRef.current && referencedBy.length > 0) {
        void refresh(true);
      } else {
        void refreshAdapters();
      }
    },
    [refresh, refreshAdapters],
  );

  const handleSaveGatewayUserTags = useCallback(async (id: string, tags: string[]) => {
    if (!bridge) return;
    const saved = await bridge.invoke<string[]>("gateways.userTags.save", { id, tags });
    const nextTags = Array.isArray(saved) ? saved : tags;
    setListState((prev) => ({
      ...prev,
      gateways: prev.gateways.map((g) => (g.id === id ? { ...g, userTags: nextTags, tags: nextTags } : g)),
    }));
    setSelected((prev) => (prev && prev.id === id ? { ...prev, userTags: nextTags, tags: nextTags } : prev));
    setStatus(gt("gate.ctrl.userTagsSaved"));
  }, [bridge, setStatus]);

  const handleSaveNodeUserTags = useCallback(async (nodeId: string, tags: string[]) => {
    if (!bridge) return;
    await bridge.invoke("gateways.userTags.save", { kind: "proxy-node", id: nodeId, tags });
    setListState((prev) => {
      const nextNodeTags = { ...(prev.nodeTags ?? {}) };
      if (tags.length > 0) nextNodeTags[nodeId] = tags;
      else delete nextNodeTags[nodeId];
      return { ...prev, nodeTags: nextNodeTags };
    });
    if (tags.length > 0) setStatus(gt("gate.ctrl.nodeTagsSaved"));
  }, [bridge, setStatus]);

  const handleTest = useCallback(async (protocol?: GatewayProtocol) => {
    if (!bridge || testing) return;
    const gen = ++testGenRef.current;
    const payload = buildGatewayPayload(draft, selected);
    setTesting(true);
    setTestingProtocol(protocol ?? null);
    setTestResult(null);
    setActionNotice(null);
    try {
      const result = await bridge.invoke<GatewayTestResultView>("gateways.test", {
        ...(!creating && selected ? { id: selected.id } : {}),
        ...(protocol ? { protocol } : {}),
        document: payload.document,
        ...(payload.apiKey ? { apiKey: payload.apiKey } : {}),
        ...(payload.proxyUsername ? { proxyUsername: payload.proxyUsername } : {}),
        ...(payload.proxyPassword ? { proxyPassword: payload.proxyPassword } : {}),
      });
      if (gen !== testGenRef.current) return;
      const viewResult: GatewayTestResultView = protocol ? { ...result, testedIngressProtocol: protocol } : result;
      const isRichTestTable = Boolean(
        result.groupResults || (result.protocolResults && result.protocolResults.length > 1),
      );
      setTestResult(isRichTestTable ? viewResult : null);
      toast.push(formatTestResultSummary(viewResult, preferences.locale || "zh-CN"));
      if (result.ok) {
        sound.play("chime");
      } else {
        const enabledRoutes = result.groupResults?.filter((r) => r.enabled);
        const anyProtoOk = result.protocolResults?.some((r) => r.ok);
        if (!anyProtoOk && (!enabledRoutes || enabledRoutes.length === 0 || enabledRoutes.every((r) => !r.ok))) {
          sound.play("thud");
        }
      }
      setStatus(
        result.ok
          ? gt("gate.ctrl.testPass", { ms: result.latencyMs })
          : gt("gate.ctrl.testFail", { reason: formatProbeFailureSummary(result).badge }),
        !result.ok,
      );
      await refresh(true);
    } catch (error) {
      if (gen !== testGenRef.current) return;
      const message = errorText(error);
      setStatus(message, true);
      setActionNotice({ tone: "error", text: message });
    } finally {
      if (gen === testGenRef.current) {
        setTesting(false);
        setTestingProtocol(null);
      }
    }
  }, [bridge, creating, draft, preferences.locale, refresh, selected, setActionNotice, setStatus, testing, toast]);

  const handleConfirmDelete = useCallback(async () => {
    if (!bridge || !deleteTarget || deleting) return;
    setDeleting(true);
    try {
      const wasGroup = deleteTarget.entryKind === "group";
      const deletedId = deleteTarget.id;
      await bridge.invoke("gateways.delete", { id: deletedId });
      setDeleteTarget(null);
      if (selectedRef.current?.id === deletedId) {
        clearSelection();
      }
      await refresh(false);
      const deletedMsg = wasGroup ? gt("gate.ctrl.deletedGroup") : gt("gate.ctrl.deletedProvider");
      setStatus(deletedMsg);
      toast.push({ tone: "ok", text: deletedMsg });
    } catch (error) {
      const message = errorText(error);
      setStatus(message, true);
      toast.push({ tone: "error", text: message });
    } finally {
      setDeleting(false);
    }
  }, [bridge, clearSelection, deleteTarget, deleting, refresh, setStatus, toast]);

  const handleCooldownExpired = useCallback((id: string) => {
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
      return { ...gw, ...(nextHealth ? { health: nextHealth } : {}), ...(nextQuota !== gw.quota ? { quota: nextQuota } : {}) };
    };
    setListState((prev) => ({
      ...prev,
      gateways: prev.gateways.map((gw) => (gw.id === id ? reconcile(gw) : gw)),
    }));
    setSelected((prev) => (!creatingRef.current && prev?.id === id ? reconcile(prev) : prev));
    if (bridge) {
      void bridge
        .invoke<GatewayListItem>("gateways.get", {
          id,
          autoRefresh: false,
        })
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
            setSelected((prev) => (!creatingRef.current && prev?.id === id ? { ...prev, health: item.health } : prev));
          }
        })
        .catch(() => undefined);
    }
  }, [applySnapshots, bridge]);

  const handleModelsFetched = useCallback((cached: GatewayCachedModels, protocol?: GatewayProtocol) => {
    setSelected((prev) => {
      if (creatingRef.current || !prev) return prev;
      const targetProto: GatewayProtocol = protocol ?? prev.protocol ?? "openai-chat";
      const nextByProto = {
        ...(prev.cachedModelsByProtocol ?? {}),
        [targetProto]: cached,
      };
      return {
        ...prev,
        cachedModelsByProtocol: nextByProto,
        ...(targetProto === prev.protocol
          ? {
              cachedModels: cached,
              cachedModelsMeta: { count: cached.count, fetchedAt: cached.fetchedAt, adapterId: cached.adapterId },
            }
          : {}),
      };
    });
  }, []);

  const handlePickDefault = useCallback((modelId: string, protocol?: GatewayProtocol) => {
    handleDraftChange(
      (prev) =>
        updateProtocolEndpointDraft(prev, protocol ?? prev.protocol, (ep) => ({
          ...ep,
          defaultModel: modelId,
        })),
      { invalidateTest: true },
    );
    setStatus(gt("gate.ctrl.pickedDefault", { model: modelId }));
  }, [handleDraftChange, setStatus]);

  const handlePickMapping = useCallback((modelId: string, protocol?: GatewayProtocol, contextLength?: number, maxOutputTokens?: number) => {
    const validCtx = positiveSafeInt(contextLength);
    const validMaxOut = positiveSafeInt(maxOutputTokens);
    const targetProto = protocol ?? draft.protocol;
    const ep = draft.endpoints[targetProto];
    const existing = ep?.models.find((r) => r.id.trim() === modelId);
    if (existing) {
      const effectiveReq = existing.requestModel.trim() || existing.id.trim();
      const fillCtx = validCtx !== undefined && existing.contextLength === undefined;
      const fillMaxOut = validMaxOut !== undefined && existing.maxOutputTokens === undefined;
      if (effectiveReq === modelId && (fillCtx || fillMaxOut)) {
        handleDraftChange(
          (prev) =>
            updateProtocolEndpointDraft(prev, targetProto, (cur) => ({
              ...cur,
              models: cur.models.map((r) =>
                r.id.trim() === modelId
                  ? canonicalModelRow({
                      ...r,
                      ...(fillCtx ? { contextLength: validCtx } : {}),
                      ...(fillMaxOut ? { maxOutputTokens: validMaxOut } : {}),
                    })
                  : r,
              ),
            })),
          { invalidateTest: false },
        );
        setStatus(gt("gate.ctrl.pickedMapping", { model: modelId }));
        return;
      }
      setStatus(gt("gate.ctrl.mappingExists", { model: modelId }));
      return;
    }
    handleDraftChange(
      (prev) =>
        updateProtocolEndpointDraft(prev, targetProto, (cur) => ({
          ...cur,
          models: [
            ...cur.models,
            {
              id: modelId,
              requestModel: modelId,
              ...(validCtx !== undefined ? { contextLength: validCtx } : {}),
              ...(validMaxOut !== undefined ? { maxOutputTokens: validMaxOut } : {}),
            },
          ],
        })),
      { invalidateTest: true },
    );
    setStatus(gt("gate.ctrl.pickedMapping", { model: modelId }));
  }, [draft.endpoints, draft.protocol, handleDraftChange, setStatus]);

  const handleMergedProviders = useCallback(async (result: GatewayMergeCommitResult) => {
    await refresh(false);
    openEditor(result.gateway, result.gateway.entryKind, false);
    const migratedKeys = result.migratedExportKeyIds?.length ?? 0;
    const text = migratedKeys > 0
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
        });
    setStatus(text);
    setActionNotice({ tone: "ok", text });
  }, [openEditor, refresh, setStatus]);

  const collectRemoteDraft = useCallback(() => {
    const payload = buildGatewayPayload(draft, selected);
    return {
      ...(!creating && selected ? { id: selected.id } : {}),
      document: payload.document,
      ...(payload.apiKey ? { apiKey: payload.apiKey } : {}),
      ...(payload.proxyUsername ? { proxyUsername: payload.proxyUsername } : {}),
      ...(payload.proxyPassword ? { proxyPassword: payload.proxyPassword } : {}),
    };
  }, [creating, draft, selected]);

  const handleNetworkRoutingSaved = useCallback((next: NetworkRoutingConfig) => {
    setNetworkRouting(next);
    setStatus(gt("gate.ctrl.routingSaved"));
  }, [setStatus]);

  const handleProxyStatusUpdated = useCallback((next: GatewaysListResponse["proxy"]) => {
    setListState((prev) => ({ ...prev, proxy: next }));
  }, []);

  const confirmDiscard = useCallback(() => {
    const action = pendingDiscard;
    setPendingDiscard(null);
    setPendingKeyReuseConfirm(null);
    if (dirtyRef.current) {
      dirtyRef.current = false;
      setCreateDirty(false);
      if (creatingRef.current) {
        if (action) action();
        else clearSelection();
        return;
      }
      const current = selectedRef.current;
      const stillExists = current && listStateRef.current.gateways.some((g) => g.id === current.id);
      if (current && stillExists) {
        openEditor(current, current.entryKind, true);
      } else {
        clearSelection();
      }
    }
    action?.();
  }, [clearSelection, openEditor, pendingDiscard]);

  const providerCount = useMemo(() => listState.gateways.filter((g) => g.entryKind !== "group").length, [listState.gateways]);
  const groupCount = listState.gateways.length - providerCount;
  const attentionCount = useMemo(
    () => listState.gateways.filter((g) => gatewayNeedsAttention(g, listState.gateways)).length,
    [listState.gateways],
  );

  const allUserTags = useMemo(() => {
    const set = new Set<string>();
    for (const gw of listState.gateways) {
      for (const t of readGatewayUserTags(gw)) set.add(t);
    }
    return Array.from(set).sort();
  }, [listState.gateways]);

  const localAdapterCount = useMemo(
    () => adapters.filter((a) => a.source === "local").length,
    [adapters],
  );

  return {
    listState, adapters, localAdapterCount, localAdapterIssues, setLocalAdapterIssues,
    egressPresets, networkRouting, subscriptionTargets, selected, creating, createExiting, draft, dirty,
    sectionDirty, savingSection, draftChangeToken,
    desktopMode, setDesktopMode, mobileView, setMobileView,
    usageRefreshSeq, setUsageRefreshSeq, secretResetTick, bumpSecretResetTick,
    lastSync, statusMessage, statusIsError, setStatus, setActionNotice, testResult, clearTestResult,
    refreshing, saving, testing, testingProtocol, mergeCandidates, quotaRefreshing, quotaRefreshingIds, subscriptionStatus, subscriptionLoading, subscriptionBusy,
    deleteTarget, setDeleteTarget, deleting,
    pendingDiscard, setPendingDiscard, requestDiscard, confirmDiscard,
    pendingKeyReuseConfirm, handleConfirmKeyReuse, handleCancelKeyReuse,
    apiKeyEditSeq, proxyCredEditSeq, presetResetTick,
    editorGen, providerCount, groupCount, attentionCount, allUserTags,
    openEditor, startDerivedGroup, handleResetDraft, handleResetSection, clearSelection, cancelCreate, withDiscardGuard, refresh,
    handleSelectGateway, handleDraftChange, handleAdapterChange, handleSelectPreset, handleSelectSubscriptionPreset, handleSwitchSourceMode, handleSave, handleSaveSection,
    handleLocalAdapterSaved, handleLocalAdapterDeleted,
    handleSaveGatewayUserTags, handleSaveNodeUserTags, handleTest,
    handleConfirmDelete, handleCooldownExpired, handleModelsFetched, handlePickDefault, handlePickMapping, handleMergedProviders, collectRemoteDraft,
    handleNetworkRoutingSaved, handleProxyStatusUpdated, handleRefreshQuota, handleRefreshProviderQuota, handleRefreshPoolProviders, handleSubscriptionStart, handleSubscriptionCancel, handleSubscriptionLogout,
  };
}

export type GatewayController = ReturnType<typeof useGatewayController>;
