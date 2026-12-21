import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GatewayProviderHealth } from "@hikoo-core/ai-law-contracts";
import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import { usePageDraftState, usePaperToast, useUiBridge, useUiEvent, useUiPreferences, type ListDetailMode, type NoticeTone } from "@hikoo-core/ai-weaver-ui/react";
import type { SaveGatewayInput } from "../../src/contract.js";
import {
  applyAdapterPresetToDraft,
  applySubscriptionTargetToDraft,
  buildGatewayPayload,
  createDerivedGroupDraftFromProvider,
  createDraftFromGateway,
  createInitialAutoPresetMeta,
  errorDetailsCode,
  errorText,
  gatewayNeedsAttention,
  isGatewaySectionDirty,
  parseBackendGroupRouteError,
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
import {
  buildFallbackEgressPresets,
  buildSaveAsNewDraft,
  computeGatewaySectionDirty,
  formatMergedProvidersText,
  hasGatewayDocumentChanged,
  isGatewayDraftEqual,
  mergeGatewayPreservingCache,
  mergeSavedGatewayWithCache,
  parseGatewayConflictError,
  reconcileExternalGatewayDeletion,
  reconcileExternalGatewayUpdate,
  reconcilePostSubmitDraft,
  stripStaleHealthForDeletedGateway,
  type GatewayExternalConflictState,
} from "./gateway-concurrency.js";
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
  expectedDocDigest: string;
  expectedDestinationDigest: string;
  expectedConfirmedDigest: string | null;
  expectedAdapter: string;
  expectedApiKeyConfigured: boolean;
  details: GatewayKeyDestinationChangedDetails;
  payload: ReturnType<typeof buildGatewayPayload>;
  userTags?: string[];
  prevSelected: GatewayListItem;
  submittedDraft: GatewayDraft;
}

export interface UseGatewayControllerOptions {
  autoQuotaActive?: boolean;
  onOpenIdentity?: (identityId: string) => void;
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
  const [externalConflict, setExternalConflict] = useState<GatewayExternalConflictState | null>(null);
  const [deletedExternally, setDeletedExternally] = useState(false);

