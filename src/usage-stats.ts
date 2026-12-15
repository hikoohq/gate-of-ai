import { invalidArgument } from "@hikoo-core/ai-law-contracts";
import type { GatewayUsageBudgetConfig, GatewayUsageBudgetStatus, GatewayUsageErrorBreakdown,
  GatewayUsageErrorKind, GatewayUsageRange, GatewayUsageTotals } from "./contract.js";
import { entryInputTokens, entryOutputTokens, type StoredUsageEntry } from "./usage-ledger.js";
import { nonNegInt } from "./usage-peek.js";

const counters = ["requests", "errors", "failoverSaves", "usageKnownRequests", "usageUnknownRequests", "inputTokens",
  "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "tpsCount"] as const;
type Histogram = Record<number, [count: number, sum: number]>;
const histograms = ["ttftHist", "durHist", "tpsHist"] as const;
const errorFields = ["rateLimit", "server", "timeout", "network", "other"] as const;
const errorField: Record<GatewayUsageErrorKind, keyof GatewayUsageErrorBreakdown> = {
  "429": "rateLimit", "5xx": "server", timeout: "timeout", network: "network", other: "other",
};

export type UsageCounts = Record<typeof counters[number], number> & {
  hasCacheRead?: true;
  hasCacheWrite?: true;
  tpsSum: number;
  errorBreakdown?: Partial<GatewayUsageErrorBreakdown>;
} & Partial<Record<typeof histograms[number], Histogram>>;

export function counts(raw: Partial<UsageCounts> = {}): UsageCounts {
  const result = { ...Object.fromEntries(counters.map(key => [key, nonNegInt(raw[key]) ?? 0])), tpsSum: 0 } as UsageCounts;
  result.inputTokens = Math.max(result.inputTokens, result.cacheReadTokens + result.cacheWriteTokens);
  result.outputTokens = Math.max(result.outputTokens, result.reasoningTokens);
  if (raw.hasCacheRead || result.cacheReadTokens > 0) result.hasCacheRead = true;
  if (raw.hasCacheWrite || result.cacheWriteTokens > 0) result.hasCacheWrite = true;
  result.tpsSum = Number.isFinite(raw.tpsSum) && raw.tpsSum! >= 0 ? raw.tpsSum! : 0;
  for (const field of errorFields) {
    const value = nonNegInt(raw.errorBreakdown?.[field]);
    if (value) (result.errorBreakdown ??= {})[field] = value;
  }
  if (!result.errorBreakdown && result.errors) result.errorBreakdown = { other: result.errors };
  for (const field of histograms) {
    for (const [index, slot] of Object.entries(raw[field] ?? {})) {
      const i = Number(index);
      if (Number.isInteger(i) && i >= 0 && i < 24 && Array.isArray(slot)
          && nonNegInt(slot[0]) && Number.isFinite(slot[1]) && slot[1] >= 0) {
        (result[field] ??= {})[i] = [slot[0], slot[1]];
      }
    }
  }
  return result;
}

function oneSample(value?: number): Histogram | undefined {
  if (value === undefined) return;
  const index = Math.min(23, Math.floor(Math.log2(1 + value)));
  return { [index]: [1, value] };
}

export function entryCounts(entry: StoredUsageEntry): UsageCounts {
  return {
    requests: 1, errors: Number(entry.error), failoverSaves: Number(entry.failoverSaved === true),
    usageKnownRequests: Number(entry.usageKnown === true), usageUnknownRequests: Number(!entry.usageKnown),
    inputTokens: entryInputTokens(entry), outputTokens: entryOutputTokens(entry), reasoningTokens: entry.reasoningTokens,
    cacheReadTokens: entry.cacheReadTokens, cacheWriteTokens: entry.cacheWriteTokens,
    hasCacheRead: entry.hasCacheRead, hasCacheWrite: entry.hasCacheWrite,
    errorBreakdown: entry.error ? { [errorField[entry.errorKind ?? "other"]]: 1 } : undefined,
    ttftHist: oneSample(entry.ttftMs), durHist: oneSample(entry.durationMs), tpsHist: oneSample(entry.tps),
    tpsCount: entry.tps === undefined ? 0 : 1, tpsSum: entry.tps ?? 0,
  };
}

export function addCounts(to: UsageCounts, from: UsageCounts): void {
  for (const key of counters) to[key] += from[key];
  to.tpsSum += from.tpsSum;
  if (from.hasCacheRead) to.hasCacheRead = true;
  if (from.hasCacheWrite) to.hasCacheWrite = true;
  if (from.errorBreakdown) {
    const breakdown = to.errorBreakdown ??= {};
    for (const field of errorFields) {
      const value = from.errorBreakdown[field];
      if (value) breakdown[field] = (breakdown[field] ?? 0) + value;
    }
  }
  for (const field of histograms) {
    const source = from[field];
    if (!source) continue;
    const histogram = to[field] ??= {};
    for (const [key, [count, sum]] of Object.entries(source)) {
      const slot = histogram[Number(key)] ??= [0, 0];
      slot[0] += count;
      slot[1] += sum;
    }
  }
}

function percentile(histogram: Histogram | undefined, ratio: number): number | null {
  if (!histogram) return null;
  const bins = Object.values(histogram);
  let rank = Math.ceil(bins.reduce((count, bin) => count + bin[0], 0) * ratio);
  for (const [count, sum] of bins) {
    rank -= count;
    if (rank <= 0) return sum / count;
  }
  return null;
}

export function usageTotals(
  stats: UsageCounts, estimatedCostUsd: number | null, cacheSavedUsd: number | null, unpricedRequests: number,
): GatewayUsageTotals {
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens } = stats;
  const known = stats.usageKnownRequests > 0;
  return {
    requests: stats.requests, errors: stats.errors, failoverSaves: stats.failoverSaves,
    usageKnownRequests: stats.usageKnownRequests, usageUnknownRequests: stats.usageUnknownRequests, unpricedRequests,
    inputTokens: known ? inputTokens : null, outputTokens: known ? outputTokens : null,
    totalTokens: known ? inputTokens + outputTokens : null,
    freshInputTokens: known ? inputTokens - cacheReadTokens - cacheWriteTokens : null,
    cacheReadTokens: stats.hasCacheRead ? cacheReadTokens : null, cacheWriteTokens: stats.hasCacheWrite ? cacheWriteTokens : null,
    visibleOutputTokens: known ? outputTokens - reasoningTokens : null,
    reasoningTokens: known ? reasoningTokens : null,
    cacheHitRate: inputTokens > 0 ? Math.min(1, cacheReadTokens / inputTokens) : null,
    reasoningRatio: outputTokens > 0 ? Math.min(1, reasoningTokens / outputTokens) : null,
    estimatedCostUsd, cacheSavedUsd,
    ttftP50Ms: percentile(stats.ttftHist, 0.5), ttftP95Ms: percentile(stats.ttftHist, 0.95),
    durationP50Ms: percentile(stats.durHist, 0.5), durationP95Ms: percentile(stats.durHist, 0.95),
    avgTps: stats.tpsCount ? stats.tpsSum / stats.tpsCount : null, medianTps: percentile(stats.tpsHist, 0.5),
    errorBreakdown: { rateLimit: 0, server: 0, timeout: 0, network: 0, other: 0, ...stats.errorBreakdown },
  };
}

