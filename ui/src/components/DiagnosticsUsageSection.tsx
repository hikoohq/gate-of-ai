import { useMemo } from "react";
import {
  Button,
  ConfigSectionCard,
  CountUpMetric,
  DataTable,
  EmptyState,
  LightDialog,
  Notice,
  StatusBadge,
  useUiLocale,
  type DataTableColumn,
} from "@hikoo-core/ai-weaver-ui/react";
import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import type {
  GatewayDiagnosticEntry,
  GatewayProtocolTestResult,
  GatewayRouteTestResult,
  GatewayTestResult,
} from "../../../src/contract.js";
import { PROTOCOL_SHORT, gatewayDisplayName, shortGatewayId, type GatewayListItem } from "../gateway-draft.js";
import { gt } from "../i18n.js";

export type GatewayTestResultView = GatewayTestResult & {
  testedIngressProtocol?: GatewayProtocol;
};

const RAW_CODE_RE = /\b(?:GATEWAY_|UPSTREAM_|PROXY_|ERR_)[A-Z0-9_]+\b|upstreamUrl|Upstream returned HTTP|Unable to complete the upstream/i;

export function formatProbeFailureSummary(input: {
  errorCode?: string;
  httpStatus?: number;
  error?: string;
}): { badge: string; message: string } {
  const { errorCode, httpStatus, error } = input;
  const zh = gt("gate.diag.fail") === "失败";
  const raw = error?.trim() ?? "";
  const hasCleanZh = zh && /[\u4e00-\u9fff]/.test(raw) && !RAW_CODE_RE.test(raw);

  if (httpStatus === 401 || httpStatus === 403) {
    return {
      badge: zh ? "密钥被拒" : `Auth (${httpStatus})`,
      message: hasCleanZh
        ? raw
        : zh
          ? "测试未通过，供应商拒绝了当前密钥。请检查 API Key 是否填错、过期或缺少该模型权限，修改后再测。"
          : "Test failed: the provider rejected the current API key. Check whether it is wrong, expired, or lacks model permissions.",
    };
  }
  if (httpStatus === 404) {
    return {
      badge: zh ? "地址或模型有误" : "Not Found (404)",
      message: hasCleanZh
        ? raw
        : zh
          ? "测试未通过，找不到对应的接口或模型。请核对「接口地址」与「测试模型」名称是否与供应商文档一致。"
          : "Test failed: endpoint or model not found. Verify the endpoint URL and test model name.",
    };
  }
  if (httpStatus === 429 || errorCode === "GATEWAY_RATE_LIMITED" || errorCode === "GATEWAY_QUOTA_EXHAUSTED") {
    return {
      badge: zh ? "限流或额度不足" : "Limited / Quota",
      message: hasCleanZh
        ? raw
        : zh
          ? "测试未通过，供应商当前正在限流或余额不足。请稍后再试，或到供应商后台确认账户余额。"
          : "Test failed: provider is rate-limiting or out of balance. Wait and retry, or check your provider console.",
    };
  }
  if (httpStatus !== undefined && httpStatus >= 500 && httpStatus <= 599) {
    return {
      badge: zh ? `服务端异常 (${httpStatus})` : `Server (${httpStatus})`,
      message: hasCleanZh
        ? raw
        : zh
          ? `测试未通过，供应商服务端暂时异常（HTTP ${httpStatus}）。请稍后再试。`
          : `Test failed: provider server error (HTTP ${httpStatus}). Please try again shortly.`,
    };
  }
  if (errorCode === "GATEWAY_UPSTREAM_TIMEOUT") {
    return {
      badge: zh ? "连接超时" : "Timed Out",
      message: hasCleanZh
        ? raw
        : zh
          ? "测试超时，供应商长时间没有响应。请检查网络或「网络出口」代理设置后再试。"
          : "Connection test timed out. Check your network or egress proxy settings and try again.",
    };
  }
  if (errorCode === "GATEWAY_INVALID_RESPONSE") {
    return {
      badge: zh ? "非 API 响应" : "Invalid API",
      message: hasCleanZh
        ? raw
        : zh
          ? "接口地址返回的不是模型 API 内容（可能是普通网页）。请检查「接口地址」是否填写正确，通常需要包含 /v1 等接口路径。"
          : "The endpoint did not return a valid model API response. Check the endpoint URL (usually includes /v1).",
    };
  }
  if (errorCode === "PROXY_AUTH_FAILED") {
    return {
      badge: zh ? "代理认证失败" : "Proxy Auth",
      message: hasCleanZh
        ? raw
        : zh
          ? "无法连接到供应商服务器，代理认证失败。请前往「网关 → 网络代理」核对代理凭据后再试。"
          : "Proxy authentication failed. Check proxy credentials in Gateway → Network Proxy.",
    };
  }
  if (errorCode === "GATEWAY_UPSTREAM_UNAVAILABLE") {
    return {
      badge: zh ? "无法连接" : "Unreachable",
      message: hasCleanZh
        ? raw
        : zh
          ? "无法连接到供应商服务器。请检查接口地址拼写、网络连接或「网络出口」代理设置后再试。"
          : "Unable to connect to the provider server. Check the URL, network, or egress proxy settings.",
    };
  }
  return {
    badge: httpStatus ? `HTTP ${httpStatus}` : gt("gate.diag.fail"),
    message: hasCleanZh
      ? raw
      : !zh && raw && !RAW_CODE_RE.test(raw)
        ? raw
        : gt("gate.diag.singleFailFallback"),
  };
}

