import type { GatewayGroupStrategy, GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import {
  formatGatewayProtocolsShort,
  isUnobservedQuotaTimestamp,
  type QuotaDisplaySnapshot,
  type QuotaDisplayState,
  type QuotaInlinePoolItem,
  type QuotaPoolMatrixRow,
  type QuotaUnsupportedReason,
  type StatusTone,
} from "@hikoo-core/ai-weaver-ui/react";
import type { GatewayQuotaSnapshot, ProviderAdapterInfo } from "../../src/contract.js";
import {
  getProviderEnabledProtocols,
  hasMixedRouteProtocolsForModel,
  isProviderCredentialReady,
  readGatewayVirtualModels,
  resolveAdapterConsoleUrl,
  resolveProviderRouteProtocol,
  routeSupportsModelUi,
  type GatewayListItem,
  type RouteRow,
} from "./gateway-draft.js";
import { gt } from "./i18n.js";
import {
  clearExpiredPeriodicQuota,
  formatProviderOutageGuidance,
  formatProviderQuotaGuidance,
  formatQuotaAmountValue,
  formatQuotaShortLabel,
  formatRecoveryEta,
  hasPositiveBalance,
  isHardExhaustedHealth,
  isOutageCooldownHealth,
  isPeriodicQuotaWindowUi,
  isProviderHardExhausted,
  isProviderRateLimited,
  isSafeHttpsUrl,
  resolveOutageCooldownMs,
  resolveQuotaDisplayState,
  resolveRateLimitRecoveryMs,
} from "./quota-presentation.js";

export interface ProviderQuotaView {
  snapshot: QuotaDisplaySnapshot | null;
  canRefresh: boolean;
  sourceLabel?: string;
  emptyLabel?: string;
}

function resolveEffectiveProviderAdapter(
  gw: Pick<GatewayListItem, "adapter" | "upstreamUrl"> | undefined,
  adapters: readonly ProviderAdapterInfo[],
): ProviderAdapterInfo | undefined {
  if (!gw) return undefined;
  if (gw.adapter) {
    const byId = adapters.find((a) => a.id === gw.adapter);
    if (byId) return byId;
  }
  const rawUrl = gw.upstreamUrl?.trim();
  if (!rawUrl) return undefined;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return adapters.find((a) => {
      if (!a.defaultUpstreamUrl) return false;
      try {
        return new URL(a.defaultUpstreamUrl).hostname.toLowerCase() === host;
      } catch {
        return false;
      }
    });
  } catch {
    return undefined;
  }
}

export function canQueryProviderQuota(
  gw: GatewayListItem | undefined,
  adapters: readonly ProviderAdapterInfo[],
): boolean {
  if (!gw || gw.entryKind === "group" || gw.entryKind === "external") return false;
  if (!isProviderCredentialReady(gw)) return false;
  const adapter = resolveEffectiveProviderAdapter(gw, adapters);
  return Boolean(adapter?.capabilities.queryQuota);
}

const BREAKDOWN_EN_LABELS: Readonly<Record<string, string>> = {
  "赠金": "Granted",
  "充值": "Topped up",
  "钱包余额": "Wallet balance",
  "现金余额": "Cash balance",
  "代金券": "Voucher",
  "Key 限额余量": "Key limit remaining",
  "账户总余额": "Account balance",
};

function localizeBalanceBreakdown(
  breakdown: GatewayQuotaSnapshot["balanceBreakdown"],
  locale: string,
): GatewayQuotaSnapshot["balanceBreakdown"] {
  if (!breakdown?.length || locale.toLowerCase().startsWith("zh")) return breakdown;
  return breakdown.map((item) => {
    const raw = item.label?.trim() ?? "";
    const mapped =
      BREAKDOWN_EN_LABELS[raw] ??
      (raw && !/[\u4e00-\u9fff]/.test(raw)
        ? raw
        : item.kind === "key-limit"
          ? "Key limit remaining"
          : item.kind === "account-credits"
            ? "Account balance"
            : item.kind === "grant"
              ? "Granted"
              : item.kind === "cash"
                ? "Cash balance"
                : "Balance");
    return { ...item, label: mapped };
  });
}