export const HOUR = 60 * 60 * 1_000;
const DAY = 24 * HOUR;
const twoDigits = (value: number) => String(value).padStart(2, "0");
export const localDateKey = (date: Date) => date.getFullYear() + "-" + twoDigits(date.getMonth() + 1) + "-" + twoDigits(date.getDate());
export const shiftDays = (date: Date, count: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + count);

export function dateStart(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const date = new Date(value + "T00:00:00");
  return localDateKey(date) === value ? date.getTime() : NaN;
}

export function bucketTime(date: string, hour?: number): number {
  return hour === undefined ? dateStart(date) : new Date(date + "T" + twoDigits(hour) + ":00:00").getTime();
}

export interface UsageWindow {
  start: number;
  end: number;
  fromDate: string;
  toDate: string;
  hourly: boolean;
}
function windowOf(start: number, end: number, hourly: boolean): UsageWindow {
  return { start, end, fromDate: localDateKey(new Date(start)), toDate: localDateKey(new Date(end - 1)), hourly };
}

export function usagePeriods(
  query: { range?: GatewayUsageRange; fromDate?: string; toDate?: string }, now: Date,
) {
  const range = query.range ?? (query.fromDate !== undefined || query.toDate !== undefined ? "custom" : "today");
  if (range === "24h") {
    const current = new Date(now);
    current.setMinutes(0, 0, 0);
    const end = current.getTime() + HOUR;
    return { range, current: windowOf(end - DAY, end, true), previous: windowOf(end - 2 * DAY, end - DAY, true) };
  }
  let start: Date, span: number, end: Date;
  if (range === "custom") {
    const { fromDate, toDate } = query;
    if (!fromDate || !toDate || !Number.isFinite(dateStart(fromDate)) || !Number.isFinite(dateStart(toDate)) || fromDate > toDate) {
      throw invalidArgument("Choose a valid start and end date.");
    }
    start = new Date(dateStart(fromDate));
    end = shiftDays(new Date(dateStart(toDate)), 1);
    span = Math.round((Date.parse(toDate) - Date.parse(fromDate)) / DAY) + 1;
  } else {
    span = range === "90d" ? 90 : range === "30d" ? 30 : range === "7d" ? 7 : 1;
    start = shiftDays(now, 1 - span);
    end = shiftDays(now, 1);
  }
  return { range, current: windowOf(start.getTime(), end.getTime(), range === "today"),
    previous: windowOf(shiftDays(start, -span).getTime(), start.getTime(), range === "today") };
}

