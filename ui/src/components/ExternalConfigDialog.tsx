import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { GatewayProtocol } from "@hikoo-core/ai-law-contracts";
import {
  ActionableErrorNotice,
  Button,
  ConfirmDialog,
  Field,
  LightDialog,
  Notice,
  PaperSegmented,
  Select,
  StatusBadge,
  usePaperToast,
  useUiBridge,
  useUiEvent,
  useUiLocale,
  type SelectOptionItem,
} from "@hikoo-core/ai-weaver-ui/react";
import type { GatewayExportKey } from "../../../src/contract.js";
import { resolveExternalConfigKeySlotState, type ExportKeysViewMode } from "../export-keys-state.js";
import { errorText, gateErrorOverrides } from "../gateway-draft.js";
import { gt } from "../i18n.js";
import {
  EXPORT_KEY_PROBE_FINISHED_EVENT,
  EXTERNAL_CONFIG_CLIENTS,
  EXTERNAL_CONFIG_L3_SPECS,
  INITIAL_EXPORT_PROBE_STATE,
  applyExportProbeFinishedEvent,
  applyExportProbeRpcError,
  applyExportProbeRpcResult,
  beginExportProbeState,
  buildExternalConfigL3ScopeKey,
  createExportProbeId,
  defaultProtocolForClientAndGroup,
  formatExternalConfigPreviewJson,
  formatLoopbackEndpointForProtocol,
  formatPortConflictNotice,
  formatProbeResultPresentation,
  getExternalConfigClientHint,
  getExternalConfigClientMeta,
  getExternalConfigL1Engines,
  getExternalConfigL3Specs,
  getExternalConfigL4Boundaries,
  isExternalConfigTargetSaved,
  resolveExportDefaultModel,
  resolveExternalConfigGuard,
  type ExportKeyProbeResult,
  type ExportProbeUiState,
  type ExternalConfigClient,
  type ExternalConfigL3AdapterTargetId,
  type ExternalConfigL3Target,
  type ExternalConfigListResult,
  type ExternalConfigManagedEntry,
  type ExternalConfigPortConflict,
  type ExternalConfigPreviewResult,
  type ExternalConfigProtocol,
  type ExternalConfigRemoveResult,
  type ExternalConfigTier,
  type ExternalConfigWizardResult,
  type ExternalConfigWriteResult,
  type SensitiveClipboardResult,
} from "../external-config-model.js";

export interface ExternalConfigDialogProps {
  open: boolean;
  groupId: string;
  groupName?: string;
  groupProtocol?: GatewayProtocol;
  routeNativeProtocols?: readonly GatewayProtocol[];
  baseUrl?: string;
  keys: readonly GatewayExportKey[];
  keysViewMode?: ExportKeysViewMode;
  keysLoading?: boolean;
  keysLoadError?: unknown;
  onReloadKeys?: () => void | Promise<void>;
  defaultModel?: string;
  availableModels: readonly string[];
  onClose: () => void;
  onCreateDefaultKey: () => Promise<GatewayExportKey | null>;
  onJumpPortConfig: () => void;
  onStatus: (text: string, isError?: boolean) => void;
}

const PROBE_TIMEOUT_MS = 15_000;

const CLIENT_OPTIONS = EXTERNAL_CONFIG_CLIENTS.map((item) => ({
  value: item.id,
  label: item.label,
}));

const L3_PROTOCOL_OPTIONS: ReadonlyArray<{ value: GatewayProtocol; label: string }> = [
  { value: "openai-chat", label: "OpenAI Chat" },
  { value: "openai-responses", label: "OpenAI Responses" },
  { value: "anthropic-messages", label: "Anthropic" },
];

function stageStatusTone(status: ExternalConfigWizardResult["stages"][number]["status"]): "ok" | "waiting" | "error" | "idle" {
  if (status === "done") return "ok";
  if (status === "waiting-login") return "waiting";
  if (status === "aborted" || status === "failed") return "error";
  return "idle";
}

function stageStatusLabel(status: ExternalConfigWizardResult["stages"][number]["status"]): string {
  if (status === "done") return gt("gate.extcfg.stageDone");
  if (status === "waiting-login") return gt("gate.extcfg.stageWaitingLogin");
  if (status === "aborted") return gt("gate.extcfg.stageAborted");
  if (status === "failed") return gt("gate.extcfg.stageFailed");
  return gt("gate.extcfg.stageSkipped");
}

