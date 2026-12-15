import { classifyQuotaState, quotaAlertLevel, type QuotaWindow } from "@hikoo-core/ai-law-contracts";
import type { QuotaValues } from "./quota.js";

export const isIsoTimestamp = (value: unknown): value is string =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value));

export function isWindowActive(window: Pick<QuotaWindow, "resetsAt" | "windowMinutes">, observedAtMs: number, nowMs: number): boolean {
  if (window.resetsAt) return Date.parse(window.resetsAt) > nowMs;
  if (window.windowMinutes !== undefined && Number.isFinite(observedAtMs)) {
    return observedAtMs + window.windowMinutes * 60_000 > nowMs;
  }
  return true;
}

export function quotaNumber(value: unknown): number | undefined {
  const number = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) ? number : undefined;
}

const toPercent = (ratio: number) => ratio <= 0 ? 0 : ratio >= 1 ? 100 : Math.min(99.9, Math.round(ratio * 1000) / 10);
const durationMs = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const shortWindowMs = 15 * durationMs.m;
const ONE_YEAR_SECONDS = 366 * 86_400;
export const SHORT_WINDOW_KEYS = new Set(["rpm", "tpm", "itpm", "otpm"]);
export const isUnifiedQuotaRejected = (headers: Headers): boolean => headers.get("anthropic-ratelimit-unified-status") === "rejected";

function iso(ms: number): string | undefined {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function resetAt(raw: string | null, nowMs: number, duration = false): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const timestamp = isIsoTimestamp(trimmed) ? Date.parse(trimmed) : undefined;
  if (timestamp !== undefined) return iso(timestamp);
  const num = quotaNumber(trimmed);
  if (num !== undefined && num >= 0) {
    if (num >= 1_000_000_000_000) return iso(num);
    if (num >= 1_000_000_000) return iso(num * 1000);
    if (duration && num <= ONE_YEAR_SECONDS) return iso(nowMs + num * 1000);
    return undefined;
  }
  if (!duration) return undefined;
  const parts = [...trimmed.matchAll(/(\d+(?:\.\d+)?)(ms|[smhd])/g)];
  if (parts.length === 0 || parts.map(([text]) => text).join("") !== trimmed) return undefined;
  return iso(nowMs + parts.reduce((total, [, value, unit]) => total + Number(value) * durationMs[unit as keyof typeof durationMs], 0));
}

function counterWindow(
  key: string,
  unit: "requests" | "tokens",
  remainingHeader: string | null,
  limitHeader: string | null,
  resetsAt: string | undefined,
): QuotaWindow | undefined {
  const remaining = quotaNumber(remainingHeader), limit = quotaNumber(limitHeader);
  const window: QuotaWindow = { key, unit };
  if (remaining !== undefined && remaining >= 0) window.remaining = remaining;
  if (limit !== undefined && limit >= 0) window.limit = limit;
  if (window.remaining !== undefined && window.limit !== undefined && window.limit > 0) {
    window.usedPercent = toPercent((window.limit - window.remaining) / window.limit);
  }
  if (resetsAt) window.resetsAt = resetsAt;
  return window.remaining !== undefined || window.limit !== undefined || resetsAt ? window : undefined;
}

