import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, ConfigSectionCard, ConfirmDialog, HelpTip, Notice, PaperSegmented, StatusBadge, usePaperToast, useUiBridge, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import type { GatewayProtocol } from "@hikoo-core/ai-law-contracts";
import type { GatewayExportKey, GatewayRuntimeStatus } from "../../../src/contract.js";
import {
  applyExportKeyCreated,
  applyExportKeysListError,
  applyExportKeysListSuccess,
  createInitialExportKeysState,
  resolveExportKeysViewMode,
  type ExportKeysListState,
} from "../export-keys-state.js";
import { buildExportSnippet, type SnippetKind } from "../export-snippet.js";
import { resolveExportDefaultModel } from "../external-config-model.js";
import { PROTOCOL_SHORT, errorText } from "../gateway-draft.js";
import { gt } from "../i18n.js";
import { ExternalConfigDialog } from "./ExternalConfigDialog.js";

export { buildExportSnippet };

const SNIPPET_PROTOCOL_MAP: Record<SnippetKind, GatewayProtocol> = {
  claude: "anthropic-messages",
  codex: "openai-responses",
  openai: "openai-chat",
};

export interface GroupExportKeysSectionProps {
  groupId: string;
  groupName?: string;
  groupProtocol?: GatewayProtocol;
  routeNativeProtocols?: readonly GatewayProtocol[];
  defaultModel?: string;
  availableModels?: readonly string[];
  active: boolean;
  proxyStatus: GatewayRuntimeStatus;
  onJumpPortConfig: () => void;
  onStatus: (text: string, isError?: boolean) => void;
}