const BACKEND_EN_EXACT: Readonly<Record<string, string>> = {
  "上游未返回可用的额度信息。": "Upstream returned no usable quota data.",
  "上游当前不可用，余额仍有剩余。": "Upstream is currently unavailable, though remaining balance is non-zero.",
  "MiniMax 账户余额不足。": "Insufficient MiniMax account balance.",
  "MiniMax Token Plan 鉴权失败：请确认使用订阅套餐 Key 且国内(.com)/国际(.io)区一致（普通按量 Key 不支持该查询接口）。":
    "MiniMax Token Plan authentication failed: verify a subscription Token Plan key and matching .com / .io region (pay-as-you-go keys are not supported).",
  "后付费账户（按量计费）": "Postpaid account (pay-as-you-go)",
  "余额接口已退役，请在供应商控制台查看余额。": "Balance endpoint retired; check balance in the provider console.",
  "上游余额接口已退役。": "Upstream balance endpoint has been retired.",
  "本次余额查询失败。": "Balance query failed.",
  "未找到供应商适配器。": "Provider adapter not found.",
  "OpenCode Go 需要受权 API Key。": "OpenCode Go requires an authorized API Key.",
  "上游拒绝余额查询，请核对 API Key。": "Upstream rejected the balance query; verify the API Key.",
  "上游暂时无法查询余额，请稍后再试。": "Upstream balance query temporarily unavailable; try again later.",
  "本次余额查询受限，请稍后再试。": "Balance query rate-limited; try again later.",
  "上游额度响应超过 64 KiB。": "Upstream quota response exceeded 64 KiB.",
  "上游返回了网页，请核对供应商地址。": "Upstream returned an HTML page; verify the provider URL.",
  "上游未返回有效的余额 JSON。": "Upstream did not return valid balance JSON.",
  "适配器返回的额度信息无效。": "Adapter returned invalid quota data.",
  "余额查询中断，请检查网络后再试。": "Balance query interrupted; check network and retry.",
  "无法准备余额查询。": "Unable to prepare balance query.",
  "上游额度已耗尽": "Upstream quota exhausted.",
  "上游额度已耗尽。": "Upstream quota exhausted.",
};

export function localizeBackendQuotaMessage(message: string | undefined, locale: string): string | undefined {
  if (!message) return undefined;
  const trimmed = message.trim();
  if (!trimmed || locale.toLowerCase().startsWith("zh")) return trimmed;

  const exact = BACKEND_EN_EXACT[trimmed];
  if (exact) return exact;

  // Compound prefix: "刷新余额失败：<inner>"
  if (trimmed.startsWith("刷新余额失败：")) {
    const inner = localizeBackendQuotaMessage(trimmed.slice("刷新余额失败：".length), locale) ?? "Unknown error.";
    return `Balance refresh failed: ${inner}`;
  }

  // Compound suffix: "<inner>显示上次成功查询的余额。"
  if (trimmed.endsWith("显示上次成功查询的余额。")) {
    const base = trimmed.slice(0, -"显示上次成功查询的余额。".length).trim();
    const localizedBase = base ? localizeBackendQuotaMessage(base, locale) : "Balance query failed.";
    return `${localizedBase} Showing last successful balance.`;
  }

  // Parameterized patterns from src/quota.ts
  const noLimit = trimmed.match(/^无单 Key 限额（已用 \$([^）]+)）$/);
  if (noLimit) return `No per-key limit (used $${noLimit[1]})`;

  const httpStatus = trimmed.match(/^上游返回 HTTP (\d+)。?$/);
  if (httpStatus) return `Upstream returned HTTP ${httpStatus[1]}.`;

  return trimmed;
}

function resolveQuotaSourceLabel(source?: GatewayQuotaSnapshot["source"]): string | undefined {
  if (source === "adapter-query") return gt("gate.quota.source.api");
  if (source === "response-header") return gt("gate.quota.source.headers");
  if (source === "runtime-error") return gt("gate.quota.source.runtime");
  return undefined;
}

function unsupportedModeReason(adapter?: ProviderAdapterInfo): QuotaUnsupportedReason {
  if (adapter?.quotaMode === "rate-limit-headers") return "rate-limit-headers";
  if (adapter?.quotaMode === "manual-only") return "manual-only";
  return "runtime-only";
}

function unsupportedModeShortLabel(reason: QuotaUnsupportedReason): string {
  if (reason === "retired") return gt("gate.quota.retiredBadge");
  if (reason === "rate-limit-headers") return gt("gate.quota.mode.rateLimitHeaders");
  if (reason === "manual-only") return gt("gate.quota.mode.consoleOnly");
  if (reason === "external-readonly") return gt("gate.quota.externalReadonly");
  if (reason === "not-queried") return gt("gate.quota.notQueried");
  return gt("gate.quota.runtimeOnly");
}

function hasMeasuredQuotaData(quota?: GatewayQuotaSnapshot): boolean {
  if (!quota) return false;
  if (quota.errorKind) return true;
  if (quota.windows && quota.windows.length > 0) return true;
  if (typeof quota.remaining === "number" && Number.isFinite(quota.remaining)) return true;
  if (quota.balanceBreakdown && quota.balanceBreakdown.length > 0) return true;
  if (quota.state === "ok" || quota.state === "low" || quota.state === "rate_limited" || quota.state === "exhausted") {
    return true;
  }
  return Boolean(quota.message?.trim());
}

