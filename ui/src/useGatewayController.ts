import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GatewayProviderHealth } from "@hikoo-core/ai-law-contracts";
import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import { usePageDraftState, usePaperToast, useUiBridge, useUiEvent, useUiPreferences, type ListDetailMode, type NoticeTone } from "@hikoo-core/ai-weaver-ui/react";
import type { SaveGatewayInput } from "../../src/contract.js";
import {
  applyAdapterPresetToDraft,
  applySubscriptionTargetToDraft,
  buildFallbackEgressPresets,
  buildGatewayPayload,
  computeGatewaySectionDirty,
  createDerivedGroupDraftFromProvider,
  createDraftFromGateway,
  createInitialAutoPresetMeta,
  errorDetailsCode,
  errorText,
  gatewayNeedsAttention,
  isGatewayDraftEqual,
  isGatewaySaveMutationLocked,
  isGatewaySectionDirty,
  mergeGatewayPreservingCache,
  mergeSavedGatewayWithCache,
  parseBackendGroupRouteError,
  parseGatewayModelInUseReferences,
  parseKeyDestinationChangedDetails,
  readGatewayUserTags,
  reconcileDraftApiKeyDestination,
  resolveSubscriptionLinkTransition,
  type AutoPresetMeta,
  type GatewayDraft,
  type GatewayKeyDestinationChangedDetails,
  type GatewayListItem,
  type GatewayMergeCandidateGroup,
  type GatewayMergeCommitResult,
  type GatewayMergePreviewResponse,
  type GatewayModelInUseReference,
  type GatewaySaveLockScope,
  type GatewaySection,
  type GatewaysListResponse,
  type GroupRouteValidationError,
  type LocalAdapterGatewayRef,
  type LocalAdapterIssue,
  type LocalAdapterRecord,
  type ProviderAdapterInfo,
  type SubscriptionLinkSnapshot,
  type SubscriptionTargetInfo,
} from "./gateway-draft.js";
import { gt } from "./i18n.js";
import { EMPTY_NETWORK_ROUTING, type EgressPreset, type NetworkRoutingConfig } from "./network-types.js";
import type { GatewayTestResultView } from "./components/DiagnosticsUsageSection.js";
import { useGatewayCooldownTimer } from "./useGatewayCooldownTimer.js";
import { useGatewayQuota } from "./useGatewayQuota.js";
import { useGatewayRemoteActions } from "./useGatewayRemoteActions.js";
import { useGatewaySubscription } from "./useGatewaySubscription.js";
import { checkAndNotifyMatchingPendingIdentities } from "./pending-identity-match.js";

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

export interface PendingKeyReuseConfirm {
  gatewayId: string;
  editorGen: number;
  details: GatewayKeyDestinationChangedDetails;
  payload: ReturnType<typeof buildGatewayPayload>;
  userTags?: string[];
  prevSelected: GatewayListItem;
}

export interface GatewayOpenDataChangedPayload {
  kind?: unknown;
  resourceKind?: unknown;
}

export interface GatewayOpenDataClassification {
  relevant: boolean;
  resetSecrets: boolean;
  networkRoutingOnlyWhenBusy: boolean;
}

export function classifyGatewayOpenDataChange(
  payload: GatewayOpenDataChangedPayload | null | undefined,
): GatewayOpenDataClassification {
  const kind = payload && typeof payload === "object" ? payload.kind : undefined;
  const resourceKind = payload && typeof payload === "object" ? payload.resourceKind : undefined;
  if (kind === undefined || kind === "gateway") {
    return { relevant: true, resetSecrets: true, networkRoutingOnlyWhenBusy: false };
  }
  if (kind === "network-routing") {
    return { relevant: true, resetSecrets: true, networkRoutingOnlyWhenBusy: true };
  }
  if (kind === "identity" || kind === "harness") {
    return { relevant: true, resetSecrets: false, networkRoutingOnlyWhenBusy: false };
  }
  if (kind === "user-tags" && (resourceKind === undefined || resourceKind === "gateway")) {
    return { relevant: true, resetSecrets: false, networkRoutingOnlyWhenBusy: false };
  }
  return { relevant: false, resetSecrets: false, networkRoutingOnlyWhenBusy: false };
}

export interface UseGatewayControllerOptions {
  visible?: boolean;
  autoQuotaActive?: boolean;
  onOpenIdentity?: (identityId: string) => void;
}

