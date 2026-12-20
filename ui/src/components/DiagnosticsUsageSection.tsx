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
} from "../../../src/contract.js";
import { PROTOCOL_SHORT, gatewayDisplayName, shortGatewayId, type GatewayListItem } from "../gateway-draft.js";
import { gt } from "../i18n.js";
import {
  formatProbeFailureSummary,
  formatTestResultSummary,
  isNoAuthProbe,
  isUnverifiedProbe,
  type GatewayTestResultView,
} from "../probe-summary.js";

export { formatProbeFailureSummary, formatTestResultSummary, type GatewayTestResultView };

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
          isNoAuthProbe(r) ? (
            <StatusBadge tone="ok">
              {r.httpStatus ? gt("gate.diag.badgeNoAuth", { code: r.httpStatus }) : gt("gate.diag.badgeNoAuthPlain")}
            </StatusBadge>
          ) : isUnverifiedProbe(r) ? (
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
          ) : isNoAuthProbe(r) ? (
            <StatusBadge tone="ok">
              {r.httpStatus ? gt("gate.diag.badgeNoAuth", { code: r.httpStatus }) : gt("gate.diag.badgeNoAuthPlain")}
            </StatusBadge>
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