/**
 * Concise single-line compact label for tight pills (390px cards & 1440px matrix cells)
 * so critical dollar amounts ($18.00 / $68.40) are never clipped behind long prefixes.
 */
function formatCompactBadgeOverride(
  state: "rate_limited" | "exhausted",
  quota: GatewayQuotaSnapshot | undefined,
  health: GatewayListItem["health"],
  nowMs: number,
  locale: string,
): string {
  const zh = locale.toLowerCase().startsWith("zh");
  const amount = formatQuotaAmountValue(quota);
  if (state === "rate_limited") {
    if (amount && hasPositiveBalance(quota)) {
      return zh ? `限流 · ${amount}` : `Limited · ${amount}`;
    }
    return formatQuotaShortLabel(quota, health, nowMs);
  }
  if (amount && hasPositiveBalance(quota)) {
    return zh ? `已用完 · 原余额 ${amount}` : `Exhausted · prev ${amount}`;
  }
  return zh ? "额度已用完" : "Exhausted";
}

export function resolveProviderQuotaView(
  gw: GatewayListItem,
  adapters: readonly ProviderAdapterInfo[],
  options: { nowMs?: number; locale?: string } = {},
): ProviderQuotaView {
  const { nowMs = Date.now(), locale = "zh-CN" } = options;

  if (gw.entryKind === "external") {
    const guidance = gt("gate.quota.externalReadonlyGuidance");
    return {
      snapshot: {
        scope: "gateway",
        scopeId: gw.id,
        state: "unsupported",
        unsupportedReason: "external-readonly",
        guidance,
      },
      canRefresh: false,
      emptyLabel: gt("gate.quota.externalReadonly"),
    };
  }

  const effectiveAdapter = resolveEffectiveProviderAdapter(gw, adapters);
  const canRefresh = canQueryProviderQuota(gw, adapters);
  const health = gw.health;
  // Pre-project elapsed periodic windows so multi-window snapshots (e.g. MiniMax text-5h reset
  // while video-7d stays 0%) keep accurate text-priority state inside shared projectQuotaForDisplay.
  const quota = clearExpiredPeriodicQuota(gw.quota, nowMs);
  const effectiveState = resolveQuotaDisplayState(quota, health, nowMs);
  const rawConsoleUrl = quota?.consoleUrl ?? resolveAdapterConsoleUrl(effectiveAdapter, gw.upstreamUrl);
  const consoleUrl = isSafeHttpsUrl(rawConsoleUrl) ? rawConsoleUrl : undefined;
  const measured = hasMeasuredQuotaData(quota);

  let unsupportedReason: QuotaUnsupportedReason | undefined;
  if (quota?.errorKind === "retired") {
    unsupportedReason = "retired";
  } else if (effectiveState === "unsupported") {
    unsupportedReason = unsupportedModeReason(effectiveAdapter);
  } else if (
    effectiveState !== "rate_limited" &&
    effectiveState !== "exhausted" &&
    effectiveState !== "ok" &&
    effectiveState !== "low" &&
    !measured
  ) {
    unsupportedReason = canRefresh ? "not-queried" : unsupportedModeReason(effectiveAdapter);
  }

  const guidance =
    effectiveState === "rate_limited" || effectiveState === "exhausted"
      ? formatProviderQuotaGuidance(gw.name || gw.id, quota, health, nowMs)
      : isOutageCooldownHealth(health, nowMs)
        ? formatProviderOutageGuidance(gw.name || gw.id, health, nowMs)
        : undefined;

  const isRateLimited = effectiveState === "rate_limited";
  const isHardExhausted =
    effectiveState === "exhausted" &&
    (isHardExhaustedHealth(health) || quota?.source === "runtime-error");
  const rateLimitRecoveryMs = isRateLimited ? resolveRateLimitRecoveryMs(quota, health, nowMs) : undefined;
  const hasPeriodicWindow = Boolean(quota?.windows?.some((w) => isPeriodicQuotaWindowUi(w, quota.source)));
  const effectiveResetsAt = isRateLimited
    ? (rateLimitRecoveryMs !== undefined ? new Date(nowMs + rateLimitRecoveryMs).toISOString() : quota?.resetsAt)
    : isHardExhausted && !hasPeriodicWindow
      ? undefined
      : quota?.resetsAt;

  // Keep statusLabel strictly for bespoke overrides so normal windows & balances keep
  // QuotaInlineBadge's mini progress bar and QuotaMetricGrid's native non-duplicated badge.
  const statusLabel =
    isRateLimited
      ? formatCompactBadgeOverride("rate_limited", quota, health, nowMs, locale)
      : isHardExhausted && hasPositiveBalance(quota)
        ? formatCompactBadgeOverride("exhausted", quota, health, nowMs, locale)
        : unsupportedReason
          ? unsupportedModeShortLabel(unsupportedReason)
          : undefined;

  const localizedMsg = localizeBackendQuotaMessage(quota?.message, locale);
  const contradictoryExhausted = Boolean(
    isRateLimited && localizedMsg && /已耗尽|exhausted/i.test(localizedMsg),
  );
  // For rate_limited, place rich ETA guidance in `message` (QuotaMetricGrid's amber callout)
  // and omit duplicate `guidance`.
  const cleanedMessage = isRateLimited
    ? (guidance ?? (localizedMsg && !contradictoryExhausted && localizedMsg !== statusLabel ? localizedMsg : undefined))
    : localizedMsg && !contradictoryExhausted && localizedMsg !== statusLabel && localizedMsg !== guidance
      ? localizedMsg
      : undefined;
  const effectiveGridGuidance = isRateLimited ? undefined : guidance;

  const resolvedState: QuotaDisplayState = effectiveState ?? (canRefresh ? "unknown" : "unsupported");
  const filteredWindows =
    isHardExhausted && quota?.windows
      ? quota.windows.filter((w) => isPeriodicQuotaWindowUi(w, quota.source))
      : quota?.windows;
  const localizedBreakdown = localizeBalanceBreakdown(quota?.balanceBreakdown, locale);

  // Never show synthetic "Just updated" / "Last succeeded Just updated" on unqueried placeholders
  // or first-time transient/parse failures that have no real prior observation.
  const hasPriorData = Boolean(
    quota &&
      (quota.stale ||
        (typeof quota.remaining === "number" && Number.isFinite(quota.remaining)) ||
        (quota.windows && quota.windows.length > 0) ||
        (quota.balanceBreakdown && quota.balanceBreakdown.length > 0)),
  );
  const hideCheckedAt =
    unsupportedReason === "not-queried" ||
    isUnobservedQuotaTimestamp(quota?.checkedAt) ||
    Boolean(quota?.errorKind && !hasPriorData);

  const baseRest = quota
    ? (() => {
        const {
          resetsAt: _oldReset,
          cooldownUntil: _oldCooldown,
          message: _oldMsg,
          consoleUrl: _oldUrl,
          windows: _oldWindows,
          source: _oldSource,
          balanceBreakdown: _oldBreakdown,
          remaining: _oldRemaining,
          limit: _oldLimit,
          checkedAt: _oldCheckedAt,
          ...rest
        } = quota;
        return rest;
      })()
    : {};

  // Shared projectQuotaForDisplay treats (source === "runtime-error" && state === "exhausted")
  // as a legacy 2-minute transient 429 retry. Gateway separates 429 into "rate_limited",
  // so hard exhaustion must not inherit a synthetic 2-minute countdown or auto-recover.
  const projectedSource =
    resolvedState === "exhausted" && quota?.source === "runtime-error"
      ? "adapter-query"
      : quota?.source;
  const effectiveCooldownUntil = isHardExhausted ? undefined : quota?.cooldownUntil;

  // For hard 402 exhaustion, omit current `remaining`/`limit`/`balanceBreakdown` so
  // QuotaMetricGrid never labels stale historical balance as "Available Balance" (J2 / R2 / UX-2).
  // Historical balance remains clearly documented in `statusLabel` and `guidance`.
  const includeCurrentBalance = !isHardExhausted;

  const snapshot: QuotaDisplaySnapshot | null =
    quota || effectiveState || unsupportedReason
      ? {
          ...baseRest,
          scope: "gateway",
          scopeId: gw.id,
          state: resolvedState,
          ...(projectedSource ? { source: projectedSource } : {}),
          ...(!hideCheckedAt && quota?.checkedAt ? { checkedAt: quota.checkedAt } : {}),
          ...(includeCurrentBalance && typeof quota?.remaining === "number" ? { remaining: quota.remaining } : {}),
          ...(includeCurrentBalance && typeof quota?.limit === "number" ? { limit: quota.limit } : {}),
          ...(includeCurrentBalance && localizedBreakdown?.length ? { balanceBreakdown: localizedBreakdown } : {}),
          ...(filteredWindows && filteredWindows.length > 0 ? { windows: filteredWindows } : {}),
          ...(effectiveResetsAt ? { resetsAt: effectiveResetsAt } : {}),
          ...(effectiveCooldownUntil ? { cooldownUntil: effectiveCooldownUntil } : {}),
          ...(consoleUrl ? { consoleUrl } : {}),
          ...(statusLabel ? { statusLabel } : {}),
          ...(unsupportedReason ? { unsupportedReason } : {}),
          ...(effectiveGridGuidance ? { guidance: effectiveGridGuidance } : {}),
          ...(cleanedMessage ? { message: cleanedMessage } : {}),
        }
      : null;

  return {
    snapshot,
    canRefresh,
    sourceLabel: measured ? resolveQuotaSourceLabel(quota?.source) : undefined,
    emptyLabel: unsupportedReason ? unsupportedModeShortLabel(unsupportedReason) : undefined,
  };
}

