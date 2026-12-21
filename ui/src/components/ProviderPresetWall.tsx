import { useId, useMemo, useState } from "react";
import type { ProviderQuotaMode } from "@hikoo-core/ai-law-contracts";
import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import {
  Button,
  ConfigSectionCard,
  PaperSegmented,
  StatusBadge,
  useUiLocale,
  type PaperSegmentedOption,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  formatProviderAdapterDisplayName,
  type ProviderAdapterInfo,
  type SubscriptionTargetInfo,
} from "../gateway-draft.js";
import { gt } from "../i18n.js";

const PROTOCOL_BADGE: Record<GatewayProtocol, string> = {
  "openai-chat": "Chat",
  "openai-responses": "Responses",
  "anthropic-messages": "Anthropic",
};

type PresetFilter = "all" | "custom" | "balance" | "headers" | "regions" | "local";
export type ProviderSourceMode = "api" | "subscription";

function quotaModeShort(mode?: ProviderQuotaMode): string | null {
  if (mode === "balance-api") return gt("gate.adapter.quota.balanceApi");
  if (mode === "rate-limit-headers") return gt("gate.adapter.quota.rateHeaders");
  if (mode === "manual-only") return gt("gate.adapter.quota.manualOnly");
  return null;
}

function hostPreview(rawUrl?: string, fallback = ""): string {
  const raw = rawUrl?.trim();
  if (!raw) return fallback;
  try {
    const parsed = new URL(raw);
    const path = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname.replace(/\/+$/, "") : "";
    return `${parsed.host}${path}`;
  } catch {
    return raw;
  }
}

function matchesFilter(adapter: ProviderAdapterInfo, filter: PresetFilter): boolean {
  if (filter === "all") return true;
  if (filter === "custom") return adapter.source === "local";
  if (filter === "balance") return adapter.quotaMode === "balance-api" || adapter.capabilities.queryQuota;
  if (filter === "headers") return adapter.quotaMode === "rate-limit-headers";
  if (filter === "regions") return Boolean(adapter.regionalEndpoints && adapter.regionalEndpoints.length > 1);
  if (filter === "local") return adapter.defaultAuthMode === "none";
  return true;
}

export interface ProviderPresetWallProps {
  adapters: readonly ProviderAdapterInfo[];
  selectedAdapterId: string;
  sourceMode?: ProviderSourceMode;
  subscriptionTargets?: readonly SubscriptionTargetInfo[];
  selectedSubscriptionTarget?: string;
  onSelectSourceMode?: (mode: ProviderSourceMode) => void;
  onSelectSubscriptionTarget?: (targetId: string) => void;
  onSelectPreset: (adapterId: string) => void;
  onCreateLocalAdapter?: () => void;
}

