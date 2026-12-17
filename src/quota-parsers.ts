import { classifyQuotaState, type ProviderAdapterHttpResponse } from "@hikoo-core/ai-law-contracts";
import type { GatewayQuotaSnapshot } from "./contract.js";
import { isIsoTimestamp, parseQuotaResponseHeaders, quotaNumber } from "./quota-headers.js";

export type QuotaValues = Omit<GatewayQuotaSnapshot, "scope" | "scopeId" | "gatewayId" | "source" | "checkedAt">;

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isNonnegativeNumber = (value: unknown): value is number => isFiniteNumber(value) && value >= 0;
const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export function quotaBody(body: string): Record<string, unknown> | undefined {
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

export function parseOpenCodeGoQuota(response: ProviderAdapterHttpResponse): QuotaValues {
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

export function quotaQueryWindows(windows?: GatewayQuotaSnapshot["windows"]) {
  const text = windows?.filter(window => window.group === "text");
  return text?.length ? text : windows;
}