export function inWindow(date: string, hour: number | undefined, window: UsageWindow): boolean {
  if (date < window.fromDate || date > window.toDate) return false;
  const time = bucketTime(date, hour);
  return time >= window.start && time < window.end;
}

export function seriesKey(date: string, hour?: number): string {
  return hour === undefined ? date : date + "T" + twoDigits(hour) + ":00";
}

export function budgetStatus(
  config: GatewayUsageBudgetConfig, now: Date, today: GatewayUsageTotals, month: GatewayUsageTotals, week: GatewayUsageTotals,
): GatewayUsageBudgetStatus {
  const todayUsd = today.estimatedCostUsd ?? 0, todayTokens = today.totalTokens ?? 0;
  const monthUsd = month.estimatedCostUsd ?? 0, monthTokens = month.totalTokens ?? 0;
  const dailyBurnUsd = (week.estimatedCostUsd ?? 0) / 7, dailyBurnTokens = (week.totalTokens ?? 0) / 7;
  const remaining = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate() - now.getDate();
  const ratio = (value: number, limit?: number | null) => limit == null ? null : limit === 0 ? Number(value > 0) : value / limit;
  const dailyUsdRatio = ratio(todayUsd, config.dailyUsd), monthlyUsdRatio = ratio(monthUsd, config.monthlyUsd);
  const dailyTokensRatio = ratio(todayTokens, config.dailyTokens), monthlyTokensRatio = ratio(monthTokens, config.monthlyTokens);
  const highest = Math.max(dailyUsdRatio ?? 0, monthlyUsdRatio ?? 0, dailyTokensRatio ?? 0, monthlyTokensRatio ?? 0);
  const usdKnown = (period: GatewayUsageTotals) =>
    period.unpricedRequests === 0 && (period.usageKnownRequests === 0 || period.estimatedCostUsd !== null);
  return {
    config, todayUsd, todayTokens, monthUsd, monthTokens, dailyBurnUsd, dailyBurnTokens,
    todayUnpricedRequests: today.unpricedRequests, monthUnpricedRequests: month.unpricedRequests,
    todayUsdKnown: usdKnown(today), monthUsdKnown: usdKnown(month),
    projectedMonthUsd: monthUsd + dailyBurnUsd * remaining,
    projectedMonthTokens: monthTokens + dailyBurnTokens * remaining,
    dailyUsdRatio, monthlyUsdRatio, dailyTokensRatio, monthlyTokensRatio,
    alertLevel: highest >= 1 ? "over" : highest >= 0.8 ? "warn" : "none",
  };
}
