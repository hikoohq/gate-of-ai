import type { GatewayProviderHealth } from "@hikoo-core/ai-law-contracts";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import type { GatewayQuotaSnapshot, GatewayQuotaState } from "../../src/contract.js";

export type DisplayQuotaState = GatewayQuotaState;
export type DisplayStatusTone = "ok" | "waiting" | "error" | "idle";

const SHORT_RATE_LIMIT_WINDOW_MS = 15 * 60_000;
const SHORT_RATE_LIMIT_KEYS = new Set(["rpm", "tpm", "itpm", "otpm"]);
const LONG_QUOTA_KEYS = new Set(["5h", "7d", "30d"]);
const RATE_LIMIT_TEXT_RE = /rate[_ -]?limit|too many requests|\b429\b|限流|请求(?:过于)?频繁/i;
const QUOTA_COOLDOWN_CODE_RE = /rate[_ -]?limit|quota[_ -]?exhausted/i;
const PERIODIC_MIN_MINUTES = 60;

function isZhLocale(): boolean {
  return i18n.get().toLowerCase().startsWith("zh");
}

function isExplicitRateLimitedState(state: unknown): boolean {
  return state === "rate_limited" || state === "rate-limited";
}

export function hasPositiveBalance(snapshot?: GatewayQuotaSnapshot): boolean {
  return (
    snapshot !== undefined &&
    snapshot.remaining !== undefined &&
    Number.isFinite(snapshot.remaining) &&
    snapshot.remaining > 0
  );
}

function isWindowDepleted(window: NonNullable<GatewayQuotaSnapshot["windows"]>[number]): boolean {
  if (window.remaining !== undefined && Number.isFinite(window.remaining)) {
    return window.remaining <= 0;
  }
  return window.usedPercent !== undefined && Number.isFinite(window.usedPercent) && window.usedPercent >= 100;
}

export function isActiveCooldownHealth(health?: GatewayProviderHealth, nowMs = Date.now()): boolean {
  if (!health || health.status !== "cooldown") return false;
  return health.cooldownUntil === undefined || health.cooldownUntil > nowMs;
}

export function isRateLimitCooldownHealth(health?: GatewayProviderHealth, nowMs = Date.now()): boolean {
  if (!isActiveCooldownHealth(health, nowMs) || !health) return false;
  if (health.lastErrorCode) {
    return QUOTA_COOLDOWN_CODE_RE.test(health.lastErrorCode);
  }
  if (health.lastHttpStatus === 429) return true;
  if (health.lastHttpStatus !== undefined) return false;
  return RATE_LIMIT_TEXT_RE.test(health.message ?? "");
}

export function isOutageCooldownHealth(health?: GatewayProviderHealth, nowMs = Date.now()): boolean {
  return isActiveCooldownHealth(health, nowMs) && !isRateLimitCooldownHealth(health, nowMs);
}

export function isHardExhaustedHealth(health?: GatewayProviderHealth): boolean {
  return health?.status === "exhausted";
}

export function isConfirmedBillingExhaustedHealth(health?: GatewayProviderHealth): boolean {
  return health?.status === "exhausted" && health.lastHttpStatus === 402;
}

export function isPeriodicQuotaWindowUi(
  window: NonNullable<GatewayQuotaSnapshot["windows"]>[number],
  source?: GatewayQuotaSnapshot["source"],
): boolean {
  if (SHORT_RATE_LIMIT_KEYS.has(window.key)) return false;
  if (typeof window.windowMinutes === "number" && Number.isFinite(window.windowMinutes)) {
    return window.windowMinutes >= PERIODIC_MIN_MINUTES;
  }
  return LONG_QUOTA_KEYS.has(window.key) || (source === "adapter-query" && window.unit === "percent");
}

/**
 * Matches backend src/quota.ts:346-366 — when a multi-group snapshot (e.g. MiniMax)
 * has `text` windows alongside media windows (`video` / `image`), text windows decide
 * overall provider availability while all windows remain visible in the metric grid.
 */
export function resolveEffectiveQuotaWindows(
  windows?: GatewayQuotaSnapshot["windows"],
): NonNullable<GatewayQuotaSnapshot["windows"]> {
  if (!windows?.length) return [];
  const textWindows = windows.filter((w) => w.group === "text");
  return textWindows.length > 0 ? textWindows : [...windows];
}

function isRuntimeHardExhaustedSnapshot(
  snapshot?: GatewayQuotaSnapshot,
  health?: GatewayProviderHealth,
  nowMs = Date.now(),
): boolean {
  if (!snapshot || snapshot.state !== "exhausted" || snapshot.source !== "runtime-error") return false;
  if (isRateLimitCooldownHealth(health, nowMs)) return false;
  if (RATE_LIMIT_TEXT_RE.test(snapshot.message ?? "")) return false;
  return true;
}

/**
 * Remaining ms until a temporary periodic quota exhaustion resets (NOT confirmed HTTP 402).
 * Returns undefined if no blocking periodic window has a future reset deadline.
 */
