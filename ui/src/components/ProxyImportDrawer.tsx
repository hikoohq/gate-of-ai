import { useEffect, useId, useMemo, useState } from "react";
import {
  Button,
  Field,
  LightDialog,
  Notice,
  PaperSegmented,
  StatusBadge,
  usePaperToast,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { errorText } from "../gateway-draft.js";
import { gt } from "../i18n.js";
import { formatProxyImportSkipReason } from "../proxy-import-i18n.js";
import {
  formatProxyHostPort,
  formatProxyNodeAddress,
  formatProxyProtocolBadge,
  formatProxyXraySummary,
  fourPartProtocolValue,
  getErrorDetailCode,
  isEncryptedProxyProtocol,
  parseFourPartProxyLine,
  splitProxyUrlCredentials,
  type FourPartProtocolOption,
  type ProxyImportCommitResult,
  type ProxyImportPreviewItem,
  type ProxyImportPreviewResult,
  type ProxyImportSkipped,
  type ProxyKernelStatus,
} from "../network-types.js";
import { ProxyKernelCard } from "./ProxyKernelCard.js";

export interface ProxyImportDrawerProps {
  open: boolean;
  existingIds: ReadonlySet<string>;
  kernelStatus: ProxyKernelStatus | null;
  kernelBusy?: boolean;
  onInstallDownload: () => Promise<void>;
  onBindLocalPath: (binaryPath: string) => Promise<void>;
  onKernelRefresh?: () => Promise<ProxyKernelStatus | null>;
  onClose: () => void;
  onImportCommitted: (result: ProxyImportCommitResult) => void;
}

const NON_XRAY_SCHEMES = new Set([
  "ssr", "hysteria", "hysteria2", "hy2", "tuic", "wireguard", "anytls", "snell",
]);

const FOUR_PART_OPTION_VALUES: ReadonlyArray<{ value: FourPartProtocolOption; labelKey: "gate.proxyTab.fourPartProtoHttp" | "gate.proxyTab.fourPartProtoSocks5" }> = [
  { value: "http", labelKey: "gate.proxyTab.fourPartProtoHttp" },
  { value: "socks5", labelKey: "gate.proxyTab.fourPartProtoSocks5" },
];

function parseLocallyFallback(
  raw: string,
  defaultFourPartProtocol: "http" | "socks5",
): ProxyImportPreviewResult {
  const nodes: ProxyImportPreviewItem[] = [];
  const skippedUnsupported: ProxyImportSkipped[] = [];
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  let idx = 1;
  for (const line of lines) {
    const schemeMatch = /^([a-zA-Z0-9+.-]+):\/\//.exec(line);
    const scheme = schemeMatch?.[1]?.toLowerCase() ?? "";
    if (NON_XRAY_SCHEMES.has(scheme)) {
      skippedUnsupported.push({
        name: gt("gate.import.nodeName", { n: idx }),
        type: scheme,
        reason: gt("gate.import.unsupportedReason"),
        reasonCode: "KERNEL_PROTOCOL_UNSUPPORTED",
      });
      idx += 1;
      continue;
    }
    const fourPart = parseFourPartProxyLine(line, defaultFourPartProtocol);
    if (fourPart) {
      const id = `node-${fourPart.host.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}-${fourPart.port}`.replace(/^-|-$/g, "").slice(0, 48) || `node-${idx}`;
      nodes.push({
        candidateId: `local-${idx}`,
        node: {
          id,
          name: formatProxyHostPort(fourPart.host, fourPart.port),
          protocol: fourPartProtocolValue(fourPart.protocol),
          host: fourPart.host,
          port: fourPart.port,
          hasAuth: true,
          enabled: true,
        },
        hasSecret: true,
        fourPart: true,
      });
      idx += 1;
      continue;
    }
    const split = splitProxyUrlCredentials(line, defaultFourPartProtocol);
    if (split?.protocol && split.host && split.port) {
      const id = `node-${split.host.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}-${split.port}`.replace(/^-|-$/g, "").slice(0, 48) || `node-${idx}`;
      const hasSecret = Boolean(split.username || split.password);
      nodes.push({
        candidateId: `local-${idx}`,
        node: {
          id,
          name: formatProxyHostPort(split.host, split.port),
          protocol: split.protocol,
          host: split.host,
          port: split.port,
          hasAuth: hasSecret,
          enabled: true,
        },
        hasSecret,
      });
      idx += 1;
    }
  }
  return { importToken: "", nodes, skippedUnsupported };
}

function isSubscriptionUrl(raw: string): boolean {
  if (/[\r\n]/.test(raw)) return false;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    return Boolean((u.pathname && u.pathname !== "/") || u.search);
  } catch {
    return false;
  }
}

