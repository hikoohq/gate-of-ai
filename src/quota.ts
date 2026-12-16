import { isDeepStrictEqual } from "node:util";
import {
  QUOTA_AUTO_REFRESH_ONLINE_MS, classifyQuotaState, isPeriodicQuotaWindow, isVortexError, projectExpiredPeriodicWindow,
} from "@hikoo-core/ai-law-contracts";
import { isProviderGateway, type Gateway, type ProviderGateway } from "@hikoo-core/ai-scroll-spec";
import { proxyCredentialSecrets } from "@hikoo-core/ai-tide-core/net";
import type { PluginEventBus } from "@hikoo-core/ai-tide-core/plugin";
import { includeJsonEscapes, redactSecrets, sanitizeAdapterPlan, sanitizeResponseHeadersForAdapter } from "./adapter-http.js";
import { groupRoutes } from "./groups.js";
import type { AdapterHttpResponse, AdapterRegistry } from "./adapters.js";
import { OPENCODE_GO_ADAPTER, usesOpenCodeGoQuota } from "./contract.js";
import type {
  GatewayListItem, GatewayProviderHealth, GatewayQuotaQueryInput, GatewayQuotaQueryResult, GatewayQuotaSnapshot, GatewayQuotaState,
} from "./contract.js";
import { isOpenRouterManagementGateway, type Gateways } from "./gateways.js";
import type { HealthTracker } from "./health.js";
import { isIsoTimestamp, isUnifiedQuotaRejected, isWindowActive, parseQuotaResponseHeaders, quotaNumber, SHORT_WINDOW_KEYS } from "./quota-headers.js";
import { BurnRateHistory, smartResetRank } from "./quota-analysis.js";
import { cleanText, mergePeriodicHeaderWindows, QuotaSnapshotStore, quotaFingerprint, quotaValuesSchema, skipsAutomaticQuota } from "./quota-store.js";
import type { SettingsStore } from "./settings.js";
import { blockRedirect, dispatchUpstreamRequest, readBoundedBody } from "./transport.js";
import { classifyUpstreamError, UPSTREAM_QUOTA_EXHAUSTED, upstreamHeaders } from "./upstream.js";

const MAX_CONCURRENT_REFRESHES = 4;
const HEADER_PUBLISH_INTERVAL_MS = 10_000;
const quotaTiming = {
  singleAutoTtlMs: QUOTA_AUTO_REFRESH_ONLINE_MS,
  batchAutoTtlMs: QUOTA_AUTO_REFRESH_ONLINE_MS,
  postInferenceCooldownMs: 3 * 60_000,
  postInferenceDelayMs: 1500,
  transientBackoffBaseMs: 60_000,
  transientBackoffMaxMs: 30 * 60_000,
  parseBackoffBaseMs: 10 * 60_000,
  parseBackoffMaxMs: 60 * 60_000,
};
const NO_QUOTA_DATA = "上游未返回可用的额度信息。";
const statePriority: Record<GatewayQuotaState, number> = { unsupported: 0, unknown: 1, ok: 2, low: 3, rate_limited: 4, exhausted: 5 };

export type QuotaValues = Omit<GatewayQuotaSnapshot, "scope" | "scopeId" | "gatewayId" | "source" | "checkedAt">;
type QuotaGateway = Gateway | GatewayListItem;
type QuotaProvider = ProviderGateway | GatewayListItem;
type Catalog = ReadonlyMap<string, QuotaGateway>;
type Secrets = ReadonlyArray<string | undefined>;
interface QuotaQuery {
  values: QuotaValues;
  runtimeError?: { status: number; code: string };
  throttledUntilMs?: number;
  secrets?: Secrets;
}
type QuotaTrackerOptions = Partial<typeof quotaTiming> & { onPersistenceError?: () => void };
type QuotaWaiter = { id: string; resume: (acquired: boolean) => void; priority: boolean };

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isNonnegativeNumber = (value: unknown): value is number => isFiniteNumber(value) && value >= 0;
const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function safeMessage(message: string, secrets: Secrets = []): string {
  return cleanText(message, secrets).slice(0, 240);
}

function quotaBody(body: string): Record<string, unknown> | undefined {
  try { return asRecord(JSON.parse(body)); } catch { return undefined; }
}

const goWindows = [["rolling", "5h", 300], ["weekly", "7d", 10080], ["monthly", "30d", 43200]] as const;

function openCodeGoReset(window: Record<string, unknown>): string | undefined {
  const raw = window.resetsAt ?? window.resetAt ?? window.resets_at ?? window.reset_at;
  if (isIsoTimestamp(raw)) return raw;
  const epoch = quotaNumber(raw);
  const seconds = quotaNumber(window.resetInSec ?? window.reset_in_sec);
  const at = epoch !== undefined && epoch > 0 ? (epoch < 1e12 ? epoch * 1000 : epoch)
    : seconds !== undefined && seconds >= 0 ? Math.round(Date.now() / 1000 + seconds) * 1000 : NaN;
  const date = new Date(at);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : undefined;
}

export function parseOpenCodeGoQuota(response: AdapterHttpResponse): QuotaValues {
  const body = quotaBody(response.body);
  if (!body) return { state: "unknown", errorKind: "parse" };
  const data = [body, asRecord(body.data)].flatMap(root => root ? [asRecord(root.usage), asRecord(root.windows), root] : [])
    .find(root => root && goWindows.some(([name]) => name in root));
  const windows: NonNullable<QuotaValues["windows"]> = [];
  for (const [name, key, windowMinutes] of goWindows) {
    const window = asRecord(data?.[name]);
    if (!window) continue;
    const percent = quotaNumber(window.usedPercent ?? window.used_percent ?? window.usagePercent ?? window.percentUsed ?? window.percent);
    const fraction = quotaNumber(window.usedFraction ?? window.used_fraction);
    const remainingPercent = quotaNumber(window.remainingPercent ?? window.remaining_percent);
    const used = quotaNumber(window.used), limit = quotaNumber(window.limit);
    const amounts = used !== undefined && used >= 0 && limit !== undefined && limit > 0
      ? { remaining: Math.max(0, limit - used), limit } : undefined;
    const useAmounts = percent === undefined && fraction === undefined && remainingPercent === undefined && amounts;
    const usedPercent = percent ?? (fraction !== undefined ? 100 * fraction : remainingPercent !== undefined ? 100 - remainingPercent
      : useAmounts ? 100 * (1 - useAmounts.remaining / useAmounts.limit) : undefined);
    if (usedPercent === undefined) continue;
    windows.push({ key, windowMinutes, usedPercent: Math.max(0, Math.min(100, usedPercent)),
      ...(useAmounts || { unit: "percent" }), resetsAt: openCodeGoReset(window) });
  }
  if (windows.length) return { windows, state: classifyQuotaState({ windows }) };
  const headers = parseQuotaResponseHeaders(new Headers(response.headers), { status: response.status });
  if (headers && headers.state !== "rate_limited") return headers;
  return { state: "unknown", errorKind: headers ? "transient" : "parse" };
}

export function parseOpenRouterCredits(body: string): number | undefined {
  const data = asRecord(quotaBody(body)?.data);
  if (isNonnegativeNumber(data?.total_credits) && isNonnegativeNumber(data?.total_usage)) {
    return data.total_credits - data.total_usage;
  }
}

const siliconflowConsole = (gateway: Pick<QuotaProvider, "adapter" | "upstreamUrl">) => {
  if (gateway.adapter !== "siliconflow" || !gateway.upstreamUrl || !URL.canParse(gateway.upstreamUrl)) return;
  const host = new URL(gateway.upstreamUrl).hostname.toLowerCase();
  if (host === "api.siliconflow.cn") return "https://cloud.siliconflow.cn";
  if (host === "api.siliconflow.com" || host === "api.ap.siliconflow.com") return "https://cloud.siliconflow.com";
};