function computeSmartResetRank(snapshot: GatewayQuotaSnapshot | undefined, nowMs: number): number {
  if (
    !snapshot ||
    snapshot.stale ||
    snapshot.errorKind ||
    snapshot.state === "exhausted" ||
    snapshot.state === "rate_limited"
  ) {
    return Infinity;
  }
  const windows = snapshot.windows?.flatMap(({ resetsAt, usedPercent, windowMinutes }) => {
    const at = Date.parse(resetsAt ?? "");
    return Number.isFinite(at) && at > nowMs && usedPercent !== undefined && windowMinutes !== undefined
      ? [{ at, usedPercent, windowMinutes }]
      : [];
  });
  if (!windows?.length || windows.some((w) => w.usedPercent >= 90)) return Infinity;
  windows.sort((a, b) => b.windowMinutes - a.windowMinutes || a.at - b.at);
  return Math.floor(windows[0].at / 3_600_000);
}

function isRouteRunnable(
  route: { gatewayId: string; model?: string; enabled?: boolean },
  byId: ReadonlyMap<string, GatewayListItem>,
  nowMs: number,
  options: { isVirtualModel?: boolean; modelId?: string } = {},
): GatewayListItem | null {
  if (route.enabled === false || !route.gatewayId) return null;
  const target = byId.get(route.gatewayId);
  if (!target || target.entryKind === "group" || target.entryKind === "external") return null;
  if (!isProviderCredentialReady(target)) return null;
  if (!options.isVirtualModel && !routeSupportsModelUi(route, target, options.modelId)) return null;
  if (isProviderHardExhausted(target, nowMs)) return null;
  if (isProviderRateLimited(target, nowMs)) return null;
  if (isOutageCooldownHealth(target.health, nowMs)) return null;
  return target;
}

