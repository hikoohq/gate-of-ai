import type { ComponentProps } from "react";
import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import {
  Notice,
  PropList,
  QuotaInlineBadge,
  StatusBadge,
  type LockedPreviewItem,
  type PageSaveBarDirtySection,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  PROTOCOL_SHORT,
  type GatewayDraft,
  type GatewayListItem,
  type GatewaySection,
  type summarizeGroupRoutes,
} from "../gateway-draft.js";
import type { buildGroupPoolInlineItems } from "../quota-adapter.js";
import { gt } from "../i18n.js";

type PropItem = ComponentProps<typeof PropList>["items"][number];

export interface GatewayDetailNoticesProps {
  groupExternalBlocked: boolean;
  groupExternalBlockedMessage: string;
}

export function GatewayDetailNotices({
  groupExternalBlocked,
  groupExternalBlockedMessage,
}: GatewayDetailNoticesProps) {
  if (!groupExternalBlocked) return null;
  return (
    <div className="gate-inspector-notices">
      <Notice tone="error" text={groupExternalBlockedMessage} />
    </div>
  );
}

export function buildGatewayLockedItems(isGroup: boolean): LockedPreviewItem[] {
  return isGroup
    ? [
        { id: "group-health", title: gt("gate.detail.locked.group.health.title"), description: gt("gate.detail.locked.group.health.desc") },
        { id: "group-diag", title: gt("gate.detail.locked.group.diag.title"), description: gt("gate.detail.locked.group.diag.desc") },
        { id: "group-market", title: gt("gate.detail.locked.group.market.title"), description: gt("gate.detail.locked.group.market.desc") },
      ]
    : [
        { id: "provider-auth", title: gt("gate.detail.locked.provider.auth.title"), description: gt("gate.detail.locked.provider.auth.desc") },
        { id: "provider-quota", title: gt("gate.detail.locked.provider.quota.title"), description: gt("gate.detail.locked.provider.quota.desc") },
        { id: "provider-diag", title: gt("gate.detail.locked.provider.diag.title"), description: gt("gate.detail.locked.provider.diag.desc") },
      ];
}

export function buildGatewayDirtySections(params: {
  creating: boolean;
  isGroup: boolean;
  authMode: GatewayDraft["authMode"];
  sectionDirty: Record<GatewaySection, boolean>;
  onSelectSubTab: (tab: "conn" | "routing" | "meta") => void;
}): PageSaveBarDirtySection[] {
  const { creating, isGroup, authMode, sectionDirty, onSelectSubTab } = params;
  if (creating) return [];
  const out: PageSaveBarDirtySection[] = [];
  if (isGroup) {
    if (sectionDirty.groupBasic) out.push({ id: "groupBasic", label: gt("gate.group.card1.title") });
    if (sectionDirty.groupRoutes) out.push({ id: "groupRoutes", label: gt("gate.group.card2.title") });
    if (sectionDirty.groupFailover) out.push({ id: "groupFailover", label: gt("gate.group.card3.title") });
    if (sectionDirty.tags) out.push({ id: "tags", label: gt("gate.detail.tags.title") });
    return out;
  }
  if (sectionDirty.connBasic) out.push({ id: "connBasic", label: gt("gate.conn.card1.title"), onJump: () => onSelectSubTab("conn") });
  if (sectionDirty.connAuth) out.push({ id: "connAuth", label: gt("gate.conn.card2.title"), onJump: () => onSelectSubTab("conn") });
  if (sectionDirty.models) {
    out.push({
      id: "models",
      label: authMode === "subscription" ? gt("gate.models.card.title") : gt("gate.proto.cardTitle"),
      onJump: () => onSelectSubTab("conn"),
    });
  }
  if (sectionDirty.proxy) out.push({ id: "proxy", label: gt("gate.proxySec.title"), onJump: () => onSelectSubTab("routing") });
  if (sectionDirty.headers) out.push({ id: "headers", label: gt("gate.proto.sharedHeadersTitle"), onJump: () => onSelectSubTab("routing") });
  if (sectionDirty.tags) out.push({ id: "tags", label: gt("gate.detail.tags.title"), onJump: () => onSelectSubTab("meta") });
  return out;
}