export function resolvePeriodicExhaustionResetMs(
  snapshot?: GatewayQuotaSnapshot,
  health?: GatewayProviderHealth,
  nowMs = Date.now(),
): number | undefined {
  if (!snapshot || isConfirmedBillingExhaustedHealth(health)) return undefined;
  const effectiveWindows = resolveEffectiveQuotaWindows(snapshot.windows);
  const depletedPeriodic = effectiveWindows.filter(
    (w) => isPeriodicQuotaWindowUi(w, snapshot.source) && isWindowDepleted(w),
  );
  if (depletedPeriodic.length === 0) return undefined;
  const futureDeadlines = depletedPeriodic
    .map((w) => parseFutureMs(w.resetsAt, nowMs))
    .filter((ts): ts is number => ts !== undefined);
  if (futureDeadlines.length === 0) return undefined;
  return Math.max(1000, Math.max(...futureDeadlines) - nowMs);
}

/**
 * True when a provider's temporary periodic quota exhaustion (e.g. 5h window at 100%)
 * has passed its reset deadline and is NOT a confirmed HTTP 402 billing refusal.
 */
export function isExpiredPeriodicExhaustion(
  snapshot?: GatewayQuotaSnapshot,
  health?: GatewayProviderHealth,
  nowMs = Date.now(),
): boolean {
  if (!snapshot || isConfirmedBillingExhaustedHealth(health)) return false;
  const effectiveWindows = resolveEffectiveQuotaWindows(snapshot.windows);
  const periodic = effectiveWindows.filter((w) => isPeriodicQuotaWindowUi(w, snapshot.source));
  if (periodic.length === 0) return false;
  const depleted = periodic.filter((w) => isWindowDepleted(w));
  if (depleted.length === 0) return false;
  let hadElapsedDepleted = false;
  for (const w of depleted) {
    const ts = parseTimestampMs(w.resetsAt);
    if (ts === undefined || ts > nowMs) return false;
    hadElapsedDepleted = true;
  }
  return hadElapsedDepleted;
}

/**
 * Projects expired periodic windows on a snapshot to 0% used / 100% remaining
 * and recomputes effective state using text-priority windows when applicable.
 */
export function clearExpiredPeriodicQuota(
  snapshot?: GatewayQuotaSnapshot,
  nowMs = Date.now(),
): GatewayQuotaSnapshot | undefined {
  if (!snapshot?.windows?.length) return snapshot;
  let changed = false;
  const nextWindows = snapshot.windows.map((w) => {
    if (!isPeriodicQuotaWindowUi(w, snapshot.source)) return w;
    const ts = parseTimestampMs(w.resetsAt);
    if (ts === undefined || ts > nowMs) return w;
    changed = true;
    const { resetsAt: _expired, ...rest } = w;
    if (typeof w.limit === "number" && Number.isFinite(w.limit) && w.limit > 0) {
      return { ...rest, remaining: w.limit, ...(w.usedPercent !== undefined ? { usedPercent: 0 } : {}) };
    }
    return { ...rest, usedPercent: 0 };
  });
  if (!changed) return snapshot;
  const effective = resolveEffectiveQuotaWindows(nextWindows);
  const stillDepleted = effective.some((w) => isWindowDepleted(w));
  const stillLow = !stillDepleted && effective.some((w) => {
    if (typeof w.usedPercent === "number" && Number.isFinite(w.usedPercent)) return w.usedPercent >= 85;
    if (typeof w.remaining === "number" && typeof w.limit === "number" && w.limit > 0) {
      return w.remaining / w.limit <= 0.15;
    }
    return false;
  });
  const nextState: GatewayQuotaState = stillDepleted ? "exhausted" : stillLow ? "low" : "ok";
  const snapResetTs = parseTimestampMs(snapshot.resetsAt);
  const dropTopReset = snapResetTs !== undefined && snapResetTs <= nowMs;
  const { resetsAt: _topReset, ...restSnap } = snapshot;
  return {
    ...restSnap,
    state: nextState,
    windows: nextWindows,
    ...(!dropTopReset && snapshot.resetsAt ? { resetsAt: snapshot.resetsAt } : {}),
    ...(nextState !== "exhausted" && snapshot.message && /已耗尽|已用完|exhausted/i.test(snapshot.message)
      ? { message: undefined }
      : {}),
  };
}

function parseTimestampMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? ts : undefined;
}

function parseFutureMs(iso: string | undefined, nowMs: number): number | undefined {
  const ts = parseTimestampMs(iso);
  return ts !== undefined && ts > nowMs ? ts : undefined;
}

