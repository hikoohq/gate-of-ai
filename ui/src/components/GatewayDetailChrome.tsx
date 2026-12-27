import type { ComponentProps } from "react";
import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import {
  Button,
  Notice,
  PropList,
  QuotaInlineBadge,
  StatusBadge,
  type PageSaveBarDirtySection,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  PROTOCOL_SHORT,
  type GatewayDraft,
  type GatewayListItem,
  type GatewayModelInUseReference,
  type GatewaySection,
  type summarizeGroupRoutes,
} from "../gateway-draft.js";
import type { buildGroupPoolInlineItems } from "../quota-adapter.js";
import { gt } from "../i18n.js";

type PropItem = ComponentProps<typeof PropList>["items"][number];

export interface GatewayDetailNoticesProps {
  groupExternalBlocked: boolean;
  groupExternalBlockedMessage: string;
  modelInUseReferences?: readonly GatewayModelInUseReference[];
  onOpenIdentity?: (identityId: string) => void;
}

export function GatewayDetailNotices({
  groupExternalBlocked,
  groupExternalBlockedMessage,
  modelInUseReferences = [],
  onOpenIdentity,
}: GatewayDetailNoticesProps) {
  if (!groupExternalBlocked && modelInUseReferences.length === 0) return null;
  const uniqueIdentities: Array<{ identityId: string; name: string }> = [];
  const seenIdentity = new Set<string>();
  for (const ref of modelInUseReferences) {
    if (seenIdentity.has(ref.identityId)) continue;
    seenIdentity.add(ref.identityId);
    uniqueIdentities.push({ identityId: ref.identityId, name: ref.name });
  }
  const refSummary = modelInUseReferences
    .map((ref) => gt("gate.group.modelInUseNoticeItem", { model: ref.modelId, identity: ref.name }))
    .join(" · ");
  return (
    <div className="gate-inspector-notices">
      {groupExternalBlocked && <Notice tone="error" text={groupExternalBlockedMessage} />}
      {modelInUseReferences.length > 0 && (
        <Notice
          tone="error"
          title={gt("gate.group.modelInUseNoticeTitle")}
          text={refSummary}
          actions={
            onOpenIdentity ? (
              <>
                {uniqueIdentities.map((ident) => (
                  <Button
                    key={ident.identityId}
                    size="small"
                    variant="quiet"
                    onClick={() => onOpenIdentity(ident.identityId)}
                  >
                    {gt("gate.group.modelInUseRebindBtn", { identity: ident.name })}
                  </Button>
                ))}
              </>
            ) : undefined
          }
        />
      )}
    </div>
  );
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
        ) : groupSummary.exposedWithoutRouteCount > 0 ? (
          <StatusBadge tone={groupSummary.readyCount > 0 ? "waiting" : "error"}>
            {gt("gate.detail.prop.groupVmMissingRoute", { count: groupSummary.exposedWithoutRouteCount })}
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