export function useGatewayController(options: UseGatewayControllerOptions = {}) {
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const { preferences } = useUiPreferences();
  const pageVisible = options.visible !== false;
  const shellVisibleRef = useRef(pageVisible);
  const documentHiddenRef = useRef(false);
  const visibleRef = useRef(pageVisible);
  const prevVisiblePropRef = useRef(pageVisible);
  if (prevVisiblePropRef.current !== pageVisible) {
    prevVisiblePropRef.current = pageVisible;
    visibleRef.current = pageVisible;
    shellVisibleRef.current = pageVisible;
    documentHiddenRef.current = false;
  }
  const hiddenDirtyRef = useRef<{ full: boolean; networkRouting: boolean; resetSecrets: boolean }>({
    full: false,
    networkRouting: false,
    resetSecrets: false,
  });

  const [listState, setListState] = useState<GatewaysListResponse>(EMPTY_LIST);
  const [adapters, setAdapters] = useState<ProviderAdapterInfo[]>([]);
  const [localAdapterIssues, setLocalAdapterIssues] = useState<LocalAdapterIssue[]>([]);
  const [egressPresets, setEgressPresets] = useState<EgressPreset[]>(() => buildFallbackEgressPresets());
  const [networkRouting, setNetworkRouting] = useState<NetworkRoutingConfig>(EMPTY_NETWORK_ROUTING);
  const [networkRoutingLoaded, setNetworkRoutingLoaded] = useState(false);
  const [networkRoutingError, setNetworkRoutingError] = useState<unknown>(null);
  const [listLoadError, setListLoadError] = useState<unknown>(null);
  const [subscriptionTargets, setSubscriptionTargets] = useState<SubscriptionTargetInfo[]>([]);
  const [selected, setSelected] = useState<GatewayListItem | undefined>();
  const [creating, setCreating] = useState(false);
  const [createExiting, setCreateExiting] = useState(false);
  const [createBaseline, setCreateBaseline] = useState<GatewayDraft>(() => createDraftFromGateway());
  const [desktopMode, setDesktopMode] = useState<ListDetailMode>("split");
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");

  const [usageRefreshSeq, setUsageRefreshSeq] = useState(0);
  const [secretResetTick, setSecretResetTick] = useState(0);
  const [lastSync, setLastSync] = useState<Date | null>(null);
  const setActionNotice = useCallback(
    (next: { tone: NoticeTone; text: string } | null) => {
      if (next) toast.push({ tone: next.tone, text: next.text });
    },
    [toast],
  );
  const [testResult, setTestResult] = useState<GatewayTestResultView | null>(null);
  const clearTestResult = useCallback(() => setTestResult(null), []);
  const [backendGroupError, setBackendGroupError] = useState<GroupRouteValidationError | null>(null);
  const [backendModelInUseRefs, setBackendModelInUseRefs] = useState<GatewayModelInUseReference[]>([]);

  const [refreshing, setRefreshing] = useState(false);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testingProtocol, setTestingProtocol] = useState<GatewayProtocol | null>(null);
  const [mergeCandidates, setMergeCandidates] = useState<GatewayMergeCandidateGroup[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<GatewayListItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [pendingDiscard, setPendingDiscard] = useState<(() => void) | null>(null);
  const [pendingKeyReuseConfirm, setPendingKeyReuseConfirm] = useState<PendingKeyReuseConfirm | null>(null);

  const [apiKeyEditSeq, setApiKeyEditSeq] = useState(0);
  const [apiKeyClearedByDestChange, setApiKeyClearedByDestChange] = useState(false);
  const [proxyCredEditSeq, setProxyCredEditSeq] = useState(0);
  const [presetResetTick, setPresetResetTick] = useState(0);
  const [editorGen, setEditorGen] = useState(0);

  const baselineDraft = useMemo(
    () => (creating || !selected ? null : createDraftFromGateway(selected, selected.entryKind)),
    [creating, selected],
  );
  const serverDraft = creating ? createBaseline : (baselineDraft ?? createBaseline);
  const draftEntityKey = creating ? `create:${editorGen}` : `edit:${selected?.id ?? ""}:${editorGen}`;
  const pageDraft = usePageDraftState<GatewayDraft>(serverDraft, {
    entityKey: draftEntityKey,
    isEqual: isGatewayDraftEqual,
  });
  const {
    draft,
    changeToken: draftChangeToken,
    setDraft: setPageDraft,
    reset: resetPageDraft,
    replace: replacePageDraft,
  } = pageDraft;

  const pendingDerivedDraftRef = useRef<{ entityKey: string; draft: GatewayDraft } | null>(null);
  const pendingDraftForKey =
    pendingDerivedDraftRef.current?.entityKey === draftEntityKey
      ? pendingDerivedDraftRef.current.draft
      : null;
  const effectiveDraft = pendingDraftForKey ?? draft;
  useEffect(() => {
    const pending = pendingDerivedDraftRef.current;
    if (!pending || pending.entityKey !== draftEntityKey) return;
    pendingDerivedDraftRef.current = null;
    setPageDraft(pending.draft);
  }, [draftEntityKey, setPageDraft]);

  const sectionDirty = useMemo<Record<GatewaySection, boolean>>(
    () => computeGatewaySectionDirty(creating, effectiveDraft, baselineDraft),
    [baselineDraft, creating, effectiveDraft],
  );
  const isReadonlyExternal = !creating && selected?.entryKind === "external";
  const dirty = isReadonlyExternal
    ? false
    : pendingDraftForKey
      ? !isGatewayDraftEqual(pendingDraftForKey, serverDraft)
      : pageDraft.dirty;

  const editorGenRef = useRef(0);
  const createSeqRef = useRef(0);
  const savingScopeRef = useRef<GatewaySaveLockScope | null>(null);
  const exitTimerRef = useRef<number | null>(null);
  const testGenRef = useRef(0);
  const presetMetaRef = useRef<AutoPresetMeta>(createInitialAutoPresetMeta());
  const listStateRef = useRef(listState); listStateRef.current = listState;
  const draftRef = useRef(effectiveDraft); draftRef.current = effectiveDraft;
  const dirtyRef = useRef(dirty); dirtyRef.current = dirty;
  const creatingRef = useRef(creating); creatingRef.current = creating;
  const createExitingRef = useRef(createExiting); createExitingRef.current = createExiting;
  const selectedRef = useRef(selected); selectedRef.current = selected;
  const preCreateRef = useRef<{ id: string; entryKind: GatewayListItem["entryKind"] } | null>(null);
  const subLinkSnapshotRef = useRef<SubscriptionLinkSnapshot | null>(null);
  const deleteTargetRef = useRef(deleteTarget); deleteTargetRef.current = deleteTarget;
  const mountedRef = useRef(true);
  const onOpenIdentityRef = useRef(options.onOpenIdentity);
  onOpenIdentityRef.current = options.onOpenIdentity;

  useEffect(() => {
    document.documentElement.lang = preferences.locale || "zh-CN";
    // D1-12: Clear prior-locale transient notice strings when locale changes so
    // an earlier Chinese message (e.g. clipboard error) never persists in English mode.
    setActionNotice(null);
  }, [preferences.locale, setActionNotice]);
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

  const setStatus = useCallback((_text: string, _isError = false) => {}, []);

  const {
    quotaRefreshing,
    quotaRefreshingIds,
    applySnapshots,
    applySubscriptionSnapshot,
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

  const getCurrentSaveScope = useCallback(
    (): GatewaySaveLockScope => ({
      creating: creatingRef.current,
      createSeq: createSeqRef.current,
      editorGen: editorGenRef.current,
      gatewayId: selectedRef.current?.id,
    }),
    [],
  );

  const isActiveEditorSaveLocked = useCallback(
    () => isGatewaySaveMutationLocked(savingScopeRef.current, getCurrentSaveScope()),
    [getCurrentSaveScope],
  );

  const openEditor = useCallback((
    next?: GatewayListItem,
    defaultEntryKind: GatewayListItem["entryKind"] = "provider",
    preserveLayout = false,
  ) => {
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    const nextGen = (editorGenRef.current += 1);
    createSeqRef.current += 1;
    setEditorGen(nextGen);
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
    const nextDraft = createDraftFromGateway(next, defaultEntryKind);
    pendingDerivedDraftRef.current = null;
    dirtyRef.current = false;
    draftRef.current = nextDraft;
    if (!next) setCreateBaseline(nextDraft);
    setTesting(false); setTestingProtocol(null); setSelected(next); setCreating(!next);
    setPendingKeyReuseConfirm(null);
    replacePageDraft(nextDraft);
    setActionNotice(null); setTestResult(null); setBackendGroupError(null); setBackendModelInUseRefs([]);
    setApiKeyEditSeq(0); setApiKeyClearedByDestChange(false); setProxyCredEditSeq(0);
    if (!preserveLayout) {
      setMobileView("detail");
      setDesktopMode((prev) => (prev === "list" ? "split" : prev));
    }
  }, [replacePageDraft, resetQuotaUi, resetSubscriptionUi, setActionNotice]);

  const startDerivedGroup = useCallback((provider: GatewayListItem) => {
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    editorGenRef.current += 1;
    const nextGen = editorGenRef.current;
    createSeqRef.current += 1;
    setEditorGen(nextGen);
    setCreateExiting(false);
    testGenRef.current += 1;
    resetQuotaUi();
    resetSubscriptionUi();
    preCreateRef.current = { id: provider.id, entryKind: provider.entryKind };
    presetMetaRef.current = createInitialAutoPresetMeta();
    subLinkSnapshotRef.current = null;
    const existingIds = new Set(listStateRef.current.gateways.map((g) => g.id));
    const emptyGroup = createDraftFromGateway(undefined, "group");
    const derived = createDerivedGroupDraftFromProvider(
      provider,
      existingIds,
      gt("gate.defaultGroup.deriveSuffix"),
    );
    dirtyRef.current = true;
    draftRef.current = derived;
    pendingDerivedDraftRef.current = { entityKey: `create:${nextGen}`, draft: derived };
    setCreateBaseline(emptyGroup);
    setTesting(false);
    setTestingProtocol(null);
    setSelected(undefined);
    setCreating(true);
    setPendingKeyReuseConfirm(null);
    setActionNotice(null);
    setTestResult(null);
    setBackendModelInUseRefs([]);
    setApiKeyEditSeq(0);
    setApiKeyClearedByDestChange(false);
    setProxyCredEditSeq(0);
    setMobileView("detail");
    setDesktopMode((prev) => (prev === "list" ? "split" : prev));
  }, [resetQuotaUi, resetSubscriptionUi, setActionNotice]);

  const handleResetDraft = useCallback(() => {
    if (isActiveEditorSaveLocked() || creatingRef.current || !selectedRef.current) return;
    const base = createDraftFromGateway(selectedRef.current, selectedRef.current.entryKind);
    subLinkSnapshotRef.current = null;
    presetMetaRef.current = createInitialAutoPresetMeta();
    draftRef.current = base;
    resetPageDraft();
    setApiKeyEditSeq((n) => n + 1);
    setApiKeyClearedByDestChange(false);
    setProxyCredEditSeq((n) => n + 1);
    setSecretResetTick((n) => n + 1);
    setPendingKeyReuseConfirm(null);
    setBackendGroupError(null);
    setBackendModelInUseRefs([]);
    setActionNotice(null);
  }, [isActiveEditorSaveLocked, resetPageDraft, setActionNotice]);

  const clearSelection = useCallback(() => {
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    editorGenRef.current += 1;
    createSeqRef.current += 1;
    preCreateRef.current = null;
    pendingDerivedDraftRef.current = null;
    setEditorGen(editorGenRef.current);
    setCreateExiting(false);
    testGenRef.current += 1;
    resetQuotaUi();
    resetSubscriptionUi();
    presetMetaRef.current = createInitialAutoPresetMeta();
    subLinkSnapshotRef.current = null;
    dirtyRef.current = false;
    const blank = createDraftFromGateway();
    draftRef.current = blank;
    setCreateBaseline(blank);
    setTesting(false);
    setTestingProtocol(null);
    setPendingKeyReuseConfirm(null);
    setSelected(undefined);
    setCreating(false);
    replacePageDraft(blank);
    setActionNotice(null);
    setTestResult(null);
    setBackendModelInUseRefs([]);
    setApiKeyEditSeq(0); setApiKeyClearedByDestChange(false); setProxyCredEditSeq(0);
    setMobileView("list");
  }, [replacePageDraft, resetQuotaUi, resetSubscriptionUi, setActionNotice]);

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

  const refreshNetworkRouting = useCallback(async () => {
    if (!bridge) return;
    try {
      const routingRes = await bridge.invoke<NetworkRoutingConfig>("gateway.network.routing.get");
      if (!mountedRef.current) return;
      setNetworkRouting(routingRes);
      setNetworkRoutingLoaded(true);
      setNetworkRoutingError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setNetworkRoutingError(err);
    }
  }, [bridge]);

  const mergePreviewSeqRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const latestRefreshPromiseRef = useRef<Promise<void> | null>(null);
  const latestRefreshOutcomeRef = useRef<
    { ok: true; gateways: GatewayListItem[] } | { ok: false; error: unknown } | null
  >(null);

  const refresh = useCallback(async (
    keepSelection = true,
    expectedGatewayIds?: readonly string[],
    options?: { throwOnError?: boolean },
  ) => {
    if (!bridge) {
      setLoadedOnce(true);
      if (expectedGatewayIds || options?.throwOnError) throw new Error(gt("gate.host.unavailableText"));
      return;
    }
    const refreshSeq = ++refreshSeqRef.current;
    const isCurrentRefresh = () => mountedRef.current && refreshSeq === refreshSeqRef.current;
    const gen = editorGenRef.current;
    const activeId = selectedRef.current?.id;
    const mergeSeq = ++mergePreviewSeqRef.current;
    setRefreshing(true);
    setListLoadError(null);

    let resolveSettled!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    latestRefreshPromiseRef.current = settledPromise;

    const verifySupersededOutcome = async () => {
      if (!expectedGatewayIds && !options?.throwOnError) return;
      while (latestRefreshPromiseRef.current && latestRefreshPromiseRef.current !== settledPromise) {
        const active = latestRefreshPromiseRef.current;
        await active;
        if (latestRefreshPromiseRef.current === active) break;
      }
      const latest = latestRefreshOutcomeRef.current;
      if (!latest) return;
      if (!latest.ok) throw latest.error;
      const missing = expectedGatewayIds?.find((id) => !latest.gateways.some((gateway) => gateway.id === id));
      if (missing) throw new Error(gt("gate.market.localMissing", { id: missing }));
    };

    // Decouple merge candidate preview from primary list rendering; commit independently guarded by seq.
    void bridge
      .invoke<GatewayMergePreviewResponse>("gateways.merge.preview", {})
      .then((mergePreviewRes) => {
        if (!mountedRef.current || mergeSeq !== mergePreviewSeqRef.current) return;
        setMergeCandidates(Array.isArray(mergePreviewRes?.candidates) ? mergePreviewRes.candidates : []);
      })
      .catch(() => {
        if (!mountedRef.current || mergeSeq !== mergePreviewSeqRef.current) return;
        setMergeCandidates([]);
      });

    try {
      const [listRes, adaptersRes, routingRes] = await Promise.all([
        bridge.invoke<GatewaysListResponse>("gateways.list", {
          autoRefresh: false,
        }),
        bridge.invoke<{
          adapters: ProviderAdapterInfo[];
          subscriptionTargets?: SubscriptionTargetInfo[];
          egressPresets?: EgressPreset[];
          localIssues?: LocalAdapterIssue[];
        }>("gateways.adapters").catch(() => null),
        bridge
          .invoke<NetworkRoutingConfig>("gateway.network.routing.get")
          .then((value) => ({ ok: true as const, value }), (err: unknown) => ({ ok: false as const, err })),
      ]);
      if (!isCurrentRefresh()) {
        resolveSettled();
        await verifySupersededOutcome();
        return;
      }
      latestRefreshOutcomeRef.current = { ok: true, gateways: listRes.gateways };
      markObservedIds(listRes.gateways.map((g) => g.id));
      setListState(listRes);
      setLoadedOnce(true);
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
      if (routingRes.ok) {
        setNetworkRouting(routingRes.value);
        setNetworkRoutingLoaded(true);
        setNetworkRoutingError(null);
      } else {
        setNetworkRoutingError(routingRes.err);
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
        if (current && !dirtyRef.current) {
          const merged = mergeGatewayPreservingCache(current, updated);
          const changed =
            JSON.stringify({ ...merged, cachedModels: undefined }) !==
            JSON.stringify({ ...current, cachedModels: undefined });
          setSelected(merged);
          if (changed) {
            const full = await bridge.invoke<GatewayListItem>("gateways.get", {
              id: merged.id,
              autoRefresh: false,
            }).catch(() => merged);
            if (isCurrentRefresh() && gen === editorGenRef.current && !dirtyRef.current && !creatingRef.current && selectedRef.current?.id === activeId) {
              openEditor(full);
            }
          }
        }
      }
    } catch (error) {
      if (isCurrentRefresh()) {
        latestRefreshOutcomeRef.current = { ok: false, error };
        setListLoadError(error);
        const message = errorText(error);
        setStatus(message, true);
        setActionNotice({ tone: "error", text: message });
        if (expectedGatewayIds || options?.throwOnError) throw error;
      } else {
        resolveSettled();
        await verifySupersededOutcome();
      }
    } finally {
      resolveSettled();
      if (latestRefreshPromiseRef.current === settledPromise) {
        latestRefreshPromiseRef.current = null;
      }
      if (isCurrentRefresh()) {
        setLoadedOnce(true);
        setRefreshing(false);
      }
    }
  }, [bridge, clearSelection, markObservedIds, openEditor, setActionNotice, setStatus]);

  useEffect(() => { void refresh(false); }, [refresh]);

  const flushHiddenDirty = useCallback(
    (forceOnShellShow = false) => {
      if (!forceOnShellShow && !visibleRef.current) return;
      const dirty = hiddenDirtyRef.current;
      if (!dirty.full && !dirty.networkRouting && !dirty.resetSecrets) return;
      const busy = dirtyRef.current || Boolean(deleteTargetRef.current);
      if (dirty.resetSecrets) {
        dirty.resetSecrets = false;
        setSecretResetTick((n) => n + 1);
      }
      if (dirty.full && !busy) {
        dirty.full = false;
        dirty.networkRouting = false;
        void refresh(true);
      } else if (dirty.networkRouting) {
        dirty.networkRouting = false;
        void refreshNetworkRouting();
      }
    },
    [refresh, refreshNetworkRouting],
  );

  const handleShellVisibility = useCallback(
    (nextShellVisible: boolean) => {
      shellVisibleRef.current = nextShellVisible;
      visibleRef.current = nextShellVisible && !documentHiddenRef.current;
      if (nextShellVisible) flushHiddenDirty(true);
    },
    [flushHiddenDirty],
  );

  const handleDocumentHidden = useCallback(
    (hidden: boolean) => {
      documentHiddenRef.current = hidden;
      visibleRef.current = shellVisibleRef.current && !hidden;
      if (!hidden && shellVisibleRef.current) flushHiddenDirty(false);
    },
    [flushHiddenDirty],
  );

  useEffect(() => {
    if (!pageVisible) return;
    flushHiddenDirty(false);
  }, [pageVisible, dirty, deleteTarget, flushHiddenDirty]);

  useUiEvent<GatewayOpenDataChangedPayload>("opendata.changed", (payload) => {
    const impact = classifyGatewayOpenDataChange(payload);
    if (!impact.relevant) return;
    const busy = dirtyRef.current || Boolean(deleteTargetRef.current);
    if (!visibleRef.current) {
      if (impact.resetSecrets) hiddenDirtyRef.current.resetSecrets = true;
      if (impact.networkRoutingOnlyWhenBusy) {
        hiddenDirtyRef.current.networkRouting = true;
        if (!busy) hiddenDirtyRef.current.full = true;
      } else {
        hiddenDirtyRef.current.full = true;
      }
      return;
    }
    if (impact.resetSecrets) {
      setSecretResetTick((n) => n + 1);
    }
    if (impact.networkRoutingOnlyWhenBusy && busy) {
      void refreshNetworkRouting();
      return;
    }
    if (busy) {
      hiddenDirtyRef.current.full = true;
      return;
    }
    void refresh(true);
  });

  useUiEvent<{ gatewayId?: unknown; health?: GatewayProviderHealth }>("hikoo.gate-of-ai.health.changed", (payload) => {
    if (!payload || typeof payload !== "object") return;
    const { gatewayId, health } = payload;
    if (typeof gatewayId !== "string" || !health || typeof health !== "object") return;
    setListState((prev) => ({ ...prev, gateways: prev.gateways.map((gw) => (gw.id === gatewayId ? { ...gw, health } : gw)) }));
    setSelected((prev) => (!creatingRef.current && prev?.id === gatewayId ? { ...prev, health } : prev));
  });

  const { handleCooldownExpired } = useGatewayCooldownTimer({
    bridge,
    gateways: listState.gateways,
    mountedRef,
    creatingRef,
    setListState,
    setSelected,
    applySnapshots,
  });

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
      if (isActiveEditorSaveLocked()) return;
      const prevPresetMeta: AutoPresetMeta = {
        ...presetMetaRef.current,
        generatedHeaderValues: { ...presetMetaRef.current.generatedHeaderValues },
      };
      if (options?.touchAuth) presetMetaRef.current.authTouchedByUser = true;
      if (options?.bumpApiKeySeq) setApiKeyEditSeq((n) => n + 1);
      if (options?.bumpProxyCredSeq) setProxyCredEditSeq((n) => n + 1);
      if (options?.invalidateTest) { testGenRef.current += 1; setTesting(false); setTestingProtocol(null); setTestResult(null); }
      setBackendGroupError(null);
      setBackendModelInUseRefs([]);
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
      setPageDraft(reconciled.draft);
      if (reconciled.clearedApiKey) {
        setApiKeyEditSeq((n) => n + 1);
        setSecretResetTick((n) => n + 1);
        if (reconciled.draft.authMode === "api-key") {
          setApiKeyClearedByDestChange(true);
          toast.push({
            id: "gate-apikey-dest-cleared",
            tone: "warn",
            text: gt("gate.conn.apiKeyClearedNotice"),
          });
        } else {
          setApiKeyClearedByDestChange(false);
        }
      } else if (reconciled.draft.apiKey || reconciled.draft.authMode !== "api-key") {
        setApiKeyClearedByDestChange(false);
      }
    },
    [isActiveEditorSaveLocked, setPageDraft, toast],
  );

  const applyAdapterToDraft = useCallback(
    (nextAdapterId: string, preset: ProviderAdapterInfo | undefined, mode: "select" | "preset") => {
      if (isActiveEditorSaveLocked()) return;
      testGenRef.current += 1;
      setTesting(false);
      setTestResult(null);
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
        const updated = {
          ...prev,
          adapter: nextAdapterId,
          pendingRegionId: nextAdapterId === prev.adapter ? prev.pendingRegionId : undefined,
        };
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
      setPageDraft(reconciled.draft);
      if (creatingRef.current && reconciled.draft.id !== prev.id) {
        setPresetResetTick((n) => n + 1);
      }
      if (reconciled.clearedApiKey || (prev.apiKey && !reconciled.draft.apiKey)) {
        setApiKeyEditSeq((n) => n + 1);
        setSecretResetTick((n) => n + 1);
        if (reconciled.draft.authMode === "api-key") {
          setApiKeyClearedByDestChange(true);
          toast.push({
            id: "gate-apikey-dest-cleared",
            tone: "warn",
            text: gt("gate.conn.apiKeyClearedNotice"),
          });
        } else {
          setApiKeyClearedByDestChange(false);
        }
      } else if (reconciled.draft.apiKey || reconciled.draft.authMode !== "api-key") {
        setApiKeyClearedByDestChange(false);
      }
    },
    [isActiveEditorSaveLocked, setPageDraft, toast],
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

  const notifyMatchingPendingIdentities = useCallback(
    async (saved: GatewayListItem, prevSelected: GatewayListItem | undefined, nextGateways: readonly GatewayListItem[]) => {
      if (!bridge) return;
      await checkAndNotifyMatchingPendingIdentities({
        bridge,
        saved,
        prevSelected,
        allGateways: nextGateways,
        isMounted: () => mountedRef.current,
        onOpenIdentity: onOpenIdentityRef.current,
        pushToast: (item) => toast.push(item),
        translate: gt,
      });
    },
    [bridge, toast],
  );

  const applyEditSaveSuccess = useCallback(
    (
      saved: GatewayListItem,
      prevSelected: GatewayListItem,
      stillActive: () => boolean,
    ) => {
      setSecretResetTick((n) => n + 1);
      setApiKeyClearedByDestChange(false);
      const label = saved.entryKind === "group" ? gt("gate.common.group") : gt("gate.common.providerGateway");
      const savedWithCache = mergeSavedGatewayWithCache(saved, prevSelected);
      const nextGateways = listStateRef.current.gateways.map((g) => (g.id === saved.id ? savedWithCache : g));
      setListState((prev) => ({
        ...prev,
        gateways: prev.gateways.map((g) => (g.id === saved.id ? savedWithCache : g)),
      }));
      void notifyMatchingPendingIdentities(savedWithCache, prevSelected, nextGateways);
      if (!stillActive()) {
        void refresh(false);
        return;
      }
      if (saved.authMode === "subscription") {
        subLinkSnapshotRef.current = null;
      }
      const nextBase = createDraftFromGateway(savedWithCache, savedWithCache.entryKind);
      setSelected(savedWithCache);
      draftRef.current = nextBase;
      dirtyRef.current = false;
      replacePageDraft(nextBase);
      setActionNotice({ tone: "ok", text: gt("gate.ctrl.savedNotice", { label }) });
      setStatus(gt("gate.ctrl.savedStatus", { label }));
      void refresh(true);
    },
    [notifyMatchingPendingIdentities, refresh, replacePageDraft, setActionNotice, setStatus],
  );

  const handleSave = useCallback(async (options?: { onCreated?: (saved: GatewayListItem) => void }) => {
    if (!bridge || saving || savingScopeRef.current || createExitingRef.current) return;
    if (!creatingRef.current && selectedRef.current?.entryKind === "external") return;
    const lockScope = getCurrentSaveScope();
    const saveGen = lockScope.editorGen;
    const wasCreating = lockScope.creating;
    const createSeq = lockScope.createSeq;
    const prevSelected = selectedRef.current;
    const submittedDraft = draftRef.current;
    const stillActive = () =>
      wasCreating
        ? createSeq === createSeqRef.current && creatingRef.current
        : !creatingRef.current && saveGen === editorGenRef.current && selectedRef.current?.id === prevSelected?.id;

    savingScopeRef.current = lockScope;
    setSaving(true);
    setActionNotice(null);
    setBackendGroupError(null);
    setBackendModelInUseRefs([]);
    const payload = buildGatewayPayload(submittedDraft, prevSelected);
    const prevBase = !wasCreating && prevSelected
      ? createDraftFromGateway(prevSelected, prevSelected.entryKind)
      : null;
    const tagsChanged = wasCreating
      ? submittedDraft.draftUserTags.length > 0
      : Boolean(prevBase && isGatewaySectionDirty("tags", submittedDraft, prevBase));
    const userTags = tagsChanged ? submittedDraft.draftUserTags : undefined;

    try {
      const saved = await bridge.invoke<GatewayListItem>("gateways.save", {
        ...payload,
        create: wasCreating,
        ...(userTags !== undefined ? { userTags } : {}),
      } satisfies SaveGatewayInput);
      if (wasCreating) {
        setSecretResetTick((n) => n + 1);
        setApiKeyClearedByDestChange(false);
        const label = saved.entryKind === "group" ? gt("gate.common.group") : gt("gate.common.providerGateway");
        if (!stillActive()) {
          await refresh(false);
          setStatus(gt("gate.ctrl.created", { label, name: saved.name }));
          void notifyMatchingPendingIdentities(saved, undefined, listStateRef.current.gateways);
          return;
        }
        await refresh(false);
        if (!stillActive()) {
          setStatus(gt("gate.ctrl.created", { label, name: saved.name }));
          void notifyMatchingPendingIdentities(saved, undefined, listStateRef.current.gateways);
          return;
        }
        const savedItem = listStateRef.current.gateways.find((g) => g.id === saved.id) ?? saved;
        options?.onCreated?.(savedItem);
        openEditor(savedItem, savedItem.entryKind, false);
        if (!options?.onCreated) {
          setActionNotice({ tone: "ok", text: gt("gate.ctrl.savedNotice", { label }) });
        }
        setStatus(gt("gate.ctrl.savedStatus", { label }));
        void notifyMatchingPendingIdentities(savedItem, undefined, listStateRef.current.gateways);
      } else if (prevSelected) {
        applyEditSaveSuccess(saved, prevSelected, stillActive);
      }
    } catch (error) {
      if (!stillActive()) return;
      if (!wasCreating && prevSelected && errorDetailsCode(error) === "GATEWAY_KEY_DESTINATION_CHANGED") {
        const details = parseKeyDestinationChangedDetails(error);
        if (details) {
          setPendingKeyReuseConfirm({
            gatewayId: prevSelected.id,
            editorGen: saveGen,
            details,
            payload,
            ...(userTags !== undefined ? { userTags } : {}),
            prevSelected,
          });
          return;
        }
      }
      const message = errorText(error);
      setBackendGroupError(parseBackendGroupRouteError(error, submittedDraft));
      setBackendModelInUseRefs(parseGatewayModelInUseReferences(error));
      setStatus(message, true);
      setActionNotice({ tone: "error", text: message });
    } finally {
      if (savingScopeRef.current === lockScope) savingScopeRef.current = null;
      setSaving(false);
    }
  }, [applyEditSaveSuccess, bridge, getCurrentSaveScope, notifyMatchingPendingIdentities, openEditor, refresh, saving, setActionNotice, setStatus]);

  const handleConfirmKeyReuse = useCallback(async () => {
    const pending = pendingKeyReuseConfirm;
    if (!bridge || !pending || saving || savingScopeRef.current) return;
    const stillActive = () =>
      !creatingRef.current &&
      pending.editorGen === editorGenRef.current &&
      selectedRef.current?.id === pending.gatewayId;
    if (!stillActive()) {
      setPendingKeyReuseConfirm(null);
      return;
    }
    const lockScope = getCurrentSaveScope();
    savingScopeRef.current = lockScope;
    setSaving(true);
    setActionNotice(null);
    setBackendGroupError(null);
    setBackendModelInUseRefs([]);
    try {
      const saved = await bridge.invoke<GatewayListItem>("gateways.save", {
        ...pending.payload,
        create: false,
        confirmReuseApiKey: true,
        ...(pending.userTags !== undefined ? { userTags: pending.userTags } : {}),
      } satisfies SaveGatewayInput);
      setPendingKeyReuseConfirm(null);
      applyEditSaveSuccess(saved, pending.prevSelected, stillActive);
    } catch (error) {
      setPendingKeyReuseConfirm(null);
      if (!stillActive()) return;
      const message = errorText(error);
      setStatus(message, true);
      setActionNotice({ tone: "error", text: message });
    } finally {
      if (savingScopeRef.current === lockScope) savingScopeRef.current = null;
      setSaving(false);
    }
  }, [applyEditSaveSuccess, bridge, getCurrentSaveScope, pendingKeyReuseConfirm, saving, setActionNotice, setStatus]);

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

  const {
    handleTest,
    handleModelsFetched,
    handlePickDefault,
    handlePickMapping,
    handleAutoAssignModels,
    collectRemoteDraft,
  } = useGatewayRemoteActions({
    bridge,
    creating,
    draft,
    selected,
    adapters,
    locale: preferences.locale || "zh-CN",
    testing,
    creatingRef,
    selectedRef,
    draftRef,
    testGenRef,
    setTesting,
    setTestingProtocol,
    setTestResult,
    setSelected,
    setListState,
    setStatus,
    setActionNotice,
    pushToast: (item) => toast.push(item),
    refresh,
    handleDraftChange,
  });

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
  }, [openEditor, refresh, setActionNotice, setStatus]);

  const handleNetworkRoutingSaved = useCallback(
    (next: NetworkRoutingConfig, nextNodeTags?: Record<string, string[]>) => {
      setNetworkRouting(next);
      setNetworkRoutingLoaded(true);
      setNetworkRoutingError(null);
      if (nextNodeTags !== undefined) {
        setListState((prev) => ({ ...prev, nodeTags: nextNodeTags }));
      }
      setStatus(gt("gate.ctrl.routingSaved"));
    },
    [setStatus],
  );

  const handleProxyStatusUpdated = useCallback((next: GatewaysListResponse["proxy"]) => {
    setListState((prev) => ({ ...prev, proxy: next }));
  }, []);

  const confirmDiscard = useCallback(() => {
    const action = pendingDiscard;
    setPendingDiscard(null);
    setPendingKeyReuseConfirm(null);
    if (dirtyRef.current) {
      dirtyRef.current = false;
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
    listState, listLoadError, adapters, localAdapterCount, localAdapterIssues, setLocalAdapterIssues,
    egressPresets, networkRouting, networkRoutingLoaded, networkRoutingError, refreshNetworkRouting, subscriptionTargets, selected, creating, createExiting, draft: effectiveDraft, dirty,
    sectionDirty, draftChangeToken,
    desktopMode, setDesktopMode, mobileView, setMobileView,
    usageRefreshSeq, setUsageRefreshSeq, secretResetTick, bumpSecretResetTick,
    lastSync, setStatus, setActionNotice, testResult, clearTestResult, backendGroupError, backendModelInUseRefs,
    refreshing, loadedOnce, saving, testing, testingProtocol, mergeCandidates, quotaRefreshing, quotaRefreshingIds, subscriptionStatus, subscriptionLoading, subscriptionBusy,
    deleteTarget, setDeleteTarget, deleting,
    pendingDiscard, setPendingDiscard, requestDiscard, confirmDiscard,
    pendingKeyReuseConfirm, handleConfirmKeyReuse, handleCancelKeyReuse,
    apiKeyEditSeq, apiKeyClearedByDestChange, proxyCredEditSeq, presetResetTick,
    editorGen, providerCount, groupCount, attentionCount, allUserTags,
    openEditor, startDerivedGroup, handleResetDraft, clearSelection, cancelCreate, withDiscardGuard, refresh,
    handleShellVisibility, handleDocumentHidden,
    handleSelectGateway, handleDraftChange, handleAdapterChange, handleSelectPreset, handleSelectSubscriptionPreset, handleSwitchSourceMode, handleSave,
    handleLocalAdapterSaved, handleLocalAdapterDeleted,
    handleTest,
    handleConfirmDelete, handleCooldownExpired, handleModelsFetched, handlePickDefault, handlePickMapping, handleAutoAssignModels, handleMergedProviders, collectRemoteDraft,
    handleNetworkRoutingSaved, handleProxyStatusUpdated, handleRefreshQuota, handleRefreshProviderQuota, handleRefreshPoolProviders, applySubscriptionSnapshot, handleSubscriptionStart, handleSubscriptionCancel, handleSubscriptionLogout,
  };
}

export type GatewayController = ReturnType<typeof useGatewayController>;