function isShortRateLimitHeaderSnapshot(snapshot: GatewayQuotaSnapshot, nowMs: number): boolean {
  if (snapshot.source !== "response-header") return false;
  if (snapshot.remaining !== undefined && Number.isFinite(snapshot.remaining) && snapshot.remaining <= 0) {
    return false;
  }
  const windows = snapshot.windows ?? [];
  const hasLongWindowExhausted = windows.some((w) => LONG_QUOTA_KEYS.has(w.key) && isWindowDepleted(w));
  if (hasLongWindowExhausted) return false;
  const hasShortWindowDepleted = windows.some(
    (w) => SHORT_RATE_LIMIT_KEYS.has(w.key) && isWindowDepleted(w) && (!w.resetsAt || parseFutureMs(w.resetsAt, nowMs) !== undefined),
  );
  if (hasShortWindowDepleted) return true;
  const resetTs = parseFutureMs(snapshot.resetsAt, nowMs);
  return resetTs !== undefined && resetTs - nowMs <= SHORT_RATE_LIMIT_WINDOW_MS;
}

function hasElapsedRateLimitDeadline(snapshot: GatewayQuotaSnapshot, nowMs: number): boolean {
  const snapTs = parseTimestampMs(snapshot.resetsAt);
  const depletedShortResets = (snapshot.windows ?? [])
    .filter((w) => SHORT_RATE_LIMIT_KEYS.has(w.key) && isWindowDepleted(w))
    .map((w) => parseTimestampMs(w.resetsAt))
    .filter((ts): ts is number => ts !== undefined);
  const deadlines = [
    ...(snapTs !== undefined ? [snapTs] : []),
    ...depletedShortResets,
  ];
  if (deadlines.length === 0) return false;
  return Math.max(...deadlines) <= nowMs;
}

function fallbackStateAfterRateLimitExpires(snapshot: GatewayQuotaSnapshot): GatewayQuotaState {
  if (hasPositiveBalance(snapshot)) {
    if (
      snapshot.limit !== undefined &&
      Number.isFinite(snapshot.limit) &&
      snapshot.limit > 0 &&
      snapshot.remaining! / snapshot.limit <= 0.15
    ) {
      return "low";
    }
    return "ok";
  }
  return "unknown";
}

/**
 * Checks whether a rate-limit quota snapshot's reset deadline has already passed while
 * runtime health is no longer in rate-limit cooldown.
 */
export function isExpiredRateLimitSnapshot(
  snapshot?: GatewayQuotaSnapshot,
  health?: GatewayProviderHealth,
  nowMs = Date.now(),
): boolean {
  if (!snapshot) return false;
  if (isRateLimitCooldownHealth(health, nowMs) || isHardExhaustedHealth(health)) return false;
  if (isRuntimeHardExhaustedSnapshot(snapshot, health, nowMs)) return false;
  const rawState = snapshot.state as string | undefined;
  const looksRateLimited =
    isExplicitRateLimitedState(rawState) ||
    (rawState === "exhausted" && (hasPositiveBalance(snapshot) || snapshot.source === "response-header"));
  if (!looksRateLimited) return false;
  if (hasElapsedRateLimitDeadline(snapshot, nowMs)) return true;
  // If health explicitly recovered to healthy and snapshot was an explicit rate_limited without a future deadline, clear it.
  if (health?.status === "healthy" && isExplicitRateLimitedState(rawState) && parseFutureMs(snapshot.resetsAt, nowMs) === undefined) {
    return true;
  }
  return false;
}

/**
 * Reconciles a stale local quota snapshot when a provider's cooldown expires so the screen
 * immediately drops expired "限流中" labels instead of waiting on a manual refresh.
 */
export function clearExpiredRateLimitQuota(
  snapshot?: GatewayQuotaSnapshot,
  nowMs = Date.now(),
): GatewayQuotaSnapshot | undefined {
  if (!snapshot) return snapshot;
  if (isRuntimeHardExhaustedSnapshot(snapshot, undefined, nowMs)) return snapshot;
  const rawState = snapshot.state as string | undefined;
  const looksRateLimited =
    isExplicitRateLimitedState(rawState) ||
    (rawState === "exhausted" && (hasPositiveBalance(snapshot) || snapshot.source === "response-header"));
  if (!looksRateLimited) return snapshot;
  const futureSnapReset = parseFutureMs(snapshot.resetsAt, nowMs);
  if (futureSnapReset !== undefined && futureSnapReset - nowMs > 500) return snapshot;
  const nextState = fallbackStateAfterRateLimitExpires(snapshot);
  const { resetsAt: _dropReset, ...rest } = snapshot;
  return {
    ...rest,
    state: nextState,
    ...(snapshot.message && /限流|已耗尽|rate.?limit|exhausted/i.test(snapshot.message) ? { message: undefined } : {}),
  };
}

/**
 * Resolves the user-facing quota display state, cleanly separating:
 * - true hard billing/quota exhaustion ("exhausted", red — e.g. HTTP 402 or zero balance)
 * - temporary 429 rate limiting ("rate_limited", yellow)
 * - non-429 service outage cooldown (e.g. HTTP 503 — keeps actual quota state, handled as outage cooldown)
 * - elapsed periodic quota exhaustion (auto-recovers to ok/low once blocking periodic window resets)
 */