  const [apiKeyEditSeq, setApiKeyEditSeq] = useState(0);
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
    commit: commitPageDraft,
    replace: replacePageDraft,
  } = pageDraft;

  const pendingDerivedDraftRef = useRef<{ entityKey: string; draft: GatewayDraft } | null>(null);
  useEffect(() => {
    const pending = pendingDerivedDraftRef.current;
    if (!pending || pending.entityKey !== draftEntityKey) return;
    pendingDerivedDraftRef.current = null;
    setPageDraft(pending.draft);
  }, [draftEntityKey, setPageDraft]);

  const sectionDirty = useMemo<Record<GatewaySection, boolean>>(
    () => computeGatewaySectionDirty(creating, draft, baselineDraft),
    [baselineDraft, creating, draft],
  );
  const isReadonlyExternal = !creating && selected?.entryKind === "external";
  const dirty = isReadonlyExternal ? false : pageDraft.dirty;

  const editorGenRef = useRef(0);
  const createSeqRef = useRef(0);
  const exitTimerRef = useRef<number | null>(null);
  const testGenRef = useRef(0);
  const presetMetaRef = useRef<AutoPresetMeta>(createInitialAutoPresetMeta());
  const listStateRef = useRef(listState); listStateRef.current = listState;
  const draftRef = useRef(draft); draftRef.current = draft;
  const dirtyRef = useRef(dirty); dirtyRef.current = dirty;
  const creatingRef = useRef(creating); creatingRef.current = creating;
  const createExitingRef = useRef(createExiting); createExitingRef.current = createExiting;
  const selectedRef = useRef(selected); selectedRef.current = selected;
  const draftEntityKeyRef = useRef(draftEntityKey); draftEntityKeyRef.current = draftEntityKey;
  const preCreateRef = useRef<{ id: string; entryKind: GatewayListItem["entryKind"] } | null>(null);
  const subLinkSnapshotRef = useRef<SubscriptionLinkSnapshot | null>(null);
  const deleteTargetRef = useRef(deleteTarget); deleteTargetRef.current = deleteTarget;
  const deletedExternallyRef = useRef(deletedExternally); deletedExternallyRef.current = deletedExternally;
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
    pendingDerivedDraftRef.current = null;
    dirtyRef.current = false;
    const nextDraft = createDraftFromGateway(next, defaultEntryKind);
    draftRef.current = nextDraft;
    if (!next) setCreateBaseline(nextDraft);
    setTesting(false); setTestingProtocol(null); setSelected(next); setCreating(!next);
    setPendingKeyReuseConfirm(null); setExternalConflict(null); setDeletedExternally(false);
    replacePageDraft(nextDraft);
    setActionNotice(null); setTestResult(null); setBackendGroupError(null);
    setApiKeyEditSeq(0); setProxyCredEditSeq(0);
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
    setExternalConflict(null);
    setDeletedExternally(false);
    setActionNotice(null);
    setTestResult(null);
    setApiKeyEditSeq(0);
    setProxyCredEditSeq(0);
    setMobileView("detail");
    setDesktopMode((prev) => (prev === "list" ? "split" : prev));
  }, [resetQuotaUi, resetSubscriptionUi, setActionNotice]);

  const handleResetDraft = useCallback(() => {
    if (creatingRef.current || !selectedRef.current) return;
    const base = createDraftFromGateway(selectedRef.current, selectedRef.current.entryKind);
    subLinkSnapshotRef.current = null;
    presetMetaRef.current = createInitialAutoPresetMeta();
    draftRef.current = base;
    resetPageDraft();
    setApiKeyEditSeq((n) => n + 1);
    setProxyCredEditSeq((n) => n + 1);
    setSecretResetTick((n) => n + 1);
    setPendingKeyReuseConfirm(null);
    setExternalConflict(null);
    setActionNotice(null);
  }, [resetPageDraft, setActionNotice]);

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
    setExternalConflict(null);
    setDeletedExternally(false);
    setSelected(undefined);
    setCreating(false);
    replacePageDraft(blank);
    setActionNotice(null);
    setTestResult(null);
    setApiKeyEditSeq(0); setProxyCredEditSeq(0);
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
    const gen = editorGenRef.current;
    const activeId = selectedRef.current?.id;
    setRefreshing(true);
    setListLoadError(null);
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
        bridge
          .invoke<NetworkRoutingConfig>("gateway.network.routing.get")
          .then((value) => ({ ok: true as const, value }), (err: unknown) => ({ ok: false as const, err })),
        bridge.invoke<GatewayMergePreviewResponse>("gateways.merge.preview", {}).catch(() => null),
      ]);
      markObservedIds(listRes.gateways.map((g) => g.id));
      setListState(listRes);
      setLoadedOnce(true);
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
          const del = reconcileExternalGatewayDeletion({
            activeId,
            gateways: listRes.gateways,
            dirty: dirtyRef.current || deletedExternallyRef.current,
          });
          if (del.deletedExternally) {
            setDeletedExternally(true);
            setExternalConflict(null);
            setSelected((prev) => (prev ? stripStaleHealthForDeletedGateway(prev) : prev));
          } else if (del.clearSelection) {
            clearSelection();
          }
          return;
        }
        if (current) {
          const merged = mergeGatewayPreservingCache(current, updated);
          const changed =
            JSON.stringify({ ...merged, cachedModels: undefined }) !==
            JSON.stringify({ ...current, cachedModels: undefined });
          if (!dirtyRef.current) {
            setDeletedExternally(false);
            setExternalConflict(null);
            setSelected(merged);
            if (changed) {
              const full = await bridge.invoke<GatewayListItem>("gateways.get", {
                id: merged.id,
                autoRefresh: false,
              }).catch(() => merged);
              if (gen === editorGenRef.current && !dirtyRef.current && !creatingRef.current && selectedRef.current?.id === activeId) {
                openEditor(full);
              }
            }
          } else if (hasGatewayDocumentChanged(current, updated)) {
            const full = await bridge.invoke<GatewayListItem>("gateways.get", {
              id: merged.id,
              autoRefresh: false,
            }).catch(() => merged);
            if (gen !== editorGenRef.current || creatingRef.current || selectedRef.current?.id !== activeId) return;
            const mergeRes = reconcileExternalGatewayUpdate({
              baselineDraft: createDraftFromGateway(current, current.entryKind),
              localDraft: draftRef.current,
              incomingGateway: full,
            });
            if (mergeRes.conflictedSections.length === 0) {
              setSelected(full);
              setDeletedExternally(false);
              setExternalConflict(null);
              draftRef.current = mergeRes.mergedDraft;
              commitPageDraft(mergeRes.nextBaseline, draftEntityKeyRef.current);
              setPageDraft(mergeRes.mergedDraft);
              if (mergeRes.autoMergedSections.length > 0) {
                setActionNotice({ tone: "info", text: gt("gate.concurrency.autoMerged") });
              }
            } else {
              setExternalConflict({
                gatewayId: full.id,
                latestGateway: full,
                conflictedSections: mergeRes.conflictedSections,
              });
            }
          }
        }
      }
    } catch (error) {
      setListLoadError(error);
      const message = errorText(error);
      setStatus(message, true);
      setActionNotice({ tone: "error", text: message });
      if (expectedGatewayIds || options?.throwOnError) throw error;
    } finally {
      setLoadedOnce(true);
      setRefreshing(false);
    }
  }, [bridge, clearSelection, commitPageDraft, markObservedIds, openEditor, setActionNotice, setPageDraft, setStatus]);

  useEffect(() => { void refresh(false); }, [refresh]);

  useUiEvent<{ kind?: unknown }>("opendata.changed", (payload) => {
    const kind = payload && typeof payload === "object" ? payload.kind : undefined;
    if (kind === undefined || kind === "gateway" || kind === "network-routing") {
      setSecretResetTick((n) => n + 1);
    }
    if (kind === "network-routing" && (dirtyRef.current || deleteTargetRef.current)) {
      void refreshNetworkRouting();
      return;
    }
    if (deleteTargetRef.current) return;
    if (!dirtyRef.current || ((kind === undefined || kind === "gateway") && !creatingRef.current && selectedRef.current)) {
      void refresh(true);
    }
  });

  useUiEvent<{ gatewayId?: unknown; health?: GatewayProviderHealth }>("hikoo.gate-of-ai.health.changed", (payload) => {
    if (!payload || typeof payload !== "object") return;
    const { gatewayId, health } = payload;
    if (typeof gatewayId !== "string" || !health || typeof health !== "object") return;
    setListState((prev) => ({ ...prev, gateways: prev.gateways.map((gw) => (gw.id === gatewayId ? { ...gw, health } : gw)) }));
    setSelected((prev) => (!creatingRef.current && !deletedExternallyRef.current && prev?.id === gatewayId ? { ...prev, health } : prev));
  });

  const { handleCooldownExpired } = useGatewayCooldownTimer({
    bridge,
    gateways: listState.gateways,
    mountedRef,
    creatingRef,
    deletedExternallyRef,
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
      const prevPresetMeta: AutoPresetMeta = {
        ...presetMetaRef.current,
        generatedHeaderValues: { ...presetMetaRef.current.generatedHeaderValues },
      };
      if (options?.touchAuth) presetMetaRef.current.authTouchedByUser = true;
      if (options?.bumpApiKeySeq) setApiKeyEditSeq((n) => n + 1);
      if (options?.bumpProxyCredSeq) setProxyCredEditSeq((n) => n + 1);
      if (options?.invalidateTest) { testGenRef.current += 1; setTesting(false); setTestingProtocol(null); setTestResult(null); }
      setBackendGroupError(null);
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
      }
    },
    [setPageDraft],
  );

  const applyAdapterToDraft = useCallback(
    (nextAdapterId: string, preset: ProviderAdapterInfo | undefined, mode: "select" | "preset") => {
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
      setPageDraft(reconciled.draft);
      if (creatingRef.current && reconciled.draft.id !== prev.id) {
        setPresetResetTick((n) => n + 1);
      }
      if (reconciled.clearedApiKey || (prev.apiKey && !reconciled.draft.apiKey)) {
        setApiKeyEditSeq((n) => n + 1);
        setSecretResetTick((n) => n + 1);
      }
    },
    [setPageDraft],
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
      submittedDraft: GatewayDraft,
      stillActive: () => boolean,
    ) => {
      setSecretResetTick((n) => n + 1);
      setExternalConflict(null);
      setDeletedExternally(false);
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
      const { nextBase, mergedDraft, hasPostSubmitEdit } = reconcilePostSubmitDraft(
        savedWithCache,
        draftRef.current,
        submittedDraft,
      );
      setSelected(savedWithCache);
      draftRef.current = mergedDraft;
      if (hasPostSubmitEdit) {
        commitPageDraft(nextBase, draftEntityKeyRef.current);
        setPageDraft(mergedDraft);
      } else {
        replacePageDraft(nextBase);
      }
      setActionNotice({ tone: "ok", text: gt("gate.ctrl.savedNotice", { label }) });
      setStatus(gt("gate.ctrl.savedStatus", { label }));
      void refresh(true);
    },
    [commitPageDraft, notifyMatchingPendingIdentities, refresh, replacePageDraft, setActionNotice, setPageDraft, setStatus],
  );

  const handleSave = useCallback(async (options?: { onCreated?: (saved: GatewayListItem) => void }) => {
    if (!bridge || saving || createExitingRef.current) return;
    if (!creatingRef.current && selectedRef.current?.entryKind === "external") return;
    const saveGen = editorGenRef.current;
    const wasCreating = creatingRef.current;
    const createSeq = createSeqRef.current;
    const prevSelected = selectedRef.current;
    const submittedDraft = draftRef.current;
    const stillActive = () =>
      wasCreating
        ? createSeq === createSeqRef.current && creatingRef.current
        : !creatingRef.current && saveGen === editorGenRef.current && selectedRef.current?.id === prevSelected?.id;

    setSaving(true);
    setActionNotice(null);
    setBackendGroupError(null);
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
        ...(!wasCreating && prevSelected?.docDigest ? { expectedDocDigest: prevSelected.docDigest } : {}),
        ...(userTags !== undefined ? { userTags } : {}),
      } satisfies SaveGatewayInput);
      if (wasCreating) {
        setSecretResetTick((n) => n + 1);
        const label = saved.entryKind === "group" ? gt("gate.common.group") : gt("gate.common.providerGateway");
        if (!stillActive()) {
          await refresh(false);
          setStatus(gt("gate.ctrl.created", { label, name: saved.name }));
          void notifyMatchingPendingIdentities(saved, undefined, listStateRef.current.gateways);
          return;
        }
        dirtyRef.current = false;
        await refresh(false);
        if (!stillActive()) {
          setStatus(gt("gate.ctrl.created", { label, name: saved.name }));
          void notifyMatchingPendingIdentities(saved, undefined, listStateRef.current.gateways);
          return;
        }
        options?.onCreated?.(saved);
        openEditor(saved);
        if (!options?.onCreated) {
          setActionNotice({ tone: "ok", text: gt("gate.ctrl.savedNotice", { label }) });
        }
        setStatus(gt("gate.ctrl.savedStatus", { label }));
        void notifyMatchingPendingIdentities(saved, undefined, listStateRef.current.gateways);
      } else if (prevSelected) {
        applyEditSaveSuccess(saved, prevSelected, submittedDraft, stillActive);
      }
    } catch (error) {
      if (!stillActive()) return;
      if (!wasCreating && prevSelected && errorDetailsCode(error) === "GATEWAY_KEY_DESTINATION_CHANGED") {
        const details = parseKeyDestinationChangedDetails(error);
        if (details) {
          setPendingKeyReuseConfirm({
            gatewayId: prevSelected.id,
            editorGen: saveGen,
            expectedDocDigest: prevSelected.docDigest,
            expectedDestinationDigest: prevSelected.diskDigest,
            expectedConfirmedDigest: prevSelected.confirmedDigest,
            expectedAdapter: prevSelected.adapter ?? "",
            expectedApiKeyConfigured: prevSelected.apiKeyConfigured,
            details,
            payload,
            ...(userTags !== undefined ? { userTags } : {}),
            prevSelected,
            submittedDraft,
          });
          return;
        }
      }
      const conflictInfo = parseGatewayConflictError(error);
      const rpcCode = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
      if (!wasCreating && prevSelected && (conflictInfo.deletedOnDisk || rpcCode === "NOT_FOUND")) {
        setDeletedExternally(true);
        setExternalConflict(null);
        setSelected((prev) => (prev ? stripStaleHealthForDeletedGateway(prev) : prev));
        void refresh(false);
        const message = errorText(error);
        setStatus(message, true);
        setActionNotice({ tone: "error", text: message });
        return;
      }
      if (!wasCreating && prevSelected && conflictInfo.isConflict) {
        const latest = await bridge.invoke<GatewayListItem>("gateways.get", {
          id: prevSelected.id,
          autoRefresh: false,
        }).catch(() => null);
        if (!stillActive()) return;
        if (!latest) {
          setDeletedExternally(true);
          setExternalConflict(null);
          setSelected((prev) => (prev ? stripStaleHealthForDeletedGateway(prev) : prev));
          void refresh(false);
        } else {
          const mergeRes = reconcileExternalGatewayUpdate({
            baselineDraft: createDraftFromGateway(prevSelected, prevSelected.entryKind),
            localDraft: draftRef.current,
            incomingGateway: latest,
          });
          if (mergeRes.conflictedSections.length === 0) {
            setSelected(latest);
            setExternalConflict(null);
            draftRef.current = mergeRes.mergedDraft;
            commitPageDraft(mergeRes.nextBaseline, draftEntityKeyRef.current);
            setPageDraft(mergeRes.mergedDraft);
            setActionNotice({ tone: "info", text: gt("gate.concurrency.autoMerged") });
            return;
          }
          setExternalConflict({
            gatewayId: latest.id,
            latestGateway: latest,
            conflictedSections: mergeRes.conflictedSections,
          });
        }
        const message = errorText(error);
        setStatus(message, true);
        setActionNotice({ tone: "warn", text: message });
        return;
      }
      const message = errorText(error);
      setBackendGroupError(parseBackendGroupRouteError(error, submittedDraft));
      setStatus(message, true);
      setActionNotice({ tone: "error", text: message });
    } finally {
      setSaving(false);
    }
  }, [applyEditSaveSuccess, bridge, commitPageDraft, notifyMatchingPendingIdentities, openEditor, refresh, saving, setActionNotice, setPageDraft, setStatus]);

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
    setActionNotice(null);
    setBackendGroupError(null);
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
        latest.docDigest !== pending.expectedDocDigest ||
        latest.diskDigest !== pending.expectedDestinationDigest ||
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
        expectedDocDigest: latest.docDigest,
        confirmReuseApiKey: true,
        ...(pending.userTags !== undefined ? { userTags: pending.userTags } : {}),
      } satisfies SaveGatewayInput);
      setPendingKeyReuseConfirm(null);
      applyEditSaveSuccess(
        saved,
        pending.prevSelected,
        pending.submittedDraft,
        stillActive,
      );
    } catch (error) {
      setPendingKeyReuseConfirm(null);
      if (!stillActive()) return;
      const conflictInfo = parseGatewayConflictError(error);
      const rpcCode = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
      if (conflictInfo.deletedOnDisk || rpcCode === "NOT_FOUND") {
        setDeletedExternally(true);
        setExternalConflict(null);
        setSelected((prev) => (prev ? stripStaleHealthForDeletedGateway(prev) : prev));
        void refresh(false);
      }
      const message = errorText(error);
      setStatus(message, true);
      setActionNotice({ tone: "error", text: message });
    } finally {
      setSaving(false);
    }
  }, [applyEditSaveSuccess, bridge, pendingKeyReuseConfirm, refresh, saving, setActionNotice, setStatus]);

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
    deletedExternallyRef,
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
    const text = formatMergedProvidersText(result);
    setStatus(text);
    setActionNotice({ tone: "ok", text });
  }, [openEditor, refresh, setActionNotice, setStatus]);

  const handleAdoptExternalGateway = useCallback(() => {
    if (!externalConflict) return;
    const target = externalConflict.latestGateway;
    setExternalConflict(null);
    openEditor(target, target.entryKind, true);
  }, [externalConflict, openEditor]);

  const handleKeepLocalOverExternal = useCallback(() => {
    if (!externalConflict) return;
    const latest = externalConflict.latestGateway;
    const localDraft = draftRef.current;
    const nextBase = createDraftFromGateway(latest, latest.entryKind);
    setSelected(latest);
    setExternalConflict(null);
    commitPageDraft(nextBase, draftEntityKeyRef.current);
    setPageDraft(localDraft);
    draftRef.current = localDraft;
  }, [commitPageDraft, externalConflict, setPageDraft]);

  const handleSaveDeletedAsNew = useCallback(() => {
    const existingIds = new Set(listStateRef.current.gateways.map((g) => g.id));
    const nextDraft = buildSaveAsNewDraft(draftRef.current, existingIds);
    const emptyBase = createDraftFromGateway(undefined, nextDraft.entryKind);
    editorGenRef.current += 1;
    const nextGen = editorGenRef.current;
    createSeqRef.current += 1;
    setEditorGen(nextGen);
    setCreateExiting(false);
    testGenRef.current += 1;
    resetQuotaUi();
    resetSubscriptionUi();
    preCreateRef.current = null;
    presetMetaRef.current = createInitialAutoPresetMeta();
    subLinkSnapshotRef.current = null;
    dirtyRef.current = true;
    draftRef.current = nextDraft;
    pendingDerivedDraftRef.current = { entityKey: `create:${nextGen}`, draft: nextDraft };
    setCreateBaseline(emptyBase);
    setTesting(false);
    setTestingProtocol(null);
    setSelected(undefined);
    setCreating(true);
    setDeletedExternally(false);
    setExternalConflict(null);
    setPendingKeyReuseConfirm(null);
    setActionNotice(null);
    setTestResult(null);
  }, [resetQuotaUi, resetSubscriptionUi, setActionNotice]);

  const handleDiscardDeleted = useCallback(() => {
    setDeletedExternally(false);
    setExternalConflict(null);
    clearSelection();
  }, [clearSelection]);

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
    setExternalConflict(null);
    setDeletedExternally(false);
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
    egressPresets, networkRouting, networkRoutingLoaded, networkRoutingError, refreshNetworkRouting, subscriptionTargets, selected, creating, createExiting, draft, dirty,
    sectionDirty, draftChangeToken,
    desktopMode, setDesktopMode, mobileView, setMobileView,
    usageRefreshSeq, setUsageRefreshSeq, secretResetTick, bumpSecretResetTick,
    lastSync, setStatus, setActionNotice, testResult, clearTestResult, backendGroupError,
    refreshing, loadedOnce, saving, testing, testingProtocol, mergeCandidates, quotaRefreshing, quotaRefreshingIds, subscriptionStatus, subscriptionLoading, subscriptionBusy,
    deleteTarget, setDeleteTarget, deleting,
    pendingDiscard, setPendingDiscard, requestDiscard, confirmDiscard,
    pendingKeyReuseConfirm, handleConfirmKeyReuse, handleCancelKeyReuse,
    externalConflict, deletedExternally,
    handleAdoptExternalGateway, handleKeepLocalOverExternal, handleSaveDeletedAsNew, handleDiscardDeleted,
    apiKeyEditSeq, proxyCredEditSeq, presetResetTick,
    editorGen, providerCount, groupCount, attentionCount, allUserTags,
    openEditor, startDerivedGroup, handleResetDraft, clearSelection, cancelCreate, withDiscardGuard, refresh,
    handleSelectGateway, handleDraftChange, handleAdapterChange, handleSelectPreset, handleSelectSubscriptionPreset, handleSwitchSourceMode, handleSave,
    handleLocalAdapterSaved, handleLocalAdapterDeleted,
    handleTest,
    handleConfirmDelete, handleCooldownExpired, handleModelsFetched, handlePickDefault, handlePickMapping, handleAutoAssignModels, handleMergedProviders, collectRemoteDraft,
    handleNetworkRoutingSaved, handleProxyStatusUpdated, handleRefreshQuota, handleRefreshProviderQuota, handleRefreshPoolProviders, handleSubscriptionStart, handleSubscriptionCancel, handleSubscriptionLogout,
  };
}

export type GatewayController = ReturnType<typeof useGatewayController>;
