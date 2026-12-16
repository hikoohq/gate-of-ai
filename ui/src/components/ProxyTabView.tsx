import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Button,
  CardSaveBar,
  ConfigSectionCard,
  ConfirmDialog,
  EmptyState,
  Field,
  LightDialog,
  Notice,
  PaperSegmented,
  SaveBoundaryPill,
  Select,
  StatusBadge,
  UserTagEditor,
  focusFormField,
  usePaperToast,
  useUiBridge,
  useUiLocale,
  type SelectOptionItem,
} from "@hikoo-core/ai-weaver-ui/react";
import { errorText, type GatewayListItem } from "../gateway-draft.js";
import { gt } from "../i18n.js";
import {
  PROXY_NODE_DIRECT,
  PROXY_NODE_SYSTEM,
  formatProxyHostPort,
  formatProxyNodeAddress,
  formatProxyNodeSelectLabel,
  formatProxyProtocolBadge,
  formatProxyXraySummary,
  getErrorDetailCode,
  isEncryptedProxyProtocol,
  localizeEgressPresetLabel,
  proxyNodeLabel,
  splitProxyUrlCredentials,
  type EgressPreset,
  type NetworkRoutingConfig,
  type ProxyImportCommitResult,
  type ProxyKernelStatus,
  type ProxyNode,
  type ProxyNodeProbeResult,
  type ProxyNodeProtocol,
  type ProxyNodeXrayOptions,
  type RevealNodeSecretResult,
  type VendorRouteRule,
} from "../network-types.js";
import { ProxyCredentialsFields } from "./ProxyCredentialsFields.js";
import { ProxyImportDrawer } from "./ProxyImportDrawer.js";
import { ProxyKernelCard } from "./ProxyKernelCard.js";
import type { GatewayRuntimeStatus } from "../../../src/contract.js";

