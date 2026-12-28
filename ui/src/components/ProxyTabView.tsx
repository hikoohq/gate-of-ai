import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ActionableErrorNotice,
  AdvancedSection,
  Button,
  ConfigSectionCard,
  ConfirmDialog,
  EmptyState,
  Field,
  HelpTip,
  LightDialog,
  PageSaveBar,
  PaperSegmented,
  Select,
  StatusBadge,
  UserTagEditor,
  focusFormField,
  usePageDraftState,
  usePaperToast,
  useUiBridge,
  useUiLocale,
  type AdvancedSummaryItem,
  type PageSaveBarDirtySection,
  type PageSaveValidationIssue,
  type SelectOptionItem,
} from "@hikoo-core/ai-weaver-ui/react";
import { errorText, gateErrorOverrides, type GatewayListItem } from "../gateway-draft.js";
import { parseCustomRoutePatterns } from "../gate-validation.js";
import { gt } from "../i18n.js";
import {
  PROXY_NODE_DIRECT,
  PROXY_NODE_SYSTEM,
  buildEditedStandardProxyNode,
  buildEgressNodeSelectOptions,
  buildNetworkRoutingSaveConfig,
  filterValidProbeBatchOutcomes,
  formatDisabledNodeSaveError,
  formatProxyHostPort,
  formatProxyNodeAddress,
  formatProxyProtocolBadge,
  formatProxyXraySummary,
  fourPartProtocolOption,
  fourPartProtocolValue,
  getErrorDetailCode,
  isEncryptedProxyProtocol,
  isProxyNodeDisabled,
  isProxyNodeProbeable,
  localizeEgressPresetLabel,
  normalizeSavedNetworkRouting,
  proxyNodeConnectionSignature,
  proxyNodeLabel,
  resolveEffectiveDefaultEgressMode,
  resolveNextPendingNodeAuth,
  resolvePastedInputValue,
  splitProxyUrlCredentials,
  syncCustomRuleEditorNodeId,
  type FourPartProtocolOption,
  type EgressPreset,
  type NetworkRoutingConfig,
  type PendingNodeAuthEntry,
  type ProbeNodeOutcome,
  type ProxyImportCommitResult,
  type ProxyKernelStatus,
  type ProxyNode,
  type ProxyNodeProbeResult,
  type RevealNodeSecretResult,
  type SandboxEgressMode,
  type VendorRouteRule,
} from "../network-types.js";
import {
  EMPTY_NODE_DRAFT,
  allocateUniqueNodeId,
  applyFourPartProtocolChange,
  applyNodeUrlInputChange,
  commitNodeUrlCredentials,
  normalizeTagList,
  sameDomainPatternList,
  sameNodes,
  sameRoutingEditable,
  sameTagList,
  type NodeEditorDraft,
} from "../proxy-import-i18n.js";
import { ProxyCredentialsFields } from "./ProxyCredentialsFields.js";
import { ProxyImportDrawer } from "./ProxyImportDrawer.js";
import { ProxyKernelCard } from "./ProxyKernelCard.js";
import { ProxyNodeRow, type ProxyNodeProbeState, type ProxyNodeRowActions } from "./ProxyNodeRow.js";
import type { GatewayRuntimeStatus } from "../../../src/contract.js";

