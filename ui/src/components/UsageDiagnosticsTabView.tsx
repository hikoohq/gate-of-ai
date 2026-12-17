import { useEffect, useId, useMemo, useState } from "react";
import {
  Button,
  ConfigSectionCard,
  DataTable,
  EmptyState,
  Field,
  Select,
  StatusBadge,
  useUiLocale,
  type UsageDimensionGroupBy,
} from "@hikoo-core/ai-weaver-ui/react";
import type { GatewayRuntimeStatus, GatewayUsageRange } from "../../../src/contract.js";
import type { GatewayListItem } from "../gateway-draft.js";
import { gt } from "../i18n.js";
import { getDiagColumns } from "./DiagnosticsUsageSection.js";
import { UsagePanel } from "./UsagePanel.js";

export interface UsageDiagnosticsTabViewProps {
  gateways: GatewayListItem[];
  proxyStatus: GatewayRuntimeStatus;
  initialGatewayId?: string;
  initialWorkspaceId?: string;
  initialGroupBy?: UsageDimensionGroupBy;
  initialRange?: GatewayUsageRange;
  jumpSeq?: number;
  usageRefreshSeq: number;
  refreshing: boolean;
  /** True until the initial gateway list response arrives; renders skeleton rows instead of empty states. */
  initialLoading?: boolean;
  onRefresh: () => void;
  onStatus: (text: string, isError?: boolean) => void;
}

export function UsageDiagnosticsTabView({
  gateways,
  proxyStatus,
  initialGatewayId,
  initialWorkspaceId,
  initialGroupBy,
  initialRange,
  jumpSeq = 0,
  usageRefreshSeq,
  refreshing,
  initialLoading = false,
  onRefresh,
  onStatus,
}: UsageDiagnosticsTabViewProps) {
  const locale = useUiLocale();
  const selectId = useId();
  const [scopedId, setScopedId] = useState<string>(initialGatewayId ?? "__all__");

  useEffect(() => {
    if (!jumpSeq) return;
    setScopedId(initialGatewayId ?? "__all__");
  }, [initialGatewayId, jumpSeq]);

  const diagColumns = useMemo(() => getDiagColumns(gateways), [gateways, locale]);

  const options = useMemo(
    () => [
      { value: "__all__", label: gt("gate.usage.scopeAll", { count: gateways.length }) },
      ...gateways.map((gw) => ({
        value: gw.id,
        label: gt("gate.usage.scopeItem", {
          name: gw.name,
          kind: gw.entryKind === "group" ? gt("gate.common.group") : gt("gate.common.provider"),
          id: gw.id,
        }),
      })),
    ],
    [gateways, locale],
  );

  const effectiveId =
    scopedId !== "__all__" && gateways.some((g) => g.id === scopedId) ? scopedId : "__all__";
  const showAll = effectiveId === "__all__";
  const selectedGatewayId = showAll ? undefined : effectiveId;

  const visibleDiagnostics = useMemo(() => {
    const all = proxyStatus.diagnostics ?? [];
    const filtered = showAll
      ? all
      : all.filter((d) => d.gatewayId === selectedGatewayId || d.targetGatewayId === selectedGatewayId);
    return filtered.slice(-50).reverse();
  }, [proxyStatus.diagnostics, selectedGatewayId, showAll]);

  return (
    <div className="paper-scroll-body gate-page-scroll">
      <div className="gate-page-inner">
        <div className="gate-usage-header-bar">
          <Field label={gt("gate.usage.scopeLabel")} htmlFor={selectId}>
            <Select
              id={selectId}
              ariaLabel={gt("gate.usage.scopeLabel")}
              value={effectiveId}
              options={options}
              onChange={setScopedId}
            />
          </Field>
          <div className="gate-usage-header-status">
            {proxyStatus.running ? (
              <StatusBadge tone="ok">{gt("gate.usage.runningBadge")}</StatusBadge>
            ) : (
              <StatusBadge tone="error">{gt("gate.usage.stoppedBadge")}</StatusBadge>
            )}
            <span className="sp-meta sp-mono">
              {gt("gate.usage.activeLeases", {
                leases: proxyStatus.activeLeases,
                inFlight: proxyStatus.inFlight,
              })}
            </span>
            <Button size="small" busy={refreshing} onClick={onRefresh}>
              <svg className="icon" aria-hidden="true"><use href="#i-refresh" /></svg>
              <span>{gt("gate.common.refresh")}</span>
            </Button>
          </div>
        </div>

        <ConfigSectionCard
          title={gt("gate.usage.obsCardTitle")}
          subtitle={gt("gate.usage.obsCardSub")}
        >
          <UsagePanel
            gateways={gateways}
            selectedGatewayId={selectedGatewayId}
            showAll={showAll}
            initialWorkspaceId={initialWorkspaceId}
            initialGroupBy={initialGroupBy}
            initialRange={initialRange}
            jumpSeq={jumpSeq}
            refreshSeq={usageRefreshSeq}
            onStatus={onStatus}
          />
        </ConfigSectionCard>

        <ConfigSectionCard
          title={gt("gate.usage.diagCardTitle")}
          subtitle={gt("gate.usage.diagCardSub")}
          count={visibleDiagnostics.length}
        >
          <DataTable
            columns={diagColumns}
            rows={visibleDiagnostics}
            rowKey={(entry, idx) => `${entry.ts}-${entry.gatewayId}-${idx}`}
            loading={initialLoading || refreshing}
            empty={
              <EmptyState
                inline
                text={showAll ? gt("gate.usage.diagEmptyAll") : gt("gate.usage.diagEmptyOne")}
              />
            }
          />
        </ConfigSectionCard>
      </div>
    </div>
  );
}
