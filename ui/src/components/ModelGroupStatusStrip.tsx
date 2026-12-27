import type { ComponentProps } from "react";
import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import { QuotaInlineBadge, StatusBadge, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import type { GatewayRuntimeStatus } from "../../../src/contract.js";
import { collectGroupModelIds } from "../external-config-model.js";
import { PROTOCOL_SHORT, resolveGroupModelNativeProtocols, type GatewayListItem } from "../gateway-draft.js";
import { gt } from "../i18n.js";
import { GroupExportKeysSection } from "./GroupExportKeysSection.js";

export interface ModelGroupSummarySnapshot {
  enabledCount: number;
  readyCount: number;
  virtualModelCount: number;
  exposedModelCount: number;
  exposedWithoutRouteCount?: number;
}

export interface ModelGroupStatusStripProps {
  selected: GatewayListItem;
  detailId: string;
  groupSummary: ModelGroupSummarySnapshot | null | undefined;
  groupPoolInlineItems: ComponentProps<typeof QuotaInlineBadge>["items"];
  groupNativeProtos: readonly GatewayProtocol[];
}

export function ModelGroupStatusStrip({
  selected,
  detailId,
  groupSummary,
  groupPoolInlineItems,
  groupNativeProtos,
}: ModelGroupStatusStripProps) {
  useUiLocale();
  return (
    <div className="gate-group-status-strip" data-gate-group-status-strip="true">
      <span className="gate-group-status-item">
        {!groupSummary ? (
          <StatusBadge tone="idle">{gt("gate.detail.prop.pendingSave")}</StatusBadge>
        ) : groupSummary.enabledCount === 0 ? (
          <StatusBadge tone="error">{gt("gate.card.group.noRoutes")}</StatusBadge>
        ) : (groupSummary.exposedWithoutRouteCount ?? 0) > 0 ? (
          <StatusBadge tone={groupSummary.readyCount > 0 ? "waiting" : "error"}>
            {gt("gate.detail.prop.groupVmMissingRoute", { count: groupSummary.exposedWithoutRouteCount! })}
          </StatusBadge>
        ) : groupSummary.readyCount === groupSummary.enabledCount ? (
          <StatusBadge tone="ok">
            {groupSummary.virtualModelCount > 0
              ? gt("gate.detail.prop.groupVmReady", {
                  exposed: groupSummary.exposedModelCount,
                  ready: groupSummary.readyCount,
                  enabled: groupSummary.enabledCount,
                })
              : gt("gate.detail.prop.groupReady", {
                  ready: groupSummary.readyCount,
                  enabled: groupSummary.enabledCount,
                })}
          </StatusBadge>
        ) : groupSummary.readyCount > 0 ? (
          <StatusBadge tone="waiting">
            {gt("gate.detail.prop.groupReady", {
              ready: groupSummary.readyCount,
              enabled: groupSummary.enabledCount,
            })}
          </StatusBadge>
        ) : (
          <StatusBadge tone="error">
            {gt("gate.detail.prop.groupNone", { enabled: groupSummary.enabledCount })}
          </StatusBadge>
        )}
      </span>
      <span className="gate-group-status-sep" aria-hidden="true">·</span>
      <span className="gate-group-status-item">
        <QuotaInlineBadge
          mode="pool"
          items={groupPoolInlineItems}
          emptyLabel={gt("gate.card.group.noRoutes")}
          hoverSummaryTitle={selected.name || selected.id}
          showHoverCard
        />
      </span>
      {groupNativeProtos.length > 0 && (
        <>
          <span className="gate-group-status-sep" aria-hidden="true">·</span>
          <span className="gate-group-status-item gate-proto-badges-row">
            {groupNativeProtos.map((p) => (
              <StatusBadge key={p} tone="idle" plain>
                {PROTOCOL_SHORT[p] ?? p}
              </StatusBadge>
            ))}
          </span>
        </>
      )}
      <span className="gate-group-status-sep" aria-hidden="true">·</span>
      <span className="gate-group-status-item gate-group-status-id sp-selectable">{detailId}</span>
    </div>
  );
}

export interface ModelGroupExportTabPanelProps {
  selected: GatewayListItem;
  allGateways: readonly GatewayListItem[];
  active: boolean;
  proxyStatus: GatewayRuntimeStatus;
  onJumpPortConfig: () => void;
  onStatus: (text: string, isError?: boolean) => void;
}

export function ModelGroupExportTabPanel({
  selected,
  allGateways,
  active,
  proxyStatus,
  onJumpPortConfig,
  onStatus,
}: ModelGroupExportTabPanelProps) {
  const groupAvailableModels = collectGroupModelIds(selected, allGateways);
  const preferredDefault =
    selected.defaultModel && groupAvailableModels.includes(selected.defaultModel)
      ? selected.defaultModel
      : (groupAvailableModels[0] ?? selected.defaultModel);
  const defaultModelNativeProtos = resolveGroupModelNativeProtocols(selected, allGateways, preferredDefault);
  return (
    <GroupExportKeysSection
      groupId={selected.id}
      groupName={selected.name}
      routeNativeProtocols={defaultModelNativeProtos}
      defaultModel={preferredDefault}
      availableModels={groupAvailableModels}
      active={active}
      proxyStatus={proxyStatus}
      onJumpPortConfig={onJumpPortConfig}
      onStatus={onStatus}
    />
  );
}
