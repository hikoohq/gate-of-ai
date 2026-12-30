import {
  canUsePaidQuotaFallback, classifyQuotaState, effectiveQuotaWindows, isIndefiniteGatewayExhaustion, isPeriodicQuotaWindow,
  type QuotaWindow,
} from "@hikoo-core/ai-law-contracts";
import type { GatewayPoolEntryEvaluation, GatewayPoolUnavailableReason, GatewayQuotaSnapshot } from "./contract.js";
import type { RouteHealthDecision } from "./health.js";
import type { GatewayThresholdPolicy } from "./lease-policy.js";

interface RouteQuota {
  band: GatewayPoolEntryEvaluation["band"];
  quotaClass: GatewayPoolEntryEvaluation["quotaClass"];
  available: boolean;
  thresholdBlocked: boolean;
  hardReached: boolean;
  reason?: Exclude<GatewayPoolUnavailableReason, "route_unavailable">;
  unblockAt?: number;
}

function remainingPercent(window: QuotaWindow): number | undefined {
  if (classifyQuotaState({ windows: [window] }) === "exhausted") return 0;
  if (window.usedPercent !== undefined) return Math.max(0, 100 - window.usedPercent);
  if (window.unit === "percent" && window.remaining !== undefined) return window.remaining;
  if (window.remaining !== undefined && window.limit !== undefined && window.limit > 0) {
    return 100 * window.remaining / window.limit;
  }
}

export function assessRouteQuota(
  snapshot: GatewayQuotaSnapshot, health: RouteHealthDecision, policy: GatewayThresholdPolicy, now: number, ready = true,
): RouteQuota {
  const windows = effectiveQuotaWindows(snapshot.windows);
  const periodic = windows.flatMap(window => {
    if (!isPeriodicQuotaWindow(window, snapshot.source, snapshot.runtimeErrorBuckets)) return [];
    const percent = remainingPercent(window);
    return percent === undefined ? [] : [{ percent, reset: Date.parse(window.resetsAt ?? "") }];
  });
  const percent = Math.min(...periodic.map(window => window.percent));
  const hasCredits = percent === 0 && (snapshot.remaining ?? 0) > 0 && canUsePaidQuotaFallback({ ...snapshot, windows });
  const quotaClass = hasCredits ? "free-exhausted-paid-credits" : periodic.length ? "periodic-window"
    : snapshot.state === "unknown" ? "unknown-observation" : "unmetered-api-key";
  const soft = policy.enabled ? policy.softThresholdPercent : 0;
  const hard = policy.enabled ? policy.hardThresholdPercent : 0;
  const hardReached = policy.mode === "enforced" && hard > 0 && percent <= hard;
  const thresholdBlocked = (hardReached && percent > 0) || (policy.mode === "enforced" && soft > 0 && hasCredits);
  const realReason = !ready || snapshot.errorKind === "auth" ? "auth_unavailable"
    : health.state === "cooldown" || snapshot.state === "rate_limited" ? "cooldown"
    : health.state === "exhausted" || snapshot.spendControlReached ||
      (!hasCredits && (snapshot.state === "exhausted" || percent === 0)) ? "exhausted"
    : undefined;
  const reason = realReason ?? (thresholdBlocked ? "all_below_hard" : undefined);
  const band = realReason ? "unavailable"
    : (hard > 0 && percent <= hard) || (thresholdBlocked && hasCredits) ? "below-hard"
    : soft > 0 && percent <= soft ? "below-soft" : "above-soft";

  let unblockAt: number | undefined;
  if (reason && reason !== "auth_unavailable" && !snapshot.spendControlReached && !isIndefiniteGatewayExhaustion(snapshot)) {
    const cutoff = policy.mode === "enforced" ? hard : 0;
    const resets = periodic.filter(window => window.percent <= cutoff).map(window => window.reset);
    const reset = Date.parse(snapshot.resetsAt ?? "");
    const cooldown = health.state === "cooldown" ? health.cooldownUntil : 0;
    if (snapshot.state === "rate_limited" && reset > now) resets.push(reset);
    if ((reason === "exhausted" || snapshot.state === "exhausted") && resets.length === 0 && reset > now) resets.push(reset);
    if (cooldown > now) resets.push(cooldown);
    if (resets.length && resets.every(at => at > now)) unblockAt = Math.max(...resets);
  }
  return { band, quotaClass, available: reason === undefined, thresholdBlocked, hardReached, reason, unblockAt };
}

export function earliestRouteRecovery(routes: readonly { unblockAt?: number }[]): number | undefined {
  const first = Math.min(...routes.flatMap(({ unblockAt }) => unblockAt ?? []));
  return Number.isFinite(first) ? first : undefined;
}
