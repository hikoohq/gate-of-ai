import { createElement } from "react";
import type { GatewayEntryKind } from "@hikoo-core/ai-scroll-spec";
import {
  Avatar,
  buildOriginFilterField,
  DualTagStrip,
  originBadgeLabel,
  QuotaInlineBadge,
  SubscriptionExpiryBadge,
  type FilterField,
  type FilterSortOption,
  type FilterState,
  type WorkbenchCardProps,
} from "@hikoo-core/ai-weaver-ui/react";
import type { GatewaySecretRevealResult, ProviderAdapterInfo } from "../../src/contract.js";
import {
  PROTOCOL_SHORT,
  collectGroupNativeProtocols,
  collectProviderCatalogModels,
  formatGatewayProtocolsShort,
  gatewayDisplayName,
  gatewayEndpointUrl,
  gatewayNeedsAttention,
  gatewaySecretRef,
  gatewayTone,
  getProviderEnabledProtocols,
  providerEgressLabel,
  readGatewayEndpoints,
  readGatewayUserTags,
  readGatewayVirtualModels,
  summarizeGroupRoutes,
  type GatewayListItem,
} from "./gateway-draft.js";
import { gt } from "./i18n.js";
import type { NetworkRoutingConfig } from "./network-types.js";
import { buildGroupPoolInlineItems, resolveProviderQuotaView } from "./quota-adapter.js";
import {
  formatGroupQuotaSummaryLabel,
  formatQuotaAmountValue,
  hasPositiveBalance,
  isOutageCooldownHealth,
  resolveQuotaDisplayState,
} from "./quota-presentation.js";

export type RevealApiKeyResult = Extract<GatewaySecretRevealResult, { kind: "apiKey" }>;
export type RevealManagementKeyResult = Extract<GatewaySecretRevealResult, { kind: "managementKey" }>;
export type RevealProxyAuthResult = Omit<Extract<GatewaySecretRevealResult, { kind: "proxy" }>, "id" | "kind">;

function authLabel(mode: string): string {
  if (mode === "api-key") return gt("gate.auth.apiKey");
  if (mode === "subscription") return gt("gate.auth.subscription");
  if (mode === "none") return gt("gate.auth.none");
  return mode;
}

function proxyModeLabel(mode: string): string {
  if (mode === "default") return gt("gate.proxyMode.default");
  if (mode === "node") return gt("gate.proxyMode.node");
  if (mode === "custom") return gt("gate.proxyMode.custom");
  if (mode === "direct") return gt("gate.proxyMode.direct");
  return mode;
}

function strategyShort(strategy: string): string {
  if (strategy === "round-robin") return gt("gate.strategy.short.roundRobin");
  if (strategy === "smart-reset") return gt("gate.strategy.short.smartReset");
  return gt("gate.strategy.short.priority");
}

export function getCatalogSorts(entryKind: GatewayEntryKind): readonly FilterSortOption[] {
  if (entryKind === "group") {
    return [
      { value: "name", label: gt("gate.sort.name") },
      { value: "attention", label: gt("gate.sort.attention") },
      { value: "routes", label: gt("gate.sort.routes") },
    ];
  }
  return [
    { value: "name", label: gt("gate.sort.name") },
    { value: "attention", label: gt("gate.sort.attention") },
    { value: "protocol", label: gt("gate.sort.protocol") },
  ];
}

