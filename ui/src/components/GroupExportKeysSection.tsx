import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, ConfigSectionCard, ConfirmDialog, HelpTip, Notice, PaperSegmented, StatusBadge, usePaperToast, useUiBridge, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import type { GatewayProtocol } from "@hikoo-core/ai-law-contracts";
import type { GatewayExportKey, GatewayRuntimeStatus } from "../../../src/contract.js";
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
  const [keys, setKeys] = useState<GatewayExportKey[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [snippetKind, setSnippetKind] = useState<SnippetKind>("claude");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<{ kind: "rotate" | "revoke"; key: GatewayExportKey } | null>(null);
  const [externalConfigOpen, setExternalConfigOpen] = useState(false);
  const scopeRef = useRef(0);

  const actualPort = proxyStatus.actualPort ?? proxyStatus.port;
  const configuredPort = proxyStatus.configuredPort ?? actualPort;
  const baseUrl = actualPort > 0 ? `http://127.0.0.1:${actualPort}` : "http://127.0.0.1:18321";

  useEffect(() => {
    scopeRef.current += 1;
    setKeys([]); setRevealed({}); setConfirmAction(null); setExternalConfigOpen(false); setBusyId(null);
    return () => { scopeRef.current += 1; };
  }, [groupId, active]);

  const loadKeys = useCallback(async () => {
    if (!bridge || !groupId) return;
    const seq = scopeRef.current;
    setLoading(true);
    try {
      const res = await bridge.invoke<{ keys: GatewayExportKey[] }>("gateways.exportKeys.list", { groupId });
      if (scopeRef.current !== seq) return;
      const nextKeys = res?.keys ?? [];
      setKeys(nextKeys);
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
    } catch (err) { if (scopeRef.current === seq) toast.push({ tone: "error", text: errorText(err) }); }
    finally { if (scopeRef.current === seq) setLoading(false); }
  }, [bridge, groupId, toast]);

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
    setNewName("");
    await loadKeys();
    if (scopeRef.current === seq) onStatus(gt("gate.export.createdStatus", { name: created.name }));
  });

  const handleCreateDefaultKeyForDialog = useCallback(async (): Promise<GatewayExportKey | null> => {
    if (!bridge || !groupId) return null;
    const seq = scopeRef.current;
    const created = await bridge.invoke<GatewayExportKey>("gateways.exportKeys.create", { groupId });
    if (scopeRef.current !== seq) return null;
    await loadKeys();
    if (scopeRef.current === seq) onStatus(gt("gate.export.createdStatus", { name: created.name }));
    return created;
  }, [bridge, groupId, loadKeys, onStatus]);

  const handleToggleEnabled = (item: GatewayExportKey) => runKeyOp(`toggle:${item.keyId}`, async (seq) => {
    const updated = await bridge!.invoke<GatewayExportKey>("gateways.exportKeys.update", { groupId, keyId: item.keyId, enabled: !item.enabled });
    if (scopeRef.current !== seq) return;
    if (!updated.enabled) {
      setRevealed((prev) => {
        if (!Object.hasOwn(prev, item.keyId)) return prev;
        const next = { ...prev };
        delete next[item.keyId];
        return next;
      });
    }
    setKeys((prev) => prev.map((k) => (k.keyId === item.keyId ? updated : k)));
    onStatus(
      updated.enabled
        ? gt("gate.export.enabledStatus", { name: updated.name })
        : gt("gate.export.disabledStatus", { name: updated.name }),
    );
  });

  const handleConfirmDangerous = () => {
    if (!confirmAction) return;
    const { kind, key } = confirmAction;
    void runKeyOp(`${kind}:${key.keyId}`, async (seq) => {
      if (kind === "rotate") {
        const rotated = await bridge!.invoke<GatewayExportKey>("gateways.exportKeys.rotate", { groupId, keyId: key.keyId });
        if (scopeRef.current !== seq) return;
        setRevealed((prev) => { const n = { ...prev }; delete n[key.keyId]; return n; });
        setKeys((prev) => prev.map((k) => (k.keyId === key.keyId ? rotated : k)));
        onStatus(gt("gate.export.rotatedStatus", { name: key.name }));
      } else {
        await bridge!.invoke("gateways.exportKeys.revoke", { groupId, keyId: key.keyId });
        if (scopeRef.current !== seq) return;
        setRevealed((prev) => { const n = { ...prev }; delete n[key.keyId]; return n; });
        setKeys((prev) => prev.filter((k) => k.keyId !== key.keyId));
        onStatus(gt("gate.export.revokedStatus", { name: key.name }));
      }
      setConfirmAction(null);
    });
  };

  const firstActiveKey = useMemo(() => keys.find((k) => k.enabled) ?? null, [keys]);
  const hasDisabledOnlyKeys = keys.length > 0 && !firstActiveKey;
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
        <div className="gate-export-create-row">
          {keys.length === 0 ? (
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
        {keys.length > 0 && (
          <div className="gate-export-list">
            {keys.map((item) => {
              const plain = revealed[item.keyId];
              return (
                <div key={item.keyId} className={`gate-export-item${item.enabled ? "" : " is-disabled"}`}>
                  <div className="gate-export-item-main">
                    <div className="gate-export-item-head">
                      <strong className="gate-export-item-name">{item.name}</strong>
                      <StatusBadge tone={item.enabled ? "ok" : "idle"} plain>
                        {item.enabled ? gt("gate.common.enabled") : gt("gate.common.disabled")}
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
                    <Button size="small" variant="quiet" busy={busyId === `reveal:${item.keyId}`} onClick={() => plain ? setRevealed((p) => { const n = { ...p }; delete n[item.keyId]; return n; }) : void revealKey(item.keyId)}>
                      {plain ? gt("gate.common.hide") : gt("gate.export.viewBtn")}
                    </Button>
                    <Button
                      size="small"
                      variant="quiet"
                      className="gate-copy-btn"
                      data-action="copy-export-key"
                      disabled={!item.enabled || Boolean(busyId)}
                      title={!item.enabled ? gt("gate.export.disabledKeyCopyTip") : undefined}
                      onClick={async () => {
                        if (!item.enabled || busyId) return;
                        const s = await revealKey(item.keyId);
                        if (s) await copyText(`key:${item.keyId}`, s, gt("gate.export.keyLabel", { name: item.name }));
                      }}
                    >
                      {copiedId === `key:${item.keyId}` ? gt("gate.common.copied") : gt("gate.export.copyKeyBtn")}
                    </Button>
                    <Button size="small" variant="quiet" busy={busyId === `toggle:${item.keyId}`} onClick={() => void handleToggleEnabled(item)}>
                      {item.enabled ? gt("gate.export.disableBtn") : gt("gate.export.enableBtn")}
                    </Button>
                    <Button size="small" variant="quiet" onClick={() => setConfirmAction({ kind: "rotate", key: item })}>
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
                if (busyId) return;
                let text = snippetText;
                if (!activePlaintext && firstActiveKey?.enabled) {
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
        keys={keys}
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