export interface ProxyTabViewProps {
  active: boolean;
  revealActive: boolean;
  secretResetTick: number;
  /** Incrementing this discards all local proxy drafts (nodes, rules, auth, tags, port). */
  resetSeq?: number;
  proxyStatus: GatewayRuntimeStatus;
  routing: NetworkRoutingConfig;
  /** Whether initial `gateway.network.routing.get` has succeeded; blocks saving until loaded. */
  routingLoaded?: boolean;
  /** Latest error if `gateway.network.routing.get` failed. */
  routingError?: unknown;
  onRetryRouting?: () => void;
  egressPresets: readonly EgressPreset[];
  gateways: GatewayListItem[];
  /** True while the initial provider list is still loading (refreshing before first list response). */
  gatewaysLoading?: boolean;
  nodeTags: Record<string, string[]>;
  onProxyStatusChange: (next: GatewayRuntimeStatus) => void;
  onRoutingSaved: (next: NetworkRoutingConfig, nextNodeTags?: Record<string, string[]>) => void;
  onJumpProvider: (gw: GatewayListItem) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

const FOUR_PART_PROTO_OPTION_VALUES: ReadonlyArray<{
  value: FourPartProtocolOption;
  labelKey: "gate.proxyTab.fourPartProtoHttp" | "gate.proxyTab.fourPartProtoSocks5";
  titleKey: "gate.proxyTab.fourPartProtoHttpTitle" | "gate.proxyTab.fourPartProtoSocks5Title";
}> = [
  { value: "http", labelKey: "gate.proxyTab.fourPartProtoHttp", titleKey: "gate.proxyTab.fourPartProtoHttpTitle" },
  { value: "socks5", labelKey: "gate.proxyTab.fourPartProtoSocks5", titleKey: "gate.proxyTab.fourPartProtoSocks5Title" },
];

interface ProxyPageDraft {
  routing: NetworkRoutingConfig;
  pendingNodeAuth: Record<string, PendingNodeAuthEntry>;
  nodeTags: Record<string, string[]>;
  portInput: string;
  allowedDomainsInput: string;
  blockedDomainsInput: string;
}

function sameProxyPageDraft(a: ProxyPageDraft, b: ProxyPageDraft): boolean {
  if (a.portInput.trim() !== b.portInput.trim()) return false;
  if (!sameRoutingEditable(a.routing, b.routing)) return false;
  if (!sameNodes(a.routing.nodes, b.routing.nodes)) return false;
  if (Object.keys(a.pendingNodeAuth).length !== Object.keys(b.pendingNodeAuth).length) return false;
  if (JSON.stringify(a.pendingNodeAuth) !== JSON.stringify(b.pendingNodeAuth)) return false;
  for (const node of a.routing.nodes) {
    if (!sameTagList(a.nodeTags[node.id], b.nodeTags[node.id])) return false;
  }
  return true;
}

export function ProxyTabView({
  active,
  revealActive,
  secretResetTick,
  resetSeq = 0,
  proxyStatus,
  routing,
  routingLoaded = true,
  routingError = null,
  onRetryRouting,
  egressPresets,
  gateways,
  gatewaysLoading = false,
  nodeTags,
  onProxyStatusChange,
  onRoutingSaved,
  onJumpProvider,
  onDirtyChange,
}: ProxyTabViewProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const idPrefix = useId();
  const actualPort = proxyStatus.actualPort ?? proxyStatus.port;
  const configuredPort = proxyStatus.configuredPort ?? (actualPort || 18321);
  const serverSnapshot = useMemo<ProxyPageDraft>(
    () => ({
      routing,
      pendingNodeAuth: {},
      nodeTags,
      portInput: String(configuredPort),
      allowedDomainsInput: (routing.allowedDomains ?? []).join("\n"),
      blockedDomainsInput: (routing.blockedDomains ?? []).join("\n"),
    }),
    [configuredPort, nodeTags, routing],
  );
  const pageDraft = usePageDraftState<ProxyPageDraft>(serverSnapshot, { isEqual: sameProxyPageDraft });
  const {
    patchDraft: patchProxyDraft,
    replace: replaceProxyDraft,
    reset: resetProxyDraft,
    setDraft: setProxyDraft,
  } = pageDraft;
  const draft = pageDraft.draft.routing;
  const pendingNodeAuth = pageDraft.draft.pendingNodeAuth;
  const draftNodeTags = pageDraft.draft.nodeTags;
  const portInput = pageDraft.draft.portInput;
  const allowedDomainsInput = pageDraft.draft.allowedDomainsInput;
  const blockedDomainsInput = pageDraft.draft.blockedDomainsInput;
  const changeToken = pageDraft.changeToken;

  const routingRef = useRef<NetworkRoutingConfig>(routing);
  routingRef.current = routing;
  const draftRef = useRef<NetworkRoutingConfig>(draft);
  draftRef.current = draft;
  const pendingNodeAuthRef = useRef<Record<string, PendingNodeAuthEntry>>(pendingNodeAuth);
  pendingNodeAuthRef.current = pendingNodeAuth;
  const draftNodeTagsRef = useRef<Record<string, string[]>>(draftNodeTags);
  draftNodeTagsRef.current = draftNodeTags;
  const portInputRef = useRef<string>(portInput);
  portInputRef.current = portInput;

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const mutationsLocked = saving || !routingLoaded;
  const [probes, setProbes] = useState<Record<string, ProxyNodeProbeState>>({});
  const [probingAll, setProbingAll] = useState(false);
  const probingAllRef = useRef(false);
  const probeGenRef = useRef<Map<string, number>>(new Map());
  const lastProbeFpRef = useRef<Map<string, string>>(new Map());
  const inFlightProbeTokenRef = useRef<Map<string, number>>(new Map());
  const probeTokenSeqRef = useRef(0);
  const anySingleProbing = Object.values(probes).some((p) => p.busy);
  const [kernelStatus, setKernelStatus] = useState<ProxyKernelStatus | null>(null);
  const [kernelBusy, setKernelBusy] = useState(false);
  const [kernelPrompted, setKernelPrompted] = useState(false);
  const [nodeEditor, setNodeEditor] = useState<NodeEditorDraft | null>(null);
  const nodeEditorBaselineRef = useRef<NodeEditorDraft | null>(null);
  const nodeEditorOpenerRef = useRef<HTMLElement | null>(null);
  const restoreOpenerFocusRef = useRef(false);
  const [nodeUrlError, setNodeUrlError] = useState<string | null>(null);
  const [nodeDiscardOpen, setNodeDiscardOpen] = useState(false);
  const [nodeTagFilter, setNodeTagFilter] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [expandedRuleDomains, setExpandedRuleDomains] = useState<Record<string, boolean>>({});
  const [customRuleOpen, setCustomRuleOpen] = useState(false);
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [customRuleLabel, setCustomRuleLabel] = useState("");
  const [customRuleDomains, setCustomRuleDomains] = useState("");
  const [customRuleDomainsError, setCustomRuleDomainsError] = useState<string | null>(null);
  const [customRuleNodeId, setCustomRuleNodeId] = useState<string>(PROXY_NODE_SYSTEM);
  const [presetToAdd, setPresetToAdd] = useState("");
  const [dragRuleIdx, setDragRuleIdx] = useState<number | null>(null);
  const [portFieldError, setPortFieldError] = useState<string | null>(null);

  const portDirty = portInput.trim() !== String(configuredPort);
  const rulesDirty = !sameRoutingEditable(draft, routing);
  const egressPolicyDirty =
    resolveEffectiveDefaultEgressMode(draft) !== resolveEffectiveDefaultEgressMode(routing) ||
    !sameDomainPatternList(draft.allowedDomains, routing.allowedDomains) ||
    !sameDomainPatternList(draft.blockedDomains, routing.blockedDomains);
  const nodeTagsDirty = useMemo(
    () => draft.nodes.some((n) => !sameTagList(draftNodeTags[n.id], nodeTags[n.id])),
    [draft.nodes, draftNodeTags, nodeTags],
  );
  const nodesDirty = !sameNodes(draft.nodes, routing.nodes) || Object.keys(pendingNodeAuth).length > 0 || nodeTagsDirty;
  const dirty = pageDraft.dirty;

  const portValidationError = useMemo(() => {
    void locale;
    if (!portDirty) return null;
    const raw = portInput.trim();
    const parsed = Number.parseInt(raw, 10);
    if (!/^\d+$/.test(raw) || parsed < 1024 || parsed > 65535) {
      return gt("gate.port.invalidErr");
    }
    return null;
  }, [locale, portDirty, portInput]);

  const validationIssues = useMemo<PageSaveValidationIssue[]>(() => {
    void locale;
    if (!portValidationError) return [];
    return [{ fieldId: "gate-listen-port", label: gt("gate.port.fieldLabel"), message: portValidationError }];
  }, [locale, portValidationError]);

  const prevConfiguredPortRef = useRef(configuredPort);
  useEffect(() => {
    if (prevConfiguredPortRef.current !== configuredPort) {
      const wasClean = portInputRef.current.trim() === String(prevConfiguredPortRef.current);
      prevConfiguredPortRef.current = configuredPort;
      if (wasClean) {
        portInputRef.current = String(configuredPort);
        patchProxyDraft({ portInput: String(configuredPort) });
        setPortFieldError(null);
      }
    }
  }, [configuredPort, patchProxyDraft]);

  const prevRoutingRef = useRef(routing);
  useEffect(() => {
    const prevRouting = prevRoutingRef.current;
    prevRoutingRef.current = routing;
    if (prevRouting === routing) return;
    setProxyDraft((prev) => {
      const keepRules = !sameRoutingEditable(prev.routing, prevRouting);
      const keepNodes = !sameNodes(prev.routing.nodes, prevRouting.nodes) || Object.keys(prev.pendingNodeAuth).length > 0;
      const nextRouting =
        !keepRules && !keepNodes
          ? routing
          : {
              ...routing,
              ...(keepNodes ? { nodes: prev.routing.nodes } : {}),
              ...(keepRules
                ? {
                    rules: prev.routing.rules,
                    defaultNodeId: prev.routing.defaultNodeId,
                    harnessLockdown: prev.routing.harnessLockdown,
                    defaultEgressMode: prev.routing.defaultEgressMode,
                    allowedDomains: prev.routing.allowedDomains,
                    blockedDomains: prev.routing.blockedDomains,
                  }
                : {}),
            };
      draftRef.current = nextRouting;
      return {
        ...prev,
        routing: nextRouting,
        ...(keepRules
          ? {}
          : {
              allowedDomainsInput: (routing.allowedDomains ?? []).join("\n"),
              blockedDomainsInput: (routing.blockedDomains ?? []).join("\n"),
            }),
      };
    });
  }, [routing, setProxyDraft]);

  const prevNodeTagsRef = useRef(nodeTags);
  useEffect(() => {
    const prevTags = prevNodeTagsRef.current;
    prevNodeTagsRef.current = nodeTags;
    if (prevTags === nodeTags) return;
    setProxyDraft((prev) => {
      const nextTags: Record<string, string[]> = { ...nodeTags };
      for (const [id, tags] of Object.entries(prev.nodeTags)) {
        if (!sameTagList(tags, prevTags[id])) {
          nextTags[id] = tags;
        }
      }
      draftNodeTagsRef.current = nextTags;
      return { ...prev, nodeTags: nextTags };
    });
  }, [nodeTags, setProxyDraft]);

  useEffect(() => {
    onDirtyChange?.(active && dirty);
  }, [active, dirty, onDirtyChange]);

  useEffect(() => () => {
    onDirtyChange?.(false);
  }, [onDirtyChange]);

  const hasEncryptedNodes = useMemo(
    () => draft.nodes.some((n) => isEncryptedProxyProtocol(n.protocol)),
    [draft.nodes],
  );

  const refreshKernelStatus = useCallback(async (): Promise<ProxyKernelStatus | null> => {
    if (!bridge) return null;
    try {
      const next = await bridge.invoke<ProxyKernelStatus>("gateway.network.kernel.status");
      setKernelStatus(next);
      if (next.installed) {
        setKernelPrompted(false);
      }
      return next;
    } catch {
      return null;
    }
  }, [bridge]);

  useEffect(() => {
    if (!active || !bridge) return;
    void refreshKernelStatus();
  }, [active, bridge, refreshKernelStatus]);

  const clearMissingKernelProbes = useCallback(() => {
    setKernelPrompted(false);
    setProbes((prev) => {
      let changed = false;
      const next: typeof prev = {};
      for (const [id, entry] of Object.entries(prev)) {
        if (entry.missingKernel) {
          changed = true;
          continue;
        }
        next[id] = entry;
      }
      return changed ? next : prev;
    });
  }, []);

  const handleKernelInstallDownload = useCallback(async () => {
    if (!bridge) return;
    setKernelBusy(true);
    try {
      const next = await bridge.invoke<ProxyKernelStatus>("gateway.network.kernel.install", { mode: "download" });
      setKernelStatus(next);
      if (next.installed) {
        clearMissingKernelProbes();
        toast.push({
          tone: "ok",
          text: gt("gate.kernel.ok.installed", {
            version: next.version || next.pinnedVersion.replace(/^v/, ""),
          }),
        });
      }
    } finally {
      setKernelBusy(false);
    }
  }, [bridge, clearMissingKernelProbes, toast]);

  const handleKernelBindLocal = useCallback(async (binaryPath: string) => {
    if (!bridge) return;
    setKernelBusy(true);
    try {
      const next = await bridge.invoke<ProxyKernelStatus>("gateway.network.kernel.install", {
        mode: "local",
        binaryPath,
      });
      setKernelStatus(next);
      if (next.installed) {
        clearMissingKernelProbes();
        toast.push({
          tone: "ok",
          text: gt("gate.kernel.ok.installed", {
            version: next.version || next.pinnedVersion.replace(/^v/, ""),
          }),
        });
      }
    } finally {
      setKernelBusy(false);
    }
  }, [bridge, clearMissingKernelProbes, toast]);

  const handleKernelUninstall = useCallback(async () => {
    if (!bridge) return;
    setKernelBusy(true);
    try {
      const next = await bridge.invoke<ProxyKernelStatus>("gateway.network.kernel.uninstall");
      setKernelStatus(next);
      toast.push({ tone: "ok", text: gt("gate.kernel.ok.uninstalled") });
    } finally {
      setKernelBusy(false);
    }
  }, [bridge, toast]);

  const syncProbeInvalidations = useCallback(
    (nodes: readonly ProxyNode[], auth: Readonly<Record<string, PendingNodeAuthEntry>>) => {
      const nextIds = new Set(nodes.map((n) => n.id));
      const invalidated: string[] = [];
      for (const prevId of [...lastProbeFpRef.current.keys()]) {
        if (!nextIds.has(prevId)) {
          lastProbeFpRef.current.delete(prevId);
          probeGenRef.current.set(prevId, (probeGenRef.current.get(prevId) ?? 0) + 1);
          inFlightProbeTokenRef.current.delete(prevId);
          invalidated.push(prevId);
        }
      }
      for (const node of nodes) {
        const sig = proxyNodeConnectionSignature(node);
        const prevSig = lastProbeFpRef.current.get(node.id);
        if (Object.hasOwn(auth, node.id) || (prevSig !== undefined && prevSig !== sig)) {
          probeGenRef.current.set(node.id, (probeGenRef.current.get(node.id) ?? 0) + 1);
          inFlightProbeTokenRef.current.delete(node.id);
          invalidated.push(node.id);
        }
        lastProbeFpRef.current.set(node.id, sig);
      }
      if (invalidated.length > 0) {
        const invalidSet = new Set(invalidated);
        setProbes((prev) => {
          let changed = false;
          const next: typeof prev = {};
          for (const [id, entry] of Object.entries(prev)) {
            if (invalidSet.has(id)) {
              changed = true;
              continue;
            }
            next[id] = entry;
          }
          return changed ? next : prev;
        });
      }
    },
    [],
  );

  useEffect(() => {
    syncProbeInvalidations(draft.nodes, pendingNodeAuth);
  }, [draft.nodes, pendingNodeAuth, syncProbeInvalidations]);

  useEffect(() => {
    setSaveError(null);
  }, [changeToken]);

  const existingNodeIds = useMemo(() => new Set(draft.nodes.map((n) => n.id)), [draft.nodes]);
  const savedNodeIds = useMemo(() => new Set(routing.nodes.map((n) => n.id)), [routing.nodes]);
  const probeableNodeIds = useMemo(
    () =>
      new Set(
        draft.nodes
          .filter((n) => isProxyNodeProbeable(n, routing.nodes, pendingNodeAuth))
          .map((n) => n.id),
      ),
    [draft.nodes, pendingNodeAuth, routing.nodes],
  );

  const allNodeTags = useMemo(() => {
    const set = new Set<string>();
    for (const node of draft.nodes) {
      for (const t of draftNodeTags[node.id] ?? []) set.add(t);
    }
    return Array.from(set).sort();
  }, [draft.nodes, draftNodeTags]);

  const activeNodeTagFilter = nodeTagFilter && allNodeTags.includes(nodeTagFilter) ? nodeTagFilter : "";
  const visibleNodes = useMemo(
    () => (activeNodeTagFilter ? draft.nodes.filter((n) => (draftNodeTags[n.id] ?? []).includes(activeNodeTagFilter)) : draft.nodes),
    [activeNodeTagFilter, draft.nodes, draftNodeTags],
  );

  const handleResetAll = useCallback(() => {
    if (saving) return;
    draftRef.current = routing;
    pendingNodeAuthRef.current = {};
    draftNodeTagsRef.current = nodeTags;
    portInputRef.current = String(configuredPort);
    syncProbeInvalidations(routing.nodes, {});
    resetProxyDraft();
    setPortFieldError(null);
    setSaveError(null);
    setEditingRuleId(null);
    setCustomRuleOpen(false);
    setCustomRuleDomainsError(null);
  }, [configuredPort, nodeTags, resetProxyDraft, routing, saving, syncProbeInvalidations]);

  const prevResetSeqRef = useRef(resetSeq);
  useEffect(() => {
    if (resetSeq === prevResetSeqRef.current) return;
    prevResetSeqRef.current = resetSeq;
    draftRef.current = routing;
    pendingNodeAuthRef.current = {};
    draftNodeTagsRef.current = nodeTags;
    portInputRef.current = String(configuredPort);
    syncProbeInvalidations(routing.nodes, {});
    resetProxyDraft();
    setPortFieldError(null);
    setSaveError(null);
    setNodeEditor(null);
    setNodeUrlError(null);
    setNodeDiscardOpen(false);
    nodeEditorBaselineRef.current = null;
    setEditingRuleId(null);
    setCustomRuleOpen(false);
    setCustomRuleDomainsError(null);
  }, [configuredPort, nodeTags, resetProxyDraft, resetSeq, routing, syncProbeInvalidations]);

  const handleSaveAll = useCallback(async () => {
    if (saving || !dirty || !routingLoaded) return;
    let parsedPort: number | undefined;
    if (portDirty) {
      const raw = portInputRef.current.trim();
      const parsed = Number.parseInt(raw, 10);
      if (!/^\d+$/.test(raw) || parsed < 1024 || parsed > 65535) {
        const msg = gt("gate.port.invalidErr");
        setPortFieldError(msg);
        toast.push({ tone: "error", text: msg });
        focusFormField("gate-listen-port");
        return;
      }
      parsedPort = parsed;
    }

    const submittedDraft = draftRef.current;
    const submittedAuth = pendingNodeAuthRef.current;
    const submittedTags = draftNodeTagsRef.current;
    const candidateNodeIds = new Set(submittedDraft.nodes.map((n) => n.id));
    const config = buildNetworkRoutingSaveConfig(submittedDraft, routing);

    const filteredNodeAuth: Record<string, PendingNodeAuthEntry> = {};
    for (const [id, entry] of Object.entries(submittedAuth)) {
      if (candidateNodeIds.has(id)) filteredNodeAuth[id] = entry;
    }

    const changedNodeUserTags: Record<string, string[]> = {};
    for (const node of submittedDraft.nodes) {
      const nextList = normalizeTagList(submittedTags[node.id]);
      const prevList = normalizeTagList(nodeTags[node.id]);
      if (!sameTagList(nextList, prevList)) {
        changedNodeUserTags[node.id] = nextList;
      }
    }

    if (!bridge) {
      const nextTagsMap: Record<string, string[]> = {};
      for (const node of config.nodes) {
        const list = normalizeTagList(submittedTags[node.id]);
        if (list.length > 0) nextTagsMap[node.id] = list;
      }
      draftRef.current = config;
      pendingNodeAuthRef.current = {};
      draftNodeTagsRef.current = nextTagsMap;
      syncProbeInvalidations(config.nodes, {});
      replaceProxyDraft({
        routing: config,
        pendingNodeAuth: {},
        nodeTags: nextTagsMap,
        portInput: portInputRef.current,
        allowedDomainsInput: (config.allowedDomains ?? []).join("\n"),
        blockedDomainsInput: (config.blockedDomains ?? []).join("\n"),
      });
      setPortFieldError(null);
      setSaveError(null);
      onRoutingSaved(config, nextTagsMap);
      toast.push({ tone: "ok", text: gt("gate.proxyTab.ok.savedAll") });
      return;
    }

    setSaving(true);
    setPortFieldError(null);
    setSaveError(null);
    try {
      const savedRaw = await bridge.invoke<
        NetworkRoutingConfig & { nodeUserTags?: Record<string, string[]>; listenPort?: number }
      >("gateway.network.routing.save", {
        config,
        ...(Object.keys(filteredNodeAuth).length > 0 ? { nodeAuth: filteredNodeAuth } : {}),
        ...(Object.keys(changedNodeUserTags).length > 0 ? { nodeUserTags: changedNodeUserTags } : {}),
        ...(parsedPort !== undefined ? { listenPort: parsedPort } : {}),
      });
      const savedConfig = normalizeSavedNetworkRouting(savedRaw);
      const savedIds = new Set(savedConfig.nodes.map((n) => n.id));
      const nextTagsMap: Record<string, string[]> = {};
      for (const [id, tags] of Object.entries(nodeTags)) {
        if (savedIds.has(id) || id === PROXY_NODE_DIRECT || id === PROXY_NODE_SYSTEM) {
          const clean = normalizeTagList(tags);
          if (clean.length > 0) nextTagsMap[id] = clean;
        }
      }
      const appliedTags = savedRaw.nodeUserTags ?? changedNodeUserTags;
      for (const [id, tags] of Object.entries(appliedTags)) {
        const clean = normalizeTagList(tags);
        if (clean.length > 0) nextTagsMap[id] = clean;
        else delete nextTagsMap[id];
      }

      prevRoutingRef.current = savedConfig;
      routingRef.current = savedConfig;
      prevNodeTagsRef.current = nextTagsMap;
      draftRef.current = savedConfig;
      pendingNodeAuthRef.current = {};
      draftNodeTagsRef.current = nextTagsMap;
      syncProbeInvalidations(savedConfig.nodes, {});

      let nextPortText = portInputRef.current;
      if (parsedPort !== undefined) {
        const nextStatus = await bridge.invoke<GatewayRuntimeStatus>("gateway.status").catch(() => null);
        if (nextStatus) {
          const nextConfigured = nextStatus.configuredPort ?? nextStatus.actualPort ?? parsedPort;
          prevConfiguredPortRef.current = nextConfigured;
          nextPortText = String(nextConfigured);
          portInputRef.current = nextPortText;
          onProxyStatusChange(nextStatus);
        } else {
          prevConfiguredPortRef.current = parsedPort;
          nextPortText = String(parsedPort);
          portInputRef.current = nextPortText;
        }
      }

      replaceProxyDraft({
        routing: savedConfig,
        pendingNodeAuth: {},
        nodeTags: nextTagsMap,
        portInput: nextPortText,
        allowedDomainsInput: (savedConfig.allowedDomains ?? []).join("\n"),
        blockedDomainsInput: (savedConfig.blockedDomains ?? []).join("\n"),
      });

      onRoutingSaved(savedConfig, nextTagsMap);
      toast.push({ tone: "ok", text: gt("gate.proxyTab.ok.savedAll") });
    } catch (err) {
      const msg = formatDisabledNodeSaveError(err, submittedDraft.nodes) ?? errorText(err);
      setSaveError(msg);
      toast.push({ tone: "error", text: msg });
    } finally {
      setSaving(false);
    }
  }, [bridge, dirty, nodeTags, onProxyStatusChange, onRoutingSaved, pageDraft, portDirty, routing, routingLoaded, saving, syncProbeInvalidations, toast]);

  const probeOneNode = useCallback(async (
    nodeId: string,
    opts?: { silent?: boolean; skipKernelRefresh?: boolean },
  ): Promise<ProbeNodeOutcome> => {
    const targetNode = draftRef.current.nodes.find((n) => n.id === nodeId);
    if (
      !bridge ||
      !targetNode ||
      !isProxyNodeProbeable(targetNode, routingRef.current.nodes, pendingNodeAuthRef.current) ||
      inFlightProbeTokenRef.current.has(nodeId)
    ) {
      return "skipped";
    }
    const startGen = probeGenRef.current.get(nodeId) ?? 0;
    const startSig = proxyNodeConnectionSignature(targetNode);
    const token = ++probeTokenSeqRef.current;
    inFlightProbeTokenRef.current.set(nodeId, token);
    const nodeName = targetNode.name || nodeId;
    const isEncrypted = isEncryptedProxyProtocol(targetNode.protocol);
    const isStillCurrent = (): boolean => {
      if ((probeGenRef.current.get(nodeId) ?? 0) !== startGen) return false;
      if (inFlightProbeTokenRef.current.get(nodeId) !== token) return false;
      const current = draftRef.current.nodes.find((n) => n.id === nodeId);
      if (!current) return false;
      return (
        proxyNodeConnectionSignature(current) === startSig &&
        isProxyNodeProbeable(current, routingRef.current.nodes, pendingNodeAuthRef.current)
      );
    };
    setProbes((prev) => ({ ...prev, [nodeId]: { busy: true, result: prev[nodeId]?.result } }));
    try {
      const result = await bridge.invoke<ProxyNodeProbeResult>("gateway.network.nodes.test", { nodeId });
      if (!isStillCurrent()) return "skipped";
      setProbes((prev) => ({ ...prev, [nodeId]: { busy: false, result } }));
      if (isEncrypted && !opts?.skipKernelRefresh) void refreshKernelStatus();
      if (!opts?.silent) {
        if (result.ok) {
          toast.push({
            tone: "ok",
            text: gt("gate.proxyTab.toastProbeOk", { name: nodeName, ms: result.latencyMs ?? 0 }),
          });
        } else {
          toast.push({
            tone: "error",
            text: gt("gate.proxyTab.toastProbeFail", {
              name: nodeName,
              err: result.error || gt("gate.proxyTab.probeUnreachable"),
            }),
          });
        }
      }
      return result.ok ? "ok" : "error";
    } catch (err) {
      if (!isStillCurrent()) return "skipped";
      if (getErrorDetailCode(err) === "PROXY_KERNEL_MISSING") {
        setProbes((prev) => ({
          ...prev,
          [nodeId]: {
            busy: false,
            missingKernel: true,
            result: { ok: false, error: gt("gate.kernel.missingProbeError") },
          },
        }));
        setKernelPrompted(true);
        if (!opts?.skipKernelRefresh) void refreshKernelStatus();
        if (!opts?.silent) {
          toast.push({
            tone: "warn",
            title: gt("gate.kernel.missingNoticeTitle"),
            text: gt("gate.kernel.missingNoticeText"),
          });
        }
        return "missing-kernel";
      }
      const msg = errorText(err);
      setProbes((prev) => ({
        ...prev,
        [nodeId]: { busy: false, result: { ok: false, error: msg } },
      }));
      if (isEncrypted && !opts?.skipKernelRefresh) void refreshKernelStatus();
      if (!opts?.silent) {
        toast.push({
          tone: "error",
          text: gt("gate.proxyTab.toastProbeFail", { name: nodeName, err: msg }),
        });
      }
      return "error";
    } finally {
      if (inFlightProbeTokenRef.current.get(nodeId) === token) {
        inFlightProbeTokenRef.current.delete(nodeId);
      }
    }
  }, [bridge, refreshKernelStatus, toast]);

  const probeAllNodes = async () => {
    if (probingAllRef.current || inFlightProbeTokenRef.current.size > 0) return;
    const targets = draftRef.current.nodes.filter((n) =>
      isProxyNodeProbeable(n, routingRef.current.nodes, pendingNodeAuthRef.current),
    );
    if (!bridge || targets.length === 0) return;
    const batchSnapshot = targets.map((n) => ({
      id: n.id,
      gen: probeGenRef.current.get(n.id) ?? 0,
    }));
    probingAllRef.current = true;
    setProbingAll(true);
    const hasEncryptedTarget = targets.some((n) => isEncryptedProxyProtocol(n.protocol));
    let sawMissingKernel = false;
    try {
      const outcomes = await Promise.all(
        targets.map((n) => probeOneNode(n.id, { silent: true, skipKernelRefresh: true })),
      );
      const validOutcomes = filterValidProbeBatchOutcomes(
        outcomes.map((outcome, idx) => ({
          outcome,
          invalidated: (probeGenRef.current.get(batchSnapshot[idx].id) ?? 0) !== batchSnapshot[idx].gen,
        })),
      );
      if (validOutcomes.length === 0) {
        return;
      }
      const ok = validOutcomes.filter((o) => o === "ok").length;
      const missing = validOutcomes.filter((o) => o === "missing-kernel").length;
      const fail = validOutcomes.filter((o) => o === "error").length;
      const total = validOutcomes.length;
      sawMissingKernel = missing > 0;
      if (missing > 0) {
        toast.push({
          tone: "warn",
          title:
            missing === total
              ? gt("gate.kernel.missingNoticeTitle")
              : gt("gate.proxyTab.toastProbeAllMissingKernelTitle"),
          text:
            fail > 0
              ? gt("gate.proxyTab.toastProbeAllMissingKernelWithFail", { ok, total, fail, missing })
              : gt("gate.proxyTab.toastProbeAllMissingKernel", { ok, total, missing }),
        });
      } else if (ok === total && fail === 0) {
        toast.push({ tone: "ok", text: gt("gate.proxyTab.toastProbeAllOk", { total }) });
      } else {
        toast.push({
          tone: ok > 0 ? "warn" : "error",
          text: gt("gate.proxyTab.toastProbeAllPartial", { ok, total, fail }),
        });
      }
    } finally {
      probingAllRef.current = false;
      setProbingAll(false);
      if (hasEncryptedTarget || sawMissingKernel) void refreshKernelStatus();
    }
  };

  const revealNodeSecret = useCallback(async (nodeId: string): Promise<RevealNodeSecretResult> => {
    if (!bridge) return { configured: false, username: null, password: null, uuid: null };
    return bridge.invoke<RevealNodeSecretResult>("gateway.network.nodes.revealSecret", { nodeId });
  }, [bridge]);

  const openAddNode = (opener?: HTMLElement | null) => {
    if (mutationsLocked) return;
    nodeEditorOpenerRef.current =
      opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    restoreOpenerFocusRef.current = false;
    const initial: NodeEditorDraft = { ...EMPTY_NODE_DRAFT };
    nodeEditorBaselineRef.current = initial;
    setNodeEditor(initial);
    setNodeUrlError(null);
    setNodeDiscardOpen(false);
  };

  const openEditNode = (node: ProxyNode, opener?: HTMLElement | null) => {
    if (mutationsLocked) return;
    nodeEditorOpenerRef.current =
      opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    restoreOpenerFocusRef.current = false;
    const stagedAuth = pendingNodeAuthRef.current[node.id];
    const serverNode = routing.nodes.find((n) => n.id === node.id);
    const initial: NodeEditorDraft = {
      editingId: node.id,
      name: node.name,
      url: formatProxyNodeAddress(node),
      protocol: node.protocol,
      host: node.host,
      port: String(node.port),
      proxyUsername: stagedAuth && typeof stagedAuth.username === "string" ? stagedAuth.username : "",
      proxyPassword:
        stagedAuth && typeof stagedAuth.uuid === "string"
          ? stagedAuth.uuid
          : stagedAuth && typeof stagedAuth.password === "string"
            ? stagedAuth.password
            : "",
      clearProxyAuth: stagedAuth === null,
      hasAuth: Boolean(serverNode?.hasAuth || node.hasAuth),
      fourPartDetected: false,
      fourPartProtocol: fourPartProtocolOption(node.protocol),
      userTags: [...(draftNodeTagsRef.current[node.id] ?? [])],
      ...(node.xray ? { xray: node.xray } : {}),
    };
    nodeEditorBaselineRef.current = initial;
    setNodeEditor(initial);
    setNodeUrlError(null);
    setNodeDiscardOpen(false);
  };

  const nodeEditorDirty = Boolean(
    nodeEditor &&
      nodeEditorBaselineRef.current &&
      (nodeEditor.name !== nodeEditorBaselineRef.current.name ||
        nodeEditor.url !== nodeEditorBaselineRef.current.url ||
        nodeEditor.proxyUsername !== nodeEditorBaselineRef.current.proxyUsername ||
        nodeEditor.proxyPassword !== nodeEditorBaselineRef.current.proxyPassword ||
        nodeEditor.clearProxyAuth !== nodeEditorBaselineRef.current.clearProxyAuth ||
        !sameTagList(nodeEditor.userTags, nodeEditorBaselineRef.current.userTags)),
  );

  const closeNodeEditorNow = (restoreOpener = false) => {
    if (restoreOpener) restoreOpenerFocusRef.current = true;
    setNodeDiscardOpen(false);
    setNodeEditor(null);
    setNodeUrlError(null);
    nodeEditorBaselineRef.current = null;
  };

  useEffect(() => {
    if (nodeEditor !== null || nodeDiscardOpen || !restoreOpenerFocusRef.current) return;
    restoreOpenerFocusRef.current = false;
    const opener = nodeEditorOpenerRef.current;
    nodeEditorOpenerRef.current = null;
    if (!opener) return;
    queueMicrotask(() => {
      if (opener.isConnected && !opener.closest("[inert], [hidden]")) {
        opener.focus({ preventScroll: true });
      }
    });
  }, [nodeEditor, nodeDiscardOpen]);

  const requestCloseNodeEditor = () => {
    if (saving) return;
    if (nodeEditorDirty) {
      setNodeDiscardOpen(true);
      return;
    }
    closeNodeEditorNow();
  };

  const applyNodeDraft = (input: {
    nodeId: string;
    nextNode: ProxyNode;
    clearProxyAuth: boolean;
    newAuth?: { username?: string; password?: string; uuid?: string } | null;
    userTags: readonly string[];
  }) => {
    const isEditingExisting = draftRef.current.nodes.some((n) => n.id === input.nodeId);
    const nextNodes = isEditingExisting
      ? draftRef.current.nodes.map((n) => (n.id === input.nodeId ? input.nextNode : n))
      : [...draftRef.current.nodes, input.nextNode];
    const nextDraft: NetworkRoutingConfig = { ...draftRef.current, nodes: nextNodes };
    draftRef.current = nextDraft;
    const nextAuth = resolveNextPendingNodeAuth(pendingNodeAuthRef.current, {
      nodeId: input.nodeId,
      clearProxyAuth: input.clearProxyAuth,
      newAuth: input.newAuth,
    });
    pendingNodeAuthRef.current = nextAuth;
    syncProbeInvalidations(nextNodes, nextAuth);
    setProxyDraft((prev) => {
      const nextTags = { ...prev.nodeTags, [input.nodeId]: normalizeTagList(input.userTags) };
      draftNodeTagsRef.current = nextTags;
      return {
        ...prev,
        routing: nextDraft,
        pendingNodeAuth: nextAuth,
        nodeTags: nextTags,
      };
    });
    closeNodeEditorNow(true);
  };

  const handleConfirmNodeEditor = async () => {
    if (!nodeEditor || mutationsLocked) return;

    if (nodeEditor.editingId && isEncryptedProxyProtocol(nodeEditor.protocol)) {
      const nodeId = nodeEditor.editingId;
      const existing = draftRef.current.nodes.find((n) => n.id === nodeId);
      if (!existing) {
        toast.push({ tone: "error", text: gt("gate.proxyTab.err.invalidUrl") });
        return;
      }
      const name = nodeEditor.name.trim() || formatProxyHostPort(nodeEditor.host, Number(nodeEditor.port) || 443);
      const usesUuid = nodeEditor.protocol === "vless" || nodeEditor.protocol === "vmess";
      const newSecret = usesUuid ? nodeEditor.proxyPassword.trim() : nodeEditor.proxyPassword;
      const serverHasAuth = Boolean(routing.nodes.find((n) => n.id === nodeId)?.hasAuth);
      const nextNode: ProxyNode = {
        ...existing,
        name,
        hasAuth: nodeEditor.clearProxyAuth ? false : Boolean(newSecret) || serverHasAuth,
      };
      applyNodeDraft({
        nodeId,
        nextNode,
        clearProxyAuth: nodeEditor.clearProxyAuth,
        newAuth: newSecret ? (usesUuid ? { uuid: newSecret } : { password: newSecret }) : null,
        userTags: nodeEditor.userTags,
      });
      return;
    }

    const split = splitProxyUrlCredentials(nodeEditor.url, nodeEditor.fourPartProtocol);
    if (!split || !split.protocol || !split.host || !split.port) {
      const msg = gt("gate.proxyTab.err.invalidUrl");
      setNodeUrlError(msg);
      toast.push({ tone: "error", text: msg });
      focusFormField(`${idPrefix}-node-url`);
      return;
    }
    const { protocol: parsedProtocol, host, port } = split;
    // Four-part SOCKS5 defaults to remote-DNS `socks5h`; explicit URL schemes keep their typed protocol.
    const protocol = split.fourPart && parsedProtocol === "socks5" ? fourPartProtocolValue("socks5") : parsedProtocol;
    const name = nodeEditor.name.trim() || formatProxyHostPort(host, port);
    const pastedUser = split.username ?? "";
    const pastedPass = split.password ?? "";
    const hasUrlCreds = Boolean(pastedUser || pastedPass);
    const effectiveClearProxyAuth = hasUrlCreds ? false : nodeEditor.clearProxyAuth;
    const inputUser = hasUrlCreds ? pastedUser : nodeEditor.proxyUsername;
    const inputPass = hasUrlCreds ? pastedPass : nodeEditor.proxyPassword;
    const hasNewAuth = Boolean(inputUser || inputPass);

    setNodeUrlError(null);
    const takenIds = new Set([...draftRef.current.nodes.map((n) => n.id), ...routing.nodes.map((n) => n.id)]);
    const nodeId = nodeEditor.editingId ?? allocateUniqueNodeId(name, host, port, takenIds);

    let finalUsername = inputUser;
    let finalPassword = inputPass;
    const existingStagedAuth = pendingNodeAuthRef.current[nodeId];
    if (
      nodeEditor.editingId &&
      nodeEditor.hasAuth &&
      !effectiveClearProxyAuth &&
      hasNewAuth &&
      !(pastedUser && pastedPass) &&
      (!inputUser || !inputPass)
    ) {
      if (existingStagedAuth) {
        if (!finalUsername) finalUsername = existingStagedAuth.username ?? "";
        if (!finalPassword) finalPassword = existingStagedAuth.password ?? "";
      } else if (bridge && savedNodeIds.has(nodeId)) {
        try {
          const prev = await revealNodeSecret(nodeId);
          if (!prev.configured) {
            toast.push({ tone: "error", text: gt("gate.proxyTab.err.readPrevCred") });
            return;
          }
          if (!finalUsername) finalUsername = prev.username ?? "";
          if (!finalPassword) finalPassword = prev.password ?? "";
        } catch (err) {
          toast.push({ tone: "error", text: errorText(err) });
          return;
        }
      }
    }

    const existingDraftNode = nodeEditor.editingId
      ? draftRef.current.nodes.find((n) => n.id === nodeId)
      : undefined;
    const serverHasAuth = Boolean(routing.nodes.find((n) => n.id === nodeId)?.hasAuth);
    const nextNode = buildEditedStandardProxyNode({
      existing: existingDraftNode,
      id: nodeId,
      name,
      protocol,
      host,
      port,
      hasAuth: effectiveClearProxyAuth ? false : hasNewAuth || serverHasAuth,
    });
    applyNodeDraft({
      nodeId,
      nextNode,
      clearProxyAuth: effectiveClearProxyAuth,
      newAuth: hasNewAuth ? { username: finalUsername, password: finalPassword } : null,
      userTags: nodeEditor.userTags,
    });
  };

  const handleDeleteNode = (node: ProxyNode) => {
    if (mutationsLocked) return;
    const pinnedProviders = gateways.filter(
      (g) => g.entryKind !== "group" && g.entryKind !== "external" && g.proxy?.mode === "node" && g.proxy.nodeId === node.id,
    );
    if (pinnedProviders.length > 0) {
      toast.push({
        tone: "error",
        text: gt("gate.proxyTab.err.pinnedDelete", {
          name: node.name,
          providers: pinnedProviders.map((g) => g.name).join(", "),
        }),
      });
      return;
    }

    const prev = draftRef.current;
    const nextNodes = prev.nodes.filter((n) => n.id !== node.id);
    const nextRules = prev.rules.map((r) => (r.nodeId === node.id ? { ...r, nodeId: PROXY_NODE_SYSTEM } : r));
    const nextDefault = prev.defaultNodeId === node.id ? PROXY_NODE_SYSTEM : prev.defaultNodeId;
    const nextDraft: NetworkRoutingConfig = {
      ...prev,
      nodes: nextNodes,
      rules: nextRules,
      defaultNodeId: nextDefault,
    };
    draftRef.current = nextDraft;
    const nextAuthSync = { ...pendingNodeAuthRef.current };
    delete nextAuthSync[node.id];
    pendingNodeAuthRef.current = nextAuthSync;
    syncProbeInvalidations(nextNodes, nextAuthSync);
    setProxyDraft((cur) => {
      let nextAuth = cur.pendingNodeAuth;
      if (node.id in cur.pendingNodeAuth) {
        nextAuth = { ...cur.pendingNodeAuth };
        delete nextAuth[node.id];
      }
      pendingNodeAuthRef.current = nextAuth;
      let nextTags = cur.nodeTags;
      if (node.id in cur.nodeTags) {
        nextTags = { ...cur.nodeTags };
        delete nextTags[node.id];
      }
      draftNodeTagsRef.current = nextTags;
      return {
        ...cur,
        routing: nextDraft,
        pendingNodeAuth: nextAuth,
        nodeTags: nextTags,
      };
    });
    if (nodeEditor?.editingId === node.id) closeNodeEditorNow();
    if (customRuleOpen && customRuleNodeId === node.id) {
      setCustomRuleNodeId(PROXY_NODE_SYSTEM);
    }
  };

  const handleEnableNode = (nodeId: string) => {
    if (mutationsLocked) return;
    const nextNodes = draftRef.current.nodes.map((n) =>
      n.id === nodeId ? { ...n, enabled: true } : n,
    );
    const nextDraft: NetworkRoutingConfig = { ...draftRef.current, nodes: nextNodes };
    draftRef.current = nextDraft;
    syncProbeInvalidations(nextNodes, pendingNodeAuthRef.current);
    patchProxyDraft({ routing: nextDraft });
  };

  const handleImportCommitted = useCallback((result: ProxyImportCommitResult) => {
    onRoutingSaved(result.config);
    setProxyDraft((prev) => {
      const importedIds = new Set(result.importedIds);
      const existing = new Set(prev.routing.nodes.map((n) => n.id));
      const added = result.config.nodes.filter((n) => importedIds.has(n.id) && !existing.has(n.id));
      const nextRouting = added.length > 0 ? { ...prev.routing, nodes: [...prev.routing.nodes, ...added] } : prev.routing;
      draftRef.current = nextRouting;
      return { ...prev, routing: nextRouting };
    });
    if (result.config.nodes.some((n) => isEncryptedProxyProtocol(n.protocol))) {
      void refreshKernelStatus();
    }
    toast.push({ tone: "ok", text: gt("gate.proxyTab.ok.imported", { count: result.importedIds.length }) });
  }, [onRoutingSaved, pageDraft, refreshKernelStatus, toast]);

  const updateDraftRouting = (updater: (prev: NetworkRoutingConfig) => NetworkRoutingConfig) => {
    if (mutationsLocked) return;
    const next = updater(draftRef.current);
    draftRef.current = next;
    patchProxyDraft({ routing: next });
  };

  const moveRule = (idx: number, delta: -1 | 1) => {
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= draft.rules.length) return;
    updateDraftRouting((prev) => {
      const copy = [...prev.rules];
      const [item] = copy.splice(idx, 1);
      copy.splice(nextIdx, 0, item);
      return { ...prev, rules: copy };
    });
  };