export interface ResolveActiveRouteOptions {
  nowMs?: number;
  isVirtualModel?: boolean;
  modelId?: string;
  ingressProtocol?: GatewayProtocol;
  isDraftDirty?: boolean;
}

export function resolveActiveRouteIndices(
  routes: ReadonlyArray<{ gatewayId: string; model?: string; enabled?: boolean }>,
  strategy: GatewayGroupStrategy,
  byId: ReadonlyMap<string, GatewayListItem>,
  nowOrOptions: number | ResolveActiveRouteOptions = Date.now(),
): { indices: Set<number>; reason: string } {
  const opts: ResolveActiveRouteOptions =
    typeof nowOrOptions === "number" ? { nowMs: nowOrOptions } : nowOrOptions;
  const nowMs = opts.nowMs ?? Date.now();
  const wrapPreview = (reason: string) =>
    opts.isDraftDirty && reason ? gt("gate.group.route.previewReason", { reason }) : reason;

  const runnable: Array<{ index: number; route: { gatewayId: string; model?: string; enabled?: boolean }; target: GatewayListItem }> = [];
  for (let i = 0; i < routes.length; i++) {
    const target = isRouteRunnable(routes[i], byId, nowMs, opts);
    if (target) runnable.push({ index: i, route: routes[i], target });
  }
  if (runnable.length === 0) {
    return { indices: new Set(), reason: "" };
  }
  if (strategy === "round-robin") {
    return {
      indices: new Set(runnable.map((entry) => entry.index)),
      reason: wrapPreview(gt("gate.group.route.activeRoundRobin")),
    };
  }
  if (strategy === "smart-reset") {
    const pickBestSmartReset = (list: typeof runnable) => {
      let best = list[0];
      let bestRank = computeSmartResetRank(clearExpiredPeriodicQuota(best.target.quota, nowMs), nowMs);
      for (let i = 1; i < list.length; i++) {
        const rank = computeSmartResetRank(clearExpiredPeriodicQuota(list[i].target.quota, nowMs), nowMs);
        if (rank < bestRank) {
          best = list[i];
          bestRank = rank;
        }
      }
      return { best, bestRank };
    };

    // Match src/router.ts:107-111 — native protocol layer always precedes bridged cross-protocol layer.
    if (opts.ingressProtocol) {
      const native = runnable.filter(
        ({ route, target }) =>
          resolveProviderRouteProtocol(target, opts.ingressProtocol, route.model?.trim() || opts.modelId) ===
          opts.ingressProtocol,
      );
      const pool = native.length > 0 ? native : runnable;
      const { best, bestRank } = pickBestSmartReset(pool);
      return {
        indices: new Set([best.index]),
        reason: wrapPreview(
          Number.isFinite(bestRank)
            ? gt("gate.group.route.activeSmartReset")
            : gt("gate.group.route.activePriority"),
        ),
      };
    }

    // Without live request ingress protocol, if runnable routes span mixed protocols,
    // do not falsely promise a cross-protocol route beats a native route.
    if (
      runnable.length > 1 &&
      hasMixedRouteProtocolsForModel(
        runnable.map((e) => e.route),
        byId,
        opts.modelId,
      )
    ) {
      return {
        indices: new Set(runnable.map((entry) => entry.index)),
        reason: wrapPreview(gt("gate.group.route.activeProtocolCandidate")),
      };
    }

    const { best, bestRank } = pickBestSmartReset(runnable);
    return {
      indices: new Set([best.index]),
      reason: wrapPreview(
        Number.isFinite(bestRank)
          ? gt("gate.group.route.activeSmartReset")
          : gt("gate.group.route.activePriority"),
      ),
    };
  }
  return {
    indices: new Set([runnable[0].index]),
    reason: wrapPreview(gt("gate.group.route.activePriority")),
  };
}