export function buildGatewayPropItems(params: {
  isGroup: boolean;
  creating: boolean;
  selected?: GatewayListItem;
  draft: Pick<GatewayDraft, "protocol">;
  detailId: string;
  enabledProtos: readonly GatewayProtocol[];
  groupNativeProtos: readonly GatewayProtocol[];
  groupSummary?: ReturnType<typeof summarizeGroupRoutes>;
  groupPoolInlineItems: ReturnType<typeof buildGroupPoolInlineItems>;
}): PropItem[] {
  const {
    isGroup,
    creating,
    selected,
    draft,
    detailId,
    enabledProtos,
    groupNativeProtos,
    groupSummary,
    groupPoolInlineItems,
  } = params;

  if (isGroup) {
    const groupQuotaItem: PropItem = {
      label: gt("gate.detail.prop.quota"),
      value:
        creating || !selected ? (
          <StatusBadge tone="idle">{gt("gate.quota.saveFirst")}</StatusBadge>
        ) : (
          <QuotaInlineBadge
            mode="pool"
            items={groupPoolInlineItems}
            emptyLabel={gt("gate.card.group.noRoutes")}
            hoverSummaryTitle={selected.name || selected.id}
            showHoverCard
          />
        ),
    };
    return [
      { label: gt("gate.detail.prop.type"), value: <StatusBadge tone="ok">{gt("gate.common.group")}</StatusBadge> },
      { label: gt("gate.group.propIngress"), value: gt("gate.group.anyProtoDesc") },
      ...(groupNativeProtos.length > 0
        ? [
            {
              label: gt("gate.group.propUpstreamProtos"),
              value: (
                <span className="gate-proto-badges-row">
                  {groupNativeProtos.map((p) => (
                    <StatusBadge key={p} tone="ok">{PROTOCOL_SHORT[p] ?? p}</StatusBadge>
                  ))}
                </span>
              ),
            },
          ]
        : []),
      {
        label: gt("gate.detail.prop.routeStatus"),
        value: creating || !groupSummary ? (
          <StatusBadge tone="idle">{gt("gate.detail.prop.pendingSave")}</StatusBadge>
        ) : groupSummary.enabledCount === 0 ? (
          <StatusBadge tone="error">{gt("gate.card.group.noRoutes")}</StatusBadge>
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
        ),
      },
      groupQuotaItem,
      { label: gt("gate.detail.prop.id"), value: detailId, mono: true },
      { label: gt("gate.detail.prop.entry"), value: gt("gate.detail.prop.entryVal") },
    ];
  }

  return [
    {
      label: enabledProtos.length > 1 ? gt("gate.proto.propEnabled") : gt("gate.detail.prop.proto"),
      value:
        enabledProtos.length > 1 ? (
          <span className="gate-proto-badges-row">
            {enabledProtos.map((p) => (
              <StatusBadge key={p} tone="ok">
                {PROTOCOL_SHORT[p] ?? p}
                {p === draft.protocol ? ` · ${gt("gate.proto.primaryTag")}` : ""}
              </StatusBadge>
            ))}
          </span>
        ) : (
          draft.protocol
        ),
      mono: enabledProtos.length <= 1,
    },
    {
      label: gt("gate.detail.prop.credIso"),
      value: creating || !selected ? (
        <StatusBadge tone="idle">{gt("gate.detail.prop.pendingSave")}</StatusBadge>
      ) : selected.authMode === "none" ? (
        <StatusBadge tone="ok">{gt("gate.detail.prop.noKeyLocal")}</StatusBadge>
      ) : selected.authMode === "subscription" ? (
        selected.subscriptionAuthorized ? (
          <StatusBadge tone="ok">{gt("gate.detail.prop.subAuthed")}</StatusBadge>
        ) : (
          <StatusBadge tone="waiting">{gt("gate.detail.prop.subPending")}</StatusBadge>
        )
      ) : selected.apiKeyConfigured ? (
        <StatusBadge tone="ok">{gt("gate.detail.prop.vaultSaved")}</StatusBadge>
      ) : (
        <StatusBadge tone="waiting">{gt("gate.detail.prop.keyPending")}</StatusBadge>
      ),
    },
    { label: gt("gate.detail.prop.id"), value: detailId, mono: true },
    { label: gt("gate.detail.prop.entry"), value: gt("gate.detail.prop.entryVal") },
  ];
}
