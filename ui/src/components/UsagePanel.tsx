import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Button,
  UsageDashboard,
  useHostSurface,
  usePaperToast,
  useUiBridge,
  useUiLocale,
  type UnifiedUsageFilters,
  type UnifiedUsageQuery,
  type UsageDashboardActionContext,
  type UsageDashboardDataSource,
  type UsageDimensionGroupBy,
} from "@hikoo-core/ai-weaver-ui/react";
import type {
  GatewayUsageLedgerResult,
  GatewayUsageRange,
  GatewayUsageSummary,
} from "../../../src/contract.js";
import { errorText, type GatewayListItem } from "../gateway-draft.js";
import { gt } from "../i18n.js";
import { UsageBudgetDrawer } from "./UsageBudgetDrawer.js";
import { UsagePricingDrawer } from "./UsagePricingDrawer.js";
import { UsageReportDrawer } from "./UsageReportDrawer.js";

export interface UsagePanelProps {
  gateways?: readonly GatewayListItem[];
  selectedGatewayId?: string;
  showAll: boolean;
  onToggleShowAll?: (showAll: boolean) => void;
  initialWorkspaceId?: string;
  initialGroupBy?: UsageDimensionGroupBy;
  initialRange?: GatewayUsageRange;
  jumpSeq?: number;
  refreshSeq: number;
  onStatus: (text: string, isError?: boolean) => void;
}

function toDimensionGroupBy(value: UnifiedUsageQuery["groupBy"]): UsageDimensionGroupBy {
  return value && value !== "detail" ? value : "model";
}

function extractFilters(query: UnifiedUsageQuery): UnifiedUsageFilters {
  return {
    ...(query.workspaceId ? { workspaceId: query.workspaceId } : {}),
    ...(query.workspacePath ? { workspacePath: query.workspacePath } : {}),
    ...(query.memberId ? { memberId: query.memberId } : {}),
    ...(query.identityId ? { identityId: query.identityId } : {}),
    ...(query.accountId ? { accountId: query.accountId } : {}),
    ...(query.targetId ? { targetId: query.targetId } : {}),
    ...(query.model ? { model: query.model } : {}),
    ...(query.externalKeyId ? { externalKeyId: query.externalKeyId } : {}),
  };
}