export interface ProxyTabViewProps {
  active: boolean;
  revealActive: boolean;
  secretResetTick: number;
  proxyStatus: GatewayRuntimeStatus;
  routing: NetworkRoutingConfig;
  egressPresets: readonly EgressPreset[];
  gateways: GatewayListItem[];
  nodeTags: Record<string, string[]>;
  onProxyStatusChange: (next: GatewayRuntimeStatus) => void;
  onRoutingSaved: (next: NetworkRoutingConfig) => void;
  onSaveNodeTags: (nodeId: string, tags: string[]) => Promise<void>;
  onJumpProvider: (gw: GatewayListItem) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

interface NodeEditorDraft {
  editingId: string | null;
  name: string;
  url: string;
  protocol: ProxyNodeProtocol;
  host: string;
  port: string;
  proxyUsername: string;
  proxyPassword: string;
  clearProxyAuth: boolean;
  hasAuth: boolean;
  fourPartDetected: boolean;
  fourPartProtocol: "http" | "socks5";
  xray?: ProxyNodeXrayOptions;
}

const EMPTY_NODE_DRAFT: NodeEditorDraft = {
  editingId: null,
  name: "",
  url: "",
  protocol: "http",
  host: "",
  port: "7890",
  proxyUsername: "",
  proxyPassword: "",
  clearProxyAuth: false,
  hasAuth: false,
  fourPartDetected: false,
  fourPartProtocol: "http",
};

const FOUR_PART_PROTO_OPTIONS = [
  { value: "http", label: "HTTP" },
  { value: "socks5", label: "SOCKS5" },
] as const;

function toIdSlug(raw: string): string {
  return raw
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function allocateUniqueNodeId(
  name: string,
  host: string,
  port: number,
  takenIds: ReadonlySet<string>,
  preferredId?: string,
): string {
  const prefSlug = preferredId ? toIdSlug(preferredId) : "";
  const nameSlug = toIdSlug(name);
  const hostSlug = toIdSlug(host) || "proxy";
  const rawPrefix = prefSlug
    ? prefSlug.slice(0, 44)
    : nameSlug
      ? `${nameSlug}-${hostSlug}-${port}`.slice(0, 48)
      : `${hostSlug}-${port}`.slice(0, 48);
  const prefix = rawPrefix.replace(/^-|-$/g, "") || `node-${port}`;
  let candidate = prefix === PROXY_NODE_DIRECT || prefix === PROXY_NODE_SYSTEM ? `node-${prefix}` : prefix;
  let seq = 2;
  while (takenIds.has(candidate)) {
    const suffix = `-${seq}`;
    candidate = `${prefix.slice(0, Math.max(1, 48 - suffix.length)).replace(/-$/g, "")}${suffix}`;
    seq += 1;
  }
  return candidate;
}

function sameRoutingEditable(a: NetworkRoutingConfig, b: NetworkRoutingConfig): boolean {
  return (
    a.defaultNodeId === b.defaultNodeId &&
    Boolean(a.harnessLockdown) === Boolean(b.harnessLockdown) &&
    JSON.stringify(a.rules) === JSON.stringify(b.rules)
  );
}

export function ProxyTabView({
  active,
  revealActive,
  secretResetTick,
  proxyStatus,
  routing,
  egressPresets,
  gateways,
  nodeTags,
  onProxyStatusChange,
  onRoutingSaved,
  onSaveNodeTags,
  onJumpProvider,
  onDirtyChange,
}: ProxyTabViewProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const idPrefix = useId();
  const [draft, setDraft] = useState<NetworkRoutingConfig>(routing);
  const draftRef = useRef<NetworkRoutingConfig>(draft);
  draftRef.current = draft;
  const baselineRef = useRef<NetworkRoutingConfig>(routing);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [probes, setProbes] = useState<
    Record<string, { busy: boolean; result?: ProxyNodeProbeResult; missingKernel?: boolean }>
  >({});
  const [kernelStatus, setKernelStatus] = useState<ProxyKernelStatus | null>(null);
  const [kernelBusy, setKernelBusy] = useState(false);
  const [kernelPrompted, setKernelPrompted] = useState(false);
  const [nodeEditor, setNodeEditor] = useState<NodeEditorDraft | null>(null);
  const nodeEditorBaselineRef = useRef<NodeEditorDraft | null>(null);
  const nodeEditorOpenerRef = useRef<HTMLElement | null>(null);
  const restoreOpenerFocusRef = useRef(false);
  const [nodeUrlError, setNodeUrlError] = useState<string | null>(null);
  const [nodeDiscardOpen, setNodeDiscardOpen] = useState(false);
  const [rulesChangeToken, setRulesChangeToken] = useState(0);
  const [nodeTagFilter, setNodeTagFilter] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [expandedRuleDomains, setExpandedRuleDomains] = useState<Record<string, boolean>>({});
  const [customRuleOpen, setCustomRuleOpen] = useState(false);
  const [customRuleLabel, setCustomRuleLabel] = useState("");
  const [customRuleDomains, setCustomRuleDomains] = useState("");
  const [customRuleDomainsError, setCustomRuleDomainsError] = useState<string | null>(null);
  const [customRuleNodeId, setCustomRuleNodeId] = useState<string>(PROXY_NODE_SYSTEM);
  const [presetToAdd, setPresetToAdd] = useState("");
  const [dragRuleIdx, setDragRuleIdx] = useState<number | null>(null);

  useEffect(() => {
    if (!dirty) {
      setDraft(routing);
      baselineRef.current = routing;
    } else {
      // Keep pool nodes in sync with external changes even while rules are dirty.
      setDraft((prev) => ({ ...prev, nodes: routing.nodes }));
    }
  }, [dirty, routing]);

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

  const nodeOptions = useMemo<SelectOptionItem[]>(() => [
    { value: PROXY_NODE_DIRECT, label: gt("gate.net.direct") },
    { value: PROXY_NODE_SYSTEM, label: gt("gate.net.system") },
    ...draft.nodes.map((n) => ({
      value: n.id,
      label: formatProxyNodeSelectLabel(n),
    })),
  ], [draft.nodes, locale]);

  const existingNodeIds = useMemo(() => new Set(draft.nodes.map((n) => n.id)), [draft.nodes]);

  const allNodeTags = useMemo(() => {
    const set = new Set<string>();
    for (const node of draft.nodes) {
      for (const t of nodeTags[node.id] ?? []) set.add(t);
    }
    return Array.from(set).sort();
  }, [draft.nodes, nodeTags]);

  const activeNodeTagFilter = nodeTagFilter && allNodeTags.includes(nodeTagFilter) ? nodeTagFilter : "";
  const visibleNodes = useMemo(
    () => (activeNodeTagFilter ? draft.nodes.filter((n) => (nodeTags[n.id] ?? []).includes(activeNodeTagFilter)) : draft.nodes),
    [activeNodeTagFilter, draft.nodes, nodeTags],
  );

  const fetchLatestRouting = useCallback(async (): Promise<NetworkRoutingConfig> => {
    if (!bridge) return routing;
    return bridge.invoke<NetworkRoutingConfig>("gateway.network.routing.get");
  }, [bridge, routing]);

  const syncAfterNodeSave = useCallback((saved: NetworkRoutingConfig) => {
    onRoutingSaved(saved);
    if (!dirty) {
      setDraft(saved);
      baselineRef.current = saved;
    } else {
      setDraft((prev) => ({ ...prev, nodes: saved.nodes }));
      baselineRef.current = { ...baselineRef.current, nodes: saved.nodes };
    }
  }, [dirty, onRoutingSaved]);

  const persistRouting = useCallback(async (next: NetworkRoutingConfig, successMsg?: string): Promise<NetworkRoutingConfig | null> => {
    const submitted = next;
    if (!bridge) {
      draftRef.current = next;
      setDraft(next);
      baselineRef.current = next;
      setDirty(false);
      onRoutingSaved(next);
      if (successMsg) toast.push({ tone: "ok", text: successMsg });
      return next;
    }
    setSaving(true);
    try {
      const saved = await bridge.invoke<NetworkRoutingConfig>("gateway.network.routing.save", { config: next });
      baselineRef.current = saved;
      if (sameRoutingEditable(draftRef.current, submitted)) {
        draftRef.current = saved;
        setDraft(saved);
        setDirty(false);
      } else {
        const keep = { ...draftRef.current, nodes: saved.nodes };
        draftRef.current = keep;
        setDraft(keep);
        setDirty(!sameRoutingEditable(keep, saved));
      }
      onRoutingSaved(saved);
      toast.push({ tone: "ok", text: successMsg ?? gt("gate.proxyTab.ok.savedAll") });
      return saved;
    } catch (err) {
      toast.push({ tone: "error", text: errorText(err) });
      return null;
    } finally {
      setSaving(false);
    }
  }, [bridge, onRoutingSaved, toast]);

  const handleSaveRoutingRules = useCallback(async () => {
    const submitted = draftRef.current;
    if (!bridge) {
      await persistRouting(submitted);
      return;
    }
    setSaving(true);
    try {
      const latest = await fetchLatestRouting();
      const base = baselineRef.current;
      const validNodeIds = new Set<string>([PROXY_NODE_DIRECT, PROXY_NODE_SYSTEM, ...latest.nodes.map((n) => n.id)]);
      const baseNodeIds = new Set(base.nodes.map((n) => n.id));
      const remoteAddedNodes = latest.nodes.some((n) => !baseNodeIds.has(n.id));

      const baseRuleIds = new Set(base.rules.map((r) => r.id));
      const draftRuleIds = new Set(submitted.rules.map((r) => r.id));
      const remoteAddedRules = latest.rules.filter((r) => !baseRuleIds.has(r.id) && !draftRuleIds.has(r.id));

      const mergedRules: VendorRouteRule[] = [
        ...submitted.rules.map((r) => (validNodeIds.has(r.nodeId) ? r : { ...r, nodeId: PROXY_NODE_SYSTEM })),
        ...remoteAddedRules,
      ];
      const defaultChanged = submitted.defaultNodeId !== base.defaultNodeId;
      const rawDefault = defaultChanged ? submitted.defaultNodeId : latest.defaultNodeId;
      const mergedDefault = validNodeIds.has(rawDefault) ? rawDefault : PROXY_NODE_SYSTEM;
      const lockdownChanged = Boolean(submitted.harnessLockdown) !== Boolean(base.harnessLockdown);
      const mergedLockdown = lockdownChanged ? Boolean(submitted.harnessLockdown) : Boolean(latest.harnessLockdown);

      const merged: NetworkRoutingConfig = {
        specVersion: "1",
        nodes: latest.nodes,
        rules: mergedRules,
        defaultNodeId: mergedDefault,
        harnessLockdown: mergedLockdown,
      };
      const saved = await bridge.invoke<NetworkRoutingConfig>("gateway.network.routing.save", { config: merged });
      baselineRef.current = saved;
      if (sameRoutingEditable(draftRef.current, submitted)) {
        draftRef.current = saved;
        setDraft(saved);
        setDirty(false);
      } else {
        const keep = { ...draftRef.current, nodes: saved.nodes };
        draftRef.current = keep;
        setDraft(keep);
        setDirty(!sameRoutingEditable(keep, saved));
      }
      onRoutingSaved(saved);
      const suffix = remoteAddedNodes || remoteAddedRules.length > 0 ? gt("gate.proxyTab.ok.mergedOther") : "";
      toast.push({ tone: "ok", text: gt("gate.proxyTab.ok.savedRules", { suffix }) });
    } catch (err) {
      toast.push({ tone: "error", text: errorText(err) });
    } finally {
      setSaving(false);
    }
  }, [bridge, fetchLatestRouting, onRoutingSaved, persistRouting, toast]);

  const probeOneNode = useCallback(async (
    nodeId: string,
    opts?: { silent?: boolean },
  ): Promise<"ok" | "error" | "missing-kernel" | "skipped"> => {
    if (!bridge) return "skipped";
    const targetNode = draftRef.current.nodes.find((n) => n.id === nodeId);
    const nodeName = targetNode?.name || nodeId;
    const isEncrypted = targetNode ? isEncryptedProxyProtocol(targetNode.protocol) : false;
    setProbes((prev) => ({ ...prev, [nodeId]: { busy: true, result: prev[nodeId]?.result } }));
    try {
      const result = await bridge.invoke<ProxyNodeProbeResult>("gateway.network.nodes.test", { nodeId });
      setProbes((prev) => ({ ...prev, [nodeId]: { busy: false, result } }));
      if (isEncrypted) void refreshKernelStatus();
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
        void refreshKernelStatus();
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
      if (isEncrypted) void refreshKernelStatus();
      if (!opts?.silent) {
        toast.push({
          tone: "error",
          text: gt("gate.proxyTab.toastProbeFail", { name: nodeName, err: msg }),
        });
      }
      return "error";
    }
  }, [bridge, refreshKernelStatus, toast]);

  const probeAllNodes = async () => {
    if (!bridge || draft.nodes.length === 0) return;
    const targets = [...draft.nodes];
    const outcomes = await Promise.all(targets.map((n) => probeOneNode(n.id, { silent: true })));
    const ok = outcomes.filter((o) => o === "ok").length;
    const missing = outcomes.filter((o) => o === "missing-kernel").length;
    const fail = outcomes.filter((o) => o === "error").length;
    const total = targets.length;
    if (missing > 0) {
      toast.push({
        tone: "warn",
        title: gt("gate.kernel.missingNoticeTitle"),
        text: gt("gate.proxyTab.toastProbeAllMissingKernel", { ok, total, missing }),
      });
    } else if (fail === 0) {
      toast.push({ tone: "ok", text: gt("gate.proxyTab.toastProbeAllOk", { total }) });
    } else {
      toast.push({
        tone: ok > 0 ? "warn" : "error",
        text: gt("gate.proxyTab.toastProbeAllPartial", { ok, total, fail }),
      });
    }
  };

  const revealNodeSecret = useCallback(async (nodeId: string): Promise<RevealNodeSecretResult> => {
    if (!bridge) return { configured: false, username: null, password: null, uuid: null };
    return bridge.invoke<RevealNodeSecretResult>("gateway.network.nodes.revealSecret", { nodeId });
  }, [bridge]);

  const openAddNode = (opener?: HTMLElement | null) => {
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
    nodeEditorOpenerRef.current =
      opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    restoreOpenerFocusRef.current = false;
    const initial: NodeEditorDraft = {
      editingId: node.id,
      name: node.name,
      url: formatProxyNodeAddress(node),
      protocol: node.protocol,
      host: node.host,
      port: String(node.port),
      proxyUsername: "",
      proxyPassword: "",
      clearProxyAuth: false,
      hasAuth: Boolean(node.hasAuth),
      fourPartDetected: false,
      fourPartProtocol: node.protocol === "socks5" ? "socks5" : "http",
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
        nodeEditor.clearProxyAuth !== nodeEditorBaselineRef.current.clearProxyAuth),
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

  const handleSaveNode = async () => {
    if (!nodeEditor || saving) return;

    if (nodeEditor.editingId && isEncryptedProxyProtocol(nodeEditor.protocol)) {
      const nodeId = nodeEditor.editingId;
      const name = nodeEditor.name.trim() || formatProxyHostPort(nodeEditor.host, Number(nodeEditor.port) || 443);
      const usesUuid = nodeEditor.protocol === "vless" || nodeEditor.protocol === "vmess";
      const newSecret = usesUuid ? nodeEditor.proxyPassword.trim() : nodeEditor.proxyPassword;
      setSaving(true);
      setNodeUrlError(null);
      let step1Done = false;
      try {
        const latest = await fetchLatestRouting();
        const existing = latest.nodes.find((n) => n.id === nodeId);
        if (!existing) throw new Error(gt("gate.proxyTab.err.invalidUrl"));
        // Preserve node.xray, protocol, host, and port intact when editing an encrypted node.
        const nextNode: ProxyNode = {
          ...existing,
          name,
          hasAuth: nodeEditor.clearProxyAuth ? false : Boolean(newSecret) || nodeEditor.hasAuth,
        };
        const nextConfig: NetworkRoutingConfig = {
          ...latest,
          nodes: latest.nodes.map((n) => (n.id === nodeId ? nextNode : n)),
        };

        if (!bridge) {
          syncAfterNodeSave(nextConfig);
          closeNodeEditorNow();
          toast.push({ tone: "ok", text: gt("gate.proxyTab.ok.savedNode", { name }) });
          return;
        }

        const saved = await bridge.invoke<NetworkRoutingConfig>("gateway.network.routing.save", { config: nextConfig });
        step1Done = true;
        syncAfterNodeSave(saved);

        if (nodeEditor.clearProxyAuth) {
          await bridge.invoke("gateway.network.nodes.clearAuth", { nodeId });
        } else if (newSecret) {
          await bridge.invoke(
            "gateway.network.nodes.setAuth",
            usesUuid ? { nodeId, uuid: newSecret } : { nodeId, password: newSecret },
          );
        }

        const refreshed = await fetchLatestRouting();
        syncAfterNodeSave(refreshed);
        closeNodeEditorNow();
        toast.push({ tone: "ok", text: gt("gate.proxyTab.ok.savedNode", { name }) });
      } catch (err) {
        toast.push({
          tone: "error",
          text: step1Done
            ? gt("gate.proxyTab.err.vaultPartial", { name, err: errorText(err) })
            : errorText(err),
        });
      } finally {
        setSaving(false);
      }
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
    const { protocol, host, port } = split;
    const name = nodeEditor.name.trim() || formatProxyHostPort(host, port);
    const pastedUser = split.username ?? "";
    const pastedPass = split.password ?? "";
    const inputUser = nodeEditor.proxyUsername || pastedUser;
    const inputPass = nodeEditor.proxyPassword || pastedPass;
    const hasNewAuth = Boolean(inputUser || inputPass);

    setSaving(true);
    setNodeUrlError(null);
    let nodeId = nodeEditor.editingId ?? "";
    let step1Done = false;
    try {
      const latest = await fetchLatestRouting();
      const takenIds = new Set(latest.nodes.map((n) => n.id));
      nodeId = nodeEditor.editingId ?? allocateUniqueNodeId(name, host, port, takenIds);

      let finalUsername = inputUser;
      let finalPassword = inputPass;
      if (
        bridge &&
        nodeEditor.editingId &&
        nodeEditor.hasAuth &&
        !nodeEditor.clearProxyAuth &&
        hasNewAuth &&
        !(pastedUser && pastedPass) &&
        (!inputUser || !inputPass)
      ) {
        const prev = await revealNodeSecret(nodeId);
        if (!prev.configured) {
          toast.push({ tone: "error", text: gt("gate.proxyTab.err.readPrevCred") });
          return;
        }
        if (!finalUsername) finalUsername = prev.username ?? "";
        if (!finalPassword) finalPassword = prev.password ?? "";
      }

      const nextNode: ProxyNode = {
        id: nodeId,
        name,
        protocol,
        host,
        port,
        hasAuth: nodeEditor.clearProxyAuth ? false : hasNewAuth || nodeEditor.hasAuth,
        enabled: true,
      };
      const isEditingExisting = Boolean(nodeEditor.editingId && latest.nodes.some((n) => n.id === nodeId));
      const nextNodes = isEditingExisting
        ? latest.nodes.map((n) => (n.id === nodeId ? nextNode : n))
        : [...latest.nodes, nextNode];
      const nextConfig: NetworkRoutingConfig = { ...latest, nodes: nextNodes };

      if (!bridge) {
        syncAfterNodeSave(nextConfig);
        closeNodeEditorNow();
        toast.push({ tone: "ok", text: gt("gate.proxyTab.ok.savedNode", { name }) });
        return;
      }

      const saved = await bridge.invoke<NetworkRoutingConfig>("gateway.network.routing.save", { config: nextConfig });
      step1Done = true;
      syncAfterNodeSave(saved);

      if (nodeEditor.clearProxyAuth) {
        await bridge.invoke("gateway.network.nodes.clearAuth", { nodeId });
      } else if (hasNewAuth) {
        await bridge.invoke("gateway.network.nodes.setAuth", {
          nodeId,
          username: finalUsername,
          password: finalPassword,
        });
      }

      const refreshed = await fetchLatestRouting();
      syncAfterNodeSave(refreshed);
      closeNodeEditorNow();
      toast.push({ tone: "ok", text: gt("gate.proxyTab.ok.savedNode", { name }) });
    } catch (err) {
      if (step1Done && nodeId) {
        setNodeEditor((prev) =>
          prev
            ? {
                ...prev,
                editingId: nodeId,
                url: formatProxyNodeAddress({ protocol, host, port }),
                protocol,
                host,
                port: String(port),
              }
            : prev,
        );
        toast.push({ tone: "error", text: gt("gate.proxyTab.err.vaultPartial", { name, err: errorText(err) }) });
      } else {
        toast.push({ tone: "error", text: errorText(err) });
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteNode = async (node: ProxyNode) => {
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

    setSaving(true);
    try {
      const latest = await fetchLatestRouting();
      const nextNodes = latest.nodes.filter((n) => n.id !== node.id);
      const nextRules = latest.rules.map((r) => (r.nodeId === node.id ? { ...r, nodeId: PROXY_NODE_SYSTEM } : r));
      const nextDefault = latest.defaultNodeId === node.id ? PROXY_NODE_SYSTEM : latest.defaultNodeId;
      const nextConfig: NetworkRoutingConfig = {
        ...latest,
        nodes: nextNodes,
        rules: nextRules,
        defaultNodeId: nextDefault,
      };
      if (bridge) {
        const saved = await bridge.invoke<NetworkRoutingConfig>("gateway.network.routing.save", { config: nextConfig });
        syncAfterNodeSave(saved);
        if ((nodeTags[node.id] ?? []).length > 0) {
          await onSaveNodeTags(node.id, []).catch(() => undefined);
        }
      } else {
        syncAfterNodeSave(nextConfig);
      }
      if (nodeEditor?.editingId === node.id) closeNodeEditorNow();
      toast.push({ tone: "ok", text: gt("gate.proxyTab.ok.deletedNode", { name: node.name }) });
    } catch (err) {
      toast.push({ tone: "error", text: errorText(err) });
    } finally {
      setSaving(false);
    }
  };

  const handleImportCommitted = useCallback((result: ProxyImportCommitResult) => {
    syncAfterNodeSave(result.config);
    if (result.config.nodes.some((n) => isEncryptedProxyProtocol(n.protocol))) {
      void refreshKernelStatus();
    }
    toast.push({ tone: "ok", text: gt("gate.proxyTab.ok.imported", { count: result.importedIds.length }) });
  }, [refreshKernelStatus, syncAfterNodeSave, toast]);

  const updateDraftRouting = (updater: (prev: NetworkRoutingConfig) => NetworkRoutingConfig) => {
    const next = updater(draftRef.current);
    draftRef.current = next;
    setDraft(next);
    setDirty(true);
    setRulesChangeToken((n) => n + 1);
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
    const rule: VendorRouteRule = {
      id: preset.categoryId,
      kind,
      label: localizeEgressPresetLabel(preset.categoryId, preset.label),
      domains: [...preset.domains],
      nodeId: preset.defaultRoute ?? draft.defaultNodeId ?? PROXY_NODE_SYSTEM,
      enabled: true,
    };
    updateDraftRouting((prev) => ({ ...prev, rules: [...prev.rules, rule] }));
    setPresetToAdd("");
  };

  const handleAddCustomRule = () => {
    const domains = customRuleDomains
      .split(/[\s,，\r\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (domains.length === 0) {
      const msg = gt("gate.proxyTab.err.needDomain");
      setCustomRuleDomainsError(msg);
      toast.push({ tone: "error", text: msg });
      focusFormField(`${idPrefix}-rule-domains`);
      return;
    }
    const label = customRuleLabel.trim() || domains[0];
    const id = `custom-${Date.now().toString(36)}`;
    updateDraftRouting((prev) => ({
      ...prev,
      rules: [...prev.rules, { id, kind: "custom", label, domains, nodeId: customRuleNodeId, enabled: true }],
    }));
    setCustomRuleLabel("");
    setCustomRuleDomains("");
    setCustomRuleDomainsError(null);
    setCustomRuleOpen(false);
  };

  const renderProbeBadge = (nodeId: string) => {
    const state = probes[nodeId];
    if (!state) return null;
    if (state.busy) return <StatusBadge tone="working">{gt("gate.proxyTab.probing")}</StatusBadge>;
    if (state.missingKernel) {
      return (
        <span title={state.result?.error}>
          <StatusBadge tone="waiting">{gt("gate.proxyTab.probeMissingKernel")}</StatusBadge>
        </span>
      );
    }
    if (state.result?.ok) {
      return <StatusBadge tone="ok">{`${state.result.latencyMs ?? 0} ms`}</StatusBadge>;
    }
    return (
      <span title={state.result?.error}>
        <StatusBadge tone="error">
          {state.result?.error ? gt("gate.proxyTab.probeFail") : gt("gate.proxyTab.probeUnreachable")}
        </StatusBadge>
      </span>
    );
  };

  const providers = useMemo(() => gateways.filter((g) => g.entryKind !== "group" && g.entryKind !== "external"), [gateways]);
  const actualPort = proxyStatus.actualPort ?? proxyStatus.port;
  const configuredPort = proxyStatus.configuredPort ?? (actualPort || 18321);
  const [portInput, setPortInput] = useState(String(configuredPort));
  const [portSaving, setPortSaving] = useState(false);
  const [portFieldError, setPortFieldError] = useState<string | null>(null);
  useEffect(() => { setPortInput(String(configuredPort)); setPortFieldError(null); }, [configuredPort]);

  const handleApplyPort = async () => {
    if (!bridge || portSaving) return;
    const raw = portInput.trim(), parsed = Number.parseInt(raw, 10);
    if (!/^\d+$/.test(raw) || parsed < 1024 || parsed > 65535) {
      const msg = gt("gate.port.invalidErr");
      setPortFieldError(msg);
      toast.push({ tone: "error", text: msg });
      focusFormField("gate-listen-port");
      return;
    }
    setPortSaving(true); setPortFieldError(null);
    try {
      const next = await bridge.invoke<GatewayRuntimeStatus>("gateway.port.set", { port: parsed });
      onProxyStatusChange(next);
      toast.push({ tone: "ok", text: gt("gate.port.switchedOk", { port: next.actualPort ?? next.port }) });
    } catch (err) { toast.push({ tone: "error", text: errorText(err) }); }
    finally { setPortSaving(false); }
  };

  return (
    <div className="paper-scroll-body gate-page-scroll">
      <div className="gate-page-inner">
        <ConfigSectionCard
          title={gt("gate.port.title")}
          subtitle={gt("gate.port.sub")}
          badge={
            <StatusBadge tone={proxyStatus.portFallback ? "waiting" : proxyStatus.running ? "ok" : "idle"}>
              {proxyStatus.portFallback
                ? gt("gate.port.fallbackBadge", { port: actualPort })
                : `127.0.0.1:${actualPort || configuredPort}`}
            </StatusBadge>
          }
        >
          <div className="gate-port-card" id="gate-local-port-card">
            {proxyStatus.portFallback && (
              <Notice
                tone="warn"
                title={gt("gate.port.busyTitle")}
                text={
                  proxyStatus.portWarning?.message && locale.toLowerCase().startsWith("zh")
                    ? proxyStatus.portWarning.message
                    : gt("gate.port.busyText", { configured: configuredPort, actual: actualPort })
                }
              />
            )}
            <div className="gate-port-row">
              <Field label={gt("gate.port.fieldLabel")} htmlFor="gate-listen-port" error={portFieldError || undefined} reserveMessageSlot>
                <input
                  id="gate-listen-port"
                  type="number"
                  min={1024}
                  max={65535}
                  className="sp-input sp-mono gate-port-input"
                  value={portInput}
                  disabled={portSaving}
                  aria-invalid={portFieldError ? "true" : undefined}
                  onChange={(e) => {
                    setPortInput(e.target.value);
                    if (portFieldError) setPortFieldError(null);
                  }}
                />
              </Field>
              <Button size="small" variant="primary" busy={portSaving} onClick={() => void handleApplyPort()}>
                {gt("gate.port.applyBtn")}
              </Button>
            </div>
          </div>
        </ConfigSectionCard>
        <div className="gate-page-kpis">
          <div className="gate-page-kpi">
            <span className="gate-page-kpi-label">{gt("gate.proxyTab.kpi.pool")}</span>
            <strong className="gate-page-kpi-val">
              {gt("gate.proxyTab.kpi.poolVal", { count: draft.nodes.length })}
            </strong>
          </div>
          <div className="gate-page-kpi">
            <span className="gate-page-kpi-label">{gt("gate.proxyTab.kpi.rules")}</span>
            <strong className="gate-page-kpi-val">
              {gt("gate.proxyTab.kpi.rulesVal", {
                count: draft.rules.filter((r) => r.enabled !== false).length,
              })}
            </strong>
          </div>
          <div className="gate-page-kpi">
            <span className="gate-page-kpi-label">{gt("gate.proxyTab.kpi.fallback")}</span>
            <strong className="gate-page-kpi-val">
              {proxyNodeLabel(draft.defaultNodeId || PROXY_NODE_SYSTEM, draft.nodes)}
            </strong>
          </div>
        </div>

        <ConfigSectionCard
          title={gt("gate.proxyTab.card1.title")}
          subtitle={gt("gate.proxyTab.card1.sub")}
          count={draft.nodes.length + 2}
          badge={<SaveBoundaryPill state="instant" label={gt("gate.proxyTab.card1.pill")} />}
        >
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

          <div className="gate-section-toolbar">
            <Button size="small" variant="primary" data-action="add-proxy-node" onClick={(e) => openAddNode(e.currentTarget)}>
              <svg className="icon" aria-hidden="true"><use href="#i-plus" /></svg>
              <span>{gt("gate.proxyTab.addNode")}</span>
            </Button>
            <Button size="small" data-action="import-proxy-nodes" onClick={() => setImportOpen(true)}>
              {gt("gate.proxyTab.importBtn")}
            </Button>
            <Button
              size="small"
              variant="quiet"
              data-action="probe-all-nodes"
              disabled={draft.nodes.length === 0}
              onClick={() => void probeAllNodes()}
            >
              {gt("gate.proxyTab.probeAll")}
            </Button>
          </div>

          <div className="gate-node-list">
            <div className="gate-node-row gate-node-row--builtin">
              <div className="gate-node-main">
                <div className="gate-node-title">
                  <strong>{gt("gate.net.direct")}</strong>
                  <StatusBadge tone="idle">{gt("gate.proxyTab.builtinBadge")}</StatusBadge>
                </div>
                <span className="sp-meta">{gt("gate.proxyTab.directDesc")}</span>
              </div>
            </div>

            <div className="gate-node-row gate-node-row--builtin">
              <div className="gate-node-main">
                <div className="gate-node-title">
                  <strong>{gt("gate.net.system")}</strong>
                  <StatusBadge tone="idle">{gt("gate.proxyTab.builtinBadge")}</StatusBadge>
                </div>
                <span className="sp-meta">{gt("gate.proxyTab.systemDesc")}</span>
              </div>
            </div>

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
              const tags = nodeTags[node.id] ?? [];
              const protoBadge = formatProxyProtocolBadge(node);
              const xraySummary = formatProxyXraySummary(node);
              return (
                <div className="gate-node-row" key={node.id}>
                  <div className="gate-node-main">
                    <div className="gate-node-title">
                      <strong className="gate-node-name">{node.name}</strong>
                      {protoBadge && (
                        <span className="gate-badge gate-badge--encrypted">{protoBadge}</span>
                      )}
                      <code className="sp-mono gate-node-addr">{formatProxyNodeAddress(node)}</code>
                      {node.hasAuth && <StatusBadge tone="ok">{gt("gate.proxyTab.vaultAuthBadge")}</StatusBadge>}
                      {renderProbeBadge(node.id)}
                    </div>
                    {xraySummary && (
                      <span className="sp-meta sp-mono gate-node-xray-meta">{xraySummary}</span>
                    )}
                    {tags.length > 0 && (
                      <div className="sp-tags" aria-label={gt("gate.proxyTab.nodeTagsAria")}>
                        {tags.map((t) => (
                          <span className="sp-tag sp-tag--user" key={t}>{t}</span>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="gate-node-actions">
                    <Button size="small" variant="quiet" onClick={() => void probeOneNode(node.id)}>
                      {gt("gate.proxyTab.probeBtn")}
                    </Button>
                    <Button size="small" variant="quiet" onClick={(e) => openEditNode(node, e.currentTarget)}>
                      {gt("gate.common.edit")}
                    </Button>
                    <Button size="small" variant="danger" onClick={() => void handleDeleteNode(node)}>
                      {gt("gate.common.delete")}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </ConfigSectionCard>

        <ConfigSectionCard
          title={gt("gate.proxyTab.card2.title")}
          subtitle={gt("gate.proxyTab.card2.sub")}
          count={draft.rules.length}
          badge={<SaveBoundaryPill state={dirty ? "dirty" : "active"} />}
          dirty={dirty}
          footHint={dirty ? gt("gate.proxyTab.rulesFootDirty") : gt("gate.proxyTab.rulesFootClean")}
          footActions={
            <CardSaveBar
              dirty={dirty}
              saving={saving}
              onSave={handleSaveRoutingRules}
              onReset={() => {
                draftRef.current = routing;
                setDraft(routing);
                baselineRef.current = routing;
                setDirty(false);
                setRulesChangeToken((n) => n + 1);
              }}
              changeToken={rulesChangeToken}
            />
          }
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
                    onChange={setPresetToAdd}
                  />
                  <Button size="small" onClick={handleAddPresetRule}>
                    {gt("gate.proxyTab.addPresetBtn")}
                  </Button>
                </div>
              )}
              <Button size="small" variant="quiet" onClick={() => setCustomRuleOpen((v) => !v)}>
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
                        options={nodeOptions}
                        value={customRuleNodeId}
                        onChange={setCustomRuleNodeId}
                      />
                    </Field>
                  </div>
                  <Field
                    label={gt("gate.proxyTab.ruleDomainsLabel")}
                    htmlFor={`${idPrefix}-rule-domains`}
                    required
                    error={customRuleDomainsError || undefined}
                    messageId={`${idPrefix}-rule-domains-msg`}
                    reserveMessageSlot
                  >
                    <input
                      id={`${idPrefix}-rule-domains`}
                      className="sp-input sp-input--mono"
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
                    <Button size="small" variant="primary" onClick={handleAddCustomRule}>
                      {gt("gate.proxyTab.addRuleBtn")}
                    </Button>
                    <Button
                      size="small"
                      onClick={() => {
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
                  return (
                    <div
                      className={`gate-rule-row${rule.enabled === false ? " is-disabled" : ""}`}
                      key={rule.id}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={() => {
                        if (dragRuleIdx !== null) reorderRuleTo(dragRuleIdx, idx);
                        setDragRuleIdx(null);
                      }}
                    >
                      <div
                        className="gate-rule-head"
                        draggable
                        onDragStart={() => setDragRuleIdx(idx)}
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
                            options={nodeOptions}
                            value={rule.nodeId}
                            onChange={(nodeId) =>
                              updateDraftRouting((prev) => ({
                                ...prev,
                                rules: prev.rules.map((r, i) => (i === idx ? { ...r, nodeId } : r)),
                              }))
                            }
                          />
                        </div>
                        <div className="gate-route-btns">
                          <Button size="small" disabled={idx === 0} title={gt("gate.proxyTab.moveRuleUp")} onClick={() => moveRule(idx, -1)}>↑</Button>
                          <Button size="small" disabled={idx === draft.rules.length - 1} title={gt("gate.common.moveDown")} onClick={() => moveRule(idx, 1)}>↓</Button>
                          <Button
                            size="small"
                            title={gt("gate.proxyTab.removeRule")}
                            aria-label={gt("gate.proxyTab.removeRule")}
                            onClick={() =>
                              updateDraftRouting((prev) => ({
                                ...prev,
                                rules: prev.rules.filter((_, i) => i !== idx),
                              }))
                            }
                          >
                            <svg className="icon" aria-hidden="true"><use href="#i-trash" /></svg>
                          </Button>
                        </div>
                      </div>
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
                      options={nodeOptions}
                      value={draft.defaultNodeId || PROXY_NODE_SYSTEM}
                      onChange={(defaultNodeId) => updateDraftRouting((prev) => ({ ...prev, defaultNodeId }))}
                    />
                  </div>
                </div>
              </div>
            </div>

            <div className="gate-lockdown-box">
              <label className="sp-check">
                <input
                  type="checkbox"
                  checked={Boolean(draft.harnessLockdown)}
                  onChange={(e) => updateDraftRouting((prev) => ({ ...prev, harnessLockdown: e.target.checked }))}
                />
                <span>
                  <strong>{gt("gate.proxyTab.lockdownTitle")}</strong>
                </span>
              </label>
              <span className="sp-field-hint">{gt("gate.proxyTab.lockdownHint")}</span>
            </div>
          </div>
        </ConfigSectionCard>

        <ConfigSectionCard
          title={gt("gate.proxyTab.card3.title")}
          subtitle={gt("gate.proxyTab.card3.sub")}
          count={providers.length}
          badge={<SaveBoundaryPill state="locked" label={gt("gate.detail.pill.readonly")} />}
        >
          {providers.length === 0 ? (
            <EmptyState inline text={gt("gate.proxyTab.noProviders")} />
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
        </ConfigSectionCard>
      </div>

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
                onClick={() => void handleSaveNode()}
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
                <div className="sp-form-row">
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
                    error={nodeUrlError || undefined}
                    reserveMessageSlot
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
                        setNodeEditor((prev) => {
                          if (!prev) return prev;
                          const split = splitProxyUrlCredentials(raw, prev.fourPartProtocol);
                          if (split && (split.username || split.password)) {
                            return {
                              ...prev,
                              url: split.cleanUrl,
                              protocol: split.protocol ?? prev.protocol,
                              host: split.host ?? prev.host,
                              port: split.port ? String(split.port) : prev.port,
                              proxyUsername: split.username ?? prev.proxyUsername,
                              proxyPassword: split.password ?? prev.proxyPassword,
                              clearProxyAuth: false,
                              fourPartDetected: Boolean(split.fourPart),
                            };
                          }
                          return {
                            ...prev,
                            url: raw,
                            fourPartDetected: false,
                            ...(split?.protocol ? { protocol: split.protocol } : {}),
                            ...(split?.host ? { host: split.host } : {}),
                            ...(split?.port ? { port: String(split.port) } : {}),
                          };
                        });
                      }}
                    />
                  </Field>
                </div>

                {nodeEditor.fourPartDetected && (
                  <div className="gate-import-fourpart-bar">
                    <span className="gate-import-fourpart-label">{gt("gate.proxyTab.fourPartProtoLabel")}</span>
                    <PaperSegmented
                      size="small"
                      overflow="wrap"
                      ariaLabel={gt("gate.proxyTab.fourPartProtoLabel")}
                      options={FOUR_PART_PROTO_OPTIONS}
                      value={nodeEditor.fourPartProtocol}
                      onChange={(nextProto) =>
                        setNodeEditor((prev) => {
                          if (!prev) return prev;
                          const nextUrl =
                            prev.host && prev.port
                              ? `${nextProto}://${formatProxyHostPort(prev.host, Number(prev.port))}`
                              : prev.url.replace(/^(?:http|socks5):\/\//i, `${nextProto}://`);
                          return {
                            ...prev,
                            fourPartProtocol: nextProto,
                            protocol: nextProto,
                            url: nextUrl,
                          };
                        })
                      }
                    />
                  </div>
                )}

                <ProxyCredentialsFields
                  scope="node"
                  configured={nodeEditor.hasAuth}
                  active={revealActive && Boolean(nodeEditor)}
                  resetTick={secretResetTick}
                  revealKey={nodeEditor.editingId ?? "new-node"}
                  onReveal={nodeEditor.editingId ? () => revealNodeSecret(nodeEditor.editingId!) : undefined}
                  value={nodeEditor}
                  onChange={(changes) => setNodeEditor((prev) => (prev ? { ...prev, ...changes } : prev))}
                />
              </>
            )}

            {nodeEditor.editingId && (
              <UserTagEditor
                itemKey={`proxy-node:${nodeEditor.editingId}`}
                userTags={nodeTags[nodeEditor.editingId] ?? []}
                suggestions={allNodeTags}
                onSave={(tags) => onSaveNodeTags(nodeEditor.editingId!, tags)}
              />
            )}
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