export function resolveQuotaDisplayState(
  snapshot?: GatewayQuotaSnapshot,
  health?: GatewayProviderHealth,
  nowMs = Date.now(),
): DisplayQuotaState | undefined {
  // 1. Hard billing / quota refusal (402 / health.status === "exhausted") takes precedence over
  //    stale balance or RPM headers — UNLESS it was a temporary periodic exhaustion whose window
  //    has now reset, or a fresh non-stale adapter query explicitly returned ok/low.
  if (isHardExhaustedHealth(health)) {
    const isFreshPositiveQuery =
      snapshot !== undefined &&
      snapshot.source === "adapter-query" &&
      !snapshot.stale &&
      !snapshot.errorKind &&
      (snapshot.state === "ok" || snapshot.state === "low");
    if (isFreshPositiveQuery) {
      return snapshot.state;
    }
    if (!isConfirmedBillingExhaustedHealth(health) && isExpiredPeriodicExhaustion(snapshot, health, nowMs)) {
      const projected = clearExpiredPeriodicQuota(snapshot, nowMs);
      return projected?.state ?? "ok";
    }
    return "exhausted";
  }

  // 1b. Periodic window exhaustion whose reset deadline has elapsed auto-recovers.
  if (snapshot && isExpiredPeriodicExhaustion(snapshot, health, nowMs)) {
    const projected = clearExpiredPeriodicQuota(snapshot, nowMs);
    return projected?.state ?? "ok";
  }

  // 2. Drop stale expired rate-limit snapshots once the reset deadline has passed and health is no longer cooling down.
  if (snapshot && isExpiredRateLimitSnapshot(snapshot, health, nowMs)) {
    return fallbackStateAfterRateLimitExpires(snapshot);
  }

  const rawState = snapshot?.state as string | undefined;
  if (isExplicitRateLimitedState(rawState)) {
    return "rate_limited";
  }

  const positiveBalance = hasPositiveBalance(snapshot);
  const rateLimitCooldown = isRateLimitCooldownHealth(health, nowMs);

  if (rawState === "exhausted") {
    // Confirmed runtime-error hard exhaustion (e.g. HTTP 402 preserving prior positive balance)
    // must remain "exhausted", never misclassified as temporary rate_limited.
    if (isRuntimeHardExhaustedSnapshot(snapshot, health, nowMs)) return "exhausted";
    if (positiveBalance) return "rate_limited";
    if (rateLimitCooldown) return "rate_limited";
    if (snapshot && isShortRateLimitHeaderSnapshot(snapshot, nowMs)) return "rate_limited";
    return "exhausted";
  }

  // 3. Only 429 / rate-limit cooldowns map to "rate_limited"; 503/outage cooldowns keep actual quota state.
  if (rateLimitCooldown) {
    return "rate_limited";
  }

  return snapshot?.state;
}

export function isProviderHardExhausted(
  target?: { quota?: GatewayQuotaSnapshot; health?: GatewayProviderHealth },
  nowMs = Date.now(),
): boolean {
  if (!target) return false;
  return resolveQuotaDisplayState(target.quota, target.health, nowMs) === "exhausted";
}

export function isProviderRateLimited(
  target?: { quota?: GatewayQuotaSnapshot; health?: GatewayProviderHealth },
  nowMs = Date.now(),
): boolean {
  if (!target) return false;
  return resolveQuotaDisplayState(target.quota, target.health, nowMs) === "rate_limited";
}

/**
 * Single-provider blocking recovery ETA: uses ONLY deadlines that actually block the request
 * (active 429 cooldownUntil, rate-limited snapshot resetsAt, and ACTUALLY depleted rpm/tpm windows)
 * and takes Math.max so non-depleted shorter windows never prematurely shorten the ETA.
 */
export function resolveRateLimitRecoveryMs(
  snapshot?: GatewayQuotaSnapshot,
  health?: GatewayProviderHealth,
  nowMs = Date.now(),
): number | undefined {
  if (isHardExhaustedHealth(health)) return undefined;
  const blockingDeadlines: number[] = [];

  if (isRateLimitCooldownHealth(health, nowMs) && health?.cooldownUntil !== undefined && health.cooldownUntil > nowMs) {
    blockingDeadlines.push(health.cooldownUntil);
  }

  const rawState = snapshot?.state as string | undefined;
  const snapshotIsRateLimited =
    snapshot !== undefined &&
    (isExplicitRateLimitedState(rawState) ||
      (rawState === "exhausted" && (hasPositiveBalance(snapshot) || isShortRateLimitHeaderSnapshot(snapshot, nowMs))));

  if (snapshotIsRateLimited) {
    const snapReset = parseFutureMs(snapshot.resetsAt, nowMs);
    if (snapReset !== undefined) blockingDeadlines.push(snapReset);
  }

  for (const w of snapshot?.windows ?? []) {
    if (!SHORT_RATE_LIMIT_KEYS.has(w.key) || !isWindowDepleted(w)) continue;
    const wReset = parseFutureMs(w.resetsAt, nowMs);
    if (wReset !== undefined) blockingDeadlines.push(wReset);
  }

  if (blockingDeadlines.length === 0) return undefined;
  const latestBlocking = Math.max(...blockingDeadlines);
  return Math.max(1000, latestBlocking - nowMs);
}