  const reorderRuleTo = (fromIdx: number, toIdx: number) => {
    if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0 || toIdx >= draft.rules.length) return;
    updateDraftRouting((prev) => {
      const copy = [...prev.rules];
      const [item] = copy.splice(fromIdx, 1);
      copy.splice(toIdx, 0, item);
      return { ...prev, rules: copy };
    });
  };

  const availablePresets = useMemo(
    () => egressPresets.filter((p) => p.domains.length > 0 && !draft.rules.some((r) => r.id === p.categoryId)),
    [draft.rules, egressPresets],
  );

  const handleAddPresetRule = () => {
    const chosenId = presetToAdd || availablePresets[0]?.categoryId;
    const preset = availablePresets.find((p) => p.categoryId === chosenId);
    if (!preset) return;
    const kind: VendorRouteRule["kind"] = preset.categoryId.startsWith("channel-") ? "channel" : "provider";
    const candidateNodeId = preset.defaultRoute ?? draft.defaultNodeId ?? PROXY_NODE_SYSTEM;
    const safeNodeId = isProxyNodeDisabled(candidateNodeId, draft.nodes) ? PROXY_NODE_SYSTEM : candidateNodeId;
    const rule: VendorRouteRule = {
      id: preset.categoryId,
      kind,
      label: localizeEgressPresetLabel(preset.categoryId, preset.label),
      domains: [...preset.domains],
      nodeId: safeNodeId,
      enabled: true,
    };
    updateDraftRouting((prev) => ({ ...prev, rules: [...prev.rules, rule] }));
    setPresetToAdd("");
  };

  const openNewCustomRule = () => {
    setEditingRuleId(null);
    setCustomRuleLabel("");
    setCustomRuleDomains("");
    setCustomRuleDomainsError(null);
    const defaultCandidate = draft.defaultNodeId || PROXY_NODE_SYSTEM;
    setCustomRuleNodeId(
      isProxyNodeDisabled(defaultCandidate, draft.nodes) ? PROXY_NODE_SYSTEM : defaultCandidate,
    );
    setCustomRuleOpen(true);
  };

  const openEditCustomRule = (rule: VendorRouteRule) => {
    setEditingRuleId(rule.id);
    setCustomRuleLabel(rule.label);
    setCustomRuleDomains(rule.domains.join("\n"));
    setCustomRuleDomainsError(null);
    setCustomRuleNodeId(rule.nodeId);
    setCustomRuleOpen(true);
  };

  const handleSaveCustomRule = () => {
    const domains = parseCustomRoutePatterns(customRuleDomains);
    if (domains.length === 0) {
      const msg = gt("gate.proxyTab.err.needDomain");
      setCustomRuleDomainsError(msg);
      toast.push({ tone: "error", text: msg });
      focusFormField(`${idPrefix}-rule-domains`);
      return;
    }
    const label = customRuleLabel.trim() || domains[0];
    if (editingRuleId) {
      updateDraftRouting((prev) => ({
        ...prev,
        rules: prev.rules.map((r) =>
          r.id === editingRuleId ? { ...r, label, domains, nodeId: customRuleNodeId } : r,
        ),
      }));
    } else {
      const id = `custom-${Date.now().toString(36)}`;
      updateDraftRouting((prev) => ({
        ...prev,
        rules: [...prev.rules, { id, kind: "custom", label, domains, nodeId: customRuleNodeId, enabled: true }],
      }));
    }
    setEditingRuleId(null);
    setCustomRuleLabel("");
    setCustomRuleDomains("");
    setCustomRuleDomainsError(null);
    setCustomRuleOpen(false);
  };

  const nodeRowActionsRef = useRef<ProxyNodeRowActions | null>(null);
  nodeRowActionsRef.current = {
    probe: (nodeId) => void probeOneNode(nodeId),
    enable: handleEnableNode,
    edit: openEditNode,
    remove: handleDeleteNode,
  };

  const providers = useMemo(() => gateways.filter((g) => g.entryKind !== "group" && g.entryKind !== "external"), [gateways]);
  const hasSavedNodes = probeableNodeIds.size > 0;
  const unsavedNodeCount = draft.nodes.length - probeableNodeIds.size;
  const hasUnsavedNodes = unsavedNodeCount > 0;
  const probeAllTitle = hasUnsavedNodes
    ? hasSavedNodes
      ? gt("gate.proxyTab.probeAllUnsaved", { count: unsavedNodeCount })
      : gt("gate.proxyTab.probeNeedSave")
    : undefined;
  const fourPartProtoOptions = useMemo(
    () =>
      FOUR_PART_PROTO_OPTION_VALUES.map((opt) => ({
        value: opt.value,
        label: gt(opt.labelKey),
        title: gt(opt.titleKey),
      })),
    [locale],
  );
  const saveBarStatusText =
    dirty && hasUnsavedNodes ? gt("gate.proxyTab.saveBarUnsavedNodes", { count: unsavedNodeCount }) : undefined;

  const dirtySections = useMemo<PageSaveBarDirtySection[]>(() => {
    void locale;
    const out: PageSaveBarDirtySection[] = [];
    if (portDirty) out.push({ id: "port", label: gt("gate.port.title") });
    if (nodesDirty) out.push({ id: "nodes", label: gt("gate.proxyTab.card1.title") });
    if (rulesDirty) out.push({ id: "rules", label: gt("gate.proxyTab.card2.title") });
    return out;
  }, [locale, nodesDirty, portDirty, rulesDirty]);

  const proxySystemSummary: AdvancedSummaryItem[] = [];
  const effectivePort = actualPort || configuredPort;
  if (proxyStatus.portFallback || effectivePort !== 18321) {
    proxySystemSummary.push({
      key: "port",
      label: gt("gate.adv.sum.port", { port: effectivePort }),
      tone: proxyStatus.portFallback ? "warn" : "default",
    });
  }
  const kernelReady = kernelStatus?.state === "running" || kernelStatus?.state === "stopped";
  if (kernelReady) {
    proxySystemSummary.push({ key: "kernel", label: gt("gate.adv.sum.kernelReady") });
  } else if (hasEncryptedNodes || kernelStatus?.state === "error") {
    proxySystemSummary.push({ key: "kernel", label: gt("gate.adv.sum.kernelMissing"), tone: "warn" });
  }
  const effectiveDefaultEgressMode = resolveEffectiveDefaultEgressMode(draft);
  const egressModeOptions = useMemo<SelectOptionItem[]>(() => {
    void locale;
    return [
      { value: "proxy-routed", label: gt("gate.proxyTab.egressMode.proxyRouted") },
      { value: "proxy-only", label: gt("gate.proxyTab.egressMode.proxyOnly") },
      { value: "offline", label: gt("gate.proxyTab.egressMode.offline") },
    ];
  }, [locale]);

  if (effectiveDefaultEgressMode === "proxy-only") {
    proxySystemSummary.push({ key: "egress", label: gt("gate.adv.sum.egressProxyOnly") });
  } else if (effectiveDefaultEgressMode === "offline") {
    proxySystemSummary.push({ key: "egress", label: gt("gate.adv.sum.egressOffline"), tone: "warn" });
  }
  const allowedDomainCount = (draft.allowedDomains ?? []).length;
  const blockedDomainCount = (draft.blockedDomains ?? []).length;
  if (allowedDomainCount > 0) {
    proxySystemSummary.push({ key: "allowed-domains", label: gt("gate.adv.sum.allowedDomains", { count: allowedDomainCount }) });
  }
  if (blockedDomainCount > 0) {
    proxySystemSummary.push({ key: "blocked-domains", label: gt("gate.adv.sum.blockedDomains", { count: blockedDomainCount }) });
  }
  const proxySystemHasAlert = Boolean(
    portFieldError ||
      portValidationError ||
      proxyStatus.portFallback ||
      kernelPrompted ||
      kernelStatus?.state === "error" ||
      (hasEncryptedNodes && !kernelReady),
  );

  return (
    <div className="paper-scroll-body gate-page-scroll gate-page-scroll--with-footer">
      <div className="gate-page-inner">
        {!routingLoaded && routingError != null && (
          <ActionableErrorNotice
            error={routingError}
            title={gt("gate.proxyTab.err.routingLoadTitle")}
            overrides={gateErrorOverrides()}
            onRetry={onRetryRouting}
          />
        )}

        <ConfigSectionCard
          title={gt("gate.proxyTab.card1.title")}
          count={draft.nodes.length}
          dirty={nodesDirty}
        >
          <div className="gate-section-toolbar">
            <Button size="small" variant="primary" data-action="add-proxy-node" disabled={mutationsLocked} onClick={(e) => openAddNode(e.currentTarget)}>
              <svg className="icon" aria-hidden="true"><use href="#i-plus" /></svg>
              <span>{gt("gate.proxyTab.addNode")}</span>
            </Button>
            <Button size="small" data-action="import-proxy-nodes" disabled={mutationsLocked} onClick={() => setImportOpen(true)}>
              {gt("gate.proxyTab.importBtn")}
            </Button>
            <Button
              size="small"
              data-action="probe-all-nodes"
              disabled={!hasSavedNodes || hasUnsavedNodes || probingAll || anySingleProbing}
              aria-busy={probingAll || undefined}
              title={probeAllTitle}
              onClick={() => void probeAllNodes()}
            >
              {probingAll ? gt("gate.proxyTab.probing") : gt("gate.proxyTab.probeAll")}
            </Button>
          </div>

          <div className="gate-builtin-nodes-strip">
            <span className="gate-builtin-nodes-label">{gt("gate.proxyTab.builtinBadge")}</span>
            <StatusBadge tone="idle" plain>{gt("gate.net.direct")}</StatusBadge>
            <StatusBadge tone="idle" plain>{gt("gate.net.system")}</StatusBadge>
          </div>

          <div className="gate-node-list">

            {allNodeTags.length > 0 && (
              <div className="gate-node-tag-filter" role="group" aria-label={gt("gate.proxyTab.tagFilterAria")}>
                <button
                  type="button"
                  className={`paper-chip${!activeNodeTagFilter ? " is-active" : ""}`}
                  aria-pressed={!activeNodeTagFilter}
                  onClick={() => setNodeTagFilter("")}
                >
                  {gt("gate.proxyTab.allNodes")}
                </button>
                {allNodeTags.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    className={`paper-chip${activeNodeTagFilter === tag ? " is-active" : ""}`}
                    aria-pressed={activeNodeTagFilter === tag}
                    onClick={() => setNodeTagFilter((prev) => (prev === tag ? "" : tag))}
                  >
                    {tag}
                  </button>
                ))}
              </div>
            )}

            {visibleNodes.map((node) => {
              const probeable = probeableNodeIds.has(node.id);
              const disabledHint = !probeable
                ? (savedNodeIds.has(node.id)
                    ? gt("gate.proxyTab.probeNeedSaveEdited")
                    : gt("gate.proxyTab.probeNeedSave"))
                : undefined;
              return (
                <ProxyNodeRow
                  key={node.id}
                  node={node}
                  tags={draftNodeTags[node.id]}
                  probe={probes[node.id]}
                  saved={probeable}
                  probeDisabledTitle={disabledHint}
                  probingAll={probingAll}
                  locked={mutationsLocked}
                  actions={nodeRowActionsRef}
                />
              );
            })}
          </div>
        </ConfigSectionCard>

        <ConfigSectionCard
          title={gt("gate.proxyTab.card2.title")}
          count={draft.rules.length}
          dirty={rulesDirty}
        >
          <div className="sp-form">
            <div className="gate-section-toolbar">
              {availablePresets.length > 0 && (
                <div className="gate-inline-select-row">
                  <Select
                    ariaLabel={gt("gate.proxyTab.presetAria")}
                    options={availablePresets.map((p) => ({
                      value: p.categoryId,
                      label: gt("gate.proxyTab.presetOption", {
                        label: localizeEgressPresetLabel(p.categoryId, p.label),
                        count: p.domains.length,
                      }),
                    }))}
                    value={presetToAdd || availablePresets[0].categoryId}
                    disabled={mutationsLocked}
                    onChange={setPresetToAdd}
                  />
                  <Button size="small" disabled={mutationsLocked} onClick={handleAddPresetRule}>
                    {gt("gate.proxyTab.addPresetBtn")}
                  </Button>
                </div>
              )}
              <Button
                size="small"
                variant="quiet"
                disabled={mutationsLocked}
                onClick={() => {
                  if (customRuleOpen && !editingRuleId) {
                    setCustomRuleOpen(false);
                  } else {
                    openNewCustomRule();
                  }
                }}
              >
                {gt("gate.proxyTab.addCustomBtn")}
              </Button>
            </div>

            {customRuleOpen && (
              <div className="gate-node-editor-card">
                <div className="sp-form">
                  <div className="sp-form-row">
                    <Field label={gt("gate.proxyTab.ruleNameLabel")} htmlFor={`${idPrefix}-rule-label`}>
                      <input
                        id={`${idPrefix}-rule-label`}
                        className="sp-input"
                        value={customRuleLabel}
                        placeholder={gt("gate.proxyTab.ruleNamePh")}
                        onChange={(e) => setCustomRuleLabel(e.target.value)}
                      />
                    </Field>
                    <Field label={gt("gate.proxyTab.ruleNodeLabel")} htmlFor={`${idPrefix}-rule-node`}>
                      <Select
                        id={`${idPrefix}-rule-node`}
                        ariaLabel={gt("gate.proxyTab.ruleNodeLabel")}
                        options={buildEgressNodeSelectOptions(draft.nodes, customRuleNodeId)}
                        value={customRuleNodeId}
                        onChange={setCustomRuleNodeId}
                      />
                    </Field>
                  </div>
                  <Field
                    label={gt("gate.proxyTab.ruleDomainsLabel")}
                    htmlFor={`${idPrefix}-rule-domains`}
                    required
                    hint={gt("gate.proxyTab.ruleDomainsHint")}
                    error={customRuleDomainsError || undefined}
                    messageId={`${idPrefix}-rule-domains-msg`}
                    reserveMessageSlot
                  >
                    <textarea
                      id={`${idPrefix}-rule-domains`}
                      className="sp-input sp-input--mono"
                      rows={3}
                      value={customRuleDomains}
                      aria-invalid={customRuleDomainsError ? "true" : undefined}
                      aria-describedby={`${idPrefix}-rule-domains-msg`}
                      placeholder={gt("gate.proxyTab.ruleDomainsPh")}
                      onChange={(e) => {
                        setCustomRuleDomains(e.target.value);
                        if (customRuleDomainsError) setCustomRuleDomainsError(null);
                      }}
                    />
                  </Field>
                  <div className="sp-form-actions" style={{ justifyContent: "flex-start" }}>
                    <Button size="small" variant="primary" disabled={mutationsLocked} onClick={handleSaveCustomRule}>
                      {editingRuleId ? gt("gate.proxyTab.saveRuleBtn") : gt("gate.proxyTab.addRuleBtn")}
                    </Button>
                    <Button
                      size="small"
                      onClick={() => {
                        setEditingRuleId(null);
                        setCustomRuleDomainsError(null);
                        setCustomRuleOpen(false);
                      }}
                    >
                      {gt("gate.common.cancel")}
                    </Button>
                  </div>
                </div>
              </div>
            )}

            <div className="gate-rule-list">
              {draft.rules.length === 0 ? (
                <EmptyState inline text={gt("gate.proxyTab.noRulesEmpty")} />
              ) : (
                draft.rules.map((rule, idx) => {
                  const domainsOpen = Boolean(expandedRuleDomains[rule.id]);
                  const disabledTargetNode =
                    rule.enabled !== false && isProxyNodeDisabled(rule.nodeId, draft.nodes)
                      ? draft.nodes.find((n) => n.id === rule.nodeId)
                      : undefined;
                  return (
                    <div
                      className={`gate-rule-row${rule.enabled === false ? " is-disabled" : ""}`}
                      key={rule.id}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={() => {
                        if (!mutationsLocked && dragRuleIdx !== null) reorderRuleTo(dragRuleIdx, idx);
                        setDragRuleIdx(null);
                      }}
                    >
                      <div
                        className="gate-rule-head"
                        draggable={!mutationsLocked}
                        onDragStart={() => {
                          if (!mutationsLocked) setDragRuleIdx(idx);
                        }}
                        onDragEnd={() => setDragRuleIdx(null)}
                      >
                        <span className="gate-route-order" title={gt("gate.proxyTab.dragTip")}>{`#${idx + 1}`}</span>
                        <div className="gate-rule-info">
                          <strong>{rule.kind === "custom" ? rule.label : localizeEgressPresetLabel(rule.id, rule.label)}</strong>
                          <button
                            type="button"
                            className="gate-domains-toggle"
                            onClick={() => setExpandedRuleDomains((prev) => ({ ...prev, [rule.id]: !domainsOpen }))}
                          >
                            {`${gt("gate.proxyTab.domainCount", { count: rule.domains.length })} ${domainsOpen ? "▴" : "▾"}`}
                          </button>
                        </div>
                        <div className="gate-rule-node-select">
                          <Select
                            ariaLabel={gt("gate.proxyTab.ruleNodeAria", {
                              label: rule.kind === "custom" ? rule.label : localizeEgressPresetLabel(rule.id, rule.label),
                            })}
                            options={buildEgressNodeSelectOptions(draft.nodes, rule.nodeId)}
                            value={rule.nodeId}
                            disabled={mutationsLocked}
                            onChange={(nodeId) => {
                              updateDraftRouting((prev) => ({
                                ...prev,
                                rules: prev.rules.map((r) => (r.id === rule.id ? { ...r, nodeId } : r)),
                              }));
                              setCustomRuleNodeId((prevNodeId) =>
                                syncCustomRuleEditorNodeId({
                                  customRuleOpen,
                                  editingRuleId,
                                  currentEditorNodeId: prevNodeId,
                                  changedRuleId: rule.id,
                                  nextNodeId: nodeId,
                                }),
                              );
                            }}
                          />
                        </div>
                        <div className="gate-route-btns">
                          {rule.kind === "custom" && (
                            <Button
                              size="small"
                              variant="quiet"
                              disabled={mutationsLocked}
                              data-action="edit-custom-rule"
                              onClick={() => openEditCustomRule(rule)}
                            >
                              {gt("gate.proxyTab.editRuleBtn")}
                            </Button>
                          )}
                          <Button size="small" disabled={mutationsLocked || idx === 0} title={gt("gate.proxyTab.moveRuleUp")} onClick={() => moveRule(idx, -1)}>↑</Button>
                          <Button size="small" disabled={mutationsLocked || idx === draft.rules.length - 1} title={gt("gate.common.moveDown")} onClick={() => moveRule(idx, 1)}>↓</Button>
                          <Button
                            size="small"
                            disabled={mutationsLocked}
                            title={gt("gate.proxyTab.removeRule")}
                            aria-label={gt("gate.proxyTab.removeRule")}
                            onClick={() => {
                              updateDraftRouting((prev) => ({
                                ...prev,
                                rules: prev.rules.filter((r) => r.id !== rule.id),
                              }));
                              if (editingRuleId === rule.id) {
                                setEditingRuleId(null);
                                setCustomRuleDomainsError(null);
                                setCustomRuleOpen(false);
                              }
                            }}
                          >
                            <svg className="icon" aria-hidden="true"><use href="#i-trash" /></svg>
                          </Button>
                        </div>
                      </div>
                      {disabledTargetNode && (
                        <p className="gate-rule-disabled-node-hint" role="alert">
                          {gt("gate.proxyTab.ruleDisabledNodeHint", { name: disabledTargetNode.name })}
                        </p>
                      )}
                      {domainsOpen && (
                        <div className="gate-rule-domains sp-mono">
                          {rule.domains.join(" · ")}
                        </div>
                      )}
                    </div>
                  );
                })
              )}

              <div className="gate-rule-row gate-rule-row--fallback">
                <div className="gate-rule-head">
                  <span className="gate-route-order">{gt("gate.proxyTab.fallbackBadge")}</span>
                  <div className="gate-rule-info">
                    <strong>{gt("gate.proxyTab.kpi.fallback")}</strong>
                    <span className="sp-meta">{gt("gate.proxyTab.fallbackSub")}</span>
                  </div>
                  <div className="gate-rule-node-select">
                    <Select
                      ariaLabel={gt("gate.proxyTab.kpi.fallback")}
                      options={buildEgressNodeSelectOptions(draft.nodes, draft.defaultNodeId || PROXY_NODE_SYSTEM)}
                      value={draft.defaultNodeId || PROXY_NODE_SYSTEM}
                      disabled={mutationsLocked}
                      onChange={(defaultNodeId) => updateDraftRouting((prev) => ({ ...prev, defaultNodeId }))}
                    />
                  </div>
                </div>
                {(() => {
                  const disabledDefault = isProxyNodeDisabled(draft.defaultNodeId, draft.nodes)
                    ? draft.nodes.find((n) => n.id === draft.defaultNodeId)
                    : undefined;
                  return disabledDefault ? (
                    <p className="gate-rule-disabled-node-hint" role="alert">
                      {gt("gate.proxyTab.ruleDisabledNodeHint", { name: disabledDefault.name })}
                    </p>
                  ) : null;
                })()}
              </div>
            </div>

          </div>
        </ConfigSectionCard>

        <AdvancedSection
          id="gate-proxy-system-advanced"
          title={gt("gate.adv.proxySystem")}
          summaryItems={proxySystemSummary}
          dirty={portDirty || egressPolicyDirty}
          hasError={proxySystemHasAlert}
        >
          <div className="gate-port-card" id="gate-local-port-card">
            {proxyStatus.portFallback && (
              <p className="gate-port-conflict-inline" role="status" data-port-conflict="inline">
                {gt("gate.port.conflictInline", { configured: configuredPort, actual: actualPort })}
              </p>
            )}
            <div className="gate-port-row">
              <Field
                label={gt("gate.port.fieldLabel")}
                helpTip={<HelpTip fieldLabel={gt("gate.port.fieldLabel")} content={gt("gate.port.sub")} />}
                htmlFor="gate-listen-port"
                fieldId="gate-listen-port"
                error={portFieldError || portValidationError || undefined}
                reserveMessageSlot
              >
                <input
                  id="gate-listen-port"
                  type="number"
                  min={1024}
                  max={65535}
                  className="sp-input sp-mono gate-port-input"
                  value={portInput}
                  disabled={mutationsLocked}
                  aria-invalid={portFieldError || portValidationError ? "true" : undefined}
                  onChange={(e) => {
                    portInputRef.current = e.target.value;
                    patchProxyDraft({ portInput: e.target.value });
                    if (portFieldError) setPortFieldError(null);
                  }}
                />
              </Field>
            </div>
          </div>

          <div data-proxy-advanced="kernel">
            <ProxyKernelCard
              variant="bar"
              status={kernelStatus}
              hasEncryptedNodes={hasEncryptedNodes}
              promptInstall={kernelPrompted}
              busy={kernelBusy}
              onInstallDownload={handleKernelInstallDownload}
              onBindLocalPath={handleKernelBindLocal}
              onUninstall={handleKernelUninstall}
            />
          </div>

          <div className="gate-lockdown-box" data-proxy-advanced="egress-policy">
            <Field
              label={gt("gate.proxyTab.egressModeLabel")}
              htmlFor={`${idPrefix}-egress-mode`}
              helpTip={
                <HelpTip
                  fieldLabel={gt("gate.proxyTab.egressModeLabel")}
                  content={gt("gate.proxyTab.egressModeHint")}
                />
              }
            >
              <Select
                id={`${idPrefix}-egress-mode`}
                ariaLabel={gt("gate.proxyTab.egressModeLabel")}
                options={egressModeOptions}
                value={effectiveDefaultEgressMode}
                disabled={mutationsLocked}
                onChange={(nextVal) => {
                  const nextMode = nextVal as SandboxEgressMode;
                  updateDraftRouting((prev) => ({
                    ...prev,
                    defaultEgressMode: nextMode,
                    harnessLockdown: nextMode === "proxy-only",
                  }));
                }}
              />
            </Field>

            <div className="gate-egress-domains-grid">
              <Field
                label={gt("gate.proxyTab.allowedDomainsLabel")}
                htmlFor={`${idPrefix}-allowed-domains`}
                helpTip={
                  <HelpTip
                    fieldLabel={gt("gate.proxyTab.allowedDomainsLabel")}
                    content={gt("gate.proxyTab.allowedDomainsHint")}
                  />
                }
              >
                <textarea
                  id={`${idPrefix}-allowed-domains`}
                  className="sp-textarea sp-mono gate-egress-domains-input"
                  rows={2}
                  disabled={mutationsLocked}
                  value={allowedDomainsInput}
                  placeholder={gt("gate.proxyTab.allowedDomainsPh")}
                  onChange={(e) => {
                    const nextText = e.target.value;
                    const parsed = parseCustomRoutePatterns(nextText);
                    setProxyDraft((prev) => {
                      const nextRouting = {
                        ...prev.routing,
                        ...(parsed.length > 0 ? { allowedDomains: parsed } : { allowedDomains: undefined }),
                      };
                      draftRef.current = nextRouting;
                      return { ...prev, allowedDomainsInput: nextText, routing: nextRouting };
                    });
                  }}
                />
              </Field>

              <Field
                label={gt("gate.proxyTab.blockedDomainsLabel")}
                htmlFor={`${idPrefix}-blocked-domains`}
                helpTip={
                  <HelpTip
                    fieldLabel={gt("gate.proxyTab.blockedDomainsLabel")}
                    content={gt("gate.proxyTab.blockedDomainsHint")}
                  />
                }
              >
                <textarea
                  id={`${idPrefix}-blocked-domains`}
                  className="sp-textarea sp-mono gate-egress-domains-input"
                  rows={2}
                  disabled={mutationsLocked}
                  value={blockedDomainsInput}
                  placeholder={gt("gate.proxyTab.blockedDomainsPh")}
                  onChange={(e) => {
                    const nextText = e.target.value;
                    const parsed = parseCustomRoutePatterns(nextText);
                    setProxyDraft((prev) => {
                      const nextRouting = {
                        ...prev.routing,
                        ...(parsed.length > 0 ? { blockedDomains: parsed } : { blockedDomains: undefined }),
                      };
                      draftRef.current = nextRouting;
                      return { ...prev, blockedDomainsInput: nextText, routing: nextRouting };
                    });
                  }}
                />
              </Field>
            </div>
          </div>

          <div className="gate-proxy-embedded-section">
            <div className="gate-proxy-embedded-head">
              <strong>{gt("gate.proxyTab.card3.title")}</strong>
              <span className="sp-meta">({providers.length})</span>
            </div>
            {providers.length === 0 ? (
              gatewaysLoading ? (
                <EmptyState inline loading loadingText={gt("gate.proxyTab.loadingProviders")} />
              ) : (
                <EmptyState inline text={gt("gate.proxyTab.noProviders")} />
              )
            ) : (
              <div className="sp-list">
                {providers.map((gw) => {
                  const mode = gw.proxy?.mode ?? "default";
                  return (
                    <div className="gate-proxy-provider-row" key={gw.id}>
                      <div className="gate-proxy-provider-main">
                        <div className="gate-proxy-provider-title">
                          <strong>{gw.name}</strong>
                          <span className="sp-mono sp-meta sp-selectable">{gw.id}</span>
                        </div>
                        <span className="sp-meta sp-mono">
                          {mode === "node" && gw.proxy?.nodeId
                            ? gt("gate.proxyTab.pinnedPrefix", { node: proxyNodeLabel(gw.proxy.nodeId, draft.nodes) })
                            : mode === "direct"
                              ? gt("gate.net.direct")
                              : mode === "custom" && gw.proxy?.url
                                ? gt("gate.proxyTab.legacyPrefix", { url: gw.proxy.url })
                                : gt("gate.proxyTab.autoMatchRow")}
                        </span>
                      </div>
                      <Button size="small" variant="quiet" onClick={() => onJumpProvider(gw)}>
                        {gt("gate.proxyTab.goEdit")}
                      </Button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </AdvancedSection>
      </div>

      <PageSaveBar
        mode="edit"
        dirty={dirty}
        saving={saving}
        canSave={routingLoaded}
        dirtySections={dirtySections}
        validationIssues={validationIssues}
        statusText={saveBarStatusText}
        errorText={
          !routingLoaded && routingError != null
            ? errorText(routingError) || gt("gate.proxyTab.err.routingLoadFailed")
            : (portFieldError || saveError || undefined)
        }
        changeToken={changeToken}
        onSave={() => void handleSaveAll()}
        onReset={handleResetAll}
      />

      <LightDialog
        open={Boolean(nodeEditor)}
        onClose={requestCloseNodeEditor}
        size="md"
        busy={saving}
        closeOnBackdrop={!nodeEditorDirty}
        eyebrow={gt("gate.proxyTab.nodeDialog.eyebrow")}
        title={
          nodeEditor?.editingId
            ? gt("gate.proxyTab.nodeDialog.titleEdit")
            : gt("gate.proxyTab.nodeDialog.titleAdd")
        }
        footer={
          nodeEditor ? (
            <>
              <Button size="small" disabled={saving} onClick={requestCloseNodeEditor}>
                {gt("gate.common.cancel")}
              </Button>
              <Button
                size="small"
                variant="primary"
                data-action="save-proxy-node"
                busy={saving}
                disabled={mutationsLocked}
                onClick={() => void handleConfirmNodeEditor()}
              >
                {nodeEditor.editingId ? gt("gate.proxyTab.saveNodeEdit") : gt("gate.proxyTab.saveNodeAdd")}
              </Button>
            </>
          ) : undefined
        }
      >
        {nodeEditor && (
          <div className="sp-form">
            {nodeEditor.editingId && isEncryptedProxyProtocol(nodeEditor.protocol) ? (
              <>
                <Field label={gt("gate.proxyTab.nodeNameLabel")} htmlFor={`${idPrefix}-node-name`} required>
                  <input
                    id={`${idPrefix}-node-name`}
                    className="sp-input"
                    data-drawer-autofocus=""
                    value={nodeEditor.name}
                    placeholder={gt("gate.proxyTab.nodeNamePh")}
                    onChange={(e) => setNodeEditor((prev) => (prev ? { ...prev, name: e.target.value } : prev))}
                  />
                </Field>

                <div data-proxy-advanced="editor-xray">
                  <AdvancedSection
                    title={gt("gate.proxyTab.advancedParamsSummary")}
                    emptySummary={
                      formatProxyProtocolBadge({ protocol: nodeEditor.protocol, xray: nodeEditor.xray }) ||
                      nodeEditor.protocol.toUpperCase()
                    }
                    summaryItems={[]}
                  >
                    <div className="gate-encrypted-meta-box">
                      <div className="gate-encrypted-meta-head">
                        <span className="gate-encrypted-meta-title">{gt("gate.proxyTab.encryptedMetaTitle")}</span>
                        {formatProxyProtocolBadge({ protocol: nodeEditor.protocol, xray: nodeEditor.xray }) && (
                          <span className="gate-badge gate-badge--encrypted">
                            {formatProxyProtocolBadge({ protocol: nodeEditor.protocol, xray: nodeEditor.xray })}
                          </span>
                        )}
                      </div>
                      <code className="sp-mono gate-node-addr">
                        {formatProxyHostPort(nodeEditor.host, Number(nodeEditor.port) || 0)}
                      </code>
                      {formatProxyXraySummary({ protocol: nodeEditor.protocol, xray: nodeEditor.xray }) && (
                        <span className="sp-meta sp-mono gate-node-xray-meta">
                          {formatProxyXraySummary({ protocol: nodeEditor.protocol, xray: nodeEditor.xray })}
                        </span>
                      )}
                      <span className="sp-field-hint">{gt("gate.proxyTab.encryptedMetaHint")}</span>
                    </div>
                  </AdvancedSection>
                </div>

                <ProxyCredentialsFields
                  scope="node"
                  mode={nodeEditor.protocol === "vless" || nodeEditor.protocol === "vmess" ? "uuid" : "password"}
                  configured={nodeEditor.hasAuth}
                  active={revealActive && Boolean(nodeEditor)}
                  resetTick={secretResetTick}
                  revealKey={nodeEditor.editingId}
                  onReveal={() => revealNodeSecret(nodeEditor.editingId!)}
                  value={nodeEditor}
                  onChange={(changes) => setNodeEditor((prev) => (prev ? { ...prev, ...changes } : prev))}
                />
              </>
            ) : (
              <>
                <Field label={gt("gate.proxyTab.nodeNameLabel")} htmlFor={`${idPrefix}-node-name`} required>
                  <input
                    id={`${idPrefix}-node-name`}
                    className="sp-input"
                    data-drawer-autofocus=""
                    value={nodeEditor.name}
                    placeholder={gt("gate.proxyTab.nodeNamePh")}
                    onChange={(e) => setNodeEditor((prev) => (prev ? { ...prev, name: e.target.value } : prev))}
                  />
                </Field>
                <Field
                  label={gt("gate.proxyTab.nodeUrlLabel")}
                  htmlFor={`${idPrefix}-node-url`}
                  required
                  hint={gt("gate.proxyTab.nodeUrlHint")}
                  error={nodeUrlError || undefined}
                >
                  <input
                    id={`${idPrefix}-node-url`}
                    className="sp-input sp-input--mono"
                    value={nodeEditor.url}
                    aria-invalid={nodeUrlError ? "true" : undefined}
                    placeholder={gt("gate.proxyTab.nodeUrlPh")}
                    onChange={(e) => {
                      const raw = e.target.value;
                      if (nodeUrlError) setNodeUrlError(null);
                      setNodeEditor((prev) => (prev ? applyNodeUrlInputChange(prev, raw) : prev));
                    }}
                    onPaste={(e) => {
                      const pasted = e.clipboardData?.getData("text");
                      if (!pasted) return;
                      const nextRaw = resolvePastedInputValue(
                        nodeEditor.url,
                        pasted,
                        e.currentTarget.selectionStart,
                        e.currentTarget.selectionEnd,
                      );
                      const split = splitProxyUrlCredentials(nextRaw, nodeEditor.fourPartProtocol);
                      if (!split || !(split.username || split.password)) return;
                      e.preventDefault();
                      if (nodeUrlError) setNodeUrlError(null);
                      setNodeEditor((prev) => (prev ? commitNodeUrlCredentials(prev, nextRaw) : prev));
                    }}
                    onBlur={() => {
                      setNodeEditor((prev) => (prev ? commitNodeUrlCredentials(prev) : prev));
                    }}
                  />
                </Field>

                {nodeEditor.fourPartDetected && (
                  <div className="gate-import-fourpart-bar">
                    <span className="gate-import-fourpart-label">{gt("gate.proxyTab.fourPartProtoLabel")}</span>
                    <PaperSegmented
                      size="small"
                      overflow="wrap"
                      ariaLabel={gt("gate.proxyTab.fourPartProtoLabel")}
                      options={fourPartProtoOptions}
                      value={nodeEditor.fourPartProtocol}
                      onChange={(nextProto) => {
                        setNodeEditor((prev) => (prev ? applyFourPartProtocolChange(prev, nextProto) : prev));
                      }}
                    />
                  </div>
                )}

                <ProxyCredentialsFields
                  scope="node"
                  configured={nodeEditor.hasAuth}
                  active={revealActive && Boolean(nodeEditor)}
                  resetTick={secretResetTick}
                  revealKey={nodeEditor.editingId ?? "new-node"}
                  onReveal={
                    nodeEditor.editingId && savedNodeIds.has(nodeEditor.editingId)
                      ? () => revealNodeSecret(nodeEditor.editingId!)
                      : undefined
                  }
                  value={nodeEditor}
                  onChange={(changes) => setNodeEditor((prev) => (prev ? { ...prev, ...changes } : prev))}
                />
              </>
            )}

            <UserTagEditor
              itemKey={nodeEditor.editingId ? `proxy-node:${nodeEditor.editingId}` : "proxy-node:new"}
              userTags={nodeEditor.userTags}
              suggestions={allNodeTags}
              hint=""
              onChange={(userTags) => setNodeEditor((prev) => (prev ? { ...prev, userTags } : prev))}
            />
          </div>
        )}
      </LightDialog>

      <ConfirmDialog
        open={nodeDiscardOpen}
        title={gt("gate.proxyTab.nodeDialog.discardTitle")}
        text={gt("gate.proxyTab.nodeDialog.discardText")}
        confirmLabel={gt("gate.proxyTab.nodeDialog.discardConfirm")}
        cancelLabel={gt("gate.common.cancel")}
        danger
        onCancel={() => setNodeDiscardOpen(false)}
        onConfirm={() => closeNodeEditorNow(true)}
      />

      <ProxyImportDrawer
        open={importOpen}
        existingIds={existingNodeIds}
        kernelStatus={kernelStatus}
        kernelBusy={kernelBusy}
        onInstallDownload={handleKernelInstallDownload}
        onBindLocalPath={handleKernelBindLocal}
        onKernelRefresh={refreshKernelStatus}
        onClose={() => setImportOpen(false)}
        onImportCommitted={handleImportCommitted}
      />
    </div>
  );
}