export function ExternalConfigDialog({
  open,
  groupId,
  groupName,
  groupProtocol,
  routeNativeProtocols,
  baseUrl = "http://127.0.0.1:18321",
  keys,
  keysViewMode,
  keysLoading = false,
  keysLoadError = null,
  onReloadKeys,
  defaultModel,
  availableModels,
  onClose,
  onCreateDefaultKey,
  onJumpPortConfig,
  onStatus,
}: ExternalConfigDialogProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const idPrefix = useId();
  const preferredIngressProtocol: GatewayProtocol =
    routeNativeProtocols?.[0] ?? groupProtocol ?? "openai-chat";

  const enabledKeys = useMemo(() => keys.filter((k) => k.enabled), [keys]);
  const effectiveKeysViewMode: ExportKeysViewMode =
    keysViewMode ?? (keys.length > 0 ? "ready" : "empty");
  const keySlotState = resolveExternalConfigKeySlotState({
    keysViewMode: effectiveKeysViewMode,
    enabledKeyCount: enabledKeys.length,
  });
  const [tier, setTier] = useState<ExternalConfigTier>("L2");
  const [l3Target, setL3Target] = useState<ExternalConfigL3Target>("qoder");
  const [l3AdapterTarget, setL3AdapterTarget] = useState<ExternalConfigL3AdapterTargetId>("qoder-cn-cli");
  const [l3Protocol, setL3Protocol] = useState<GatewayProtocol>("openai-chat");
  const [client, setClient] = useState<ExternalConfigClient>("workbuddy");
  const [protocol, setProtocol] = useState<ExternalConfigProtocol>(() =>
    defaultProtocolForClientAndGroup("workbuddy", preferredIngressProtocol),
  );
  const [keyId, setKeyId] = useState<string>("");
  const [modelId, setModelId] = useState<string>("");
  const [displayName, setDisplayName] = useState<string>("");

  const [preview, setPreview] = useState<ExternalConfigPreviewResult | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");

  const [managedPath, setManagedPath] = useState("");
  const [managedEntries, setManagedEntries] = useState<ExternalConfigManagedEntry[]>([]);
  const [listRestartRequired, setListRestartRequired] = useState(false);
  const [listPortConflict, setListPortConflict] = useState<ExternalConfigPortConflict | undefined>();
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<unknown>(null);

  const [creatingKey, setCreatingKey] = useState(false);
  const [writing, setWriting] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [lastWriteRestartRequired, setLastWriteRestartRequired] = useState<boolean | undefined>(undefined);

  // Controlled L3 experimental wizard execution state (scoped to exact target + key + model)
  const [runningWizard, setRunningWizard] = useState(false);
  const [l3WizardResult, setL3WizardResult] = useState<ExternalConfigWizardResult | null>(null);
  const [l3WizardResultKey, setL3WizardResultKey] = useState<string>("");

  // Independent 15s connectivity probe state (scoped strictly to selected target + key + model + protocol)
  const [probeState, setProbeState] = useState<ExportProbeUiState>(INITIAL_EXPORT_PROBE_STATE);
  const probeStateRef = useRef<ExportProbeUiState>(INITIAL_EXPORT_PROBE_STATE);
  const [probeSecondsLeft, setProbeSecondsLeft] = useState(0);
  const configSavedRef = useRef(false);

  // Copy feedback for non-sensitive URL/model + sensitive concealed clipboard state for L3 fallback key
  const [copiedTag, setCopiedTag] = useState<string | null>(null);
  const [copyingSensitiveKey, setCopyingSensitiveKey] = useState(false);
  const [l3SensitiveCopiedInfo, setL3SensitiveCopiedInfo] = useState<{
    scopeKey: string;
    clearAfterSec: number;
    concealed: boolean;
  } | null>(null);

  const clientScopeRef = useRef(0);
  const previewSeqRef = useRef(0);
  const listSeqRef = useRef(0);
  const probeSeqRef = useRef(0);
  const wizardSeqRef = useRef(0);
  const probeTimerRef = useRef<number | null>(null);
  const wasOpenRef = useRef(false);

  const clientMeta = useMemo(() => getExternalConfigClientMeta(client), [client]);
  const clientHint = useMemo(() => {
    void locale;
    return getExternalConfigClientHint(client);
  }, [client, locale]);
  const tierOptions = useMemo<ReadonlyArray<{ value: ExternalConfigTier; label: string }>>(() => {
    void locale;
    return [
      { value: "L2", label: gt("gate.extcfg.tierL2") },
      { value: "L3", label: gt("gate.extcfg.tierL3") },
      { value: "L1L4", label: gt("gate.extcfg.tierL1L4") },
    ];
  }, [locale]);
  const preferredModel = useMemo(
    () => resolveExportDefaultModel(defaultModel, availableModels) ?? "",
    [availableModels, defaultModel],
  );
  const effectiveModelId = modelId.trim() || preferredModel;
  const loopbackEndpoint = useMemo(
    () => formatLoopbackEndpointForProtocol(baseUrl, l3Protocol),
    [baseUrl, l3Protocol],
  );
  const localizedL3Specs = useMemo(() => {
    void locale;
    return getExternalConfigL3Specs(loopbackEndpoint);
  }, [locale, loopbackEndpoint]);
  const l3Options = useMemo<ReadonlyArray<{ value: ExternalConfigL3Target; label: string }>>(
    () => localizedL3Specs.map((spec) => ({ value: spec.id, label: spec.label })),
    [localizedL3Specs],
  );
  const l3Spec = useMemo(
    () => localizedL3Specs.find((s) => s.id === l3Target) ?? localizedL3Specs[0],
    [l3Target, localizedL3Specs],
  );
  const l1Engines = useMemo(() => {
    void locale;
    return getExternalConfigL1Engines();
  }, [locale]);
  const l4Boundaries = useMemo(() => {
    void locale;
    return getExternalConfigL4Boundaries();
  }, [locale]);
  const busy = writing || creatingKey || runningWizard || Boolean(removingId);
  const selectedKey = useMemo(
    () => enabledKeys.find((k) => k.keyId === keyId) ?? null,
    [enabledKeys, keyId],
  );
  const currentL3ScopeKey = useMemo(
    () =>
      buildExternalConfigL3ScopeKey({
        targetId: l3AdapterTarget,
        keyId,
        keySuffix: selectedKey?.suffix,
        modelId: effectiveModelId,
        protocol: l3Protocol,
        loopbackEndpoint,
      }),
    [effectiveModelId, keyId, l3AdapterTarget, l3Protocol, loopbackEndpoint, selectedKey?.suffix],
  );

  const stopProbeCountdown = useCallback(() => {
    if (probeTimerRef.current !== null) {
      window.clearInterval(probeTimerRef.current);
      probeTimerRef.current = null;
    }
  }, []);

  const resetProbeState = useCallback(() => {
    probeSeqRef.current += 1;
    stopProbeCountdown();
    probeStateRef.current = INITIAL_EXPORT_PROBE_STATE;
    setProbeState(INITIAL_EXPORT_PROBE_STATE);
    setProbeSecondsLeft(0);
  }, [stopProbeCountdown]);

  const resetL3State = useCallback(() => {
    wizardSeqRef.current += 1;
    setRunningWizard(false);
    setL3WizardResult(null);
    setL3WizardResultKey("");
    setL3SensitiveCopiedInfo(null);
  }, []);

  useEffect(() => () => {
    probeSeqRef.current += 1;
    wizardSeqRef.current += 1;
    stopProbeCountdown();
  }, [stopProbeCountdown]);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      clientScopeRef.current += 1;
      previewSeqRef.current += 1;
      listSeqRef.current += 1;
      resetProbeState();
      resetL3State();
      setTier("L2");
      setL3Target("qoder");
      setL3AdapterTarget("qoder-cn-cli");
      setL3Protocol("openai-chat");
      setClient("workbuddy");
      setProtocol(defaultProtocolForClientAndGroup("workbuddy", preferredIngressProtocol));
      setKeyId(enabledKeys[0]?.keyId ?? "");
      setModelId(preferredModel);
      setDisplayName("");
      setPreview(null);
      setPreviewError("");
      setPreviewLoading(false);
      setManagedPath("");
      setManagedEntries([]);
      setListRestartRequired(false);
      setListPortConflict(undefined);
      setListError(null);
      setLastWriteRestartRequired(undefined);
      setCopiedTag(null);
    } else if (!open && wasOpenRef.current) {
      resetProbeState();
      resetL3State();
    }
    wasOpenRef.current = open;
  }, [enabledKeys, open, preferredIngressProtocol, preferredModel, resetL3State, resetProbeState]);

  useEffect(() => {
    if (!open) return;
    if (keyId && enabledKeys.some((k) => k.keyId === keyId)) return;
    resetProbeState();
    setKeyId(enabledKeys[0]?.keyId ?? "");
  }, [enabledKeys, keyId, open, resetProbeState]);

  const handleTierChange = (next: ExternalConfigTier) => {
    if (busy || next === tier) return;
    resetProbeState();
    setTier(next);
  };

  const handleL3TargetChange = (next: ExternalConfigL3Target) => {
    if (busy || next === l3Target) return;
    resetProbeState();
    resetL3State();
    setL3Target(next);
    const nextSpec = EXTERNAL_CONFIG_L3_SPECS.find((s) => s.id === next) ?? EXTERNAL_CONFIG_L3_SPECS[0];
    setL3AdapterTarget(nextSpec.targetOptions[0].value);
    setL3Protocol("openai-chat");
  };

  const handleClientChange = (next: ExternalConfigClient) => {
    if (busy || next === client) return;
    clientScopeRef.current += 1;
    previewSeqRef.current += 1;
    listSeqRef.current += 1;
    resetProbeState();
    setClient(next);
    setProtocol(defaultProtocolForClientAndGroup(next, preferredIngressProtocol));
    setPreview(null);
    setPreviewError("");
    setPreviewLoading(false);
    setManagedPath("");
    setManagedEntries([]);
    setListRestartRequired(false);
    setListPortConflict(undefined);
    setListError(null);
    setLastWriteRestartRequired(undefined);
  };

  // Independently fetch managed entries per client so removal stays available even when writing is blocked.
  const loadManagedList = useCallback(
    async (targetClient: ExternalConfigClient, scope: number) => {
      if (!open || !bridge) return;
      const seq = ++listSeqRef.current;
      setListLoading(true);
      setListError(null);
      try {
        const res = await bridge.invoke<ExternalConfigListResult>("gateways.externalConfig.list", {
          client: targetClient,
        });
        if (seq !== listSeqRef.current || scope !== clientScopeRef.current) return;
        setManagedPath(res.path);
        setManagedEntries(res.managedEntries ?? []);
        setListRestartRequired(Boolean(res.restartRequired));
        setListPortConflict(res.portConflict);
      } catch (err) {
        if (seq !== listSeqRef.current || scope !== clientScopeRef.current) return;
        setManagedPath("");
        setManagedEntries([]);
        setListRestartRequired(false);
        setListPortConflict(undefined);
        setListError(err);
      } finally {
        if (seq === listSeqRef.current && scope === clientScopeRef.current) {
          setListLoading(false);
        }
      }
    },
    [bridge, open],
  );

  useEffect(() => {
    if (!open || !bridge || tier !== "L2") return;
    const scope = clientScopeRef.current;
    void loadManagedList(client, scope);
  }, [bridge, client, loadManagedList, open, tier]);

  const canRequestPreview =
    open &&
    tier === "L2" &&
    Boolean(bridge) &&
    Boolean(groupId) &&
    clientMeta.protocols.includes(protocol) &&
    Boolean(modelId.trim());

  const runPreview = useCallback(
    async (seq: number, scope: number) => {
      if (!bridge) return;
      try {
        const res = await bridge.invoke<ExternalConfigPreviewResult>("gateways.externalConfig.preview", {
          client,
          groupId,
          ...(keyId ? { keyId } : {}),
          modelId: modelId.trim(),
          protocol,
          ...(displayName.trim() ? { name: displayName.trim() } : {}),
        });
        if (seq !== previewSeqRef.current || scope !== clientScopeRef.current) return;
        setPreview(res);
        setManagedPath(res.path);
        setManagedEntries(res.managedEntries ?? []);
        setListRestartRequired(Boolean(res.restartRequired));
        setListPortConflict(res.portConflict);
        setListError(null);
      } catch (err) {
        if (seq !== previewSeqRef.current || scope !== clientScopeRef.current) return;
        setPreview(null);
        setPreviewError(errorText(err));
      } finally {
        if (seq === previewSeqRef.current && scope === clientScopeRef.current) {
          setPreviewLoading(false);
        }
      }
    },
    [bridge, client, displayName, groupId, keyId, modelId, protocol],
  );

  // Immediately invalidate any in-flight preview sequence on input change (before the debounce fires).
  useEffect(() => {
    if (!open) return;
    const seq = ++previewSeqRef.current;
    const scope = clientScopeRef.current;
    if (!canRequestPreview) {
      setPreview(null);
      setPreviewError("");
      setPreviewLoading(false);
      return;
    }
    setPreview(null);
    setPreviewError("");
    setPreviewLoading(true);
    const timer = window.setTimeout(() => {
      void runPreview(seq, scope);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [canRequestPreview, open, runPreview]);

  const keyOptions = useMemo<readonly SelectOptionItem[]>(
    () =>
      enabledKeys.map((k) => ({
        value: k.keyId,
        label: k.name,
        description: `${k.prefix}…${k.suffix}`,
      })),
    [enabledKeys],
  );

  const protocolOptions = useMemo(
    () => [
      {
        value: "openai-chat" as const,
        label: "OpenAI Chat",
        disabled: busy || !clientMeta.protocols.includes("openai-chat"),
      },
      {
        value: "openai-responses" as const,
        label: "OpenAI Responses",
        disabled: busy || !clientMeta.protocols.includes("openai-responses"),
      },
    ],
    [busy, clientMeta.protocols],
  );

  const guard = useMemo(
    () => {
      void locale;
      return resolveExternalConfigGuard({
        client,
        groupProtocol,
        protocol,
        modelId,
        keyId,
        keysViewMode: effectiveKeysViewMode,
        preview,
        previewLoading,
        previewError,
      });
    },
    [client, effectiveKeysViewMode, groupProtocol, keyId, locale, modelId, preview, previewError, previewLoading, protocol],
  );

  const previewJson = useMemo(
    () => {
      void locale;
      return preview?.entry
        ? formatExternalConfigPreviewJson(
            preview.entry,
            selectedKey ? `${selectedKey.prefix}…${selectedKey.suffix}` : undefined,
          )
        : "";
    },
    [locale, preview, selectedKey],
  );

  // Strict per-target read-back saved status bound to model, protocol, url, keyId, keySuffix, and maxInputTokens
  // (never falsely turns green when switching/rotating keys, selecting another model, or updating context window).
  const currentL2Saved = useMemo(
    () =>
      selectedKey && preview
        ? isExternalConfigTargetSaved(managedEntries, {
            modelId: modelId.trim(),
            protocol,
            url: preview.url,
            keyId: selectedKey.keyId,
            keySuffix: selectedKey.suffix,
            maxInputTokens: preview.entry.maxInputTokens,
          })
        : false,
    [managedEntries, modelId, preview, protocol, selectedKey],
  );

  const currentL3WizardMatches = Boolean(l3WizardResult && l3WizardResultKey === currentL3ScopeKey);
  const currentL3Saved = Boolean(currentL3WizardMatches && l3WizardResult?.saved);
  const currentL3Copied = Boolean(l3SensitiveCopiedInfo && l3SensitiveCopiedInfo.scopeKey === currentL3ScopeKey);
  configSavedRef.current = tier === "L2" ? currentL2Saved : currentL3Saved;

  const notifyProbeFinalized = useCallback(
    (result: ExportKeyProbeResult) => {
      const presented = formatProbeResultPresentation(result, {
        configSaved: configSavedRef.current,
      });
      onStatus(presented.badgeText, !result.connected && !result.timedOut);
      toast.push({
        tone: presented.tone === "ok" ? "ok" : presented.tone === "error" ? "error" : "warn",
        title: presented.badgeText,
        text: presented.detailText,
      });
    },
    [onStatus, toast],
  );

  useUiEvent<ExportKeyProbeResult>(EXPORT_KEY_PROBE_FINISHED_EVENT, (payload) => {
    if (!open) return;
    const { next, finalized } = applyExportProbeFinishedEvent(probeStateRef.current, payload);
    if (!finalized || !next.result) return;
    stopProbeCountdown();
    setProbeSecondsLeft(0);
    probeStateRef.current = next;
    setProbeState(next);
    notifyProbeFinalized(next.result);
  });

  const effectivePortConflict = preview?.portConflict ?? listPortConflict;
  const effectiveRestartRequired =
    lastWriteRestartRequired ?? preview?.restartRequired ?? listRestartRequired;
  const portConflictNotice = useMemo(
    () => {
      void locale;
      return effectivePortConflict ? formatPortConflictNotice(effectivePortConflict) : null;
    },
    [effectivePortConflict, locale],
  );

  const handleQuickCreateKey = async () => {
    if (busy || keySlotState !== "empty") return;
    setCreatingKey(true);
    try {
      const created = await onCreateDefaultKey();
      if (created) {
        setKeyId(created.keyId);
        resetProbeState();
      }
    } catch (err) {
      toast.push({ tone: "error", text: errorText(err) });
    } finally {
      setCreatingKey(false);
    }
  };

  const handleWrite = async () => {
    if (!bridge || !guard.canWrite || busy) return;
    const scope = clientScopeRef.current;
    const targetClient = client;
    const targetMeta = clientMeta;
    setWriting(true);
    resetProbeState();
    try {
      const res = await bridge.invoke<ExternalConfigWriteResult>("gateways.externalConfig.write", {
        client: targetClient,
        groupId,
        keyId,
        modelId: modelId.trim(),
        protocol,
        ...(displayName.trim() ? { name: displayName.trim() } : {}),
      });
      onStatus(
        res.action === "updated"
          ? gt("gate.extcfg.updatedStatus", { label: targetMeta.label, model: res.modelId, path: res.path })
          : gt("gate.extcfg.writtenStatus", { label: targetMeta.label, model: res.modelId, path: res.path }),
      );
      if (scope !== clientScopeRef.current) return;
      setManagedPath(res.path);
      setManagedEntries(res.managedEntries ?? []);
      setListRestartRequired(Boolean(res.restartRequired));
      setListPortConflict(res.portConflict);
      setLastWriteRestartRequired(res.restartRequired);
      toast.push({
        tone: "ok",
        title: res.action === "updated" ? gt("gate.extcfg.updatedNoticeTitle") : gt("gate.extcfg.writtenNoticeTitle"),
        text: targetMeta.formatWrittenNote(res.path, res.restartRequired),
      });
      const nextSeq = ++previewSeqRef.current;
      setPreviewLoading(true);
      void runPreview(nextSeq, scope);
    } catch (err) {
      const msg = errorText(err);
      toast.push({ tone: "error", text: msg });
      onStatus(msg, true);
    } finally {
      setWriting(false);
    }
  };

  const [pendingRemove, setPendingRemove] = useState<{
    client: ExternalConfigClient;
    clientLabel: string;
    entry: ExternalConfigManagedEntry;
  } | null>(null);

  useEffect(() => {
    if (!open) setPendingRemove(null);
  }, [open]);

  const handleRemoveEntry = async (
    entryId: string,
    targetClient: ExternalConfigClient,
    targetLabel: string,
  ) => {
    if (!bridge || busy || listLoading) return;
    const scope = clientScopeRef.current;
    setRemovingId(entryId);
    if (entryId === modelId.trim()) resetProbeState();
    try {
      const res = await bridge.invoke<ExternalConfigRemoveResult>("gateways.externalConfig.remove", {
        client: targetClient,
        modelId: entryId,
      });
      if (res.removed) {
        const msg = gt("gate.extcfg.removedStatus", { label: targetLabel, path: res.path, id: entryId });
        onStatus(msg);
        if (scope === clientScopeRef.current) {
          toast.push({ tone: "ok", title: gt("gate.extcfg.removedNoticeTitle"), text: msg });
        }
      }
      if (scope !== clientScopeRef.current) return;
      setManagedPath(res.path);
      setManagedEntries(res.managedEntries ?? []);
      if (canRequestPreview) {
        const nextSeq = ++previewSeqRef.current;
        setPreviewLoading(true);
        void runPreview(nextSeq, scope);
      }
    } catch (err) {
      const msg = errorText(err);
      toast.push({ tone: "error", text: msg });
      onStatus(msg, true);
    } finally {
      setRemovingId(null);
    }
  };

  const handleRunL3Wizard = async () => {
    if (!bridge || !groupId || !keyId || !effectiveModelId || runningWizard) return;
    const seq = ++wizardSeqRef.current;
    const scopeKey = currentL3ScopeKey;
    resetProbeState();
    setRunningWizard(true);
    try {
      const res = await bridge.invoke<ExternalConfigWizardResult>("gateways.externalConfig.runWizard", {
        targetId: l3AdapterTarget,
        groupId,
        keyId,
        modelId: effectiveModelId,
        protocol: l3Protocol,
        ...(displayName.trim() ? { name: displayName.trim() } : {}),
      });
      if (seq !== wizardSeqRef.current) return;
      setL3WizardResult(res);
      setL3WizardResultKey(scopeKey);
      if (res.saved) {
        const msg = gt("gate.extcfg.l3StatusSaved", { target: l3AdapterTarget, model: effectiveModelId });
        onStatus(msg);
        toast.push({ tone: "ok", title: gt("gate.extcfg.l3ResSavedTitle"), text: msg });
      } else if (res.requiresLogin) {
        const msg = gt("gate.extcfg.l3StatusLogin", { target: l3AdapterTarget });
        onStatus(msg, true);
        toast.push({ tone: "warn", title: gt("gate.extcfg.l3ResLoginTitle"), text: res.message || msg });
      } else {
        const msg = res.message || gt("gate.extcfg.l3StatusAborted");
        onStatus(msg, true);
        toast.push({
          tone: "error",
          title: res.errorCode === "LOOPBACK_ABORT" ? gt("gate.extcfg.l3ResLoopbackTitle") : gt("gate.extcfg.l3ResFailedTitle"),
          text: msg,
        });
      }
    } catch (err) {
      if (seq !== wizardSeqRef.current) return;
      const msg = errorText(err);
      toast.push({ tone: "error", text: msg });
      onStatus(msg, true);
    } finally {
      if (seq === wizardSeqRef.current) setRunningWizard(false);
    }
  };

  const handleStartProbe = async (targetProtocol: GatewayProtocol, targetModel: string) => {
    if (!bridge || !groupId || !keyId || probeStateRef.current.status === "listening") return;
    const seq = ++probeSeqRef.current;
    const probeId = createExportProbeId();
    stopProbeCountdown();
    const listeningState = beginExportProbeState(probeId);
    probeStateRef.current = listeningState;
    setProbeState(listeningState);
    setProbeSecondsLeft(Math.ceil(PROBE_TIMEOUT_MS / 1000));
    const deadline = Date.now() + PROBE_TIMEOUT_MS;
    probeTimerRef.current = window.setInterval(() => {
      if (seq !== probeSeqRef.current || probeStateRef.current.status !== "listening") return;
      const remain = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setProbeSecondsLeft(remain);
    }, 1000);
    try {
      const result = await bridge.invoke<ExportKeyProbeResult>("gateways.exportKeys.probe", {
        groupId,
        keyId,
        probeId,
        timeoutMs: PROBE_TIMEOUT_MS,
        ...(targetModel.trim() ? { modelId: targetModel.trim() } : {}),
        protocol: targetProtocol,
      });
      if (seq !== probeSeqRef.current) return;
      const { next, finalized, responding } = applyExportProbeRpcResult(probeStateRef.current, probeId, result);
      if (next === probeStateRef.current) return;
      stopProbeCountdown();
      setProbeSecondsLeft(0);
      probeStateRef.current = next;
      setProbeState(next);
      if (responding && next.result) {
        const presented = formatProbeResultPresentation(next.result, {
          configSaved: configSavedRef.current,
        });
        onStatus(presented.badgeText, false);
      } else if (finalized && next.result) {
        notifyProbeFinalized(next.result);
      }
    } catch (err) {
      if (seq !== probeSeqRef.current) return;
      const { next, errored } = applyExportProbeRpcError(probeStateRef.current, probeId);
      if (!errored) return;
      stopProbeCountdown();
      setProbeSecondsLeft(0);
      probeStateRef.current = next;
      setProbeState(next);
      const msg = errorText(err);
      toast.push({ tone: "error", text: msg });
      onStatus(msg, true);
    } finally {
      if (seq === probeSeqRef.current && probeStateRef.current.status === "listening") {
        stopProbeCountdown();
        setProbeSecondsLeft(0);
      }
    }
  };

  const copyNonSecretText = async (tag: string, value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedTag(tag);
      onStatus(gt("gate.export.copiedStatus", { label }));
      window.setTimeout(() => setCopiedTag((cur) => (cur === tag ? null : cur)), 1800);
    } catch {
      const msg = gt("gate.export.copyFailStatus", { label });
      onStatus(msg, true);
      toast.push({ tone: "error", text: msg });
    }
  };

  const handleCopySensitiveExportKey = async () => {
    if (!bridge || !selectedKey || copyingSensitiveKey) return;
    const scopeKey = currentL3ScopeKey;
    setCopyingSensitiveKey(true);
    try {
      const res = await bridge.invoke<SensitiveClipboardResult>("gateways.exportKeys.copySensitive", {
        groupId,
        keyId: selectedKey.keyId,
      });
      const clearAfterSec = Math.max(1, Math.round((res.clearAfterMs || 45_000) / 1000));
      setL3SensitiveCopiedInfo({ scopeKey, clearAfterSec, concealed: Boolean(res.concealed) });
      onStatus(
        res.concealed
          ? gt("gate.extcfg.clipConcealedStatus", { sec: clearAfterSec })
          : gt("gate.extcfg.clipTempStatus", { sec: clearAfterSec }),
      );
    } catch (err) {
      toast.push({ tone: "error", text: errorText(err) });
    } finally {
      setCopyingSensitiveKey(false);
    }
  };

  const renderProbeCard = (
    savedReady: boolean,
    savedLabel: string,
    unsavedLabel: string,
    targetProtocol: GatewayProtocol,
    targetModel: string,
  ) => {
    const isListening = probeState.status === "listening";
    const isResponding = probeState.status === "responding";
    const presentation = probeState.result
      ? formatProbeResultPresentation(probeState.result, { configSaved: savedReady })
      : null;
    return (
      <div className="gate-extcfg-probe-card" data-external-config-probe="" data-probe-status={probeState.status}>
        <div className="gate-extcfg-preview-head">
          <span className="gate-extcfg-section-label">{gt("gate.extcfg.probeTitle")}</span>
          <div className="gate-extcfg-probe-badges">
            <StatusBadge tone={savedReady ? "ok" : "idle"} plain>
              {savedReady ? savedLabel : unsavedLabel}
            </StatusBadge>
            {isListening ? (
              <StatusBadge tone="working" plain>
                {gt("gate.extcfg.probeListening", { sec: probeSecondsLeft })}
              </StatusBadge>
            ) : presentation ? (
              <StatusBadge tone={presentation.tone} plain>
                {presentation.badgeText}
              </StatusBadge>
            ) : probeState.status === "error" ? (
              <StatusBadge tone="error" plain>
                {gt("gate.extcfg.probeErrorBadge")}
              </StatusBadge>
            ) : (
              <StatusBadge tone="idle" plain>
                {gt("gate.extcfg.probeIdleBadge")}
              </StatusBadge>
            )}
          </div>
        </div>

        <p className="gate-extcfg-muted">
          {gt("gate.extcfg.probeDesc", { model: targetModel || gt("gate.extcfg.probeFallbackModel") })}
        </p>

        {presentation && (
          <p className="gate-extcfg-muted" data-external-config-probe-detail="" role="status">
            {presentation.detailText}
          </p>
        )}

        <div className="gate-extcfg-probe-actions">
          <Button
            size="small"
            variant={savedReady ? "primary" : "default"}
            busy={isListening}
            disabled={!keyId || !targetModel.trim() || busy || isListening}
            data-action="start-export-key-probe"
            onClick={() => void handleStartProbe(targetProtocol, targetModel)}
          >
            {isListening
              ? gt("gate.extcfg.probeBtnWaiting", { sec: probeSecondsLeft })
              : isResponding || probeState.result
                ? gt("gate.extcfg.probeBtnRetry")
                : gt("gate.extcfg.probeBtnStart")}
          </Button>
        </div>
      </div>
    );
  };

  const renderKeySlotControl = (selectId: string, emptyText: string, onAfterChange?: () => void) => {
    if (keySlotState === "ready") {
      return (
        <Select
          id={selectId}
          ariaLabel={gt("gate.extcfg.keyLabel")}
          size="small"
          disabled={busy}
          options={keyOptions}
          value={keyId}
          onChange={(val) => {
            setKeyId(val);
            resetProbeState();
            onAfterChange?.();
          }}
        />
      );
    }
    if (keySlotState === "loading") {
      return (
        <div className="gate-extcfg-nokey-row">
          <span className="gate-extcfg-muted" role="status">{gt("gate.export.loadingKeys")}</span>
        </div>
      );
    }
    if (keySlotState === "load-error") {
      return (
        <div className="gate-extcfg-nokey-row">
          <span className="gate-extcfg-muted" role="alert">
            {keysLoadError ? `${gt("gate.export.loadErrorTitle")} — ${errorText(keysLoadError)}` : gt("gate.export.loadErrorTitle")}
          </span>
          {onReloadKeys && (
            <Button
              size="small"
              data-action="retry-export-keys"
              busy={keysLoading}
              disabled={busy || keysLoading}
              onClick={() => void onReloadKeys()}
            >
              {gt("gate.export.refreshListBtn")}
            </Button>
          )}
        </div>
      );
    }
    return (
      <div className="gate-extcfg-nokey-row">
        <span className="gate-extcfg-muted">{emptyText}</span>
        <Button size="small" variant="primary" busy={creatingKey} disabled={busy} onClick={() => void handleQuickCreateKey()}>
          {gt("gate.extcfg.quickCreateKey")}
        </Button>
      </div>
    );
  };

  return (
    <LightDialog
      open={open}
      onClose={onClose}
      size="md"
      busy={busy}
      eyebrow={gt("gate.extcfg.eyebrow")}
      title={gt("gate.extcfg.title", { name: groupName || groupId })}
      footer={
        <>
          <Button size="small" disabled={busy} onClick={onClose}>
            {gt("gate.common.close")}
          </Button>
          {tier === "L2" && (
            <Button
              size="small"
              variant="primary"
              busy={writing}
              disabled={!guard.canWrite || busy}
              data-action="confirm-external-config-write"
              onClick={() => void handleWrite()}
            >
              {preview?.action === "update"
                ? gt("gate.extcfg.updateBtn", { label: clientMeta.label })
                : gt("gate.extcfg.writeBtn", { label: clientMeta.label })}
            </Button>
          )}
        </>
      }
    >
      <div className="gate-extcfg-body" data-external-config-dialog="">
        <div className="gate-extcfg-tier-bar">
          <PaperSegmented
            size="small"
            fullWidth
            overflow="wrap"
            disabled={busy}
            ariaLabel={gt("gate.extcfg.tierAria")}
            options={tierOptions}
            value={tier}
            onChange={handleTierChange}
          />
        </div>

        {tier === "L2" && (
          <>
            <div className="gate-extcfg-client-block">
              <PaperSegmented
                size="small"
                fullWidth
                overflow="wrap"
                disabled={busy}
                ariaLabel={gt("gate.extcfg.clientAria")}
                options={CLIENT_OPTIONS}
                value={client}
                onChange={handleClientChange}
              />
              <p className="gate-extcfg-client-hint">{clientHint}</p>
            </div>

            {portConflictNotice && (
              <Notice tone="warn" title={portConflictNotice.title} text={portConflictNotice.text} />
            )}

            {effectiveRestartRequired && (
              <Notice
                tone="info"
                title={gt("gate.extcfg.runningTitle", { label: clientMeta.label })}
                text={gt("gate.extcfg.runningText")}
              />
            )}

            <div className="gate-extcfg-form-grid">
              <Field label={gt("gate.extcfg.keyLabel")} htmlFor={`${idPrefix}-key`} required>
                {renderKeySlotControl(`${idPrefix}-key`, gt("gate.extcfg.noKeyMsg"))}
              </Field>

              <Field
                label={gt("gate.extcfg.protoLabel")}
                hint={
                  client === "codebuddy"
                    ? gt("gate.extcfg.protoCodebuddyHint")
                    : routeNativeProtocols && routeNativeProtocols.length > 0 && !routeNativeProtocols.includes(protocol)
                      ? gt("gate.extcfg.protoBridgedHint")
                      : gt("gate.extcfg.protoAgnosticHint")
                }
              >
                <PaperSegmented
                  size="small"
                  overflow="wrap"
                  disabled={busy}
                  ariaLabel={gt("gate.extcfg.protoLabel")}
                  options={protocolOptions}
                  value={protocol}
                  onChange={(next) => {
                    setProtocol(next);
                    resetProbeState();
                  }}
                />
              </Field>

              <Field
                label={gt("gate.extcfg.modelLabel")}
                htmlFor={`${idPrefix}-model`}
                required
                hint={gt("gate.extcfg.modelHint")}
              >
                <input
                  id={`${idPrefix}-model`}
                  className="sp-input gate-extcfg-mono-input"
                  disabled={busy}
                  value={modelId}
                  placeholder={preferredModel || gt("gate.extcfg.modelPh")}
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) => {
                    setModelId(e.target.value);
                    resetProbeState();
                  }}
                />
                {availableModels.length > 0 && (
                  <div className="gate-extcfg-model-chips" aria-label={gt("gate.extcfg.quickModelsAria")}>
                    {availableModels.slice(0, 8).map((m) => (
                      <button
                        key={m}
                        type="button"
                        disabled={busy}
                        title={m}
                        className={`gate-extcfg-model-chip${modelId.trim() === m ? " is-active" : ""}`}
                        onClick={() => {
                          setModelId(m);
                          resetProbeState();
                        }}
                      >
                        {m}
                      </button>
                    ))}
                    {availableModels.length > 8 && (
                      <span className="gate-extcfg-more-models">
                        {gt("gate.extcfg.moreModels", { count: availableModels.length - 8 })}
                      </span>
                    )}
                  </div>
                )}
              </Field>

              <Field
                label={gt("gate.extcfg.displayNameLabel")}
                htmlFor={`${idPrefix}-name`}
                hint={gt("gate.extcfg.displayNameHint")}
              >
                <input
                  id={`${idPrefix}-name`}
                  className="sp-input"
                  disabled={busy}
                  value={displayName}
                  maxLength={80}
                  placeholder={gt("gate.extcfg.displayNamePh", { name: modelId.trim() || preferredModel || groupName || groupId })}
                  onChange={(e) => {
                    setDisplayName(e.target.value);
                  }}
                />
              </Field>
            </div>

            {guard.blockerTone && (
              <Notice
                tone={guard.blockerTone}
                title={guard.blockerTitle}
                text={guard.blockerText}
                actions={
                  guard.needsPortJump ? (
                    <Button
                      size="small"
                      disabled={busy}
                      onClick={() => {
                        onClose();
                        onJumpPortConfig();
                      }}
                    >
                      {gt("gate.extcfg.jumpPortBtn")}
                    </Button>
                  ) : undefined
                }
              />
            )}

            {(previewLoading || (Boolean(modelId.trim()) && Boolean(preview))) && (
              <div className="gate-extcfg-preview-card">
                <div className="gate-extcfg-preview-head">
                  <span className="gate-extcfg-section-label">{gt("gate.extcfg.previewTitle")}</span>
                  {previewLoading ? (
                    <StatusBadge tone="working" plain>
                      {gt("gate.extcfg.previewChecking")}
                    </StatusBadge>
                  ) : preview && modelId.trim() ? (
                    <StatusBadge
                      tone={
                        preview.action === "conflict"
                          ? "error"
                          : preview.action === "update"
                            ? "info"
                            : "ok"
                      }
                      plain
                    >
                      {preview.action === "conflict"
                        ? gt("gate.extcfg.previewConflict")
                        : preview.action === "update"
                          ? gt("gate.extcfg.previewUpdate")
                          : preview.exists
                            ? gt("gate.extcfg.previewAppend")
                            : gt("gate.extcfg.previewCreate")}
                    </StatusBadge>
                  ) : null}
                </div>

                {preview && modelId.trim() && (
                  <>
                    <div className="gate-extcfg-path-row">
                      <span className="gate-extcfg-path-label">{gt("gate.extcfg.targetFile")}</span>
                      <code className="gate-export-code">{preview.path}</code>
                    </div>
                    <pre className="gate-export-pre gate-extcfg-pre">
                      <code>{previewJson}</code>
                    </pre>
                  </>
                )}
              </div>
            )}

            {renderProbeCard(
              currentL2Saved,
              gt("gate.extcfg.probeSavedL2"),
              gt("gate.extcfg.probeUnsavedL2"),
              protocol,
              modelId.trim(),
            )}

            <div className="gate-extcfg-managed-card">
              <div className="gate-extcfg-preview-head">
                <span className="gate-extcfg-section-label">
                  {gt("gate.extcfg.managedTitle", { label: clientMeta.label, count: managedEntries.length })}
                </span>
                {listLoading && (
                  <StatusBadge tone="working" plain>
                    {gt("gate.extcfg.loading")}
                  </StatusBadge>
                )}
              </div>
              {managedPath && (
                <div className="gate-extcfg-path-row">
                  <span className="gate-extcfg-path-label">{gt("gate.extcfg.configFile")}</span>
                  <code className="gate-export-code">{managedPath}</code>
                </div>
              )}
              {listError != null ? (
                <ActionableErrorNotice
                  error={listError}
                  overrides={gateErrorOverrides()}
                  onRetry={() => void loadManagedList(client, clientScopeRef.current)}
                />
              ) : managedEntries.length === 0 ? (
                <p className="gate-extcfg-muted">{gt("gate.extcfg.managedEmpty")}</p>
              ) : (
                <div className="gate-extcfg-managed-list">
                  {managedEntries.map((entry) => (
                    <div key={entry.id} className="gate-extcfg-managed-item">
                      <div className="gate-extcfg-managed-main">
                        <div className="gate-extcfg-managed-top">
                          <code className="gate-export-code">{entry.id}</code>
                          <StatusBadge tone="info" plain>
                            {entry.protocol === "openai-responses" ? "Responses" : "Chat"}
                          </StatusBadge>
                        </div>
                        <span className="gate-extcfg-managed-url" title={entry.url}>
                          {entry.url}
                        </span>
                      </div>
                      <Button
                        size="small"
                        variant="quiet"
                        busy={removingId === entry.id}
                        disabled={listLoading || (busy && removingId !== entry.id)}
                        onClick={() =>
                          setPendingRemove({
                            client,
                            clientLabel: clientMeta.label,
                            entry,
                          })
                        }
                      >
                        {gt("gate.common.remove")}
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}

        {tier === "L3" && (
          <div className="gate-extcfg-l3-panel" data-external-config-l3="">
            <div className="gate-extcfg-client-block">
              <PaperSegmented
                size="small"
                fullWidth
                overflow="wrap"
                disabled={busy}
                ariaLabel={gt("gate.extcfg.l3TargetAria")}
                options={l3Options}
                value={l3Target}
                onChange={handleL3TargetChange}
              />
              <div className="gate-extcfg-l3-head">
                <StatusBadge tone="waiting" plain>{l3Spec.badge}</StatusBadge>
                <span className="gate-extcfg-muted">{l3Spec.regions}</span>
              </div>
            </div>

            <div className="gate-extcfg-form-grid">
              <Field label={gt("gate.extcfg.l3RegionLabel")}>
                <PaperSegmented
                  size="small"
                  fullWidth
                  overflow="wrap"
                  disabled={busy}
                  ariaLabel={gt("gate.extcfg.l3RegionLabel")}
                  options={l3Spec.targetOptions}
                  value={l3AdapterTarget}
                  onChange={(next) => {
                    resetProbeState();
                    resetL3State();
                    setL3AdapterTarget(next);
                  }}
                />
              </Field>
              <Field label={gt("gate.extcfg.keyLabel")} htmlFor={`${idPrefix}-l3-key`}>
                {renderKeySlotControl(`${idPrefix}-l3-key`, gt("gate.extcfg.noKeyShort"), resetL3State)}
              </Field>
              <Field label={gt("gate.extcfg.protoLabel")}>
                <PaperSegmented
                  size="small"
                  fullWidth
                  overflow="wrap"
                  disabled={busy}
                  ariaLabel={gt("gate.extcfg.protoLabel")}
                  options={L3_PROTOCOL_OPTIONS}
                  value={l3Protocol}
                  onChange={(next) => {
                    resetProbeState();
                    resetL3State();
                    setL3Protocol(next);
                  }}
                />
              </Field>
              <Field label={gt("gate.extcfg.modelLabel")} htmlFor={`${idPrefix}-l3-model`}>
                <input
                  id={`${idPrefix}-l3-model`}
                  className="sp-input gate-extcfg-mono-input"
                  disabled={busy}
                  value={modelId}
                  placeholder={preferredModel || gt("gate.extcfg.modelPh")}
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) => {
                    setModelId(e.target.value);
                    resetProbeState();
                    resetL3State();
                  }}
                />
              </Field>
            </div>

            <Notice tone="info" title={gt("gate.extcfg.l3PrecheckTitle")} text={`${l3Spec.precheck} ${l3Spec.safetyNote}`} />
            {l3Spec.recommendation && <Notice tone="ok" title={gt("gate.extcfg.l3RecTitle")} text={l3Spec.recommendation} />}

            <div className="gate-extcfg-preview-card" data-external-config-l3-runner="">
              <div className="gate-extcfg-preview-head">
                <span className="gate-extcfg-section-label">{gt("gate.extcfg.l3RunnerTitle", { label: l3Spec.label })}</span>
                <Button
                  size="small"
                  variant="primary"
                  busy={runningWizard}
                  disabled={!keyId || !effectiveModelId || busy}
                  data-action="run-l3-wizard"
                  onClick={() => void handleRunL3Wizard()}
                >
                  {runningWizard
                    ? gt("gate.extcfg.l3BtnRunning")
                    : currentL3WizardMatches && l3WizardResult?.requiresLogin
                      ? gt("gate.extcfg.l3BtnRetryLogin")
                      : gt("gate.extcfg.l3BtnStart")}
                </Button>
              </div>

              {currentL3WizardMatches && l3WizardResult && (
                <>
                  <Notice
                    tone={l3WizardResult.saved ? "ok" : l3WizardResult.requiresLogin ? "warn" : "error"}
                    title={
                      l3WizardResult.saved
                        ? gt("gate.extcfg.l3ResSavedTitle")
                        : l3WizardResult.requiresLogin
                          ? gt("gate.extcfg.l3ResLoginTitle")
                          : l3WizardResult.errorCode === "LOOPBACK_ABORT"
                            ? gt("gate.extcfg.l3ResLoopbackTitle")
                            : gt("gate.extcfg.l3ResFailedTitle")
                    }
                    text={l3WizardResult.message || gt("gate.extcfg.l3TerminalStage", { stage: l3WizardResult.stage })}
                  />
                  {l3WizardResult.stages.length > 0 && (
                    <div className="gate-extcfg-stage-list">
                      {l3WizardResult.stages.map((st, idx) => (
                        <div key={`${st.stage}-${idx}`} className="gate-extcfg-stage-row">
                          <code className="gate-export-code">{st.stage}</code>
                          <StatusBadge tone={stageStatusTone(st.status)} plain>
                            {stageStatusLabel(st.status)}
                          </StatusBadge>
                          {st.detail && <span className="gate-extcfg-muted">{st.detail}</span>}
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}

              <ol className="gate-extcfg-l3-stepper">
                {l3Spec.steps.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>
            </div>

            <div className="gate-extcfg-triplet-card">
              <div className="gate-extcfg-preview-head">
                <span className="gate-extcfg-section-label">{gt("gate.extcfg.tripletTitle")}</span>
                {currentL3Copied && l3SensitiveCopiedInfo && (
                  <StatusBadge tone="info" plain>
                    {l3SensitiveCopiedInfo.concealed
                      ? gt("gate.extcfg.clipConcealed", { sec: l3SensitiveCopiedInfo.clearAfterSec })
                      : gt("gate.extcfg.clipTemp", { sec: l3SensitiveCopiedInfo.clearAfterSec })}
                  </StatusBadge>
                )}
              </div>

              <div className="gate-extcfg-triplet-list">
                <div className="gate-extcfg-triplet-row">
                  <span className="gate-extcfg-path-label">Base URL</span>
                  <code className="gate-export-code">{loopbackEndpoint}</code>
                  <Button
                    size="small"
                    variant="quiet"
                    onClick={() => void copyNonSecretText("l3-url", loopbackEndpoint, gt("gate.extcfg.l3UrlLabel"))}
                  >
                    {copiedTag === "l3-url" ? gt("gate.common.copied") : gt("gate.export.copyUrlBtn")}
                  </Button>
                </div>
                <div className="gate-extcfg-triplet-row">
                  <span className="gate-extcfg-path-label">Model ID</span>
                  <code className="gate-export-code">{effectiveModelId || gt("gate.extcfg.l3ModelPlaceholder")}</code>
                  <Button
                    size="small"
                    variant="quiet"
                    disabled={!effectiveModelId}
                    onClick={() => void copyNonSecretText("l3-model", effectiveModelId, gt("gate.extcfg.l3ModelLabel"))}
                  >
                    {copiedTag === "l3-model" ? gt("gate.common.copied") : gt("gate.extcfg.copyModelBtn")}
                  </Button>
                </div>
                <div className="gate-extcfg-triplet-row">
                  <span className="gate-extcfg-path-label">API Key</span>
                  <code className="gate-export-code">
                    {selectedKey ? `${selectedKey.prefix}…${selectedKey.suffix}` : gt("gate.extcfg.noExportKeyYet")}
                  </code>
                  <Button
                    size="small"
                    variant="quiet"
                    busy={copyingSensitiveKey}
                    disabled={!selectedKey}
                    data-action="copy-sensitive-export-key"
                    onClick={() => void handleCopySensitiveExportKey()}
                  >
                    {currentL3Copied ? gt("gate.extcfg.copyKeyAgainBtn") : gt("gate.extcfg.copyKeySafeBtn")}
                  </Button>
                </div>
              </div>
            </div>

            {renderProbeCard(
              currentL3Saved,
              gt("gate.extcfg.probeSavedL3"),
              currentL3Copied ? gt("gate.extcfg.probeCopiedL3") : gt("gate.extcfg.probeUnsavedL3"),
              l3Protocol,
              effectiveModelId,
            )}
          </div>
        )}

        {tier === "L1L4" && (
          <div className="gate-extcfg-tier-info">
            <div className="gate-extcfg-preview-card">
              <div className="gate-extcfg-preview-head">
                <span className="gate-extcfg-section-label">{gt("gate.extcfg.l1Title")}</span>
                <StatusBadge tone="ok" plain>{gt("gate.extcfg.l1Badge")}</StatusBadge>
              </div>
              <p className="gate-extcfg-muted">{gt("gate.extcfg.l1Desc")}</p>
              <div className="gate-extcfg-l1-chips">
                {l1Engines.map((engine) => (
                  <span key={engine} className="gate-extcfg-static-chip">{engine}</span>
                ))}
              </div>
              <Notice
                tone="info"
                title={gt("gate.extcfg.urlRuleTitle")}
                text={gt("gate.extcfg.urlRuleText", { baseUrl })}
              />
            </div>

            <div className="gate-extcfg-managed-card">
              <div className="gate-extcfg-preview-head">
                <span className="gate-extcfg-section-label">{gt("gate.extcfg.l4Title")}</span>
                <StatusBadge tone="idle" plain>{gt("gate.extcfg.l4Badge")}</StatusBadge>
              </div>
              <div className="gate-extcfg-managed-list">
                {l4Boundaries.map((item) => (
                  <div key={item.engine} className="gate-extcfg-managed-item">
                    <div className="gate-extcfg-managed-main">
                      <strong className="gate-extcfg-section-label">{item.engine}</strong>
                      <p className="gate-extcfg-muted">{item.reason}</p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
      <ConfirmDialog
        open={open && pendingRemove !== null}
        title={gt("gate.extcfg.removeConfirmTitle")}
        text={
          pendingRemove
            ? gt("gate.extcfg.removeConfirmText", {
                label: pendingRemove.clientLabel,
                id: pendingRemove.entry.id,
              })
            : ""
        }
        confirmLabel={gt("gate.common.remove")}
        cancelLabel={gt("gate.common.cancel")}
        danger
        busy={removingId !== null}
        onCancel={() => {
          if (!removingId) setPendingRemove(null);
        }}
        onConfirm={() => {
          const target = pendingRemove;
          if (!target || removingId) return;
          void handleRemoveEntry(target.entry.id, target.client, target.clientLabel).finally(() => {
            setPendingRemove(null);
          });
        }}
      />
    </LightDialog>
  );
}