export function ProviderPresetWall({
  adapters,
  selectedAdapterId,
  sourceMode = "api",
  subscriptionTargets = [],
  selectedSubscriptionTarget = "",
  onSelectSourceMode,
  onSelectSubscriptionTarget,
  onSelectPreset,
  onCreateLocalAdapter,
}: ProviderPresetWallProps) {
  const locale = useUiLocale();
  const idPrefix = useId();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<PresetFilter>("all");

  const hasSubscriptionTargets = subscriptionTargets.length > 0;
  const showSourceSwitch = Boolean(onSelectSourceMode && (hasSubscriptionTargets || sourceMode === "subscription"));
  const isSubscriptionMode = sourceMode === "subscription";

  const counts = useMemo(() => ({
    all: adapters.length,
    custom: adapters.filter((a) => matchesFilter(a, "custom")).length,
    balance: adapters.filter((a) => matchesFilter(a, "balance")).length,
    headers: adapters.filter((a) => matchesFilter(a, "headers")).length,
    regions: adapters.filter((a) => matchesFilter(a, "regions")).length,
    local: adapters.filter((a) => matchesFilter(a, "local")).length,
  }), [adapters]);

  const effectiveFilter: PresetFilter = filter === "custom" && counts.custom === 0 ? "all" : filter;

  const visibleAdapters = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    const matched = adapters.filter((adapter) => {
      if (!matchesFilter(adapter, effectiveFilter)) return false;
      if (!q) return true;
      const regions = (adapter.regionalEndpoints ?? []).map((r) => `${r.label} ${r.upstreamUrl}`).join(" ");
      const protos = adapter.supportedProtocols.map((p) => `${p} ${PROTOCOL_BADGE[p] ?? ""}`).join(" ");
      const customExtra = adapter.source === "local" ? `${gt("gate.adapter.customTag")} custom local` : "";
      const displayName = formatProviderAdapterDisplayName(adapter);
      const hay = `${displayName} ${adapter.name} ${adapter.id} ${adapter.description ?? ""} ${adapter.defaultUpstreamUrl ?? ""} ${protos} ${regions} ${customExtra}`.toLocaleLowerCase();
      return hay.includes(q);
    });
    const customList = matched.filter((a) => a.source === "local");
    const restList = matched.filter((a) => a.source !== "local");
    return [...customList, ...restList];
  }, [adapters, effectiveFilter, locale, query]);

  const sourceOptions = useMemo<readonly PaperSegmentedOption<ProviderSourceMode>[]>(() => {
    void locale;
    return [
      { value: "api", label: gt("gate.source.tabApi"), count: adapters.length },
      { value: "subscription", label: gt("gate.source.tabSub"), count: subscriptionTargets.length },
    ];
  }, [adapters.length, locale, subscriptionTargets.length]);

  if (adapters.length === 0 && subscriptionTargets.length === 0) return null;

  const selected = !isSubscriptionMode ? adapters.find((item) => item.id === selectedAdapterId) : undefined;
  const selectedSub = isSubscriptionMode
    ? subscriptionTargets.find((item) => item.targetId === selectedSubscriptionTarget)
    : undefined;
  const isOpenCode = Boolean(selected?.id.toLowerCase().includes("opencode"));
  const isNoKey = selected?.defaultAuthMode === "none";
  const showToolbar = adapters.length > 8;

  const allFilterChips: ReadonlyArray<{ id: PresetFilter; label: string; count: number }> = [
    { id: "all", label: gt("gate.presetWall.filter.all"), count: counts.all },
    { id: "custom", label: gt("gate.presetWall.filter.custom"), count: counts.custom },
    { id: "balance", label: gt("gate.presetWall.filter.balance"), count: counts.balance },
    { id: "headers", label: gt("gate.presetWall.filter.headers"), count: counts.headers },
    { id: "regions", label: gt("gate.presetWall.filter.regions"), count: counts.regions },
    { id: "local", label: gt("gate.presetWall.filter.local"), count: counts.local },
  ];
  const filterChips = allFilterChips.filter((chip) => chip.id === "all" || chip.count > 0);

  return (
    <ConfigSectionCard
      className="gate-preset-wall-card"
      title={showSourceSwitch ? gt("gate.source.title") : gt("gate.presetWall.title")}
      count={isSubscriptionMode ? subscriptionTargets.length : visibleAdapters.length}
      badge={
        isSubscriptionMode ? (
          selectedSub ? (
            <StatusBadge tone="ok" plain>{selectedSub.displayName}</StatusBadge>
          ) : undefined
        ) : selected ? (
          <StatusBadge tone="ok" plain>{formatProviderAdapterDisplayName(selected)}</StatusBadge>
        ) : undefined
      }
    >
      {showSourceSwitch && onSelectSourceMode && (
        <div className="gate-source-switch-row" data-source-wall-mode={sourceMode}>
          <PaperSegmented<ProviderSourceMode>
            idPrefix={`${idPrefix}-src`}
            ariaLabel={gt("gate.source.aria")}
            value={sourceMode}
            options={sourceOptions}
            onChange={onSelectSourceMode}
          />
          {isSubscriptionMode && (
            <p className="gate-source-switch-hint">{gt("gate.source.subHint")}</p>
          )}
        </div>
      )}

      {isSubscriptionMode ? (
        <div className="gate-sub-wall-section" data-source-panel="subscription">
          {subscriptionTargets.length === 0 ? (
            <p className="gate-preset-wall-empty">{gt("gate.sub.targetNone")}</p>
          ) : (
            <div className="gate-sub-wall-grid" role="group" aria-label={gt("gate.sub.targetAria")}>
              {subscriptionTargets.map((target) => {
                const isSelected = target.targetId === selectedSubscriptionTarget;
                const protoText = target.protocols.map((p) => PROTOCOL_BADGE[p] ?? p).join(" / ");
                const endpointText = hostPreview(target.baseUrl, target.targetId);
                return (
                  <button
                    key={target.targetId}
                    type="button"
                    className={`gate-preset-tile${isSelected ? " is-selected" : ""}`}
                    data-subscription-preset-id={target.targetId}
                    aria-pressed={isSelected}
                    title={`${target.displayName} · ${protoText} · ${target.baseUrl}`}
                    onClick={() => onSelectSubscriptionTarget?.(target.targetId)}
                  >
                    <span className="gate-preset-tile-head">
                      <span className="gate-preset-tile-title-wrap">
                        <span className="gate-preset-tile-name">{target.displayName}</span>
                        <span className="gate-adapter-source-pill">{gt("gate.source.subBadge")}</span>
                      </span>
                      <span className="gate-preset-tile-proto">{protoText}</span>
                    </span>
                    <span className="gate-preset-tile-foot">
                      <span className="gate-preset-tile-host">{endpointText}</span>
                      <span className="gate-preset-tile-cap">OAuth</span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {selectedSub && (
            <p className="gate-sub-wall-note" role="status">
              {gt("gate.source.subSelectedNote", { name: selectedSub.displayName })}
            </p>
          )}
        </div>
      ) : (
        <div data-source-panel="api">
          {(showToolbar || onCreateLocalAdapter) && (
            <div className="gate-preset-toolbar">
              <div className="gate-preset-search-row">
                {showToolbar && (
                  <input
                    type="search"
                    className="sp-input gate-preset-search"
                    value={query}
                    placeholder={gt("gate.presetWall.searchPh", { count: adapters.length })}
                    aria-label={gt("gate.presetWall.searchPh", { count: adapters.length })}
                    onChange={(event) => setQuery(event.target.value)}
                  />
                )}
                {onCreateLocalAdapter && (
                  <Button
                    size="small"
                    variant="quiet"
                    data-action="preset-wall-new-adapter"
                    onClick={onCreateLocalAdapter}
                  >
                    {gt("gate.presetWall.newCustomBtn")}
                  </Button>
                )}
              </div>
              {showToolbar && (
                <div className="gate-preset-filters" role="group" aria-label={gt("gate.presetWall.aria")}>
                  {filterChips.map((chip) => {
                    const active = effectiveFilter === chip.id;
                    return (
                      <button
                        key={chip.id}
                        type="button"
                        className={`gate-preset-filter-chip${active ? " is-active" : ""}`}
                        data-preset-filter={chip.id}
                        aria-pressed={active}
                        onClick={() => setFilter(chip.id)}
                      >
                        <span>{chip.label}</span>
                        <span className="gate-preset-filter-count">{chip.count}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {visibleAdapters.length === 0 ? (
            <p className="gate-preset-wall-empty">{gt("gate.presetWall.empty")}</p>
          ) : (
            <div className="gate-preset-wall-grid" role="group" aria-label={gt("gate.presetWall.aria")}>
              {visibleAdapters.map((adapter) => {
                const isSelected = adapter.id === selectedAdapterId;
                const primaryProto = adapter.supportedProtocols[0];
                const protoTag =
                  adapter.defaultAuthMode === "none"
                    ? gt("gate.presetWall.noKey")
                    : adapter.supportedProtocols.length > 1
                      ? gt("gate.presetWall.protoCount", { count: adapter.supportedProtocols.length })
                      : (primaryProto ? (PROTOCOL_BADGE[primaryProto] ?? primaryProto) : adapter.id);
                const endpointText = hostPreview(adapter.defaultUpstreamUrl, adapter.id);
                const quotaTag = quotaModeShort(adapter.quotaMode);
                const regionCount = adapter.regionalEndpoints?.length ?? 0;
                const displayName = formatProviderAdapterDisplayName(adapter);
                const tooltipParts = [
                  displayName,
                  adapter.supportedProtocols.map((p) => PROTOCOL_BADGE[p] ?? p).join(" / "),
                  quotaTag,
                  regionCount > 1 ? gt("gate.presetWall.regionCount", { count: regionCount }) : null,
                  adapter.defaultUpstreamUrl ?? adapter.id,
                ].filter(Boolean);
                return (
                  <button
                    key={adapter.id}
                    type="button"
                    className={`gate-preset-tile${isSelected ? " is-selected" : ""}`}
                    data-preset-id={adapter.id}
                    aria-pressed={isSelected}
                    title={tooltipParts.join(" · ")}
                    onClick={() => onSelectPreset(adapter.id)}
                  >
                    <span className="gate-preset-tile-head">
                      <span className="gate-preset-tile-title-wrap">
                        <span className="gate-preset-tile-name">{displayName}</span>
                        {adapter.source === "local" && (
                          <span className="gate-adapter-source-pill">{gt("gate.adapter.customTag")}</span>
                        )}
                      </span>
                      <span className="gate-preset-tile-proto">{protoTag}</span>
                    </span>
                    <span className="gate-preset-tile-foot">
                      <span className="gate-preset-tile-host">{endpointText}</span>
                      {quotaTag && (
                        <span className={`gate-preset-tile-cap${adapter.quotaMode === "balance-api" ? " is-balance" : ""}`}>
                          {quotaTag}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {selected && (
            <p className="gate-preset-wall-note" role="status">
              {isOpenCode
                ? gt("gate.presetWall.noteOpenCode", { name: formatProviderAdapterDisplayName(selected) })
                : isNoKey
                  ? gt("gate.presetWall.noteNoKey", { name: formatProviderAdapterDisplayName(selected) })
                  : gt("gate.presetWall.noteApiKey", { name: formatProviderAdapterDisplayName(selected) })}
            </p>
          )}
        </div>
      )}
    </ConfigSectionCard>
  );
}