function regionalConsoleUrl(gateway: Pick<QuotaProvider, "adapter" | "upstreamUrl">, fallback?: string): string | undefined {
  const siliconflowUrl = siliconflowConsole(gateway);
  if (siliconflowUrl) return siliconflowUrl;
  const url = gateway.upstreamUrl;
  if (url && URL.canParse(url)) {
    const host = new URL(url).hostname.toLowerCase();
    if (gateway.adapter === "minimax" && (host === "api.minimaxi.com" || host === "www.minimaxi.com")) {
      return "https://platform.minimaxi.com/user-center/payment/balance";
    }
    if (gateway.adapter === "bigmodel" && host === "api.z.ai") return "https://z.ai/manage-apikey/billing";
    if (gateway.adapter === "moonshot" && host.endsWith(".moonshot.ai")) return "https://platform.moonshot.ai/console/account";
    if (gateway.adapter === "stepfun" && host.endsWith(".stepfun.ai")) return "https://platform.stepfun.ai";
    if (gateway.adapter === "volcengine-ark" && host.endsWith(".bytepluses.com")) return "https://console.byteplus.com/ark";
    if (gateway.adapter === "dashscope" && (host === "dashscope-intl.aliyuncs.com" || host === "dashscope-us.aliyuncs.com")) {
      return "https://modelstudio.console.alibabacloud.com";
    }
  }
  if (!fallback || !/^https:\/\//i.test(fallback) || !URL.canParse(fallback)) return;
  const { username, password } = new URL(fallback);
  if (!username && !password) return fallback;
}

export function parseOpenRouterQuota(body: string): QuotaValues {
  const root = quotaBody(body);
  const data = asRecord(root?.data) ?? root;
  const { limit_remaining: keyRemaining, limit: keyLimit, usage, limit_reset: reset } = data ?? {};
  const budget = asRecord(data?.effective_budget);
  const budgetRemaining = budget?.remaining_usd;
  const remaining = isFiniteNumber(budgetRemaining)
    ? (isFiniteNumber(keyRemaining) ? Math.min(keyRemaining, budgetRemaining) : budgetRemaining)
    : keyRemaining;
  const limit = keyLimit ?? budget?.limit_usd;
  const resetsAt = isIsoTimestamp(reset) ? { resetsAt: reset } : {};

  if (isFiniteNumber(remaining)) {
    const cap = isNonnegativeNumber(limit) ? { limit } : {};
    return {
      state: classifyQuotaState({ remaining, ...cap, lowBalanceThreshold: 1 }),
      remaining: Math.max(0, remaining), unit: "usd", ...resetsAt,
      ...cap,
    };
  }
  if (keyLimit === null && isNonnegativeNumber(usage)) {
    return { state: "ok", unit: "usd", ...resetsAt, message: "无单 Key 限额（已用 $" + usage.toFixed(2) + "）" };
  }
  return { state: "unknown", ...resetsAt };
}

function currencyBalance(remaining: number, unit: "cny" | "usd"): QuotaValues {
  return { state: classifyQuotaState({ remaining, lowBalanceThreshold: unit === "cny" ? 5 : 1 }),
    remaining: Math.max(0, remaining), unit };
}

export function parseProviderBalance(
  body: string, field: string, unit: "usd" | "cny", divisor = 1,
): QuotaValues {
  const amount = quotaNumber(quotaBody(body)?.[field]);
  return amount === undefined ? { state: "unknown" } : currencyBalance(amount / divisor, unit);
}

export function parseNewApiQuota(body: string): QuotaValues {
  const root = quotaBody(body);
  const data = root?.code === true ? asRecord(root.data) : undefined;
  const account = asRecord(data?.user_quota);
  const quota = data?.unlimited_quota === true ? account : data;
  const remaining = quotaNumber(quota?.total_available);
  const limit = quotaNumber(data?.total_granted);
  if (remaining === undefined) return { state: "unknown" };
  return {
    state: classifyQuotaState({ remaining }),
    remaining: Math.max(0, remaining),
    ...(quota === data && limit !== undefined && limit >= 0 ? { limit } : {}),
    unit: "credits",
  };
}

export function parseLiteLlmQuota(body: string): QuotaValues {
  const info = asRecord(quotaBody(body)?.info);
  const limit = quotaNumber(info?.max_budget);
  const used = quotaNumber(info?.spend);
  if (limit === undefined || limit <= 0 || used === undefined || used < 0) return { state: "unknown" };
  return { ...currencyBalance(limit - used, "usd"), limit };
}

export function parseDeepSeekQuota(body: string): QuotaValues {
  const root = quotaBody(body);
  const infos = root?.balance_infos;
  const balances = Array.isArray(infos) ? infos.flatMap((value: unknown) => {
    const row = asRecord(value), remaining = quotaNumber(row?.total_balance);
    if (remaining === undefined || (row?.currency !== "CNY" && row?.currency !== "USD")) return [];
    return [{ remaining, unit: row.currency === "CNY" ? "cny" as const : "usd" as const,
      granted: quotaNumber(row.granted_balance), topped: quotaNumber(row.topped_up_balance) }];
  }) : [];
  const visible = balances.some(row => row.remaining > 0) ? balances.filter(row => row.remaining !== 0) : balances;
  const balance = visible.find(row => row.remaining > 0) ?? visible[0];
  if (balance) {
    const balanceBreakdown = visible.flatMap(({ unit, remaining, granted, topped }) => [
      ...(visible.length > 1 ? [{ label: "钱包余额", amount: remaining, unit }] : []),
      ...(granted !== undefined ? [{ label: "赠金", amount: granted, unit, kind: "grant" as const }] : []),
      ...(topped !== undefined ? [{ label: "充值", amount: topped, unit, kind: "cash" as const }] : []),
    ]).slice(0, 8);
    return { ...currencyBalance(balance.remaining, balance.unit),
      ...(balanceBreakdown.length && { balanceBreakdown }),
      ...(root?.is_available === false && balance.remaining > 0 && { message: "上游当前不可用，余额仍有剩余。" }) };
  }
  if (root?.is_available === false) return { state: "exhausted", remaining: 0 };
  return { state: root?.is_available === true && (infos == null || (Array.isArray(infos) && infos.length === 0)) ? "ok" : "unknown" };
}

export function parseMiniMaxQuota(body: string): QuotaValues {
  const root = quotaBody(body);
  const code = quotaNumber(asRecord(root?.base_resp)?.status_code);
  if (code !== undefined && code !== 0) {
    if (code === 1008) return { state: "exhausted", remaining: 0, message: "MiniMax 账户余额不足。" };
    if (code === 1004) {
      return {
        state: "unknown",
        errorKind: "auth",
        message: "MiniMax Token Plan 鉴权失败：请确认使用订阅套餐 Key 且国内(.com)/国际(.io)区一致（普通按量 Key 不支持该查询接口）。",
      };
    }
    return { state: "unknown", errorKind: "parse" };
  }
  if (!Array.isArray(root?.model_remains)) return { state: "unknown", errorKind: "parse" };
  const windows = root.model_remains.slice(0, 8).flatMap((entry: unknown) => {
    const row = asRecord(entry);
    const group = row?.model_name === "general" ? "text" : row?.model_name;
    if (typeof group !== "string" || !/^[a-z0-9-]{1,32}$/.test(group)) return [];
    return ([
      ["5h", 300, row?.current_interval_remaining_percent, row?.current_interval_total_count, row?.current_interval_usage_count, row?.end_time],
      ["7d", 10080, row?.current_weekly_remaining_percent, row?.current_weekly_total_count, row?.current_weekly_usage_count, row?.weekly_end_time],
    ] as const).flatMap(([key, windowMinutes, percent, totalCount, remainingCount, end]) => {
      let remaining = quotaNumber(percent);
      if (remaining === undefined) {
        const total = quotaNumber(totalCount), left = quotaNumber(remainingCount);
        if (total !== undefined && total > 0 && left !== undefined && left >= 0) {
          remaining = Math.max(0, Math.min(100, Math.round((left / total) * 1000) / 10));
        }
      }
      const reset = quotaNumber(end);
      if (remaining === undefined || remaining < 0 || remaining > 100) return [];
      const date = new Date(reset ?? 0);
      return [{ key: group + "-" + key, group, windowMinutes, usedPercent: Math.round((100 - remaining) * 10) / 10, unit: "percent" as const,
        ...(remaining < 100 && reset && reset > 0 && !Number.isNaN(date.getTime()) && { resetsAt: date.toISOString() }) }];
    });
  });
  return { state: classifyQuotaState({ windows: quotaQueryWindows(windows) }), windows };
}

export function parseMoonshotQuota(body: string, upstreamUrl?: string): QuotaValues {
  const data = asRecord(quotaBody(body)?.data);
  const remaining = quotaNumber(data?.available_balance);
  if (remaining === undefined) return { state: "unknown", errorKind: "parse" };
  const international = upstreamUrl && URL.canParse(upstreamUrl) && new URL(upstreamUrl).hostname.endsWith(".moonshot.ai");
  const unit = international ? "usd" as const : "cny" as const;
  const cash = quotaNumber(data?.cash_balance);
  const voucher = quotaNumber(data?.voucher_balance);
  const balanceBreakdown = [
    ...(cash !== undefined ? [{ label: "现金余额", amount: cash, unit, kind: "cash" as const }] : []),
    ...(voucher !== undefined ? [{ label: "代金券", amount: voucher, unit, kind: "grant" as const }] : []),
  ];
  return {
    ...currencyBalance(remaining, unit),
    ...(balanceBreakdown.length ? { balanceBreakdown } : {}),
  };
}

export function parseStepFunQuota(body: string, upstreamUrl?: string): QuotaValues {
  const root = quotaBody(body);
  const data = asRecord(root?.data) ?? root;
  const international = upstreamUrl && URL.canParse(upstreamUrl) && new URL(upstreamUrl).hostname.endsWith(".stepfun.ai");
  const unit = international ? "usd" as const : "cny" as const;
  const remaining = quotaNumber(data?.balance);
  const cash = quotaNumber(data?.total_cash_balance);
  const voucher = quotaNumber(data?.total_voucher_balance);
  const balanceBreakdown = [
    ...(cash !== undefined ? [{ label: "现金余额", amount: cash, unit, kind: "cash" as const }] : []),
    ...(voucher !== undefined ? [{ label: "代金券", amount: voucher, unit, kind: "grant" as const }] : []),
  ];
  if (data?.type === "postpaid") {
    return {
      state: "ok",
      unit,
      ...(remaining !== undefined && remaining >= 0 ? { remaining } : {}),
      ...(balanceBreakdown.length ? { balanceBreakdown } : {}),
      message: "后付费账户（按量计费）",
    };
  }
  if (remaining === undefined) return { state: "unknown", errorKind: "parse" };
  return {
    ...currencyBalance(remaining, unit),
    ...(balanceBreakdown.length ? { balanceBreakdown } : {}),
  };
}

function snapshot(
  gatewayId: string,
  values: QuotaValues,
  source: GatewayQuotaSnapshot["source"] = "adapter-query",
  checkedAt = new Date().toISOString(),
): GatewayQuotaSnapshot {
  return { ...values, scope: "gateway", scopeId: gatewayId, gatewayId, source, checkedAt };
}

function balanceFields({ remaining, limit, unit }: GatewayQuotaSnapshot) {
  return { ...(remaining !== undefined ? { remaining } : {}), ...(limit !== undefined ? { limit } : {}), ...(unit ? { unit } : {}) };
}

function quotaQueryWindows(windows?: GatewayQuotaSnapshot["windows"]) {
  const text = windows?.filter(window => window.group === "text");
  return text?.length ? text : windows;
}

function periodicExhaustionReset(snapshot?: GatewayQuotaSnapshot): number | undefined {
  if (snapshot?.source !== "adapter-query" || snapshot.state !== "exhausted" || snapshot.remaining === 0) return;
  const blockers = quotaQueryWindows(snapshot.windows)?.filter(window => classifyQuotaState({ windows: [window] }) === "exhausted");
  if (!blockers?.length) return;
  let deadline = -Infinity;
  for (const window of blockers) {
    const reset = Date.parse(window.resetsAt ?? "");
    if (!isPeriodicQuotaWindow(window, snapshot.source) || !Number.isFinite(reset)) return;
    deadline = Math.max(deadline, reset);
  }
  return deadline;
}

function projectQuotaSnapshot(snapshot: GatewayQuotaSnapshot, nowMs: number): GatewayQuotaSnapshot {
  const { windows, resetsAt, ...observed } = snapshot;
  const observedAt = Date.parse(snapshot.checkedAt);
  let expiredWindow = false;
  const projected = windows?.flatMap(window => {
    const periodic = isPeriodicQuotaWindow(window, snapshot.source);
    const expired = periodic ? Date.parse(window.resetsAt ?? "") <= nowMs : !isWindowActive(window, observedAt, nowMs);
    if (!expired) return [window];
    expiredWindow = true;
    return periodic ? [projectExpiredPeriodicWindow(window)] : [];
  });
  const expiredReset = Date.parse(resetsAt ?? "") <= nowMs;
  if (!expiredWindow && !expiredReset) return snapshot;
  const reset = expiredReset || !resetsAt ? nextWindowReset(projected, nowMs) : resetsAt;
  let state = observed.state;
  if (expiredWindow && observed.source !== "runtime-error" && state !== "unsupported" && state !== "rate_limited") {
    const windowsForState = observed.source === "adapter-query" ? quotaQueryWindows(projected) : projected;
    const classified = classifyQuotaState({ ...observed, windows: windowsForState });
    if (observed.remaining === 0 || statePriority[classified] < statePriority[state]) state = classified;
  }
  return { ...observed, state, ...(projected?.length && { windows: projected }), ...(reset && { resetsAt: reset }) };
}

function nextWindowReset(windows: GatewayQuotaSnapshot["windows"], nowMs: number): string | undefined {
  return windows?.flatMap(window => window.resetsAt && Date.parse(window.resetsAt) > nowMs ? [window.resetsAt] : [])
    .reduce<string | undefined>((first, reset) => first === undefined || Date.parse(reset) < Date.parse(first) ? reset : first, undefined);
}

function runtimeSnapshot(id: string, health: GatewayProviderHealth, previous?: GatewayQuotaSnapshot): GatewayQuotaSnapshot {
  return snapshot(id, {
    ...(previous ? balanceFields(previous) : {}),
    state: "exhausted",
    ...(health.message ? { message: safeMessage(health.message) } : {}),
  }, "runtime-error", health.lastFailureAt);
}

function enabledTargets<T extends QuotaGateway>(group: Pick<GatewayListItem, "routes" | "virtualModels">, catalog?: ReadonlyMap<string, T>) {
  return groupRoutes(group).filter((route) => route.enabled !== false).map((route) => {
    const target = catalog?.get(route.gatewayId);
    return target && isProviderGateway(target) ? target : undefined;
  });
}

export class QuotaTracker {
  private readonly store: QuotaSnapshotStore;
  private readonly timing: typeof quotaTiming;
  private readonly onPersistenceError: () => void;
  private readonly fingerprints = new Map<string, string>();
  private readonly results = new Map<string, GatewayQuotaSnapshot>();
  private readonly headerResults = new Map<string, {
    snapshot: GatewayQuotaSnapshot;
    status?: number;
    hardLimit: boolean;
    restored?: boolean;
    freshWindows?: GatewayQuotaSnapshot["windows"];
  }>();
  private readonly lastHeaderPublishAt = new Map<string, number>();
  private readonly published = new Map<string, GatewayQuotaSnapshot>();
  private readonly burnRates = new Map<string, BurnRateHistory>();
  private readonly inFlight = new Map<string, { done: Promise<void>; requests: number }>();
  private readonly backoff = new Map<string, { kind: "transient" | "parse"; delayMs: number; untilMs: number }>();
  private readonly lastAttemptAt = new Map<string, number>();
  private readonly pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly disposeController = new AbortController();
  private readonly syncingHealthIds = new Set<string>();
  private readonly waiting: QuotaWaiter[] = [];
  private catalog = new Map<string, Gateway>();
  private active = 0;
  private disposed = false;

  constructor(
    private readonly gateways: Gateways,
    private readonly adapters: AdapterRegistry,
    private readonly health: HealthTracker,
    private readonly settings: SettingsStore,
    private readonly events: PluginEventBus,
    cacheDir: string,
    { onPersistenceError = () => undefined, ...timing }: QuotaTrackerOptions = {},
  ) {
    this.store = new QuotaSnapshotStore(cacheDir, onPersistenceError);
    this.timing = { ...quotaTiming, ...timing };
    this.onPersistenceError = onPersistenceError;
  }

  async load(): Promise<void> {
    const entries = await this.store.load();
    try {
      let ready = new Set<string>();
      if (entries.size) {
        const catalog = await this.readCatalog();
        const providers = [...entries].flatMap(([id, entry]) => {
          const gateway = catalog.get(id);
          return gateway && isProviderGateway(gateway) && quotaFingerprint(gateway) === entry.fingerprint ? [gateway] : [];
        });
        ready = await this.gateways.readyProviderIds(providers);
      }
      await this.store.finishLoad(ready);
      for (const [id, entry] of entries) {
        this.fingerprints.set(id, entry.fingerprint);
        if (entry.snapshot) this.results.set(id, entry.snapshot);
        if (entry.headerSnapshot) this.headerResults.set(id, { snapshot: entry.headerSnapshot, hardLimit: false, restored: true });
      }
    } catch {
      this.onPersistenceError();
    }
  }

  smartResetRank(id: string, now: number) { return smartResetRank(this.providerSnapshot(id, true, now), now); }

  private trackBurnRate(snapshot: GatewayQuotaSnapshot, at: number) {
    if (!snapshot.windows?.length) return;
    const history = this.burnRates.get(snapshot.gatewayId) ?? new BurnRateHistory();
    history.add(snapshot.windows, at);
    this.burnRates.set(snapshot.gatewayId, history);
  }

  private checkFingerprint(gateway: QuotaProvider): string {
    const fingerprint = quotaFingerprint(gateway);
    const previous = this.fingerprints.get(gateway.id);
    if (previous !== undefined && previous !== fingerprint) {
      this.gateways.advanceQuotaGeneration(gateway.id);
      this.clear(gateway.id);
      this.syncingHealthIds.add(gateway.id);
      try { this.health.reset(gateway.id); } finally { this.syncingHealthIds.delete(gateway.id); }
    }
    return fingerprint;
  }

  private providerSnapshot(id: string, includeHeaders: boolean, nowMs = Date.now(),
    gateway: QuotaGateway | undefined = this.catalog.get(id)): GatewayQuotaSnapshot | undefined {
    if (gateway?.entryKind === "group" || gateway?.entryKind === "external") return;
    if (gateway && this.fingerprints.has(id)) this.checkFingerprint(gateway);
    const rawResult = this.results.get(id);
    if (rawResult?.errorKind && rawResult.errorKind !== "transient") return rawResult;
    const result = rawResult && projectQuotaSnapshot(rawResult, nowMs);
    const latestHeader = includeHeaders ? this.headerResults.get(id) : undefined;
    const health = this.health.get(id, nowMs);
    const cooldownUntil = health.status === "cooldown" && health.lastHttpStatus === 429 ? health.cooldownUntil : undefined;
    const rateLimitUntil = Math.max(Date.parse(latestHeader?.snapshot.resetsAt ?? "") || 0, cooldownUntil ?? 0);
    const header = latestHeader?.snapshot.state === "rate_limited" && rateLimitUntil <= nowMs ? undefined : latestHeader;
    const cachedHeader = includeHeaders ? this.store.get(id)?.headerSnapshot : undefined;
    const rawHeader = header?.snapshot ?? cachedHeader;
    const projectedHeader = rawHeader && projectQuotaSnapshot(rawHeader, nowMs);
    const restoredHeader = header ? header.restored : cachedHeader !== undefined;
    const observed = restoredHeader && !projectedHeader?.windows?.length ? undefined : projectedHeader;
    const subscriptions = result?.source === "adapter-query" && !result.errorKind &&
      gateway && usesOpenCodeGoQuota(gateway) ? result.windows : undefined;
    const mergeWindows = (headers?: QuotaValues["windows"]) => subscriptions?.length
      ? [...subscriptions, ...(headers ?? []).filter(window => !subscriptions.some(primary => primary.key === window.key))]
      : headers;
    if (health.status === "exhausted") {
      const exhausted = result?.state === "exhausted" ? result : runtimeSnapshot(id, health, result);
      const resetsAt = observed?.resetsAt ?? exhausted.resetsAt;
      const windows = mergeWindows(observed?.windows);
      return observed ? { ...exhausted, ...(windows && { windows }), ...(resetsAt ? { resetsAt } : {}),
        checkedAt: observed.checkedAt > exhausted.checkedAt ? observed.checkedAt : exhausted.checkedAt } : exhausted;
    }
    if (!observed) return result;
    const rateLimited = observed.state === "rate_limited";
    const hardReset = header?.hardLimit && header.snapshot.resetsAt;
    const state: GatewayQuotaState = rateLimited ? "rate_limited" : hardReset && Date.parse(hardReset) > nowMs
      ? "exhausted" : observed.windows?.length ? classifyQuotaState(observed) : "ok";
    const current = { ...observed, state,
      ...(rateLimited ? { resetsAt: new Date(rateLimitUntil).toISOString() } : {}) };
    if (result?.source !== "adapter-query") return current;
    if (subscriptions?.length) {
      const windows = mergeWindows(observed.windows);
      return { ...result, windows, state: statePriority[result.state] > statePriority[state] ? result.state : state,
        resetsAt: current.resetsAt ?? result.resetsAt,
        checkedAt: current.checkedAt > result.checkedAt ? current.checkedAt : result.checkedAt };
    }
    const balance = balanceFields(result);
    const hasBalance = Object.keys(balance).length > 0;
    if (!rateLimited && !hasBalance && result.state === "unknown" && result.checkedAt >= observed.checkedAt) {
      return { ...result, ...(observed.windows ? { windows: observed.windows } : {}),
        ...(!result.resetsAt && observed.resetsAt ? { resetsAt: observed.resetsAt } : {}) };
    }
    const resetsAt = current.resetsAt ?? (hasBalance ? result.resetsAt : undefined);
    return { ...current, ...balance, state: hasBalance && statePriority[result.state] > statePriority[state] ? result.state : state,
      ...(result.errorKind && { errorKind: result.errorKind }), ...(result.stale && { stale: result.stale }),
      ...(result.balanceBreakdown && { balanceBreakdown: result.balanceBreakdown }),
      ...(resetsAt ? { resetsAt } : {}), ...(result.message ? { message: result.message } : {}),
      checkedAt: result.stale || (rateLimited && hasBalance) ? result.checkedAt : observed.checkedAt > result.checkedAt ? observed.checkedAt : result.checkedAt };
  }

  getSnapshot(gateway: QuotaGateway, catalog?: Catalog, includeHeaders = true): GatewayQuotaSnapshot {
    if (gateway.entryKind === "external") return snapshot(gateway.id, { state: "unknown" }, "adapter-query", "");
    if (gateway.entryKind !== "group") {
      const now = Date.now();
      const cached = this.providerSnapshot(gateway.id, includeHeaders, now, gateway);
      const consoleUrl = cached?.consoleUrl ?? regionalConsoleUrl(gateway, this.adapters.builtinInfo(gateway)?.consoleUrl);
      if (cached) {
        const burnRate = !cached.stale && !cached.errorKind ? this.burnRates.get(gateway.id)?.predict(now) : undefined;
        return { ...cached, ...(consoleUrl && { consoleUrl }), ...(burnRate && { burnRate }) };
      }
      const retiredConsoleUrl = siliconflowConsole(gateway);
      const unsupported = gateway.authMode !== "subscription" && this.adapters.builtinQuotaSupport(gateway) === false;
      return snapshot(gateway.id, retiredConsoleUrl ? {
        state: "unsupported", errorKind: "retired", consoleUrl: retiredConsoleUrl, message: "余额接口已退役，请在供应商控制台查看余额。",
      } : {
        state: unsupported ? "unsupported" : "unknown",
        ...(unsupported && consoleUrl ? { consoleUrl } : {}),
      }, "adapter-query", "");
    }

    const routes = enabledTargets(gateway, catalog)
      .map((target) => target && this.getSnapshot(target, undefined, includeHeaders));
    const single = routes.length === 1 && routes[0];
    if (single && (single.source !== "adapter-query" || this.results.has(single.gatewayId) || single.errorKind)) {
      const { gatewayId, scope, scopeId, source, checkedAt, ...values } = single;
      return snapshot(gateway.id, values, source, checkedAt);
    }
    const counts = { ok: 0, low: 0, rate_limited: 0, exhausted: 0, unknown: 0, unsupported: 0 };
    let checkedAt = "";
    for (const route of routes) {
      counts[route?.state ?? "unknown"]++;
      if (route && route.state !== "unsupported"
        && (route.source !== "adapter-query" || this.results.has(route.gatewayId)) && route.checkedAt > checkedAt) {
        checkedAt = route.checkedAt;
      }
    }
    const total = routes.length;
    const unavailable = [
      counts.rate_limited ? `${counts.rate_limited} 条限流中` : "",
      counts.exhausted ? `${counts.exhausted} 条已耗尽` : "",
    ].filter(Boolean);
    const summary = unavailable.length ? `（${unavailable.join("，")}）` : "";
    let state: GatewayQuotaState = "unknown";
    let message = total ? `${total} 条启用路线整体额度未知${summary}` : "没有启用的供应商路线";
    let resetsAt: string | undefined;
    if (total && counts.exhausted === total) {
      state = "exhausted";
      message = `全部 ${total} 条启用路线额度已耗尽`;
    } else if (counts.rate_limited && counts.rate_limited + counts.exhausted === total) {
      state = "rate_limited";
      message = counts.rate_limited === total ? `全部 ${total} 条启用路线限流中` : `模型组暂时没有可用路线${summary}`;
      resetsAt = routes.flatMap(route => route?.state === "rate_limited" && route.resetsAt ? [route.resetsAt] : []).sort()[0];
    } else if (counts.ok) {
      state = "ok";
      message = `${counts.ok}/${total} 条路线额度正常${summary}`;
    } else if (counts.low) {
      state = "low";
      message = `${counts.low}/${total} 条路线余额偏低${summary}`;
    } else if (total && counts.unsupported === total) {
      state = "unsupported";
      message = "所有启用路线均不支持查询余额";
    }
    const sources = routes.filter(route => route?.state === state).map(route => route?.source);
    const source = sources.includes("runtime-error") ? "runtime-error" : sources.includes("response-header") ? "response-header" : "adapter-query";
    return snapshot(gateway.id, { state, message, ...(resetsAt ? { resetsAt } : {}) }, source, checkedAt);
  }

  async getSnapshots(input: GatewayQuotaQueryInput = {}): Promise<GatewayQuotaQueryResult> {
    let catalog = await this.readCatalog();
    const ids = new Set(input.ids ?? catalog.keys());
    if (input.refresh) {
      const targets = new Map<string, ProviderGateway>();
      for (const id of ids) {
        const gateway = catalog.get(id);
        if (!gateway) continue;
        const providers = gateway.entryKind === "group" ? enabledTargets(gateway, catalog) : [gateway];
        for (const provider of providers) {
          if (provider && isProviderGateway(provider) && provider.authMode !== "subscription" &&
              this.adapters.builtinQuotaSupport(provider) !== false) targets.set(provider.id, provider);
        }
      }
      if (targets.size) {
        const providers = [...targets.values()];
        if (input.auto) await this.refreshReadyProviders(providers, this.timing.singleAutoTtlMs).catch(() => undefined);
        else await Promise.all(providers.map(provider => this.refresh(provider)));
        catalog = await this.readCatalog();
      }
    }
    const snapshots: GatewayQuotaSnapshot[] = [];
    for (const id of ids) {
      const gateway = catalog.get(id);
      if (gateway && gateway.entryKind !== "external") snapshots.push(this.getSnapshot(gateway, catalog));
    }
    return { snapshots };
  }

  scheduleAutoRefresh(gateways: readonly GatewayListItem[], catalog: Catalog | undefined, { mode }: { mode: "single" | "batch" }): void {
    if (this.disposed) return;
    const ttlMs = mode === "single" ? this.timing.singleAutoTtlMs : this.timing.batchAutoTtlMs;
    for (const gateway of gateways) {
      if (gateway.entryKind === "group") {
        if (mode === "single") void this.scheduleGroup(gateway, catalog, ttlMs).catch(() => undefined);
      } else if (this.shouldAutoRefresh(gateway, ttlMs)) {
        void this.refresh(gateway, true).catch(() => undefined);
      }
    }
  }

  private async scheduleGroup(group: GatewayListItem, catalog: Catalog | undefined, ttlMs: number): Promise<void> {
    const candidates = new Map<string, ProviderGateway>();
    for (const target of enabledTargets(group, catalog)) {
      if (target && !("diskDigest" in target) && isProviderGateway(target)) candidates.set(target.id, target);
    }
    await this.refreshReadyProviders([...candidates.values()], ttlMs);
  }

  private async refreshReadyProviders(providers: readonly ProviderGateway[], ttlMs: number): Promise<void> {
    const candidates = providers.filter(provider => this.shouldAutoRefresh(provider, ttlMs))
      .map(provider => ({ provider, generation: this.gateways.quotaGeneration(provider.id) }));
    if (!candidates.length) return;
    const ready = await this.gateways.readyProviderIds(candidates.map(({ provider }) => provider));
    await Promise.all(candidates.map(({ provider, generation }) => {
      if (ready.has(provider.id) && this.gateways.quotaGeneration(provider.id) === generation && this.shouldAutoRefresh(provider, ttlMs)) {
        // The serialized read confirms the current destination before using its credential.
        return this.refresh(provider, true).catch(() => undefined);
      }
    }));
  }

  onInferenceSuccess(gateway: ProviderGateway, generation: symbol | undefined): void {
    const { id } = gateway;
    const ttlMs = this.timing.postInferenceCooldownMs;
    const current = () => !this.disposed && this.gateways.quotaGeneration(id) === generation;
    if (!current() || this.pendingTimers.has(id) || !this.shouldAutoRefresh(gateway, ttlMs, true) || !current()) return;
    this.fingerprints.set(id, quotaFingerprint(gateway));
    const timer = setTimeout(() => {
      this.pendingTimers.delete(id);
      if (current() && this.shouldAutoRefresh(gateway, ttlMs, true) && current()) {
        void this.refresh(gateway, true).catch(() => undefined);
      }
    }, this.timing.postInferenceDelayMs);
    timer.unref?.();
    this.pendingTimers.set(id, timer);
  }

  private shouldAutoRefresh(gateway: QuotaProvider, ttlMs: number, afterInference = false): boolean {
    if (this.disposed || gateway.entryKind === "group" || gateway.entryKind === "external" || gateway.authMode === "subscription") return false;
    if ((gateway.authMode ?? "api-key") === "api-key" && "diskDigest" in gateway &&
        (!gateway.apiKeyConfigured || !gateway.configConfirmed)) return false;
    if (this.adapters.builtinQuotaSupport(gateway) === false || siliconflowConsole(gateway)) return false;
    const { id } = gateway;
    if (this.fingerprints.has(id)) this.checkFingerprint(gateway);
    const now = Date.now();
    const result = this.results.get(id);
    if (skipsAutomaticQuota(result) || skipsAutomaticQuota(this.store.get(id)?.snapshot) ||
        now < (this.backoff.get(id)?.untilMs ?? -Infinity) || this.inFlight.has(id)) return false;
    const lastAttempt = this.lastAttemptAt.get(id) ?? -Infinity;
    const cycleReset = periodicExhaustionReset(result);
    const cycleJustReset = cycleReset !== undefined && cycleReset <= now && lastAttempt < cycleReset;
    if (afterInference) {
      const header = this.headerResults.get(id);
      if ((!cycleJustReset && now - lastAttempt < ttlMs) ||
          (result && projectQuotaSnapshot(result, now).state === "exhausted") || this.health.get(id, now).status === "exhausted" ||
          this.providerSnapshot(id, true, now, gateway)?.state === "exhausted") return false;
      if (header && (header.status ?? 200) < 400 && header.snapshot.state !== "rate_limited") {
        const observedAtMs = Date.parse(header.snapshot.checkedAt);
        const freshWindows = header.restored ? header.snapshot.windows : header.freshWindows;
        if (!cycleJustReset && now - observedAtMs < ttlMs && freshWindows?.some(window =>
          !SHORT_WINDOW_KEYS.has(window.key) && isWindowActive(window, observedAtMs, now))) return false;
      }
    }
    return cycleJustReset || !result || Boolean(result.stale || result.errorKind) || now - Date.parse(result.checkedAt) >= ttlMs;
  }

  setCatalog(catalog: Map<string, Gateway>): void {
    this.catalog = catalog;
  }

  observeHeaders(gateway: ProviderGateway, headers: Headers, status?: number, secrets?: Secrets): void {
    if (this.disposed) return;
    const gatewayId = gateway.id;
    const fingerprint = this.checkFingerprint(gateway);
    this.catalog.set(gatewayId, gateway);
    const nowMs = Date.now();
    const values = parseQuotaResponseHeaders(headers, { status, nowMs });
    if (!values) {
      if (status !== undefined && status >= 200 && (status < 300 || status >= 500) &&
          this.headerResults.get(gatewayId)?.snapshot.state === "rate_limited") {
        this.headerResults.delete(gatewayId);
        void this.publishAffected(new Set([gatewayId])).catch(() => undefined);
      }
      return;
    }
    const health = this.health.get(gatewayId, nowMs);
    if (status === 429 && health.status === "cooldown" && health.lastHttpStatus === 429 && health.cooldownUntil !== undefined) {
      values.resetsAt = new Date(health.cooldownUntil).toISOString();
    }
    const observed = snapshot(gatewayId, values, "response-header", new Date(nowMs).toISOString());
    const hardLimit = status !== 429 && (status === 402 || isUnifiedQuotaRejected(headers));
    this.fingerprints.set(gatewayId, fingerprint);
    const previous = this.store.get(gatewayId)?.headerSnapshot;
    const windows = mergePeriodicHeaderWindows(previous?.windows, observed.windows);
    const resetsAt = observed.resetsAt ??
      (hardLimit || observed.state === "rate_limited" ? undefined : nextWindowReset(windows, nowMs));
    this.headerResults.set(gatewayId, { snapshot: {
      ...observed, ...(windows && { windows }), ...(resetsAt && { resetsAt }),
    }, status, hardLimit, freshWindows: observed.windows });
    if ((status ?? 200) < 400 && !hardLimit) {
      this.store.recordHeaders(fingerprint, observed, nowMs, secrets);
    }
    if (status !== undefined && status >= 200 && status < 300) this.trackBurnRate(observed, nowMs);
    const next = this.providerSnapshot(gatewayId, true, nowMs, gateway);
    if (!next) return;
    const last = this.lastHeaderPublishAt.get(gatewayId);
    if (last !== undefined && nowMs - last < HEADER_PUBLISH_INTERVAL_MS && this.published.get(gatewayId)?.state === next.state) return;
    const burnRate = !next.stale && !next.errorKind ? this.burnRates.get(gatewayId)?.predict(nowMs) : undefined;
    if (this.publish(burnRate ? { ...next, burnRate } : next)) {
      this.lastHeaderPublishAt.set(gatewayId, nowMs);
      this.publishGroups(this.catalog, new Set([gatewayId]));
    }
  }

  private cancelTimer(id: string): void {
    const timer = this.pendingTimers.get(id);
    if (timer !== undefined) clearTimeout(timer);
    this.pendingTimers.delete(id);
  }

  private clear(id: string): void {
    this.fingerprints.delete(id);
    this.results.delete(id);
    this.burnRates.delete(id);
    this.headerResults.delete(id);
    this.lastHeaderPublishAt.delete(id);
    this.lastAttemptAt.delete(id);
    this.backoff.delete(id);
    this.inFlight.delete(id);
    this.cancelTimer(id);
    this.health.setPeriodicQuotaExhaustion(id, undefined);
    this.store.delete(id);
  }

  async invalidate(ids: string[]) {
    const affected = new Set(ids);
    for (const id of affected) {
      this.gateways.advanceQuotaGeneration(id);
      this.clear(id);
    }
    await this.store.flush().catch(this.onPersistenceError);
    return this.publishAffected(affected);
  }

  async forget(id: string): Promise<void> {
    this.gateways.advanceQuotaGeneration(id);
    this.clear(id);
    this.catalog.delete(id);
    this.published.delete(id);
    await this.store.flush().catch(this.onPersistenceError);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const id of this.pendingTimers.keys()) this.cancelTimer(id);
    this.disposeController.abort();
    this.inFlight.clear();
    for (const waiter of this.waiting.splice(0)) waiter.resume(false);
    await this.store.dispose().catch(this.onPersistenceError);
  }

  onHealthChanged(id: string, health: GatewayProviderHealth): void {
    if (this.disposed || this.syncingHealthIds.has(id)) return;
    const header = this.headerResults.get(id);
    const rateLimitEnded = header?.snapshot.state === "rate_limited" &&
      (health.status === "healthy" ? header.status === 429 : health.lastHttpStatus !== 429);
    if (rateLimitEnded) this.headerResults.delete(id);
    const cached = this.results.get(id);
    const recovered = health.status === "healthy" &&
      (this.published.get(id)?.state === "exhausted" || cached?.state === "exhausted" || header?.hardLimit);
    if (recovered) {
      this.clearFailedHeaders(id, health.lastSuccessAt);
      if (cached && projectQuotaSnapshot(cached, Date.now()).state === "exhausted") {
        this.results.delete(id);
        this.store.clearExhausted(id);
      }
    }
    if (health.status === "exhausted" || recovered || rateLimitEnded) {
      void this.publishAffected(new Set([id])).catch(() => undefined);
    }
  }

  private clearFailedHeaders(id: string, checkedAt?: string): void {
    const header = this.headerResults.get(id);
    if (header && (header.status ?? 0) >= 400 && (!checkedAt || header.snapshot.checkedAt <= checkedAt)) {
      this.headerResults.delete(id);
    }
  }

  private publish(next: GatewayQuotaSnapshot, includeTimestamp = false): boolean {
    const previous = this.published.get(next.gatewayId);
    if (previous && previous.state === next.state && previous.source === next.source
      && previous.remaining === next.remaining && previous.limit === next.limit && previous.unit === next.unit
      && previous.resetsAt === next.resetsAt && previous.message === next.message
      && previous.errorKind === next.errorKind && previous.stale === next.stale
      && (!includeTimestamp || previous.checkedAt === next.checkedAt)
      && isDeepStrictEqual(previous.balanceBreakdown, next.balanceBreakdown)
      && isDeepStrictEqual(previous.burnRate, next.burnRate) && isDeepStrictEqual(previous.windows, next.windows)) return false;
    this.published.set(next.gatewayId, next);
    this.events.emit("quota.changed", { gatewayId: next.gatewayId, snapshot: next });
    return true;
  }

  private publishGroups(catalog: ReadonlyMap<string, Gateway>, ids: ReadonlySet<string>, includeTimestamp = false): void {
    for (const gateway of catalog.values()) {
      if (gateway.entryKind === "group" && groupRoutes(gateway).some((route) => route.enabled !== false && ids.has(route.gatewayId))) {
        this.publish(this.getSnapshot(gateway, catalog), includeTimestamp);
      }
    }
  }

  private async readCatalog(): Promise<Map<string, Gateway>> {
    const catalog = await this.gateways.readProviderMap();
    this.setCatalog(catalog);
    return catalog;
  }

  private async publishAffected(ids: ReadonlySet<string>, refresh?: { current: () => boolean }) {
    const catalog = await this.gateways.readProviderMap();
    if (this.disposed || (refresh && !refresh.current())) return catalog;
    this.setCatalog(catalog);
    for (const id of ids) {
      const gateway = catalog.get(id);
      if (gateway) {
        const next = this.getSnapshot(gateway, catalog);
        if (!refresh || refresh.current()) this.publish(next, Boolean(refresh));
      }
    }
    if (!refresh || refresh.current()) this.publishGroups(catalog, ids, Boolean(refresh));
    return catalog;
  }

  private enqueue(waiter: QuotaWaiter): void {
    const firstAutomatic = waiter.priority ? this.waiting.findIndex(item => !item.priority) : -1;
    if (firstAutomatic < 0) this.waiting.push(waiter);
    else this.waiting.splice(firstAutomatic, 0, waiter);
  }

  private async acquireSlot(id: string, priority: boolean): Promise<boolean> {
    if (this.disposed) return false;
    if (this.active >= MAX_CONCURRENT_REFRESHES) return new Promise<boolean>(resume => this.enqueue({ id, resume, priority }));
    this.active++;
    return true;
  }

  private refresh(gateway: QuotaProvider, automatic = false): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const { id } = gateway;
    const fingerprint = this.checkFingerprint(gateway);
    if (!automatic) this.cancelTimer(id);
    const existing = this.inFlight.get(id);
    if (existing) {
      if (automatic) return Promise.resolve();
      if (existing.requests >= 16) return Promise.resolve();
      if (existing.requests === 0) {
        for (let index = this.waiting.length - 1; index >= 0; index--) {
          if (this.waiting[index].id !== id) continue;
          const [waiter] = this.waiting.splice(index, 1);
          this.enqueue({ ...waiter, priority: true });
          break;
        }
      }
      existing.requests++;
      return existing.done;
    }
    this.fingerprints.set(id, fingerprint);
    const generation = this.gateways.quotaGeneration(id);
    const ownsSlot = () => this.inFlight.get(id) === flight;
    const current = () => !this.disposed && ownsSlot() && this.gateways.quotaGeneration(id) === generation;
    const flight = { requests: automatic ? 0 : 1, done: this.acquireSlot(id, !automatic).then(async acquired => {
      if (!acquired) return;
      try {
        if (!current()) return;
        const startedAt = Date.now();
        this.lastAttemptAt.set(id, startedAt);
        const result = await this.query(id, fingerprint, current, automatic);
        if (!result || !current()) return;
        if (this.applyResult(id, fingerprint, result, startedAt, automatic && flight.requests === 0)) {
          await this.publishAffected(new Set([id]), { current });
        }
      } finally {
        if (ownsSlot()) this.inFlight.delete(id);
        const waiter = this.waiting.shift();
        if (waiter) waiter.resume(true);
        else this.active--;
      }
    }) };
    this.inFlight.set(id, flight);
    return flight.done;
  }

  private applyResult(id: string, fingerprint: string, result: QuotaQuery, startedAt: number, keepCacheOnFailure: boolean): boolean {
    const { secrets, values: { message, balanceBreakdown, windows, ...values } } = result;
    const throttledUntilMs = keepCacheOnFailure ? result.throttledUntilMs : undefined;
    const kind = throttledUntilMs !== undefined ? "transient" : values.errorKind;
    if (kind === "transient" || kind === "parse") {
      const previous = this.backoff.get(id);
      const delayMs = Math.min(this.timing[`${kind}BackoffMaxMs`],
        previous?.kind === kind ? previous.delayMs * 2 : this.timing[`${kind}BackoffBaseMs`]);
      this.backoff.set(id, { kind, delayMs, untilMs: Math.max(Date.now() + delayMs, throttledUntilMs ?? 0) });
      if (keepCacheOnFailure) return false;
    } else {
      this.backoff.delete(id);
    }
    const health = this.health.get(id);
    const cached = this.results.get(id);
    if (kind === "transient" && cached && cached.state !== "unknown" &&
        (!cached.errorKind || cached.errorKind === "transient")) {
      this.results.set(id, { ...cached, stale: true, errorKind: "transient",
        message: safeMessage((message ?? "本次余额查询失败。") + "显示上次成功查询的余额。", secrets) });
      return true;
    }
    const safeWindows = windows?.filter(({ key, group }) =>
      cleanText(key, secrets) === key && (!group || cleanText(group, secrets) === group));
    let next = snapshot(id, {
      ...values,
      ...(message && { message: safeMessage(message, secrets) }),
      ...(balanceBreakdown && { balanceBreakdown: balanceBreakdown.map(row => ({ ...row, label: cleanText(row.label, secrets).slice(0, 64) })) }),
      ...(safeWindows?.length && { windows: safeWindows }),
    }, result.runtimeError ? "runtime-error" : "adapter-query");
    this.store.recordQuery(fingerprint, next, secrets);
    if (next.errorKind) {
      if (next.errorKind !== "transient") this.headerResults.delete(id);
      this.results.set(id, next);
      return true;
    }
    this.syncingHealthIds.add(id);
    try {
      if (next.state === "exhausted") {
        const deadline = periodicExhaustionReset(next);
        this.health.setPeriodicQuotaExhaustion(id, deadline, { code: UPSTREAM_QUOTA_EXHAUSTED, message: next.message });
        if (deadline === undefined && (result.runtimeError || this.health.get(id).status !== "exhausted")) {
          this.health.recordFailure(id, { kind: "quota_exhausted", retryable: true, message: next.message },
            result.runtimeError?.status, result.runtimeError?.code ?? UPSTREAM_QUOTA_EXHAUSTED);
        }
      } else if (next.state === "ok" || next.state === "low") {
        this.health.setPeriodicQuotaExhaustion(id, undefined);
        const exhaustedAt = Date.parse(health.lastFailureAt ?? "");
        if (health.status === "exhausted" && (!Number.isFinite(exhaustedAt) || startedAt >= exhaustedAt)) {
          this.clearFailedHeaders(id, next.checkedAt);
          this.health.reset(id);
        }
      } else if (health.status === "exhausted") {
        const exhausted = cached?.state === "exhausted" ? cached : runtimeSnapshot(id, health, cached);
        next = next.state === "unsupported"
          ? { ...exhausted, checkedAt: next.checkedAt }
          : { ...exhausted, checkedAt: next.checkedAt, message: safeMessage("刷新余额失败：" + (next.message ?? NO_QUOTA_DATA)) };
      }
    } finally {
      this.syncingHealthIds.delete(id);
    }
    this.results.set(id, next);
    this.trackBurnRate(next, Date.parse(next.checkedAt));
    return true;
  }

  private async query(id: string, fingerprint: string, current: () => boolean, automatic: boolean): Promise<QuotaQuery | undefined> {
    let secrets: Secrets = [];
    const unknown = (message: string, errorKind: QuotaValues["errorKind"] = "parse"): QuotaQuery =>
      ({ values: { state: "unknown", errorKind, message }, secrets });
    let dispatched = false;
    try {
      const hasDestination = (gateway: Gateway): gateway is ProviderGateway =>
        isProviderGateway(gateway) && gateway.authMode !== "subscription" && quotaFingerprint(gateway) === fingerprint;
      const target = await this.gateways.serial(id, async () => {
        if (!current() || (automatic && !hasDestination(await this.gateways.read(id)))) return;
        if (!current()) return;
        const authorized = await this.gateways.authorized(id);
        if (!hasDestination(authorized.gateway) || !current()) return;
        secrets = includeJsonEscapes([authorized.apiKey]);
        const managementKey = isOpenRouterManagementGateway(authorized.gateway) ? await this.gateways.readManagementKey(id) : undefined;
        return { gateway: authorized.gateway, apiKey: authorized.apiKey, managementKey };
      });
      if (!target || !current()) return;
      const { gateway, apiKey, managementKey } = target;
      secrets = includeJsonEscapes([apiKey, managementKey]);
      const adapter = await this.adapters.resolveQuota(gateway);
      if (!adapter) return unknown("未找到供应商适配器。");
      const resolvedConsoleUrl = regionalConsoleUrl(gateway, adapter.info.consoleUrl);
      const unsupported = (): QuotaQuery => ({ values: { state: "unsupported", consoleUrl: resolvedConsoleUrl }, secrets });
      if (!adapter.planQuotaQuery || !adapter.parseQuota) {
        return unsupported();
      }
      const openCodeGo = !adapter.isExternal && adapter.info.id === OPENCODE_GO_ADAPTER;
      if (openCodeGo && (!apiKey || (gateway.authMode ?? "api-key") !== "api-key")) {
        return unknown("OpenCode Go 需要受权 API Key。", "auth");
      }

      const proxy = await this.settings.resolveEffectiveProxy(gateway);
      const bodySecrets = includeJsonEscapes([apiKey, managementKey, ...proxyCredentialSecrets(proxy, false)]);
      secrets = [...bodySecrets, ...includeJsonEscapes([proxy.auth?.username])];
      const rawPlan = await adapter.planQuotaQuery(gateway);
      if (!rawPlan) return unsupported();
      const plan = sanitizeAdapterPlan(gateway, rawPlan, adapter.isExternal);
      const lookup = await adapter.resolveQuotaLookup?.(plan.url);
      if (!current()) return;
      const includeGatewayHeaders = adapter.info.source !== "local" || plan.includeAuth;
      dispatched = true;
      const response = await dispatchUpstreamRequest({
        url: plan.url, method: plan.method, body: plan.body, proxy, lookup, timeoutMs: 15_000, clientSignal: this.disposeController.signal,
        headers: openCodeGo ? new Headers({ authorization: "Bearer " + apiKey }) :
          upstreamHeaders(includeGatewayHeaders ? gateway : { ...gateway, headers: undefined }, apiKey, {},
            plan.body !== undefined, plan.headers, plan.includeAuth, plan.authScheme),
      });
      const redirect = blockRedirect(response);
      if (redirect) return unknown(redirect);
      const body = await readBoundedBody(response, 64 * 1024).catch((error: unknown) => {
        if (response.ok) throw error;
        return { text: "", truncated: true };
      });
      dispatched = false;
      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      const html = contentType.includes("text/html") || contentType.includes("xhtml")
        || /^\s*<(?:!doctype\s+html|html\b)/i.test(body.text);
      const responseCode = quotaNumber(quotaBody(body.text)?.code);
      const consoleUrl = siliconflowConsole(gateway);
      if (response.status === 410 || (consoleUrl && responseCode === 20092)) {
        return { values: { state: "unsupported", errorKind: "retired", consoleUrl,
          message: consoleUrl ? "余额接口已退役，请在供应商控制台查看余额。" : "上游余额接口已退役。" } };
      }
      if (response.status === 401 || response.status === 403) return unknown("上游拒绝余额查询，请核对 API Key。", "auth");
      if (response.status >= 500 || response.status === 408) return unknown("上游暂时无法查询余额，请稍后再试。", "transient");
      if (!response.ok) {
        const { classified, code } = await classifyUpstreamError(
          this.adapters, gateway, response.status, response.headers, html ? "" : body.text, secrets,
        );
        const message = classified.message ?? `上游返回 HTTP ${response.status}。`;
        const failure: QuotaQuery = classified.kind === "quota_exhausted"
          ? { values: { state: "exhausted", message }, runtimeError: { status: response.status, code }, secrets }
          : classified.kind === "rate_limited"
            ? unknown("本次余额查询受限，请稍后再试。", "transient")
            : unknown(message);
        return response.status === 429 ? {
          ...failure, throttledUntilMs: Date.parse(parseQuotaResponseHeaders(response.headers, { status: 429 })?.resetsAt ?? "") || 0,
        } : failure;
      }
      if (body.truncated) return unknown("上游额度响应超过 64 KiB。");
      if (html) return unknown("上游返回了网页，请核对供应商地址。");
      if (!quotaBody(body.text)) return unknown("上游未返回有效的余额 JSON。");

      const parsed = quotaValuesSchema.safeParse(await adapter.parseQuota(gateway, {
        status: response.status,
        headers: sanitizeResponseHeadersForAdapter(response.headers, secrets),
        body: adapter.isExternal ? redactSecrets(body.text, bodySecrets) : body.text,
      }));
      if (!parsed.success) return unknown("适配器返回的额度信息无效。");
      const values = parsed.data;
      if (managementKey && current()) {
        const balance = await this.fetchOpenRouterCredits(managementKey, proxy).catch(() => undefined);
        if (balance !== undefined) values.balanceBreakdown = [
          ...(values.remaining !== undefined ? [{ label: "Key 限额余量", amount: values.remaining, unit: "usd" as const, kind: "key-limit" as const }] : []),
          { label: "账户总余额", amount: balance, unit: "usd", kind: "account-credits" },
        ];
      }
      return { values, secrets };
    } catch (error) {
      if (isVortexError(error)) {
        if (automatic && (error.details?.code === "GATEWAY_KEY_MISSING" || error.details?.code === "GATEWAY_KEY_DESTINATION_CHANGED")) return;
        const auth = error.code === "UNAUTHORIZED" || error.code === "FAILED_PRECONDITION";
        const transient = error.code === "UNAVAILABLE" || error.code === "TIMEOUT" ||
          error.code === "BUSY" || error.code === "INTERNAL";
        return unknown(error.message, auth ? "auth" : transient ? "transient" : "parse");
      }
      return dispatched ? unknown("余额查询中断，请检查网络后再试。", "transient") : unknown("无法准备余额查询。");
    }
  }

  private async fetchOpenRouterCredits(key: string, proxy: Awaited<ReturnType<SettingsStore["resolveEffectiveProxy"]>>) {
    const response = await dispatchUpstreamRequest({ url: "https://openrouter.ai/api/v1/credits", method: "GET", proxy,
      timeoutMs: 15_000, clientSignal: this.disposeController.signal, headers: new Headers({ authorization: "Bearer " + key }) });
    if (blockRedirect(response)) return;
    const body = await readBoundedBody(response, 64 * 1024);
    if (response.ok && !body.truncated) return parseOpenRouterCredits(body.text);
  }
}