function diagProxyModeLabel(mode?: string): string | undefined {
  if (mode === "direct") return gt("gate.proxyMode.direct");
  if (mode === "default") return gt("gate.proxyMode.global");
  if (mode === "node") return gt("gate.proxyMode.node");
  if (mode === "custom") return gt("gate.proxyMode.dedicated");
  return undefined;
}

export function getDiagColumns(
  gateways: readonly Pick<GatewayListItem, "id" | "name">[] = [],
): readonly DataTableColumn<GatewayDiagnosticEntry>[] {
  const labelById = new Map(gateways.map((gw) => [gw.id, gatewayDisplayName(gw)]));
  const gatewayLabel = (id: string): string => labelById.get(id) ?? (shortGatewayId(id) || id);
  return [
    { key: "ts", header: gt("gate.diag.col.time"), cellClassName: "mono", render: (e) => new Date(e.ts).toLocaleTimeString() },
    {
      key: "gw",
      header: gt("gate.diag.col.gw"),
      cellClassName: "mono",
      render: (e) =>
        e.targetGatewayId && e.targetGatewayId !== e.gatewayId
          ? `${gatewayLabel(e.gatewayId)} → ${gatewayLabel(e.targetGatewayId)}`
          : gatewayLabel(e.gatewayId),
    },
    {
      key: "model",
      header: gt("gate.diag.col.model"),
      cellClassName: "mono",
      render: (e) =>
        e.logicalModel && e.upstreamModel && e.logicalModel !== e.upstreamModel
          ? `${e.logicalModel} → ${e.upstreamModel}`
          : (e.logicalModel ?? e.upstreamModel ?? "—"),
    },
    {
      key: "status",
      header: gt("gate.diag.col.status"),
      cellClassName: "mono",
      render: (e) => {
        const base = e.errorCode ? `${e.httpStatus ?? ""} ${e.errorCode}`.trim() : String(e.httpStatus ?? "—");
        const extras: string[] = [];
        if (e.bridged && e.upstreamProtocol) {
          extras.push(
            `${PROTOCOL_SHORT[e.protocol] ?? e.protocol} → ${PROTOCOL_SHORT[e.upstreamProtocol] ?? e.upstreamProtocol} (${gt("gate.diag.bridgedTag")})`,
          );
        }
        if (e.failoverUsed && e.attemptCount) extras.push(gt("gate.diag.failoverTimes", { n: e.attemptCount }));
        else if (e.attemptCount && e.attemptCount > 1) extras.push(gt("gate.diag.attemptsTimes", { n: e.attemptCount }));
        const pm = diagProxyModeLabel(e.proxyMode);
        if (pm) extras.push(pm);
        const text = extras.length ? `${base} · ${extras.join(" · ")}` : base;
        if (!e.outputLimitWarning) return text;
        return (
          <span className="gate-diag-status-cell">
            <span>{text}</span>
            <StatusBadge tone="waiting" plain>{gt("gate.diag.outputLimitWarn")}</StatusBadge>
          </span>
        );
      },
    },
    { key: "latency", header: gt("gate.diag.col.latency"), cellClassName: "mono", render: (e) => `${e.latencyMs}ms` },
    { key: "origin", header: gt("gate.diag.col.origin"), cellClassName: "mono wrap", render: (e) => e.upstreamOrigin },
  ];
}