export function parseQuotaResponseHeaders(
  headers: Headers, { status, nowMs = Date.now() }: { status?: number; nowMs?: number } = {},
): QuotaValues | undefined {
  const windows: QuotaWindow[] = [];
  const codexPools = new Set(["x-codex"]);
  headers.forEach((_value, name) => {
    const extra = /^(x-codex-[a-z0-9-]{1,32})-(?:primary|secondary)-used-percent$/.exec(name);
    if (extra && codexPools.size < 8) codexPools.add(extra[1]);
  });
  for (const pool of codexPools) for (const slot of ["primary", "secondary"]) {
    const prefix = pool + "-" + slot;
    const usedPercent = quotaNumber(headers.get(prefix + "-used-percent"));
    if (usedPercent === undefined || usedPercent < 0 || usedPercent > 100) continue;
    const minutes = quotaNumber(headers.get(prefix + "-window-minutes"));
    const duration = minutes !== undefined && minutes > 0 ? minutes : undefined;
    const delay = quotaNumber(headers.get(prefix + "-reset-after-seconds"));
    const resetsAt = resetAt(headers.get(prefix + "-reset-at"), nowMs)
      ?? (delay !== undefined && delay > 0 ? iso(nowMs + delay * 1000) : undefined);
    const windowKey = duration === 300 ? "5h" : duration === 10080 ? "7d" : slot;
    const key = pool === "x-codex" ? windowKey : pool.slice(8) + "-" + windowKey;
    windows.push({ key: windows.some(w => w.key === key) ? key + "-" + slot : key, usedPercent, unit: "percent",
      ...(duration && { windowMinutes: duration }), ...(resetsAt && usedPercent > 0 && { resetsAt }) });
  }
  for (const key of ["5h", "7d"]) {
    const prefix = "anthropic-ratelimit-unified-" + key;
    const utilization = quotaNumber(headers.get(prefix + "-utilization"));
    const resetsAt = resetAt(headers.get(prefix + "-reset"), nowMs);
    if ((utilization !== undefined || resetsAt) && !windows.some(window => window.key === key)) {
      windows.push({ key, unit: "percent", windowMinutes: key === "5h" ? 300 : 10080,
        ...(utilization !== undefined ? { usedPercent: toPercent(utilization) } : {}),
        ...(resetsAt ? { resetsAt } : {}) });
    }
  }
  for (const [key, unit] of [["rpm", "requests"], ["tpm", "tokens"]] as const) {
    const anthropic = "anthropic-ratelimit-" + unit;
    const window = counterWindow(key, unit, headers.get(anthropic + "-remaining"), headers.get(anthropic + "-limit"),
      resetAt(headers.get(anthropic + "-reset"), nowMs)) ??
      counterWindow(key, unit, headers.get("x-ratelimit-remaining-" + unit), headers.get("x-ratelimit-limit-" + unit),
        resetAt(headers.get("x-ratelimit-reset-" + unit), nowMs, true));
    if (window) windows.push(window);
  }
  for (const [key, suffix] of [["itpm", "input-tokens"], ["otpm", "output-tokens"]] as const) {
    const prefix = "anthropic-ratelimit-" + suffix;
    const window = counterWindow(key, "tokens", headers.get(prefix + "-remaining"), headers.get(prefix + "-limit"),
      resetAt(headers.get(prefix + "-reset"), nowMs));
    if (window) windows.push(window);
  }
  for (const [key, unit, suffixes] of [
    ["rpm", "requests", ["req-minute", "requests-minute"]],
    ["rpd", "requests", ["requests-day"]],
    ["tpm", "tokens", ["tokens-minute"]],
    ["tpd", "tokens", ["tokens-day"]],
    ["tpmonth", "tokens", ["tokens-month"]],
    ["itpm", "tokens", ["tokens-prompt"]],
    ["otpm", "tokens", ["tokens-generated"]],
  ] as const) {
    if (windows.some(window => window.key === key)) continue;
    for (const suffix of suffixes) {
      const window = counterWindow(
        key,
        unit,
        headers.get("x-ratelimit-remaining-" + suffix),
        headers.get("x-ratelimit-limit-" + suffix),
        resetAt(headers.get("x-ratelimit-reset-" + suffix), nowMs, true),
      );
      if (window) { windows.push(window); break; }
    }
  }
  if (!windows.some(window => window.key === "rpm" || window.key === "rpd")) {
    const singular = counterWindow(
      "rpm",
      "requests",
      headers.get("x-ratelimit-remaining"),
      headers.get("x-ratelimit-limit"),
      resetAt(headers.get("x-ratelimit-reset"), nowMs, true),
    );
    if (singular) windows.push(singular);
  }
  const rejected = isUnifiedQuotaRejected(headers);
  const exhausted = windows.filter(window => classifyQuotaState({ windows: [window] }) === "exhausted");
  const shortResets = exhausted.flatMap(window => {
    if (!window.resetsAt) return [];
    const at = Date.parse(window.resetsAt);
    return SHORT_WINDOW_KEYS.has(window.key) && at > nowMs && at <= nowMs + shortWindowMs
      ? [window.resetsAt] : [];
  });
  const rateLimited = status === 429 ||
    (status === 200 && !rejected && exhausted.length > 0 && exhausted.length === shortResets.length);
  if (!windows.length && !rejected && !rateLimited) return undefined;
  const retry = headers.get("retry-after");
  const seconds = quotaNumber(retry);
  const retryAt = retry && (seconds === undefined ? iso(Date.parse(retry)) : seconds >= 0 ? iso(nowMs + seconds * 1000) : undefined);
  if (rateLimited) {
    const blockedUntil = status === 429
      ? exhausted.flatMap(window => window.resetsAt && Date.parse(window.resetsAt) > nowMs ? [window.resetsAt] : [])
      : shortResets;
    if (retryAt && Date.parse(retryAt) > nowMs) blockedUntil.push(retryAt);
    const resetsAt = blockedUntil.sort().at(-1);
    return { state: "rate_limited", ...(windows.length ? { windows } : {}), ...(resetsAt ? { resetsAt } : {}) };
  }
  const urgent = windows.flatMap(window =>
    window.resetsAt && quotaAlertLevel(classifyQuotaState({ windows: [window] })) ? [window.resetsAt] : []);
  const windowReset = urgent.sort()[0] ?? windows.find(window => window.resetsAt)?.resetsAt;
  const hardLimit = status === 402 || rejected;
  const resetsAt = hardLimit && retryAt && (!windowReset || Date.parse(retryAt) > Date.parse(windowReset))
    ? retryAt : windowReset ?? retryAt;
  const state = hardLimit ? "exhausted" : classifyQuotaState({ windows });
  return { state, ...(windows.length ? { windows } : {}), ...(resetsAt ? { resetsAt } : {}) };
}