function shortUpstreamHost(url?: string): string {
  if (!url) return "";
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function providerStatusLabel(gw: GatewayListItem): string {
  const quotaState = resolveQuotaDisplayState(gw.quota, gw.health);
  if (quotaState === "exhausted") return gt("gate.card.status.exhausted");
  if (gw.quota?.errorKind === "auth") return gt("gate.card.status.authError");
  if (quotaState === "rate_limited") {
    const amt = hasPositiveBalance(gw.quota) ? formatQuotaAmountValue(gw.quota) : null;
    return amt ? gt("gate.quota.rateLimitedAmt", { amt }) : gt("gate.card.status.cooldown");
  }
  if (isOutageCooldownHealth(gw.health)) return gt("gate.card.status.outageCooldown");
  if (quotaState === "low") return gt("gate.card.status.lowQuota");
  if (gw.authMode === "none") return gt("gate.card.status.noKey");
  if (gw.authMode === "subscription") {
    return gw.subscriptionAuthorized ? gt("gate.card.status.subAuthed") : gt("gate.card.status.subPending");
  }
  return gw.apiKeyConfigured ? gt("gate.card.status.keySaved") : gt("gate.card.status.keyMissing");
}

export function groupStatusLabel(
  gw: GatewayListItem,
  allGateways: readonly GatewayListItem[],
): string {
  const s = summarizeGroupRoutes(gw, allGateways);
  if (s.enabledCount === 0 || s.readyCount === 0) {
    return formatGroupQuotaSummaryLabel({
      enabledCount: s.enabledCount,
      readyCount: s.readyCount,
      rateLimitedCount: s.rateLimitedCount,
      outageCooldownCount: s.cooldownCount,
      exhaustedCount: s.exhaustedCount,
      unreadyCount: s.unreadyCount,
    });
  }
  if (s.readyCount < s.enabledCount) {
    return gt("gate.card.group.partialOk", { ready: s.readyCount, total: s.enabledCount });
  }
  if (gw.quota?.state === "low") return gt("gate.card.status.lowQuota");
  return s.virtualModelCount > 0
    ? gt("gate.card.group.vmCount", { count: s.exposedModelCount })
    : gt("gate.card.group.routesReady", { count: s.readyCount });
}

export function buildGatewayFilterFields(
  entryKind: GatewayEntryKind,
  items: readonly GatewayListItem[],
  allGateways: readonly GatewayListItem[],
): FilterField[] {
  const protoCounts = new Map<string, number>();
  const tagCounts = new Map<string, number>();
  let localOriginCount = 0;
  let marketOriginCount = 0;
  for (const gw of items) {
    if (entryKind === "provider") {
      for (const proto of getProviderEnabledProtocols(gw)) {
        protoCounts.set(proto, (protoCounts.get(proto) ?? 0) + 1);
      }
    }
    for (const t of readGatewayUserTags(gw)) tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
    if (gw.fromMarket) marketOriginCount += 1;
    else localOriginCount += 1;
  }
  const originField = buildOriginFilterField(localOriginCount, marketOriginCount);
  const fields: FilterField[] = [
    ...(originField ? [originField] : []),
    ...(entryKind === "provider"
      ? [
          {
            id: "protocol",
            label: gt("gate.filter.protocol"),
            options: (["openai-chat", "openai-responses", "anthropic-messages"] as const)
              .filter((p) => protoCounts.has(p))
              .map((p) => ({ value: p, label: PROTOCOL_SHORT[p], count: protoCounts.get(p) })),
          },
        ]
      : []),
  ];

  if (entryKind === "provider") {
    const authCounts = new Map<string, number>();
    const proxyCounts = new Map<string, number>();
    let providerKindCount = 0;
    let externalKindCount = 0;
    let attention = 0;
    for (const gw of items) {
      if (gw.entryKind === "external") {
        externalKindCount += 1;
        authCounts.set(gw.authMode, (authCounts.get(gw.authMode) ?? 0) + 1);
        continue;
      }
      providerKindCount += 1;
      authCounts.set(gw.authMode, (authCounts.get(gw.authMode) ?? 0) + 1);
      const pm = gw.proxy?.mode ?? "default";
      proxyCounts.set(pm, (proxyCounts.get(pm) ?? 0) + 1);
      if (gatewayNeedsAttention(gw, allGateways)) attention += 1;
    }
    if (externalKindCount > 0) {
      fields.push({
        id: "kind",
        label: gt("gate.filter.kind"),
        options: [
          { value: "provider", label: gt("gate.filter.kindProvider"), count: providerKindCount },
          { value: "external", label: gt("gate.filter.kindExternal"), count: externalKindCount },
        ].filter((o) => (o.count ?? 0) > 0),
      });
    }
    fields.push(
      {
        id: "auth",
        label: gt("gate.filter.auth"),
        options: (["api-key", "subscription", "none"] as const)
          .filter((a) => authCounts.has(a))
          .map((a) => ({ value: a, label: authLabel(a), count: authCounts.get(a) })),
      },
      {
        id: "status",
        label: gt("gate.filter.status"),
        options: [
          { value: "ready", label: gt("gate.filter.normal"), count: items.length - attention },
          { value: "attention", label: gt("gate.filter.attention"), count: attention },
        ].filter((o) => (o.count ?? 0) > 0),
      },
      {
        id: "proxy",
        label: gt("gate.filter.egress"),
        options: (["default", "node", "direct", "custom"] as const)
          .filter((pm) => proxyCounts.has(pm))
          .map((pm) => ({ value: pm, label: proxyModeLabel(pm), count: proxyCounts.get(pm) })),
      },
    );
  } else {
    const strategyCounts = new Map<string, number>();
    let customCount = 0;
    let defaultCount = 0;
    let attention = 0;
    for (const gw of items) {
      if (gw.entryKind === "group") {
        customCount += 1;
        const st = gw.strategy ?? "priority";
        strategyCounts.set(st, (strategyCounts.get(st) ?? 0) + 1);
      } else {
        defaultCount += 1;
      }
      if (gatewayNeedsAttention(gw, allGateways)) attention += 1;
    }
    if (customCount > 0 && defaultCount > 0) {
      fields.push({
        id: "groupKind",
        label: gt("gate.filter.groupKind"),
        options: [
          { value: "custom", label: gt("gate.filter.groupKindCustom"), count: customCount },
          { value: "default", label: gt("gate.filter.groupKindDefault"), count: defaultCount },
        ],
      });
    }
    fields.push(
      {
        id: "strategy",
        label: gt("gate.filter.strategy"),
        options: (["priority", "round-robin", "smart-reset"] as const)
          .filter((s) => strategyCounts.has(s))
          .map((s) => ({ value: s, label: strategyShort(s), count: strategyCounts.get(s) })),
      },
      {
        id: "status",
        label: gt("gate.filter.status"),
        options: [
          { value: "ready", label: gt("gate.filter.ready"), count: items.length - attention },
          { value: "attention", label: gt("gate.filter.attention"), count: attention },
        ].filter((o) => (o.count ?? 0) > 0),
      },
    );
  }

  if (tagCounts.size > 0) {
    fields.push({
      id: "tag",
      label: gt("gate.filter.userTags"),
      multiple: true,
      options: Array.from(tagCounts.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([value, count]) => ({ value, label: value, count })),
    });
  }

  return fields.filter((f) => f.options.length > 0);
}

export function filterAndSortGateways(
  items: readonly GatewayListItem[],
  filter: FilterState,
  allGateways: readonly GatewayListItem[],
): GatewayListItem[] {
  const q = filter.query.trim().toLocaleLowerCase();
  const origins = filter.values.origin ?? [];
  const kinds = filter.values.kind ?? [];
  const groupKinds = filter.values.groupKind ?? [];
  const protos = filter.values.protocol ?? [];
  const auths = filter.values.auth ?? [];
  const statuses = filter.values.status ?? [];
  const proxies = filter.values.proxy ?? [];
  const strategies = filter.values.strategy ?? [];
  const tags = filter.values.tag ?? [];

  const matched = items.filter((gw) => {
    if (origins.length > 0 && !origins.includes(gw.fromMarket ? "market" : "local")) return false;
    if (kinds.length > 0) {
      const k = gw.entryKind === "external" ? "external" : "provider";
      if (!kinds.includes(k)) return false;
    }
    if (groupKinds.length > 0) {
      const gk = gw.entryKind === "group" ? "custom" : "default";
      if (!groupKinds.includes(gk)) return false;
    }
    const gwProtos = gw.entryKind === "group" ? collectGroupNativeProtocols(gw, allGateways) : getProviderEnabledProtocols(gw);
    if (protos.length > 0 && !gwProtos.some((p) => protos.includes(p))) return false;
    if (auths.length > 0 && !auths.includes(gw.authMode)) return false;
    if (proxies.length > 0) {
      if (gw.entryKind === "external") return false;
      if (!proxies.includes(gw.proxy?.mode ?? "default")) return false;
    }
    if (strategies.length > 0) {
      const st = gw.entryKind === "group" ? (gw.strategy ?? "priority") : "priority";
      if (!strategies.includes(st)) return false;
    }
    if (statuses.length > 0) {
      const needs = gatewayNeedsAttention(gw, allGateways);
      const key = needs ? "attention" : "ready";
      if (!statuses.includes(key)) return false;
    }
    const gwTags = readGatewayUserTags(gw);
    if (tags.length > 0 && !tags.every((t) => gwTags.includes(t))) return false;
    if (q) {
      const vms = readGatewayVirtualModels(gw);
      const vmText = vms.map((vm) => `${vm.id} ${vm.displayName ?? ""} ${(vm.routes ?? []).map((r) => r.gatewayId).join(" ")}`).join(" ");
      const routeIds = (gw.routes ?? []).map((r) => r.gatewayId).join(" ");
      const epMap = readGatewayEndpoints(gw);
      const epText = epMap
        ? Object.values(epMap)
            .filter((ep) => ep && ep.enabled !== false)
            .map((ep) => `${ep!.upstreamUrl ?? ""} ${ep!.defaultModel ?? ""} ${(ep!.models ?? []).map((m) => m.id).join(" ")}`)
            .join(" ")
        : "";
      const protoHay = gwProtos.map((p) => `${p} ${PROTOCOL_SHORT[p] ?? ""}`).join(" ");
      const endpointText = gatewayEndpointUrl(gw);
      const hay = `${gw.name} ${gw.id} ${gw.description ?? ""} ${endpointText} ${protoHay} ${epText} ${routeIds} ${vmText} ${gwTags.join(" ")}`.toLocaleLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const sort = filter.sort ?? "name";
  return [...matched].sort((a, b) => {
    if (sort === "attention") {
      const da = gatewayNeedsAttention(a, allGateways) ? 0 : 1;
      const db = gatewayNeedsAttention(b, allGateways) ? 0 : 1;
      if (da !== db) return da - db;
    } else if (sort === "protocol") {
      const cmp = (a.protocol ?? "").localeCompare(b.protocol ?? "");
      if (cmp !== 0) return cmp;
    } else if (sort === "routes") {
      const countOf = (gw: GatewayListItem) =>
        gw.entryKind === "group" ? summarizeGroupRoutes(gw, allGateways).enabledCount : 1;
      const diff = countOf(b) - countOf(a);
      if (diff !== 0) return diff;
    }
    return a.name.localeCompare(b.name);
  });
}

export function buildDefaultModelGroupCardProps(
  gw: GatewayListItem,
  allGateways: readonly GatewayListItem[],
  adapters: readonly ProviderAdapterInfo[] = [],
  locale = "zh-CN",
  onSelectQuota?: () => void,
): WorkbenchCardProps {
  const tone = gatewayTone(gw, allGateways);
  const enabledProtos = getProviderEnabledProtocols(gw);
  const protoLabels = enabledProtos.map((p) => PROTOCOL_SHORT[p] ?? p);
  const protoCombined =
    enabledProtos.length > 0 ? formatGatewayProtocolsShort(enabledProtos) : gt("gate.group.anyProtoShort");
  const models = collectProviderCatalogModels(gw);
  const gwTags = readGatewayUserTags(gw);
  const quotaView = resolveProviderQuotaView(gw, adapters, { locale });

  return {
    title: gatewayDisplayName(gw),
    meta: `${gt("gate.defaultGroup.cardMeta")} · ${protoCombined}`,
    leading: createElement(Avatar, {
      name: gatewayDisplayName(gw),
      size: "m",
      tone: "gold",
      status: tone,
    }),
    status: { tone, label: providerStatusLabel(gw) },
    badge: gt("gate.defaultGroup.cardBadge"),
    summary:
      gw.description ||
      (models.length > 0
        ? gt("gate.card.summary.exposed", { list: models.slice(0, 4).map((m) => m.id).join(", ") })
        : gt("gate.defaultGroup.cardPassthroughSummary")),
    composition: createElement(
      "div",
      { className: "gate-card-quota" },
      createElement(QuotaInlineBadge, {
        mode: "single",
        snapshot: quotaView.snapshot,
        emptyLabel: quotaView.emptyLabel,
        hoverSummaryTitle: gatewayDisplayName(gw),
        showHoverCard: true,
        onClick: onSelectQuota,
      }),
      gw.quota?.subscriptionExpiresAt || gw.quota?.subscriptionOverride
        ? createElement(SubscriptionExpiryBadge, {
            subscriptionExpiresAt: gw.quota.subscriptionExpiresAt,
            subscriptionOverride: gw.quota.subscriptionOverride,
            variant: "compact",
          })
        : null,
    ),
    tags: [gt("gate.group.anyProtoShort"), ...protoLabels],
    footer: gwTags.length > 0
      ? createElement(DualTagStrip, { userTags: gwTags, max: 6, nowrap: true })
      : undefined,
    metrics: [
      { label: gt("gate.card.metric.defaultModel"), value: gw.defaultModel || gt("gate.card.metric.autoAgg") },
      {
        label: gt("gate.defaultGroup.cardModelsMetric"),
        value: models.length > 0
          ? gt("gate.card.metric.countUnit", { count: models.length })
          : gt("gate.card.metric.autoAgg"),
      },
    ],
  };
}

export function buildGatewayCardProps(
  gw: GatewayListItem,
  allGateways: readonly GatewayListItem[],
  routing?: NetworkRoutingConfig,
  adapters: readonly ProviderAdapterInfo[] = [],
  locale = "zh-CN",
  onSelectQuota?: () => void,
): WorkbenchCardProps {
  const tone = gatewayTone(gw, allGateways);
  const protoShort = gw.protocol ? (PROTOCOL_SHORT[gw.protocol] ?? gw.protocol) : gt("gate.group.anyProtoShort");
  const gwTags = readGatewayUserTags(gw);

  if (gw.entryKind === "group") {
    const s = summarizeGroupRoutes(gw, allGateways);
    const strat = strategyShort(gw.strategy ?? "priority");
    const vms = readGatewayVirtualModels(gw);
    const exposedNames = vms.filter((vm) => vm.exposed !== false).map((vm) => vm.id);
    const routeList = (gw.routes ?? []).filter((r) => r.enabled !== false).map((r) => r.gatewayId);
    const nativeProtos = collectGroupNativeProtocols(gw, allGateways);
    const nativeTags = nativeProtos.map((p) => PROTOCOL_SHORT[p] ?? p);
    const groupProtoLabel =
      nativeProtos.length > 0 ? formatGatewayProtocolsShort(nativeProtos) : gt("gate.group.anyProtoShort");
    const poolItems = buildGroupPoolInlineItems(gw, allGateways, adapters, { locale });
    return {
      title: gatewayDisplayName(gw),
      meta: vms.length > 0
        ? gt("gate.card.meta.groupVm", {
            proto: groupProtoLabel,
            exposed: exposedNames.length,
            total: vms.length,
            ready: s.readyCount,
            enabled: s.enabledCount,
          })
        : gt("gate.card.meta.groupFlat", {
            proto: groupProtoLabel,
            strategy: strat,
            ready: s.readyCount,
            enabled: s.enabledCount,
          }),
      leading: createElement(Avatar, {
        name: gatewayDisplayName(gw),
        size: "m",
        tone: "seal",
        status: tone,
      }),
      status: { tone, label: groupStatusLabel(gw, allGateways) },
      badge: originBadgeLabel({ fromMarket: gw.fromMarket }),
      summary:
        gw.description ||
        (exposedNames.length
          ? gt("gate.card.summary.exposed", { list: exposedNames.join(", ") })
          : routeList.length
            ? gt("gate.card.summary.enabledRoutes", { list: routeList.join(" → ") })
            : gt("gate.card.summary.noRoutes")),
      composition: createElement(
        "div",
        { className: "gate-card-quota" },
        createElement(QuotaInlineBadge, {
          mode: "pool",
          items: poolItems,
          emptyLabel: gt("gate.card.group.noRoutes"),
          hoverSummaryTitle: gatewayDisplayName(gw),
          showHoverCard: true,
          onClick: onSelectQuota,
        }),
      ),
      tags: [gt("gate.group.anyProtoShort"), ...nativeTags],
      footer: gwTags.length > 0
        ? createElement(DualTagStrip, { userTags: gwTags, max: 6, nowrap: true })
        : undefined,
      metrics: [
        { label: gt("gate.card.metric.readyRoutes"), value: `${s.readyCount}/${s.enabledCount}` },
        {
          label: vms.length > 0 ? gt("gate.card.metric.virtualModels") : gt("gate.card.metric.defaultModel"),
          value: vms.length > 0
            ? gt("gate.card.metric.countUnit", { count: exposedNames.length })
            : (gw.defaultModel || gt("gate.card.metric.autoAgg")),
        },
      ],
    };
  }

  if (gw.entryKind === "external") {
    const endpoint = gatewayEndpointUrl(gw);
    const host = shortUpstreamHost(endpoint);
    const secretRef = gatewaySecretRef(gw);
    const models = Array.isArray(gw.models) ? gw.models : [];
    const keyStatusTag = secretRef ? gt("gate.external.cardKeyShell") : gt("gate.external.noKey");
    const extQuotaView = resolveProviderQuotaView(gw, adapters, { locale });
    return {
      title: gatewayDisplayName(gw),
      meta: [protoShort, host].filter(Boolean).join(" · "),
      leading: createElement(Avatar, {
        name: gatewayDisplayName(gw),
        size: "m",
        tone: "ink",
        status: "info",
      }),
      // D1-7: Keep only one compact kind pill in the single-line card head so gateway names stay readable
      // across EN/ZH × 1120px/390px; key-management status moves to body tags (removing duplicate kind tag).
      badge: gt("gate.filter.kindExternal"),
      summary: gw.description || endpoint || gatewayDisplayName(gw),
      composition: createElement(
        "div",
        { className: "gate-card-quota" },
        createElement(QuotaInlineBadge, {
          mode: "single",
          snapshot: extQuotaView.snapshot,
          emptyLabel: extQuotaView.emptyLabel,
          hoverSummaryTitle: gatewayDisplayName(gw),
          showHoverCard: true,
          onClick: onSelectQuota,
        }),
      ),
      tags: [protoShort, keyStatusTag],
      footer: gwTags.length > 0
        ? createElement(DualTagStrip, { userTags: gwTags, max: 6, nowrap: true })
        : undefined,
      metrics: [
        { label: gt("gate.card.metric.defaultModel"), value: gw.defaultModel || gt("gate.card.metric.unset") },
        {
          label: gt("gate.external.cardModels"),
          value: models.length > 0
            ? gt("gate.card.metric.countUnit", { count: models.length })
            : gt("gate.card.metric.unset"),
        },
      ],
    };
  }

  const enabledProtos = getProviderEnabledProtocols(gw);
  const protoLabels = enabledProtos.map((p) => PROTOCOL_SHORT[p] ?? p);
  const protoCombined = enabledProtos.length > 1 ? formatGatewayProtocolsShort(enabledProtos) : protoShort;
  const host = shortUpstreamHost(gw.upstreamUrl);
  const authText = authLabel(gw.authMode);
  const egressText = providerEgressLabel(gw, routing);
  const quotaView = resolveProviderQuotaView(gw, adapters, { locale });

  return {
    title: gatewayDisplayName(gw),
    meta: [protoCombined, host].filter(Boolean).join(" · "),
    leading: createElement(Avatar, {
      name: gatewayDisplayName(gw),
      size: "m",
      tone: "gold",
      status: tone,
    }),
    status: { tone, label: providerStatusLabel(gw) },
    badge: originBadgeLabel({ fromMarket: gw.fromMarket }),
    summary: gw.description || [gw.upstreamUrl || gatewayDisplayName(gw), egressText].filter(Boolean).join(" · "),
    composition: createElement(
      "div",
      { className: "gate-card-quota" },
      createElement(QuotaInlineBadge, {
        mode: "single",
        snapshot: quotaView.snapshot,
        emptyLabel: quotaView.emptyLabel,
        hoverSummaryTitle: gatewayDisplayName(gw),
        showHoverCard: true,
        onClick: onSelectQuota,
      }),
      gw.quota?.subscriptionExpiresAt || gw.quota?.subscriptionOverride
        ? createElement(SubscriptionExpiryBadge, {
            subscriptionExpiresAt: gw.quota.subscriptionExpiresAt,
            subscriptionOverride: gw.quota.subscriptionOverride,
            variant: "compact",
          })
        : null,
    ),
    tags: [...protoLabels, authText],
    footer: gwTags.length > 0
      ? createElement(DualTagStrip, { userTags: gwTags, max: 6, nowrap: true })
      : undefined,
    metrics: [
      { label: gt("gate.card.metric.defaultModel"), value: gw.defaultModel || gt("gate.card.metric.unset") },
      {
        label: gt("gate.card.metric.cachedModels"),
        value: gw.cachedModelsMeta
          ? gt("gate.card.metric.countUnit", { count: gw.cachedModelsMeta.count })
          : gt("gate.card.metric.notFetched"),
      },
    ],
  };
}