export function GroupExportKeysSection({
  groupId,
  groupName,
  groupProtocol,
  routeNativeProtocols,
  defaultModel,
  availableModels = [],
  active,
  proxyStatus,
  onJumpPortConfig,
  onStatus,
}: GroupExportKeysSectionProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const [keyState, setKeyState] = useState<ExportKeysListState>(() => createInitialExportKeysState());
  const keys = keyState.keys;
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [uncertainRevokedIds, setUncertainRevokedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [cleanupWarning, setCleanupWarning] = useState<string | null>(null);
  const [snippetKind, setSnippetKind] = useState<SnippetKind>("claude");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<{ kind: "rotate" | "revoke"; key: GatewayExportKey } | null>(null);
  const [externalConfigOpen, setExternalConfigOpen] = useState(false);
  const scopeRef = useRef(0);
  const loadSeqRef = useRef(0);

  const actualPort = proxyStatus.actualPort ?? proxyStatus.port;
  const configuredPort = proxyStatus.configuredPort ?? actualPort;
  const baseUrl = actualPort > 0 ? `http://127.0.0.1:${actualPort}` : "http://127.0.0.1:18321";

  useEffect(() => {
    scopeRef.current += 1;
    loadSeqRef.current += 1;
    setKeyState(createInitialExportKeysState());
    setRevealed({});
    setUncertainRevokedIds(new Set());
    setCleanupWarning(null);
    setConfirmAction(null);
    setExternalConfigOpen(false);
    setBusyId(null);
    return () => {
      scopeRef.current += 1;
      loadSeqRef.current += 1;
    };
  }, [groupId, active]);

  const loadKeys = useCallback(async () => {
    if (!bridge || !groupId) return;
    const seq = scopeRef.current;
    const reqSeq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const res = await bridge.invoke<{ keys: GatewayExportKey[] }>("gateways.exportKeys.list", { groupId });
      if (scopeRef.current !== seq || loadSeqRef.current !== reqSeq) return;
      const nextKeys = res?.keys ?? [];
      setKeyState(applyExportKeysListSuccess(nextKeys));
      setUncertainRevokedIds((prev) => {
        if (prev.size === 0) return prev;
        const present = new Set(nextKeys.map((row) => row.keyId));
        let changed = false;
        const next = new Set<string>();
        for (const id of prev) {
          if (present.has(id)) next.add(id);
          else changed = true;
        }
        return changed ? next : prev;
      });
      setRevealed((prev) => {
        const byId = new Map(nextKeys.map((row) => [row.keyId, row]));
        let changed = false;
        const next: Record<string, string> = {};
        for (const [id, plain] of Object.entries(prev)) {
          const row = byId.get(id);
          if (row && row.enabled && row.suffix && plain.endsWith(row.suffix)) {
            next[id] = plain;
          } else {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    } catch (err) {
      if (scopeRef.current === seq && loadSeqRef.current === reqSeq) {
        setKeyState((prev) => applyExportKeysListError(prev, err));
      }
    } finally {
      if (scopeRef.current === seq && loadSeqRef.current === reqSeq) setLoading(false);
    }
  }, [bridge, groupId]);

  useEffect(() => { if (active && groupId) void loadKeys(); }, [active, groupId, loadKeys]);

  const copyText = async (tag: string, text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(tag);
      onStatus(gt("gate.export.copiedStatus", { label }));
      window.setTimeout(() => setCopiedId((cur) => (cur === tag ? null : cur)), 1800);
    } catch {
      const msg = gt("gate.export.copyFailStatus", { label });
      onStatus(msg, true);
      toast.push({ tone: "error", text: msg });
    }
  };

  const runKeyOp = async (tag: string, fn: (seq: number) => Promise<void>) => {
    if (!bridge || busyId) return;
    const seq = scopeRef.current;
    setBusyId(tag);
    try { await fn(seq); } catch (err) { if (scopeRef.current === seq) toast.push({ tone: "error", text: errorText(err) }); }
    finally { if (scopeRef.current === seq) setBusyId(null); }
  };

  const revealKey = async (keyId: string): Promise<string | null> => {
    if (revealed[keyId]) return revealed[keyId];
    if (!bridge) return null;
    const seq = scopeRef.current;
    setBusyId(`reveal:${keyId}`);
    try {
      const res = await bridge.invoke<{ keyId: string; apiKey: string }>("gateways.exportKeys.reveal", { groupId, keyId });
      if (scopeRef.current !== seq) return null;
      setRevealed((prev) => ({ ...prev, [keyId]: res.apiKey }));
      return res.apiKey;
    } catch (err) { if (scopeRef.current === seq) toast.push({ tone: "error", text: errorText(err) }); return null; }
    finally { if (scopeRef.current === seq) setBusyId(null); }
  };

  const handleCreate = (explicitName?: string) => runKeyOp("create", async (seq) => {
    const trimmed = (explicitName ?? newName).trim();
    const created = await bridge!.invoke<GatewayExportKey>("gateways.exportKeys.create", { groupId, ...(trimmed ? { name: trimmed } : {}) });
    if (scopeRef.current !== seq) return;
    loadSeqRef.current += 1;
    setKeyState((prev) => applyExportKeyCreated(prev, created));
    setNewName("");
    onStatus(gt("gate.export.createdStatus", { name: created.name }));
    await loadKeys();
  });

  const viewMode = resolveExportKeysViewMode(keyState, loading);

  const handleCreateDefaultKeyForDialog = useCallback(async (): Promise<GatewayExportKey | null> => {
    if (!bridge || !groupId || viewMode === "loading" || viewMode === "load-error") return null;
    const seq = scopeRef.current;
    const created = await bridge.invoke<GatewayExportKey>("gateways.exportKeys.create", { groupId });
    if (scopeRef.current !== seq) return null;
    loadSeqRef.current += 1;
    setKeyState((prev) => applyExportKeyCreated(prev, created));
    onStatus(gt("gate.export.createdStatus", { name: created.name }));
    await loadKeys();
    return created;
  }, [bridge, groupId, loadKeys, onStatus, viewMode]);

  const handleToggleEnabled = (item: GatewayExportKey) => runKeyOp(`toggle:${item.keyId}`, async (seq) => {
    const updated = await bridge!.invoke<GatewayExportKey>("gateways.exportKeys.update", { groupId, keyId: item.keyId, enabled: !item.enabled });
    if (scopeRef.current !== seq) return;
    const nextEnabled = updated ? updated.enabled : !item.enabled;
    const nextName = updated?.name ?? item.name;
    loadSeqRef.current += 1;
    if (!nextEnabled) {
      setRevealed((prev) => {
        if (!Object.hasOwn(prev, item.keyId)) return prev;
        const next = { ...prev };
        delete next[item.keyId];
        return next;
      });
    }
    setKeyState((prev) => ({
      ...prev,
      keys: prev.keys.map((k) =>
        k.keyId === item.keyId ? (updated?.keyId ? updated : { ...k, enabled: nextEnabled }) : k,
      ),
    }));
    setCopiedId((cur) => (cur === "snippet" || cur === `key:${item.keyId}` ? null : cur));
    onStatus(
      nextEnabled
        ? gt("gate.export.enabledStatus", { name: nextName })
        : gt("gate.export.disabledStatus", { name: nextName }),
    );
    await loadKeys();
  });

  const handleConfirmDangerous = () => {
    if (!confirmAction) return;
    const { kind, key } = confirmAction;
    void runKeyOp(`${kind}:${key.keyId}`, async (seq) => {
      if (kind === "rotate") {
        const rotated = await bridge!.invoke<GatewayExportKey>("gateways.exportKeys.rotate", { groupId, keyId: key.keyId });
        if (scopeRef.current !== seq) return;
        loadSeqRef.current += 1;
        setRevealed((prev) => {
          if (!Object.hasOwn(prev, key.keyId)) return prev;
          const n = { ...prev };
          delete n[key.keyId];
          return n;
        });
        if (rotated?.keyId) {
          setKeyState((prev) => ({ ...prev, keys: prev.keys.map((k) => (k.keyId === key.keyId ? rotated : k)) }));
        }
        setCopiedId((cur) => (cur === "snippet" || cur === `key:${key.keyId}` ? null : cur));
        onStatus(gt("gate.export.rotatedStatus", { name: key.name }));
        setConfirmAction(null);
        await loadKeys();
        return;
      }

      // Immediately purge cached plaintext before revoke so failed or uncertain outcomes
      // can never leak old plaintext into snippets or key-bearing copy actions.
      setRevealed((prev) => {
        if (!Object.hasOwn(prev, key.keyId)) return prev;
        const n = { ...prev };
        delete n[key.keyId];
        return n;
      });
      try {
        const res = await bridge!.invoke<{ revoked?: boolean; cleanupFailed?: boolean }>(
          "gateways.exportKeys.revoke",
          { groupId, keyId: key.keyId },
        );
        if (scopeRef.current !== seq) return;
        if (res && res.revoked === false) {
          throw new Error(gt("gate.export.revokeUncertainErr"));
        }
        loadSeqRef.current += 1;
        setKeyState((prev) => ({ ...prev, keys: prev.keys.filter((k) => k.keyId !== key.keyId) }));
        setCopiedId((cur) => (cur === "snippet" || cur === `key:${key.keyId}` ? null : cur));
        setUncertainRevokedIds((prev) => {
          if (!prev.has(key.keyId)) return prev;
          const next = new Set(prev);
          next.delete(key.keyId);
          return next;
        });
        setConfirmAction(null);
        if (res?.cleanupFailed) {
          const msg = gt("gate.export.revokedCleanupFailedStatus", { name: key.name });
          setCleanupWarning(msg);
          onStatus(msg, true);
          toast.push({ tone: "warn", text: msg });
        } else {
          setCleanupWarning(null);
          onStatus(gt("gate.export.revokedStatus", { name: key.name }));
        }
        await loadKeys();
      } catch (err) {
        if (scopeRef.current !== seq) return;
        setRevealed((prev) => {
          if (!Object.hasOwn(prev, key.keyId)) return prev;
          const n = { ...prev };
          delete n[key.keyId];
          return n;
        });
        setUncertainRevokedIds((prev) => {
          if (prev.has(key.keyId)) return prev;
          const next = new Set(prev);
          next.add(key.keyId);
          return next;
        });
        setCopiedId((cur) => (cur === "snippet" || cur === `key:${key.keyId}` ? null : cur));
        setConfirmAction(null);
        const msg = errorText(err);
        onStatus(msg, true);
        toast.push({ tone: "error", text: msg });
        await loadKeys();
      }
    });
  };

  const confirmedKeys = useMemo(
    () => keys.filter((k) => !uncertainRevokedIds.has(k.keyId)),
    [keys, uncertainRevokedIds],
  );
  const firstActiveKey = useMemo(() => confirmedKeys.find((k) => k.enabled) ?? null, [confirmedKeys]);
  const hasUncertainRevokedKeys = useMemo(
    () => keys.some((k) => uncertainRevokedIds.has(k.keyId)),
    [keys, uncertainRevokedIds],
  );
  const hasDisabledOnlyKeys = confirmedKeys.length > 0 && !firstActiveKey;
  const activePlaintext = firstActiveKey ? (revealed[firstActiveKey.keyId] ?? "") : "";
  const effectiveDefaultModel = useMemo(
    () => resolveExportDefaultModel(defaultModel, availableModels),
    [availableModels, defaultModel],
  );
  const snippetText = useMemo(
    () => buildExportSnippet(snippetKind, baseUrl, activePlaintext, effectiveDefaultModel ?? ""),
    [snippetKind, baseUrl, activePlaintext, effectiveDefaultModel],
  );
  const snippetProtocol = SNIPPET_PROTOCOL_MAP[snippetKind];
  const effectiveNativeProtos = useMemo<readonly GatewayProtocol[]>(
    () => (routeNativeProtocols && routeNativeProtocols.length > 0 ? routeNativeProtocols : groupProtocol ? [groupProtocol] : []),
    [groupProtocol, routeNativeProtocols],
  );
  const snippetIsNative = effectiveNativeProtos.length === 0 || effectiveNativeProtos.includes(snippetProtocol);
  const snippetProtoShort = PROTOCOL_SHORT[snippetProtocol] ?? snippetProtocol;

  return (
    <ConfigSectionCard
      title={
        <>
          {gt("gate.export.title")}
          <HelpTip fieldLabel={gt("gate.export.title")} content={gt("gate.tip.group.exportKeys")} />
        </>
      }
      count={keys.length}
    >
      <div className="gate-export-wrap" data-gate-export-section="">
        {proxyStatus.portFallback && (
          <Notice
            tone="warn"
            title={gt("gate.export.portFallbackTitle")}
            text={
              proxyStatus.portWarning?.message && locale.toLowerCase().startsWith("zh")
                ? proxyStatus.portWarning.message
                : gt("gate.export.portFallbackText", { configured: configuredPort, actual: actualPort })
            }
            actions={<Button size="small" onClick={onJumpPortConfig}>{gt("gate.export.changePortBtn")}</Button>}
          />
        )}
        <div className="gate-export-url-bar">
          <span className="gate-export-url-label">Base URL</span>
          <code className="gate-export-code">{`${baseUrl}/v1`}</code>
          <Button size="small" variant="quiet" className="gate-copy-btn" onClick={() => void copyText("url", `${baseUrl}/v1`, "Base URL")}>
            {copiedId === "url" ? gt("gate.common.copied") : gt("gate.export.copyUrlBtn")}
          </Button>
          <span className="gate-export-item-meta">{gt("gate.export.anthropicEntry", { url: baseUrl })}</span>
          <Button size="small" variant="quiet" onClick={onJumpPortConfig}>{gt("gate.export.portConfigBtn")}</Button>
          <Button
            size="small"
            data-action="open-external-config"
            onClick={() => setExternalConfigOpen(true)}
          >
            {gt("gate.export.extConfigBtn")}
          </Button>
        </div>
        {viewMode === "load-error" && (
          <Notice
            tone="error"
            title={gt("gate.export.loadErrorTitle")}
            text={errorText(keyState.loadError)}
            actions={
              <Button
                size="small"
                data-action="retry-export-keys"
                busy={loading}
                disabled={loading}
                onClick={() => void loadKeys()}
              >
                {gt("gate.export.refreshListBtn")}
              </Button>
            }
          />
        )}
        {viewMode === "ready" && keyState.loadError !== null && (
          <Notice
            tone="warn"
            title={gt("gate.export.refreshErrorTitle")}
            text={gt("gate.export.refreshErrorText", { error: errorText(keyState.loadError) })}
            actions={
              <Button
                size="small"
                data-action="retry-export-keys"
                busy={loading}
                disabled={loading}
                onClick={() => void loadKeys()}
              >
                {gt("gate.export.refreshListBtn")}
              </Button>
            }
          />
        )}
        {viewMode !== "load-error" && (
          <div className="gate-export-create-row">
            {viewMode === "loading" ? (
              <span className="gate-export-item-meta" role="status">{gt("gate.export.loadingKeys")}</span>
            ) : viewMode === "empty" ? (
              <Button size="small" variant="primary" busy={busyId === "create"} disabled={loading} onClick={() => void handleCreate("")}>
                {gt("gate.export.createDefaultBtn")}
              </Button>
            ) : (
              <>
                <input className="sp-input gate-export-name-input" value={newName} maxLength={60} placeholder={gt("gate.export.namePh")} onChange={(e) => setNewName(e.target.value)} />
                <Button size="small" variant="primary" busy={busyId === "create"} onClick={() => void handleCreate()}>
                  {gt("gate.export.addKeyBtn")}
                </Button>
              </>
            )}
          </div>
        )}
        {cleanupWarning && <Notice tone="warn" text={cleanupWarning} />}
        {keys.length > 0 && (
          <div className="gate-export-list">
            {keys.map((item) => {
              const isUncertain = uncertainRevokedIds.has(item.keyId);
              const rowDisabled = !item.enabled || isUncertain;
              const plain = isUncertain ? undefined : revealed[item.keyId];
              return (
                <div key={item.keyId} className={`gate-export-item${rowDisabled ? " is-disabled" : ""}`}>
                  <div className="gate-export-item-main">
                    <div className="gate-export-item-head">
                      <strong className="gate-export-item-name">{item.name}</strong>
                      <StatusBadge tone={isUncertain ? "waiting" : item.enabled ? "ok" : "idle"} plain>
                        {isUncertain
                          ? gt("gate.export.revokeUncertainBadge")
                          : item.enabled
                            ? gt("gate.common.enabled")
                            : gt("gate.common.disabled")}
                      </StatusBadge>
                      <span className="gate-export-item-meta">
                        {item.lastUsedAt
                          ? gt("gate.export.lastUsed", { time: new Date(item.lastUsedAt).toLocaleString(locale || undefined) })
                          : gt("gate.export.neverUsed")}
                      </span>
                    </div>
                    <code className="gate-export-code">{plain ?? `${item.prefix}…${item.suffix}`}</code>
                  </div>
                  <div className="gate-export-item-actions">
                    <Button
                      size="small"
                      variant="quiet"
                      busy={busyId === `reveal:${item.keyId}`}
                      disabled={isUncertain}
                      title={isUncertain ? gt("gate.export.uncertainKeyActionTip") : undefined}
                      onClick={() => {
                        if (isUncertain) return;
                        if (plain) {
                          setRevealed((p) => { const n = { ...p }; delete n[item.keyId]; return n; });
                        } else {
                          void revealKey(item.keyId);
                        }
                      }}
                    >
                      {plain ? gt("gate.common.hide") : gt("gate.export.viewBtn")}
                    </Button>
                    <Button
                      size="small"
                      variant="quiet"
                      className="gate-copy-btn"
                      data-action="copy-export-key"
                      disabled={rowDisabled || Boolean(busyId)}
                      title={
                        isUncertain
                          ? gt("gate.export.uncertainKeyActionTip")
                          : !item.enabled
                            ? gt("gate.export.disabledKeyCopyTip")
                            : undefined
                      }
                      onClick={async () => {
                        if (rowDisabled) return;
                        const s = await revealKey(item.keyId);
                        if (s) await copyText(`key:${item.keyId}`, s, gt("gate.export.keyLabel", { name: item.name }));
                      }}
                    >
                      {copiedId === `key:${item.keyId}` ? gt("gate.common.copied") : gt("gate.export.copyKeyBtn")}
                    </Button>
                    <Button
                      size="small"
                      variant="quiet"
                      busy={busyId === `toggle:${item.keyId}`}
                      disabled={isUncertain}
                      onClick={() => { if (!isUncertain) void handleToggleEnabled(item); }}
                    >
                      {item.enabled ? gt("gate.export.disableBtn") : gt("gate.export.enableBtn")}
                    </Button>
                    <Button
                      size="small"
                      variant="quiet"
                      disabled={isUncertain}
                      onClick={() => { if (!isUncertain) setConfirmAction({ kind: "rotate", key: item }); }}
                    >
                      {gt("gate.export.rotateBtn")}
                    </Button>
                    <Button size="small" variant="danger" onClick={() => setConfirmAction({ kind: "revoke", key: item })}>
                      {gt("gate.export.revokeBtn")}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        <div className="gate-export-snippet-box">
          <div className="gate-export-snippet-head">
            <PaperSegmented
              size="small"
              overflow="wrap"
              ariaLabel={gt("gate.export.snippetAria")}
              value={snippetKind}
              onChange={setSnippetKind}
              options={[
                { value: "claude", label: "Claude Code" },
                { value: "codex", label: "Codex" },
                { value: "openai", label: gt("gate.export.snippetOpenai") },
              ]}
            />
            <Button
              size="small"
              variant="quiet"
              className="gate-copy-btn"
              data-action="copy-export-snippet"
              disabled={Boolean(busyId)}
              onClick={async () => {
                let text = snippetText;
                if (!activePlaintext && firstActiveKey) {
                  const s = await revealKey(firstActiveKey.keyId);
                  if (!s) return;
                  text = buildExportSnippet(snippetKind, baseUrl, s, effectiveDefaultModel ?? "");
                }
                await copyText(
                  "snippet",
                  text,
                  firstActiveKey ? gt("gate.export.snippetLabel") : gt("gate.export.templateLabel"),
                );
              }}
            >
              {copiedId === "snippet"
                ? gt("gate.export.copiedSnippet")
                : firstActiveKey
                  ? gt("gate.export.copySnippet")
                  : gt("gate.export.copyTemplate")}
            </Button>
          </div>
          {hasUncertainRevokedKeys && (
            <Notice tone="warn" text={gt("gate.export.revokeUncertainHint")} />
          )}
          {hasDisabledOnlyKeys && (
            <Notice tone="warn" text={gt("gate.export.allDisabledSnippetHint")} />
          )}
          {effectiveNativeProtos.length > 0 && (
            <div className={`gate-export-bridge-pill ${snippetIsNative ? "gate-export-bridge-pill--native" : "gate-export-bridge-pill--bridged"}`}>
              <StatusBadge tone={snippetIsNative ? "ok" : "idle"} plain>
                {snippetIsNative ? gt("gate.diag.nativeTag") : gt("gate.diag.bridgedTag")}
              </StatusBadge>
              <span>
                {snippetIsNative
                  ? gt("gate.export.nativeHint", { proto: snippetProtoShort })
                  : gt("gate.export.bridgedHint", { proto: snippetProtoShort })}
              </span>
            </div>
          )}
          <pre className="gate-export-pre"><code>{snippetText}</code></pre>
        </div>
      </div>
      <ExternalConfigDialog
        open={externalConfigOpen}
        groupId={groupId}
        groupName={groupName}
        groupProtocol={groupProtocol}
        routeNativeProtocols={effectiveNativeProtos}
        baseUrl={baseUrl}
        keys={confirmedKeys}
        keysViewMode={viewMode}
        keysLoading={loading}
        keysLoadError={keyState.loadError}
        onReloadKeys={loadKeys}
        defaultModel={effectiveDefaultModel}
        availableModels={availableModels}
        onClose={() => setExternalConfigOpen(false)}
        onCreateDefaultKey={handleCreateDefaultKeyForDialog}
        onJumpPortConfig={onJumpPortConfig}
        onStatus={onStatus}
      />
      <ConfirmDialog
        open={Boolean(confirmAction)}
        title={
          confirmAction?.kind === "rotate"
            ? gt("gate.export.confirmRotateTitle", { name: confirmAction.key.name })
            : gt("gate.export.confirmRevokeTitle", { name: confirmAction?.key.name ?? "" })
        }
        text={
          confirmAction?.kind === "rotate"
            ? gt("gate.export.confirmRotateText")
            : gt("gate.export.confirmRevokeText")
        }
        confirmLabel={
          confirmAction?.kind === "rotate"
            ? gt("gate.export.confirmRotateBtn")
            : gt("gate.export.confirmRevokeBtn")
        }
        cancelLabel={gt("gate.common.cancel")}
        danger={confirmAction?.kind === "revoke"}
        busy={Boolean(confirmAction && busyId === `${confirmAction.kind}:${confirmAction.key.keyId}`)}
        onCancel={() => setConfirmAction(null)}
        onConfirm={handleConfirmDangerous}
      />
    </ConfigSectionCard>
  );
}