/**
 * Recovery countdown for non-429 outage cooldowns (e.g. HTTP 503).
 */
export function resolveOutageCooldownMs(health?: GatewayProviderHealth, nowMs = Date.now()): number | undefined {
  if (!isOutageCooldownHealth(health, nowMs) || !health?.cooldownUntil) return undefined;
  return Math.max(1000, health.cooldownUntil - nowMs);
}

/**
 * Model-group earliest retryable ETA: takes Math.min across active route recovery times
 * because routing resumes as soon as the first route recovers.
 */
export function resolveGroupEarliestRecoveryMs(routeRecoveries: readonly (number | undefined)[]): number | undefined {
  let earliest: number | undefined;
  for (const ms of routeRecoveries) {
    if (ms === undefined || !Number.isFinite(ms) || ms <= 0) continue;
    earliest = earliest === undefined ? ms : Math.min(earliest, ms);
  }
  return earliest;
}

export function formatRecoveryEta(remainMs: number, zh = isZhLocale()): string {
  const safeMs = Math.max(1000, remainMs);
  if (safeMs < 60_000) {
    const sec = Math.max(1, Math.ceil(safeMs / 1000));
    return zh ? `${sec} 秒` : `${sec}s`;
  }
  if (safeMs < 3_600_000) {
    const min = Math.ceil(safeMs / 60_000);
    return zh ? `${min} 分钟` : `${min}m`;
  }
  const totalMin = Math.ceil(safeMs / 60_000);
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (zh) return mins > 0 ? `${hours} 小时 ${mins} 分钟` : `${hours} 小时`;
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

function formatQuotaNumber(value: number, unit?: GatewayQuotaSnapshot["unit"], zh = isZhLocale()): string {
  if (unit === "usd" || unit === "cny") {
    const abs = Math.abs(value);
    const digits = abs > 0 && abs < 0.01 ? 4 : 2;
    return `${unit === "cny" ? "¥" : "$"}${value.toFixed(digits)}`;
  }
  if (unit === "percent") return `${Math.round(value)}%`;
  const formatted = Number.isInteger(value) ? value.toLocaleString("en-US") : value.toFixed(2);
  if (unit === "credits") return zh ? `${formatted} 积分` : `${formatted} credits`;
  if (unit === "requests") return zh ? `${formatted} 次` : `${formatted} reqs`;
  if (unit === "tokens") return `${formatted} tokens`;
  return formatted;
}

export function isSafeHttpsUrl(raw?: string): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function formatQuotaWindowsCompact(snapshot?: GatewayQuotaSnapshot): string | null {
  const windows = snapshot?.windows;
  if (!windows?.length) return null;
  const parts: string[] = [];
  for (const w of windows.slice(0, 2)) {
    const label = w.label?.trim() || w.key;
    if (w.remaining !== undefined && w.limit !== undefined && Number.isFinite(w.remaining) && Number.isFinite(w.limit) && w.limit > 0) {
      const pct = Math.max(0, Math.min(100, Math.round((w.remaining / w.limit) * 100)));
      parts.push(`${label} ${pct}%`);
    } else if (w.usedPercent !== undefined && Number.isFinite(w.usedPercent)) {
      const pct = Math.max(0, Math.min(100, Math.round(100 - w.usedPercent)));
      parts.push(`${label} ${pct}%`);
    }
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function formatQuotaBreakdownItems(snapshot?: GatewayQuotaSnapshot, zh = isZhLocale()): string[] {
  const breakdown = snapshot?.balanceBreakdown;
  if (!breakdown?.length) return [];
  const out: string[] = [];
  for (const item of breakdown.slice(0, 6)) {
    if (!Number.isFinite(item.amount)) continue;
    const label =
      item.label?.trim() ||
      (item.kind === "account-credits"
        ? zh ? "账户总余额" : "Account credits"
        : item.kind === "key-limit"
          ? zh ? "单 Key 上限" : "Key limit"
          : item.kind === "grant"
            ? zh ? "赠金" : "Grant"
            : zh ? "现金" : "Cash");
    out.push(`${label} ${formatQuotaNumber(item.amount, item.unit, zh)}`);
  }
  return out;
}

export function formatQuotaBurnRateText(
  snapshot?: GatewayQuotaSnapshot,
  nowMs = Date.now(),
  zh = isZhLocale(),
): string | null {
  const br = snapshot?.burnRate;
  if (!br || !Number.isFinite(br.percentPerHour) || br.percentPerHour <= 0) return null;
  const rate = br.percentPerHour >= 10 ? Math.round(br.percentPerHour).toString() : br.percentPerHour.toFixed(1);
  const rateText = zh ? `消耗约 ${rate}%/h` : `~${rate}%/h`;
  const etaTs = parseFutureMs(br.projectedExhaustedAt, nowMs);
  if (etaTs !== undefined) {
    const eta = formatRecoveryEta(etaTs - nowMs, zh);
    return zh ? `${rateText} · 预计 ${eta}耗尽` : `${rateText} · ~${eta} left`;
  }
  return rateText;
}

export function formatQuotaAmountValue(snapshot?: GatewayQuotaSnapshot): string | null {
  if (!snapshot || snapshot.remaining === undefined || !Number.isFinite(snapshot.remaining)) return null;
  const zh = isZhLocale();
  const rem = formatQuotaNumber(snapshot.remaining, snapshot.unit, zh);
  if (snapshot.limit !== undefined && Number.isFinite(snapshot.limit) && snapshot.limit > 0) {
    return `${rem} / ${formatQuotaNumber(snapshot.limit, snapshot.unit, zh)}`;
  }
  return rem;
}

export function formatQuotaShortLabel(
  snapshot?: GatewayQuotaSnapshot,
  health?: GatewayProviderHealth,
  nowMs = Date.now(),
): string {
  const zh = isZhLocale();
  const state = resolveQuotaDisplayState(snapshot, health, nowMs);
  if (!state) return zh ? "未查询" : "Not queried";
  const amount = formatQuotaAmountValue(snapshot);

  switch (state) {
    case "rate_limited": {
      if (amount && hasPositiveBalance(snapshot)) {
        return zh ? `限流中 · 余额 ${amount}` : `Rate limited · ${amount}`;
      }
      const remainMs = resolveRateLimitRecoveryMs(snapshot, health, nowMs);
      if (remainMs !== undefined) {
        const eta = formatRecoveryEta(remainMs, zh);
        return zh ? `限流中 · 约 ${eta}后恢复` : `Rate limited · ~${eta}`;
      }
      return zh ? "限流中" : "Rate limited";
    }
    case "exhausted":
      if (amount && hasPositiveBalance(snapshot)) {
        return zh ? `额度已用完（先前余额 ${amount}）` : `Quota exhausted (last balance ${amount})`;
      }
      return amount
        ? zh
          ? `余额不足 (${amount})`
          : `Insufficient balance (${amount})`
        : zh
          ? "额度已用完"
          : "Quota exhausted";
    case "low": {
      if (amount) return zh ? `余额偏低 ${amount}` : `Low ${amount}`;
      const winSummary = formatQuotaWindowsCompact(snapshot);
      return winSummary ? (zh ? `余量偏低 ${winSummary}` : `Low ${winSummary}`) : zh ? "余额偏低" : "Low Quota";
    }
    case "ok": {
      if (amount) return zh ? `余额 ${amount}` : `Balance ${amount}`;
      const winSummary = formatQuotaWindowsCompact(snapshot);
      if (winSummary) return winSummary;
      if (snapshot?.message?.includes("无单 Key 限额")) return zh ? "无单 Key 限额" : "No key limit";
      return zh ? "额度正常" : "Quota OK";
    }
    case "unsupported":
      return zh ? "不支持查询" : "Unsupported";
    default:
      if (snapshot?.errorKind === "retired") return zh ? "端点已下线" : "Endpoint retired";
      if (snapshot?.errorKind === "auth") return zh ? "鉴权失败" : "Auth error";
      return zh ? "未查询" : "Not queried";
  }
}

export function quotaDisplayTone(state?: DisplayQuotaState): DisplayStatusTone {
  if (state === "ok") return "ok";
  if (state === "low" || state === "rate_limited") return "waiting";
  if (state === "exhausted") return "error";
  return "idle";
}

export function formatProviderQuotaGuidance(
  providerName: string,
  snapshot?: GatewayQuotaSnapshot,
  health?: GatewayProviderHealth,
  nowMs = Date.now(),
): string | undefined {
  const zh = isZhLocale();
  const name = providerName.trim() || (zh ? "该供应商" : "This provider");
  const state = resolveQuotaDisplayState(snapshot, health, nowMs);

  if (state === "rate_limited") {
    const remainMs = resolveRateLimitRecoveryMs(snapshot, health, nowMs);
    if (remainMs !== undefined) {
      const eta = formatRecoveryEta(remainMs, zh);
      return zh
        ? `${name} 当前请求较频繁，约 ${eta}后恢复。稍等片刻再试，或切换其他供应商。`
        : `${name} is temporarily rate-limited and should recover in about ${eta}. Wait a moment and retry, or switch providers.`;
    }
    return zh
      ? `${name} 暂时限制了请求频率。请稍等几十秒后再试。`
      : `${name} is temporarily limiting request frequency. Please wait a moment and try again.`;
  }

  if (state === "exhausted") {
    const priorAmount = hasPositiveBalance(snapshot) ? formatQuotaAmountValue(snapshot) : null;
    if (priorAmount) {
      return zh
        ? `${name} 本次请求因余额或套餐额度不足被拒绝（先前查询余额 ${priorAmount} 可能已变化）。请前往供应商后台核实并充值，或在「网关」切换到其他有额度的供应商。`
        : `${name} rejected this request due to insufficient balance or plan quota (previously checked balance ${priorAmount} may be outdated). Verify and top up in the provider console, or switch providers in Gateway.`;
    }
    return zh
      ? `${name} 的余额或套餐额度已用完。请前往供应商后台充值，或在「网关」切换到其他有额度的供应商。`
      : `${name} has run out of balance or plan quota. Top up in the provider console, or switch to another provider in Gateway.`;
  }

  return undefined;
}

export function formatProviderOutageGuidance(
  providerName: string,
  health?: GatewayProviderHealth,
  nowMs = Date.now(),
): string {
  const zh = isZhLocale();
  const name = providerName.trim() || (zh ? "该供应商" : "This provider");
  const remainMs = resolveOutageCooldownMs(health, nowMs);
  if (remainMs !== undefined) {
    const eta = formatRecoveryEta(remainMs, zh);
    return zh
      ? `${name} 连续瞬态失败导致服务暂时不可用，当前处于故障冷却中（约 ${eta}后恢复）；多路组会优先避让至健康备选，若仅此单路或无健康备选，新请求仍将直发上游探活，成功即恢复。`
      : `${name} is temporarily unavailable and in failure cooldown (~${eta} remaining). Multi-route groups prefer healthy backups; if no healthy backup exists, requests still probe upstream directly and recover on success.`;
  }
  return zh
    ? `${name} 连续瞬态失败导致服务暂时不可用，当前处于故障冷却中；多路组会优先避让，若无健康备选新请求仍将直发上游探活，成功即恢复。`
    : `${name} is temporarily unavailable and in failure cooldown. Multi-route groups prefer healthy backups; if none exist, requests still probe upstream directly and recover on success.`;
}

export interface GroupRateLimitedGuidanceContext {
  readonly message?: string;
  readonly counts?: Pick<
    GroupRouteDisplayCounts,
    "enabledCount" | "rateLimitedCount" | "outageCooldownCount" | "exhaustedCount" | "unreadyCount"
  >;
}

const ALL_RATE_LIMITED_RPC_RE = /^全部\s*\d+\s*条启用路线限流中/;
const MIXED_GROUP_RPC_RE = /已耗尽|额度用完|exhausted|冷却中|未就绪|暂时没有可用路线/i;

export function formatGroupRateLimitedGuidance(
  earliestRemainMs?: number,
  context?: GroupRateLimitedGuidanceContext,
): string {
  const zh = isZhLocale();
  const counts = context?.counts;
  const outageCount = counts?.outageCooldownCount ?? 0;
  const countsHasMixed = Boolean(
    counts &&
      counts.enabledCount > 0 &&
      (counts.exhaustedCount > 0 || outageCount > 0 || counts.unreadyCount > 0),
  );
  const rawMsg = context?.message?.trim() ?? "";
  const msgHasMixed = Boolean(rawMsg && !ALL_RATE_LIMITED_RPC_RE.test(rawMsg) && MIXED_GROUP_RPC_RE.test(rawMsg));

  if (countsHasMixed || msgHasMixed) {
    let prefix: string;
    let hasExhausted: boolean;
    if (countsHasMixed && counts) {
      hasExhausted = counts.exhaustedCount > 0;
      const parts = [
        counts.rateLimitedCount > 0
          ? (zh ? `${counts.rateLimitedCount} 条限流中` : `${counts.rateLimitedCount} rate-limited`)
          : "",
        counts.exhaustedCount > 0
          ? (zh ? `${counts.exhaustedCount} 条已耗尽` : `${counts.exhaustedCount} exhausted`)
          : "",
        outageCount > 0
          ? (zh ? `${outageCount} 条冷却中` : `${outageCount} cooling down`)
          : "",
        counts.unreadyCount > 0
          ? (zh ? `${counts.unreadyCount} 条未就绪` : `${counts.unreadyCount} unready`)
          : "",
      ].filter(Boolean);
      prefix = zh
        ? `模型组暂时没有可用路线（${parts.join("，")}）`
        : `No available routes in this model group (${parts.join(", ")})`;
    } else {
      hasExhausted = /已耗尽|额度用完|exhausted/i.test(rawMsg);
      prefix = rawMsg.replace(/[。.!！]+$/, "");
    }

    if (earliestRemainMs !== undefined && earliestRemainMs > 0) {
      const eta = formatRecoveryEta(earliestRemainMs, zh);
      if (hasExhausted) {
        return zh
          ? `${prefix}，最早一条冷却路线预计约 ${eta}后恢复；新请求仍将选取最早到期路线直发上游探活，已耗尽路线请按需充值或替换。`
          : `${prefix}; earliest cooling route recovers in ~${eta}. New requests still probe upstream directly via the earliest route; top up or replace exhausted routes as needed.`;
      }
      return zh
        ? `${prefix}，最早一条路线预计约 ${eta}后恢复；期间新请求仍将直发上游探活，成功即恢复健康。`
        : `${prefix}; earliest route recovers in ~${eta}. New requests still probe upstream directly and recover on success.`;
    }
    if (hasExhausted) {
      return zh
        ? `${prefix}；期间新请求仍将直发上游探活，已耗尽路线请按需充值或更换供应商。`
        : `${prefix}; new requests still probe upstream directly. Top up or replace exhausted routes as needed.`;
    }
    return zh
      ? `${prefix}；新请求仍将选取首位/最早到期路线直发上游探活，成功即恢复健康。`
      : `${prefix}; new requests still probe upstream directly and recover on success.`;
  }

  if (earliestRemainMs !== undefined && earliestRemainMs > 0) {
    const eta = formatRecoveryEta(earliestRemainMs, zh);
    return zh
      ? `组内全部启用路线当前都在限流中，预计约 ${eta}后恢复；网关不会本地秒拒，新请求仍将直发最早到期路线探活上游，成功即恢复。`
      : `All enabled routes are rate-limited (expected recovery in ~${eta}). Requests are never rejected locally—new traffic probes the earliest route upstream and recovers on success.`;
  }
  return zh
    ? "组内全部启用路线当前都在限流中；网关不会本地秒拒，新请求仍将直发上游探活，成功即恢复，或可新增备用供应商。"
    : "All enabled routes are currently rate-limited. Requests are never rejected locally—new traffic probes upstream directly and recovers on success, or add a backup provider.";
}

export interface GroupRouteDisplayCounts {
  readonly enabledCount: number;
  readonly readyCount: number;
  readonly rateLimitedCount: number;
  readonly outageCooldownCount?: number;
  readonly exhaustedCount: number;
  readonly unreadyCount: number;
}

export function formatGroupQuotaSummaryLabel(counts: GroupRouteDisplayCounts): string {
  const zh = isZhLocale();
  const { enabledCount, readyCount, rateLimitedCount, exhaustedCount, unreadyCount } = counts;
  const outageCount = counts.outageCooldownCount ?? 0;
  if (enabledCount === 0) return zh ? "无启用路线" : "No Active Routes";
  if (exhaustedCount === enabledCount) return zh ? "全部额度用完" : "All Exhausted";
  if (rateLimitedCount === enabledCount) return zh ? "全部限流中" : "All Rate Limited";
  if (outageCount === enabledCount) return zh ? "全部冷却中" : "All Cooling Down";
  if (unreadyCount === enabledCount) return zh ? "路线未就绪" : "Routes Unready";
  if (readyCount === 0) {
    const parts = [
      exhaustedCount > 0 ? (zh ? `${exhaustedCount}额度用完` : `${exhaustedCount} exh`) : "",
      rateLimitedCount > 0 ? (zh ? `${rateLimitedCount}限流中` : `${rateLimitedCount} limited`) : "",
      outageCount > 0 ? (zh ? `${outageCount}冷却中` : `${outageCount} cool`) : "",
      unreadyCount > 0 ? (zh ? `${unreadyCount}未就绪` : `${unreadyCount} unready`) : "",
    ].filter(Boolean);
    return parts.join("·") || (zh ? "路线不可用" : "Unavailable");
  }
  if (readyCount < enabledCount) {
    const details = [
      rateLimitedCount > 0 ? (zh ? `${rateLimitedCount} 条限流中` : `${rateLimitedCount} rate-limited`) : "",
      outageCount > 0 ? (zh ? `${outageCount} 条冷却中` : `${outageCount} cooling down`) : "",
      exhaustedCount > 0 ? (zh ? `${exhaustedCount} 条额度用完` : `${exhaustedCount} exhausted`) : "",
      unreadyCount > 0 ? (zh ? `${unreadyCount} 条未就绪` : `${unreadyCount} unready`) : "",
    ].filter(Boolean);
    if (details.length > 0) {
      return zh
        ? `${readyCount}/${enabledCount} 正常（${details.join("，")}）`
        : `${readyCount}/${enabledCount} OK (${details.join(", ")})`;
    }
    return zh ? `${readyCount}/${enabledCount} 正常` : `${readyCount}/${enabledCount} OK`;
  }
  return zh ? `${readyCount} 路就绪` : `${readyCount} ready`;
}

export function resolveGroupDisplayTone(counts: GroupRouteDisplayCounts): DisplayStatusTone {
  const outageCount = counts.outageCooldownCount ?? 0;
  if (counts.enabledCount === 0) return "error";
  if (counts.readyCount === 0) {
    if (counts.exhaustedCount === 0 && counts.unreadyCount === 0 && (counts.rateLimitedCount > 0 || outageCount > 0)) {
      return "waiting";
    }
    return "error";
  }
  if (counts.unreadyCount > 0 || counts.exhaustedCount > 0 || counts.rateLimitedCount > 0 || outageCount > 0) {
    return "waiting";
  }
  return "ok";
}