interface RouteStatusOverride {
  tone: StatusTone;
  label: string;
  keepSnapshot?: boolean;
  isConfigError?: boolean;
  isOutageCooldown?: boolean;
}

function buildRouteStatusOverride(
  row: { gatewayId: string; enabled: boolean },
  target: GatewayListItem | undefined,
  testing: boolean,
  nowMs: number,
): RouteStatusOverride | undefined {
  if (!row.enabled) return { tone: "idle", label: gt("gate.common.disabled") };
  if (!row.gatewayId) return { tone: "waiting", label: gt("gate.group.route.pickProvider"), isConfigError: true };
  if (testing) return { tone: "working", label: gt("gate.group.route.probing"), keepSnapshot: true };
  if (!target) return { tone: "error", label: gt("gate.group.route.notFound"), isConfigError: true };
  if (target.entryKind === "group") return { tone: "error", label: gt("gate.group.route.noNested"), isConfigError: true };
  if (target.entryKind === "external") return { tone: "error", label: gt("gate.group.route.noExternal"), isConfigError: true };
  if (target.configConfirmed === false) {
    return { tone: "waiting", label: gt("gate.card.status.unconfirmed"), isConfigError: true };
  }
  if (target.authMode === "subscription") {
    if (!target.subscriptionAuthorized) return { tone: "waiting", label: gt("gate.card.status.subPending"), isConfigError: true };
  } else if (target.authMode !== "none" && !target.apiKeyConfigured) {
    return { tone: "waiting", label: gt("gate.card.status.keyMissing"), isConfigError: true };
  }
  if (isOutageCooldownHealth(target.health, nowMs)) {
    const remainMs = resolveOutageCooldownMs(target.health, nowMs);
    return {
      tone: "waiting",
      label: remainMs !== undefined
        ? gt("gate.group.route.outageSec", { eta: formatRecoveryEta(remainMs) })
        : gt("gate.card.status.outageCooldown"),
      keepSnapshot: true,
      isOutageCooldown: true,
    };
  }
  return undefined;
}