function isUnverifiedProbe(r: { ok: boolean; authVerified?: boolean; verificationMode?: string }): boolean {
  return r.ok && (r.authVerified === false || r.verificationMode === "models-public");
}

function isAuthRejectedReachable(r: { ok: boolean; endpointReachable?: boolean; authVerified?: boolean; httpStatus?: number }): boolean {
  if (r.ok) return false;
  if (r.endpointReachable === true && r.authVerified === false) return true;
  return r.httpStatus === 401 || r.httpStatus === 403;
}

export function formatTestResultSummary(
  testResult: GatewayTestResultView,
  locale: string,
): { tone: "ok" | "warn" | "error"; title: string; text: string } {
  const latencyText = `${Math.round(testResult.latencyMs)}ms`;
  const closeParen = locale.toLowerCase().startsWith("zh") ? "）" : ")";
  if (testResult.groupResults) {
    const ingressLabel = testResult.testedIngressProtocol
      ? gt("gate.diag.ingressTag", {
          proto: PROTOCOL_SHORT[testResult.testedIngressProtocol] ?? testResult.testedIngressProtocol,
        })
      : null;
    const hasUnverified = testResult.groupResults.some((r) => r.enabled && isUnverifiedProbe(r));
    if (testResult.ok && (hasUnverified || isUnverifiedProbe(testResult))) {
      return {
        tone: "warn",
        title: `${gt("gate.diag.groupUnverifiedPrefix")}${latencyText}${closeParen}${ingressLabel ? ` · ${ingressLabel}` : ""}`,
        text: testResult.error ?? gt("gate.diag.groupUnverifiedDone"),
      };
    }
    const prefix = testResult.ok ? gt("gate.diag.groupPassPrefix") : gt("gate.diag.groupFailPrefix");
    return {
      tone: testResult.ok ? "ok" : "error",
      title: `${prefix}${latencyText}${closeParen}${ingressLabel ? ` · ${ingressLabel}` : ""}`,
      text: testResult.error ?? gt("gate.diag.groupTestDone"),
    };
  }
  const protoResults = testResult.protocolResults;
  if (protoResults && protoResults.length > 1) {
    const okCount = protoResults.filter((r) => r.ok).length;
    const unverifiedCount = protoResults.filter((r) => isUnverifiedProbe(r)).length;
    if (testResult.ok && unverifiedCount > 0) {
      return {
        tone: "warn",
        title: `${gt("gate.diag.protoUnverifiedTitle", { ok: okCount, total: protoResults.length, unverified: unverifiedCount })}${latencyText}${closeParen}`,
        text: testResult.error ?? gt("gate.diag.protoUnverifiedDone"),
      };
    }
    const prefix = testResult.ok
      ? gt("gate.diag.protoPassTitle", { ok: okCount, total: protoResults.length })
      : gt("gate.diag.protoFailTitle", { ok: okCount, total: protoResults.length });
    return {
      tone: testResult.ok ? "ok" : "error",
      title: `${prefix}${latencyText}${closeParen}`,
      text: testResult.error ?? gt("gate.diag.protoTestDone"),
    };
  }
  const summaryParts = [
    testResult.testedUrl ? gt("gate.diag.testTarget", { url: testResult.testedUrl }) : "",
    testResult.modelUsed
      ? gt("gate.diag.testModel", { model: testResult.modelUsed })
      : testResult.testedUrl.endsWith("/models")
        ? gt("gate.diag.testModelsList")
        : "",
    testResult.httpStatus !== undefined ? `HTTP ${testResult.httpStatus}` : "",
  ].filter(Boolean);
  const latencyPart = `${gt("gate.diag.latencyPrefix")}${latencyText}`;
  const meta = summaryParts.length > 0 ? `${summaryParts.join(" · ")} · ${latencyPart}` : latencyPart;
  if (testResult.ok) {
    if (isUnverifiedProbe(testResult)) {
      return {
        tone: "warn",
        title: gt("gate.diag.singleUnverifiedTitle"),
        text: `${gt("gate.diag.singleUnverifiedDesc")} (${meta})`,
      };
    }
    return {
      tone: "ok",
      title: testResult.authVerified === true ? gt("gate.diag.singleVerifiedTitle") : gt("gate.diag.singlePassTitle"),
      text: meta,
    };
  }
  return {
    tone: "error",
    title: isAuthRejectedReachable(testResult) ? gt("gate.diag.singleAuthFailedTitle") : gt("gate.diag.singleFailTitle"),
    text: `${formatProbeFailureSummary(testResult).message} (${meta})`,
  };
}