export function ProxyImportDrawer({
  open,
  existingIds,
  kernelStatus,
  kernelBusy = false,
  onInstallDownload,
  onBindLocalPath,
  onKernelRefresh,
  onClose,
  onImportCommitted,
}: ProxyImportDrawerProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const idPrefix = useId();
  const [rawText, setRawText] = useState("");
  const [parsing, setParsing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [parsed, setParsed] = useState<ProxyImportPreviewResult | null>(null);
  const [fourPartDefault, setFourPartDefault] = useState<"http" | "socks5">("http");
  const [rowProtocols, setRowProtocols] = useState<Record<string, "http" | "socks5">>({});

  useEffect(() => {
    if (!open) return;
    setRawText("");
    setParsed(null);
    setFourPartDefault("http");
    setRowProtocols({});
    setParsing(false);
    setImporting(false);
  }, [open]);

  const hasFourPart = useMemo(() => Boolean(parsed?.nodes.some((n) => n.fourPart)), [parsed]);
  const encryptedCount = useMemo(
    () => parsed?.nodes.filter((n) => isEncryptedProxyProtocol(n.node.protocol)).length ?? 0,
    [parsed],
  );
  const showKernelGuide = encryptedCount > 0 && kernelStatus !== null && !kernelStatus.installed;

  const effectiveFourPartProtocol = (entry: ProxyImportPreviewItem): "http" | "socks5" =>
    rowProtocols[entry.candidateId] ??
    (entry.node.protocol === "socks5" || entry.node.protocol === "socks5h" ? "socks5" : fourPartDefault);

  const handleFourPartDefaultChange = (next: "http" | "socks5") => {
    setFourPartDefault(next);
    if (!parsed) return;
    const updated: Record<string, "http" | "socks5"> = {};
    for (const entry of parsed.nodes) {
      if (entry.fourPart) updated[entry.candidateId] = next;
    }
    setRowProtocols(updated);
  };

  const handleParse = async () => {
    const text = rawText.trim();
    if (!text) {
      toast.push({ tone: "error", text: gt("gate.import.errEmpty") });
      return;
    }
    setParsing(true);
    try {
      let res: ProxyImportPreviewResult;
      if (bridge) {
        const payload = isSubscriptionUrl(text)
          ? { url: text, defaultFourPartProtocol: fourPartDefault }
          : { raw: text, defaultFourPartProtocol: fourPartDefault };
        try {
          res = await bridge.invoke<ProxyImportPreviewResult>("gateway.network.nodes.importParse", payload);
        } catch (err) {
          const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
          if (code === "NOT_FOUND" && !("url" in payload)) {
            res = parseLocallyFallback(text, fourPartDefault);
          } else {
            throw err;
          }
        }
      } else {
        res = parseLocallyFallback(text, fourPartDefault);
      }
      setParsed(res);
      setRowProtocols({});
      if (res.nodes.some((entry) => isEncryptedProxyProtocol(entry.node.protocol))) {
        void onKernelRefresh?.();
      }
      if (res.nodes.length === 0 && res.skippedUnsupported.length === 0) {
        toast.push({ tone: "error", text: gt("gate.import.errNone") });
      }
    } catch (err) {
      toast.push({ tone: "error", text: errorText(err) });
    } finally {
      setParsing(false);
    }
  };

  const handleConfirmImport = async () => {
    if (!parsed || parsed.nodes.length === 0 || importing) return;
    if (!bridge) {
      onClose();
      return;
    }
    setImporting(true);
    try {
      const items = parsed.nodes.map((entry) => {
        if (!entry.fourPart) return { candidateId: entry.candidateId };
        const effective = effectiveFourPartProtocol(entry);
        // Keep the backend's four-part parse result (remote-DNS socks5h) unless the user overrode it.
        const previewOption = entry.node.protocol === "socks5" || entry.node.protocol === "socks5h" ? "socks5" : "http";
        return effective === previewOption
          ? { candidateId: entry.candidateId }
          : { candidateId: entry.candidateId, protocol: effective };
      });
      const committed = await bridge.invoke<ProxyImportCommitResult>("gateway.network.nodes.importCommit", {
        importToken: parsed.importToken,
        items,
      });
      onImportCommitted(committed);
      onClose();
    } catch (err) {
      if (getErrorDetailCode(err) === "PROXY_IMPORT_TOKEN_EXPIRED") {
        toast.push({ tone: "error", text: gt("gate.import.errTokenExpired") });
      } else {
        toast.push({ tone: "error", text: errorText(err) });
      }
    } finally {
      setImporting(false);
    }
  };

  return (
    <LightDialog
      open={open}
      onClose={onClose}
      size="md"
      busy={importing || kernelBusy}
      closeOnBackdrop={!rawText.trim() && !parsed}
      eyebrow={gt("gate.import.eyebrow")}
      title={gt("gate.import.title")}
      footer={
        <>
          <Button size="small" disabled={importing} onClick={onClose}>
            {gt("gate.common.cancel")}
          </Button>
          <Button
            size="small"
            variant="primary"
            data-action="confirm-proxy-import"
            busy={importing}
            disabled={!parsed || parsed.nodes.length === 0}
            onClick={() => void handleConfirmImport()}
          >
            {parsed && parsed.nodes.length > 0
              ? gt("gate.import.confirmCount", { count: parsed.nodes.length })
              : gt("gate.import.confirmDefault")}
          </Button>
        </>
      }
    >
      <div className="sp-form">
        <Notice tone="info" text={gt("gate.import.info")} />
        <Field label={gt("gate.import.fieldLabel")} htmlFor={`${idPrefix}-raw`} required>
          <textarea
            id={`${idPrefix}-raw`}
            className="sp-textarea sp-input--mono"
            rows={5}
            data-drawer-autofocus=""
            value={rawText}
            disabled={parsing || importing}
            placeholder={gt("gate.import.fieldPh")}
            onChange={(e) => {
              setRawText(e.target.value);
              setParsed(null);
              setRowProtocols({});
            }}
          />
        </Field>

        <div className="sp-form-actions" style={{ justifyContent: "flex-start" }}>
          <Button
            size="small"
            variant="primary"
            data-action="parse-proxy-import"
            busy={parsing}
            disabled={importing || !rawText.trim()}
            onClick={() => void handleParse()}
          >
            {gt("gate.import.parseBtn")}
          </Button>
        </div>

        {parsed && (
          <div className="gate-import-preview">
            <div className="gate-import-summary">
              <StatusBadge tone={parsed.nodes.length > 0 ? "ok" : "idle"}>
                {gt("gate.import.summaryReady", { count: parsed.nodes.length })}
              </StatusBadge>
              {encryptedCount > 0 && (
                <StatusBadge tone="info">
                  {gt("gate.import.summaryEncrypted", { count: encryptedCount })}
                </StatusBadge>
              )}
              {parsed.skippedUnsupported.length > 0 && (
                <StatusBadge tone="waiting">
                  {gt("gate.import.summarySkipped", { count: parsed.skippedUnsupported.length })}
                </StatusBadge>
              )}
            </div>

            {showKernelGuide && (
              <ProxyKernelCard
                variant="guide"
                status={kernelStatus}
                hasEncryptedNodes
                busy={kernelBusy}
                onInstallDownload={onInstallDownload}
                onBindLocalPath={onBindLocalPath}
              />
            )}

            {hasFourPart && (
              <div className="gate-import-fourpart-bar">
                <span className="gate-import-fourpart-label">{gt("gate.import.fourPartDefaultLabel")}</span>
                <PaperSegmented
                  size="small"
                  overflow="wrap"
                  ariaLabel={gt("gate.import.fourPartDefaultLabel")}
                  options={FOUR_PART_OPTION_VALUES.map((opt) => ({ value: opt.value, label: gt(opt.labelKey) }))}
                  value={fourPartDefault}
                  disabled={importing}
                  onChange={handleFourPartDefaultChange}
                />
              </div>
            )}

            {parsed.nodes.length > 0 && (
              <div className="gate-import-list">
                {parsed.nodes.map((entry) => {
                  const protoBadge = formatProxyProtocolBadge(entry.node);
                  const xraySummary = formatProxyXraySummary(entry.node);
                  const fourPartProto = entry.fourPart ? effectiveFourPartProtocol(entry) : undefined;
                  const displayAddr = fourPartProto
                    ? `${fourPartProtocolValue(fourPartProto)}://${formatProxyHostPort(entry.node.host, entry.node.port)}`
                    : formatProxyNodeAddress(entry.node);
                  return (
                    <div className="gate-import-row" key={entry.candidateId}>
                      <div className="gate-import-main">
                        <div className="gate-import-name">
                          <strong className="gate-import-title">{entry.node.name}</strong>
                          {protoBadge && (
                            <span className="gate-badge gate-badge--encrypted">{protoBadge}</span>
                          )}
                          <code className="sp-mono gate-import-addr">{displayAddr}</code>
                        </div>
                        {xraySummary && (
                          <span className="sp-meta sp-mono gate-node-xray-meta">{xraySummary}</span>
                        )}
                      </div>
                      <div className="gate-import-badges">
                        {entry.fourPart && fourPartProto && (
                          <PaperSegmented
                            size="small"
                            overflow="wrap"
                            ariaLabel={gt("gate.import.fourPartRowAria", { name: entry.node.name })}
                            options={FOUR_PART_OPTION_VALUES.map((opt) => ({ value: opt.value, label: gt(opt.labelKey) }))}
                            value={fourPartProto}
                            disabled={importing}
                            onChange={(nextProto) =>
                              setRowProtocols((prev) => ({ ...prev, [entry.candidateId]: nextProto }))
                            }
                          />
                        )}
                        {entry.hasSecret && (
                          <StatusBadge tone="ok">{gt("gate.import.badgeVault")}</StatusBadge>
                        )}
                        {existingIds.has(entry.node.id) && (
                          <StatusBadge tone="idle">{gt("gate.import.badgeNewId")}</StatusBadge>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {parsed.skippedUnsupported.length > 0 && (
              <Notice
                tone="warn"
                title={gt("gate.import.skippedTitle", { count: parsed.skippedUnsupported.length })}
              >
                <ul className="gate-import-skipped-list">
                  {parsed.skippedUnsupported.slice(0, 6).map((item, idx) => (
                    <li key={`${item.name}-${item.type}-${idx}`}>
                      <strong className="gate-import-skipped-name">{item.name}</strong>
                      <code className="sp-mono">{` (${item.type})`}</code>
                      <span>{` — ${formatProxyImportSkipReason(item)}`}</span>
                    </li>
                  ))}
                  {parsed.skippedUnsupported.length > 6 && (
                    <li className="sp-meta">
                      {gt("gate.import.skippedMore", { count: parsed.skippedUnsupported.length - 6 })}
                    </li>
                  )}
                </ul>
              </Notice>
            )}
          </div>
        )}
      </div>
    </LightDialog>
  );
}