function buildInlinePoolItemFromRoute(
  route: { id: string; gatewayId: string; model?: string; enabled: boolean },
  rank: number,
  labelPrefix: string | undefined,
  isPrimary: boolean,
  active: boolean,
  byId: ReadonlyMap<string, GatewayListItem>,
  adapters: readonly ProviderAdapterInfo[],
  nowMs: number,
  locale: string,
): QuotaInlinePoolItem {
  const target = route.gatewayId ? byId.get(route.gatewayId) : undefined;
  const override = buildRouteStatusOverride(route, target, false, nowMs);
  const view =
    target && target.entryKind !== "group" && target.entryKind !== "external"
      ? resolveProviderQuotaView(target, adapters, { nowMs, locale })
      : null;

  let state: QuotaDisplayState;
  let summaryText: string | undefined;
  let itemSnapshot: QuotaDisplaySnapshot | null;

  if (!route.enabled) {
    state = view?.snapshot?.state ?? "unknown";
    summaryText = gt("gate.common.disabled");
    itemSnapshot = view?.snapshot ?? null;
  } else if (override?.isOutageCooldown && target) {
    // 503 outage cooldown: amber dot (state="low") instead of healthy green, keeping real balance text.
    const amount = formatQuotaAmountValue(target.quota);
    const coolingText = amount
      ? gt("gate.group.route.coolingShort", { short: amount })
      : override.label;
    state = "low";
    summaryText = coolingText;
    itemSnapshot = {
      ...(view?.snapshot ?? { scope: "gateway", scopeId: target.id }),
      state: "low",
      statusLabel: coolingText,
    };
  } else if (override?.isConfigError) {
    // Missing/invalid/unconfirmed routes are config errors, never "exhausted" (avoids "Pool exhausted").
    state = "unsupported";
    summaryText = override.label;
    itemSnapshot = {
      scope: "gateway",
      scopeId: route.gatewayId || route.id,
      state: "unsupported",
      statusLabel: override.label,
    };
  } else if (override) {
    state = override.tone === "error" ? "exhausted" : override.tone === "waiting" ? "low" : "unknown";
    summaryText = override.label;
    itemSnapshot = override.keepSnapshot ? (view?.snapshot ?? null) : null;
  } else {
    state = view?.snapshot?.state ?? "unknown";
    itemSnapshot = view?.snapshot ?? null;
    if (state === "unsupported" || (state === "unknown" && !hasMeasuredQuotaData(target?.quota))) {
      summaryText = view?.emptyLabel
        ? `${gt("gate.group.route.readyShort")} · ${view.emptyLabel}`
        : gt("gate.group.route.readyShort");
    } else {
      summaryText = view?.snapshot?.statusLabel;
    }
  }

  const baseName = target ? (target.name || target.id) : (route.gatewayId || gt("gate.group.route.pickProvider"));
  const label = labelPrefix ? `${labelPrefix} · ${baseName}` : baseName;

  return {
    id: route.id,
    rank,
    label,
    ...(route.model?.trim() ? { subtitle: route.model.trim() } : {}),
    enabled: route.enabled,
    active,
    isPrimary,
    state,
    snapshot: itemSnapshot,
    ...(summaryText ? { summaryText } : {}),
  };
}

export function buildGroupPoolInlineItems(
  group: GatewayListItem,
  allGateways: readonly GatewayListItem[],
  adapters: readonly ProviderAdapterInfo[],
  options: { nowMs?: number; locale?: string } = {},
): QuotaInlinePoolItem[] {
  const { nowMs = Date.now(), locale = "zh-CN" } = options;
  if (group.entryKind !== "group") return [];
  const byId = new Map(allGateways.map((item) => [item.id, item]));
  const vms = readGatewayVirtualModels(group);
  const strategy: GatewayGroupStrategy = group.strategy ?? "priority";

  if (vms.length > 1) {
    // Keep each virtual model's fallback chain independent: ranks restart at #1 per VM,
    // labels identify the owning VM, and active route is computed with each VM's own strategy & routes.
    const exposed = vms.filter((vm) => vm.exposed !== false);
    const sourceVms = exposed.length > 0 ? exposed : vms;
    const items: QuotaInlinePoolItem[] = [];
    for (const vm of sourceVms) {
      const vmStrategy = vm.strategy || strategy;
      const vmRoutes = (vm.routes ?? []).map((r, idx) => ({
        id: `${vm.id}:${idx}`,
        gatewayId: r.gatewayId,
        model: r.model,
        enabled: r.enabled !== false,
      }));
      const { indices: vmActive } = resolveActiveRouteIndices(vmRoutes, vmStrategy, byId, {
        nowMs,
        isVirtualModel: true,
        modelId: vm.id,
      });
      for (let idx = 0; idx < vmRoutes.length; idx++) {
        items.push(
          buildInlinePoolItemFromRoute(
            vmRoutes[idx],
            idx + 1,
            vm.id,
            vmStrategy === "priority" && idx === 0,
            vmActive.has(idx),
            byId,
            adapters,
            nowMs,
            locale,
          ),
        );
      }
    }
    return items;
  }

  if (vms.length === 1) {
    const vm = vms[0];
    const vmStrategy = vm.strategy || strategy;
    const vmRoutes = (vm.routes ?? []).map((r, idx) => ({
      id: `${r.gatewayId || "empty"}:${idx}`,
      gatewayId: r.gatewayId,
      model: r.model,
      enabled: r.enabled !== false,
    }));
    const { indices: activeIndices } = resolveActiveRouteIndices(vmRoutes, vmStrategy, byId, {
      nowMs,
      isVirtualModel: true,
      modelId: vm.id,
    });
    return vmRoutes.map((route, idx) =>
      buildInlinePoolItemFromRoute(
        route,
        idx + 1,
        undefined,
        vmStrategy === "priority" && idx === 0,
        activeIndices.has(idx),
        byId,
        adapters,
        nowMs,
        locale,
      ),
    );
  }

  const flatRoutes = (group.routes ?? []).map((r, idx) => ({
    id: `${r.gatewayId || "empty"}:${idx}`,
    gatewayId: r.gatewayId,
    model: r.model,
    enabled: r.enabled !== false,
  }));
  const { indices: activeIndices } = resolveActiveRouteIndices(flatRoutes, strategy, byId, {
    nowMs,
    isVirtualModel: false,
    modelId: group.defaultModel,
  });
  return flatRoutes.map((route, idx) =>
    buildInlinePoolItemFromRoute(
      route,
      idx + 1,
      undefined,
      strategy === "priority" && idx === 0,
      activeIndices.has(idx),
      byId,
      adapters,
      nowMs,
      locale,
    ),
  );
}