export function TestResultDialog({
  testResult,
  onClose,
}: {
  testResult: GatewayTestResultView | null;
  onClose: () => void;
}) {
  const locale = useUiLocale();

  const protocolColumns = useMemo<readonly DataTableColumn<GatewayProtocolTestResult>[]>(
    () => [
      {
        key: "proto",
        header: gt("gate.diag.pcol.proto"),
        cellClassName: "mono",
        render: (r) => PROTOCOL_SHORT[r.protocol] ?? r.protocol,
      },
      {
        key: "result",
        header: gt("gate.diag.rcol.status"),
        render: (r) =>
          isUnverifiedProbe(r) ? (
            <StatusBadge tone="waiting">
              {gt("gate.diag.badgeUnverified")}
            </StatusBadge>
          ) : r.ok ? (
            <StatusBadge tone="ok">
              {r.authVerified === true && r.httpStatus
                ? gt("gate.diag.badgeVerified", { code: r.httpStatus })
                : r.httpStatus
                  ? gt("gate.diag.passHttp", { code: r.httpStatus })
                  : gt("gate.diag.pass")}
            </StatusBadge>
          ) : (
            <StatusBadge tone="error">
              {formatProbeFailureSummary(r).badge}
            </StatusBadge>
          ),
      },
      {
        key: "latency",
        header: gt("gate.diag.rcol.latency"),
        cellClassName: "mono",
        render: (r) => <CountUpMetric value={r.latencyMs} format={(n) => `${Math.round(n)}ms`} />,
      },
      { key: "model", header: gt("gate.diag.rcol.model"), cellClassName: "mono", render: (r) => r.modelUsed ?? "—" },
      {
        key: "detail",
        header: gt("gate.diag.rcol.detail"),
        cellClassName: "wrap",
        render: (r) => (r.ok ? (r.testedUrl || "—") : formatProbeFailureSummary(r).message),
      },
    ],
    [locale],
  );

  const routeColumns = useMemo<readonly DataTableColumn<GatewayRouteTestResult>[]>(
    () => [
      { key: "gw", header: gt("gate.diag.rcol.gw"), cellClassName: "mono", render: (r) => r.gatewayId },
      { key: "model", header: gt("gate.diag.rcol.model"), cellClassName: "mono", render: (r) => r.modelUsed ?? r.model ?? "—" },
      {
        key: "proto",
        header: gt("gate.diag.rcol.proto"),
        render: (r) => {
          if (!r.enabled || !r.upstreamProtocol) return "—";
          return (
            <span className="gate-diag-status-cell">
              <span className="sp-mono">{PROTOCOL_SHORT[r.upstreamProtocol] ?? r.upstreamProtocol}</span>
              <StatusBadge tone={r.protocolBridged ? "idle" : "ok"} plain>
                {r.protocolBridged ? gt("gate.diag.bridgedTag") : gt("gate.diag.nativeTag")}
              </StatusBadge>
            </span>
          );
        },
      },
      {
        key: "result",
        header: gt("gate.diag.rcol.status"),
        render: (r) =>
          !r.enabled ? (
            <StatusBadge tone="idle">{gt("gate.common.disabled")}</StatusBadge>
          ) : isUnverifiedProbe(r) ? (
            <StatusBadge tone="waiting">{gt("gate.diag.badgeUnverified")}</StatusBadge>
          ) : r.ok ? (
            <StatusBadge tone="ok">
              {r.authVerified === true && r.httpStatus
                ? gt("gate.diag.badgeVerified", { code: r.httpStatus })
                : r.httpStatus
                  ? gt("gate.diag.passHttp", { code: r.httpStatus })
                  : gt("gate.diag.pass")}
            </StatusBadge>
          ) : (
            <StatusBadge tone="error">
              {formatProbeFailureSummary(r).badge}
            </StatusBadge>
          ),
      },
      {
        key: "latency",
        header: gt("gate.diag.rcol.latency"),
        cellClassName: "mono",
        render: (r) =>
          r.enabled ? <CountUpMetric value={r.latencyMs} format={(n) => `${Math.round(n)}ms`} /> : "—",
      },
      {
        key: "detail",
        header: gt("gate.diag.rcol.detail"),
        cellClassName: "wrap",
        render: (r) => {
          const text = !r.enabled
            ? gt("gate.diag.skippedDisabled")
            : r.ok
              ? (r.testedUrl ?? "—")
              : formatProbeFailureSummary(r).message;
          if (!r.outputLimitWarning) return text;
          return (
            <span className="gate-diag-status-cell">
              <span>{text}</span>
              <StatusBadge tone="waiting" plain>{gt("gate.diag.outputLimitWarn")}</StatusBadge>
            </span>
          );
        },
      },
    ],
    [locale],
  );

  const protoResults = testResult?.protocolResults;
  const isGroupResult = Boolean(testResult?.groupResults);
  const showProtoTable = Boolean(!isGroupResult && protoResults && protoResults.length > 1);
  const open = Boolean(testResult && (isGroupResult || showProtoTable));
  const protoPassCount = protoResults ? protoResults.filter((r) => r.ok).length : 0;
  const protoUnverifiedCount = protoResults ? protoResults.filter((r) => isUnverifiedProbe(r)).length : 0;
  const groupHasUnverified = Boolean(testResult?.groupResults?.some((r) => r.enabled && isUnverifiedProbe(r)));
  const closeParen = locale.toLowerCase().startsWith("zh") ? "）" : ")";
  const ingressLabel = testResult?.testedIngressProtocol
    ? gt("gate.diag.ingressTag", {
        proto: PROTOCOL_SHORT[testResult.testedIngressProtocol] ?? testResult.testedIngressProtocol,
      })
    : null;

  return (
    <LightDialog
      open={open}
      onClose={onClose}
      size="lg"
      eyebrow={gt("gate.diag.dialogEyebrow")}
      title={isGroupResult ? gt("gate.diag.dialogGroupTitle") : gt("gate.diag.dialogProtoTitle")}
      footer={
        <Button size="small" variant="primary" data-drawer-autofocus="" onClick={onClose}>
          {gt("gate.common.close")}
        </Button>
      }
    >
      {testResult && (
        <div className="gate-test-result" data-test-result-dialog="" aria-live="polite">
          {testResult.groupResults ? (
            <div className="gate-group-test-wrap">
              <Notice
                tone={!testResult.ok ? "error" : groupHasUnverified ? "warn" : "ok"}
                title={
                  <>
                    {!testResult.ok
                      ? gt("gate.diag.groupFailPrefix")
                      : groupHasUnverified
                        ? gt("gate.diag.groupUnverifiedPrefix")
                        : gt("gate.diag.groupPassPrefix")}
                    <CountUpMetric value={testResult.latencyMs} format={(n) => `${Math.round(n)}ms`} />
                    {closeParen}
                    {ingressLabel ? ` · ${ingressLabel}` : ""}
                  </>
                }
                text={testResult.error ?? (groupHasUnverified && testResult.ok ? gt("gate.diag.groupUnverifiedDone") : gt("gate.diag.groupTestDone"))}
              />
              <DataTable
                columns={routeColumns}
                rows={testResult.groupResults}
                rowKey={(r, idx) => `${r.gatewayId}-${r.model ?? ""}-${idx}`}
              />
            </div>
          ) : showProtoTable && protoResults ? (
            <div className="gate-group-test-wrap">
              <Notice
                tone={!testResult.ok ? "error" : protoUnverifiedCount > 0 ? "warn" : "ok"}
                title={
                  <>
                    {!testResult.ok
                      ? gt("gate.diag.protoFailTitle", { ok: protoPassCount, total: protoResults.length })
                      : protoUnverifiedCount > 0
                        ? gt("gate.diag.protoUnverifiedTitle", { ok: protoPassCount, total: protoResults.length, unverified: protoUnverifiedCount })
                        : gt("gate.diag.protoPassTitle", { ok: protoPassCount, total: protoResults.length })}
                    <CountUpMetric value={testResult.latencyMs} format={(n) => `${Math.round(n)}ms`} />
                    {closeParen}
                  </>
                }
                text={testResult.error ?? (protoUnverifiedCount > 0 && testResult.ok ? gt("gate.diag.protoUnverifiedDone") : gt("gate.diag.protoTestDone"))}
              />
              <DataTable
                columns={protocolColumns}
                rows={protoResults}
                rowKey={(r) => r.protocol}
              />
            </div>
          ) : null}
        </div>
      )}
    </LightDialog>
  );
}