export function UsagePanel({
  gateways = [],
  selectedGatewayId,
  showAll,
  onToggleShowAll,
  initialWorkspaceId,
  initialGroupBy,
  initialRange,
  jumpSeq = 0,
  refreshSeq,
  onStatus,
}: UsagePanelProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const surface = useHostSurface();
  const toast = usePaperToast();

  const [latestSummary, setLatestSummary] = useState<GatewayUsageSummary | null>(null);
  const [activeQuery, setActiveQuery] = useState<UnifiedUsageQuery>({
    source: "gateway",
    range: initialRange ?? (initialWorkspaceId ? "90d" : "7d"),
    groupBy: initialGroupBy ?? (initialWorkspaceId ? "member" : "model"),
  });
  const [localRefreshSeq, setLocalRefreshSeq] = useState(0);
  const [resetting, setResetting] = useState(false);
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [pricingOpen, setPricingOpen] = useState(false);
  const [budgetOpen, setBudgetOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);

  const scopedGatewayId = !showAll && selectedGatewayId ? selectedGatewayId : undefined;

  useEffect(() => {
    setConfirmingReset(false);
  }, [refreshSeq, scopedGatewayId]);

  const initialFilters = useMemo<UnifiedUsageFilters | undefined>(
    () => (initialWorkspaceId ? { workspaceId: initialWorkspaceId } : undefined),
    [initialWorkspaceId],
  );

  const dataSource = useMemo<UsageDashboardDataSource<GatewayUsageSummary>>(
    () => ({
      fetchSummary: async (query) => {
        if (!bridge) throw new Error(gt("gate.host.unavailableTitle"));
        return bridge.invoke<GatewayUsageSummary>("gateway.usage.summary", {
          ...query,
          source: "gateway",
        });
      },
      fetchLedger: async (query) => {
        if (!bridge) throw new Error(gt("gate.host.unavailableTitle"));
        return bridge.invoke<GatewayUsageLedgerResult>("gateway.usage.ledger", {
          ...query,
          source: "gateway",
        });
      },
    }),
    [bridge],
  );

  const handleReset = useCallback(async () => {
    if (!bridge || resetting) return;
    setResetting(true);
    try {
      await bridge.invoke("gateway.usage.reset", scopedGatewayId ? { gatewayId: scopedGatewayId } : {});
      setConfirmingReset(false);
      setLocalRefreshSeq((seq) => seq + 1);
      const resetMsg = scopedGatewayId
        ? gt("gate.usage.resetOneMsg", { id: scopedGatewayId })
        : gt("gate.usage.resetAllMsg");
      onStatus(resetMsg);
      toast.push({ tone: "ok", text: resetMsg });
    } catch (err) {
      const msg = errorText(err);
      onStatus(msg, true);
      toast.push({ tone: "error", text: msg });
    } finally {
      setResetting(false);
    }
  }, [bridge, onStatus, resetting, scopedGatewayId, toast]);

  const handleOpenGlobalUsage = useCallback(() => {
    if (!bridge || surface === "standalone") return;
    void bridge
      .invoke("shell.navigate", { pageId: "written-usage", section: "usage" })
      .catch((err) => onStatus(errorText(err), true));
  }, [bridge, onStatus, surface]);

  const renderHeaderActions = useCallback(
    (ctx: UsageDashboardActionContext<GatewayUsageSummary>) => {
      const budget = ctx.summary?.budgetStatus ?? latestSummary?.budgetStatus;
      return (
        <>
          {onToggleShowAll && (
            <label className="sp-check">
              <input
                type="checkbox"
                checked={showAll}
                onChange={(event) => onToggleShowAll(event.target.checked)}
              />
              <span>{gt("gate.usage.showAll")}</span>
            </label>
          )}
          {surface !== "standalone" && (
            <Button
              size="small"
              variant="quiet"
              data-action="open-global-usage"
              disabled={!bridge}
              title={gt("gate.usage.btn.globalLedgerTitle")}
              onClick={handleOpenGlobalUsage}
            >
              <span>{gt("gate.usage.btn.globalLedger")}</span>
            </Button>
          )}
          <Button
            size="small"
            data-action="open-budget"
            disabled={!bridge}
            onClick={() => setBudgetOpen(true)}
          >
            {budget?.alertLevel === "over"
              ? gt("gate.usage.btn.budgetOver")
              : budget?.alertLevel === "warn"
                ? gt("gate.usage.btn.budgetWarn")
                : gt("gate.usage.btn.budget")}
          </Button>
          <Button size="small" data-action="open-pricing" disabled={!bridge} onClick={() => setPricingOpen(true)}>
            {gt("gate.usage.btn.pricing")}
          </Button>
          <Button
            size="small"
            data-action="open-report"
            disabled={!bridge || !ctx.validCustom || Boolean(ctx.error)}
            onClick={() => {
              setActiveQuery(ctx.query);
              setReportOpen(true);
            }}
          >
            {gt("gate.usage.btn.report")}
          </Button>
          {confirmingReset ? (
            <>
              <Button
                size="small"
                variant="danger"
                data-action="confirm-reset-usage"
                busy={resetting}
                onClick={() => void handleReset()}
              >
                {scopedGatewayId ? gt("gate.usage.btn.confirmResetOne") : gt("gate.usage.btn.confirmResetAll")}
              </Button>
              <Button size="small" disabled={resetting} onClick={() => setConfirmingReset(false)}>
                {gt("gate.common.cancel")}
              </Button>
            </>
          ) : (
            <Button
              size="small"
              data-action="reset-usage"
              disabled={!bridge || resetting}
              onClick={() => setConfirmingReset(true)}
            >
              {gt("gate.usage.btn.reset")}
            </Button>
          )}
        </>
      );
    },
    [
      bridge,
      confirmingReset,
      handleOpenGlobalUsage,
      handleReset,
      latestSummary?.budgetStatus,
      onToggleShowAll,
      resetting,
      scopedGatewayId,
      showAll,
      surface,
    ],
  );

  const reportFilters = useMemo(() => extractFilters(activeQuery), [activeQuery]);

  return (
    <div className="gate-usage-panel" id="gate-usage-panel">
      <UsageDashboard<GatewayUsageSummary>
        perspective="gateway"
        dataSource={dataSource}
        initialRange={initialRange}
        initialGroupBy={initialGroupBy}
        initialFilters={initialFilters}
        scopedGatewayId={scopedGatewayId}
        jumpSeq={jumpSeq}
        refreshSeq={refreshSeq + localRefreshSeq}
        headerActions={renderHeaderActions}
        onQueryChange={setActiveQuery}
        onSummaryLoaded={setLatestSummary}
        onStatus={onStatus}
      />

      <UsageBudgetDrawer
        open={budgetOpen}
        status={latestSummary?.budgetStatus}
        onClose={() => setBudgetOpen(false)}
        onSaved={() => {
          setLocalRefreshSeq((n) => n + 1);
          const msg = gt("gate.usage.budgetSaved");
          onStatus(msg);
          toast.push({ tone: "ok", text: msg });
        }}
      />

      <UsagePricingDrawer
        open={pricingOpen}
        gateways={gateways}
        onClose={() => setPricingOpen(false)}
        onSaved={() => {
          setLocalRefreshSeq((n) => n + 1);
          const msg = gt("gate.usage.pricingSavedMsg");
          onStatus(msg);
          toast.push({ tone: "ok", title: gt("gate.usage.pricingSavedTitle"), text: msg });
        }}
      />

      <UsageReportDrawer
        open={reportOpen}
        range={activeQuery.range ?? "7d"}
        fromDate={activeQuery.range === "custom" ? activeQuery.fromDate : undefined}
        toDate={activeQuery.range === "custom" ? activeQuery.toDate : undefined}
        groupBy={toDimensionGroupBy(activeQuery.groupBy)}
        scopedGatewayId={scopedGatewayId}
        filters={reportFilters}
        onClose={() => setReportOpen(false)}
        onStatus={onStatus}
      />
    </div>
  );
}