export interface BuildRouteMatrixOptions {
  rowIdPrefix: string;
  routes: readonly RouteRow[];
  strategy: GatewayGroupStrategy;
  byId: ReadonlyMap<string, GatewayListItem>;
  adapters: readonly ProviderAdapterInfo[];
  isVirtualModel?: boolean;
  modelId?: string;
  isDraftDirty?: boolean;
  testing?: boolean;
  refreshingIds?: ReadonlySet<string>;
  expandedRowIds?: Readonly<Record<string, boolean>>;
  nowMs?: number;
  locale?: string;
}

export function buildRouteMatrixRows({
  rowIdPrefix,
  routes,
  strategy,
  byId,
  adapters,
  isVirtualModel = false,
  modelId,
  isDraftDirty = false,
  testing = false,
  refreshingIds,
  expandedRowIds,
  nowMs = Date.now(),
  locale = "zh-CN",
}: BuildRouteMatrixOptions): QuotaPoolMatrixRow[] {
  const { indices: activeIndices, reason: activeReason } = resolveActiveRouteIndices(
    routes,
    strategy,
    byId,
    { nowMs, isVirtualModel, modelId, isDraftDirty },
  );

  return routes.map((row, idx) => {
    const id = `${rowIdPrefix}:${idx}`;
    const target = row.gatewayId ? byId.get(row.gatewayId) : undefined;
    const targetProtos =
      target && target.entryKind !== "group" && target.entryKind !== "external"
        ? getProviderEnabledProtocols(target)
        : [];
    const badges: Array<{ label: string; tone?: StatusTone }> = [];
    if (targetProtos.length > 0) {
      badges.push({ label: formatGatewayProtocolsShort(targetProtos), tone: "idle" });
    }
    if (target?.authMode === "subscription") {
      badges.push({ label: gt("gate.group.route.subTag"), tone: "idle" });
    }

    const override = buildRouteStatusOverride(row, target, testing, nowMs);
    const view =
      target && target.entryKind !== "group" && target.entryKind !== "external"
        ? resolveProviderQuotaView(target, adapters, { nowMs, locale })
        : null;
    const canRefresh = Boolean(target && canQueryProviderQuota(target, adapters));
    const subtitle =
      row.model.trim() ||
      (target?.defaultModel ? gt("gate.group.route.defaultModelSub", { model: target.defaultModel }) : undefined);

    const isExpanded = Boolean(expandedRowIds?.[id] ?? !row.gatewayId);

    // 503 outage cooldown: keep amber cooling tone while preserving real balance text.
    const rowSnapshot =
      override?.isOutageCooldown && target
        ? {
            ...(view?.snapshot ?? { scope: "gateway", scopeId: target.id }),
            state: "low" as const,
            statusLabel: formatQuotaAmountValue(target.quota)
              ? gt("gate.group.route.coolingShort", { short: formatQuotaAmountValue(target.quota)! })
              : override.label,
          }
        : override && !override.keepSnapshot
          ? null
          : (view?.snapshot ?? null);

    return {
      id,
      rank: idx + 1,
      title: target ? (target.name || target.id) : (row.gatewayId || gt("gate.group.route.pickProvider")),
      ...(subtitle ? { subtitle } : {}),
      ...(badges.length > 0 ? { badges } : {}),
      enabled: row.enabled,
      isPrimary: strategy === "priority" && idx === 0,
      isActive: activeIndices.has(idx),
      ...(activeIndices.has(idx) && activeReason ? { activeReason } : {}),
      ...(override ? { statusOverride: { tone: override.tone, label: override.label } } : {}),
      snapshot: rowSnapshot,
      canRefresh,
      refreshing: Boolean(target && refreshingIds?.has(target.id)),
      ...(!target && !row.gatewayId ? { refreshDisabledReason: gt("gate.group.route.unsavedProvider") } : {}),
      expanded: isExpanded,
    };
  });
}