export interface DiagnosticsUsageSectionProps {
  className?: string;
  selectedId?: string;
  diagnostics: GatewayDiagnosticEntry[];
  /** Known gateways used to map raw gateway IDs to readable display names. */
  gateways?: readonly Pick<GatewayListItem, "id" | "name">[];
  /** True while the hosting view has not received its initial data yet; renders skeleton rows. */
  loading?: boolean;
  onOpenUsageTab?: (gatewayId?: string) => void;
}

export function DiagnosticsUsageSection({
  className,
  selectedId,
  diagnostics,
  gateways = [],
  loading = false,
  onOpenUsageTab,
}: DiagnosticsUsageSectionProps) {
  const locale = useUiLocale();
  const columns = useMemo(() => getDiagColumns(gateways), [gateways, locale]);

  const visibleDiagnostics = (
    selectedId
      ? diagnostics.filter((d) => d.gatewayId === selectedId || d.targetGatewayId === selectedId)
      : []
  )
    .slice(-10)
    .reverse();

  return (
    <ConfigSectionCard
      className={className}
      title={gt("gate.diag.sectionTitle")}
      subtitle={gt("gate.diag.sectionSub")}
      count={visibleDiagnostics.length}
      actions={
        onOpenUsageTab ? (
          <Button size="small" onClick={() => onOpenUsageTab(selectedId)}>
            {gt("gate.diag.goUsage")}
          </Button>
        ) : undefined
      }
    >
      <DataTable
        columns={columns}
        rows={visibleDiagnostics}
        rowKey={(entry, idx) => `${entry.ts}-${entry.gatewayId}-${idx}`}
        loading={loading}
        loadingRows={3}
        empty={<EmptyState inline text={gt("gate.diag.empty")} />}
      />
    </ConfigSectionCard>
  );
}
