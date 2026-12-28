import type { GatewayProviderHealth, ProviderErrorClassification } from "@hikoo-core/ai-law-contracts";

const DEFAULT_COOLDOWN_MS = 60_000;
export const TRANSIENT_COOLDOWN_THRESHOLD = 3;
export type GatewayProviderClassification = ProviderErrorClassification & { quotaResetAtMs?: number; modelQuota?: true };

export type RouteHealthDecision =
  | { state: "healthy" }
  | { state: "half-open" }
  | { state: "cooldown"; cooldownUntil: number }
  | { state: "exhausted" };

export class HealthTracker {
  private readonly entries = new Map<string, GatewayProviderHealth>();
  private readonly transientFailures = new Map<string, number>();
  private readonly periodicQuota = new Map<string, { resetsAt: number; health: GatewayProviderHealth }>();
  private readonly probing = new Set<string>();
  private readonly modelQuotas = new Map<string, Map<string, { until: number; probing: boolean }>>();

  constructor(private readonly onChange?: (gatewayId: string, health: GatewayProviderHealth) => void) {}

  private notify(gatewayId: string, health: GatewayProviderHealth): void {
    this.onChange?.(gatewayId, { ...health });
  }

  setPeriodicQuotaExhaustion(gatewayId: string, resetsAt: number | undefined, failure?: { code: string; message?: string }): void {
    const now = Date.now();
    if (resetsAt === undefined || resetsAt <= now) {
      this.periodicQuota.delete(gatewayId);
      return;
    }
    const health: GatewayProviderHealth = {
      status: "exhausted", consecutiveFailures: 1, lastFailureAt: new Date(now).toISOString(),
      ...(failure && { lastErrorCode: failure.code, message: failure.message }),
    };
    this.periodicQuota.set(gatewayId, { resetsAt, health });
    this.notify(gatewayId, this.get(gatewayId, now));
  }

  private periodicQuotaHealth(gatewayId: string, now: number): GatewayProviderHealth | undefined {
    const entry = this.periodicQuota.get(gatewayId);
    if (entry && now < entry.resetsAt) return entry.health;
    if (entry) this.periodicQuota.delete(gatewayId);
  }

  get(gatewayId: string, now = Date.now()): GatewayProviderHealth {
    const existing = this.inferenceHealth(gatewayId, now);
    const periodic = this.periodicQuotaHealth(gatewayId, now);
    return periodic && existing.status === "healthy" ? { ...periodic } : existing;
  }

  private inferenceHealth(gatewayId: string, now: number): GatewayProviderHealth {
    const existing = this.entries.get(gatewayId);
    if (!existing) return { status: "healthy", consecutiveFailures: 0 };
    if (existing.status === "cooldown" && existing.cooldownUntil !== undefined && now >= existing.cooldownUntil) {
      const { cooldownUntil: _expired, ...rest } = existing;
      return {
        ...rest,
        status: "healthy",
      };
    }
    return { ...existing };
  }

  recordModelQuota(gatewayId: string, model: string, failure: GatewayProviderClassification, cooldownMs = DEFAULT_COOLDOWN_MS) {
    const now = Date.now();
    const until = failure.quotaResetAtMs && failure.quotaResetAtMs > now ? failure.quotaResetAtMs
      : now + (failure.retryAfterMs ?? cooldownMs);
    let models = this.modelQuotas.get(gatewayId);
    if (!models) this.modelQuotas.set(gatewayId, models = new Map());
    models.set(model, { until, probing: false });
  }

  evaluateRoute(gatewayId: string, now = Date.now(), model?: string): RouteHealthDecision {
    const existing = this.entries.get(gatewayId);
    const periodic = this.periodicQuotaHealth(gatewayId, now);
    const quota = model ? this.modelQuotas.get(gatewayId)?.get(model) : undefined;
    if (existing?.status === "exhausted") return { state: "exhausted" };
    const until = Math.max(existing?.cooldownUntil ?? 0, quota?.until ?? 0);
    if (until > now) return { state: "cooldown", cooldownUntil: until };
    if (periodic) return { state: "exhausted" };
    if (!quota && existing?.status !== "cooldown") return { state: "healthy" };
    if (this.probing.has(gatewayId) || quota?.probing) {
      return { state: "cooldown", cooldownUntil: now + 1_000 };
    }
    return { state: "half-open" };
  }

  tryAcquireHalfOpenProbe(gatewayId: string, now = Date.now(), model?: string): boolean {
    const decision = this.evaluateRoute(gatewayId, now, model);
    if (decision.state !== "half-open") return false;
    const quota = model ? this.modelQuotas.get(gatewayId)?.get(model) : undefined;
    if (quota) quota.probing = true;
    if (this.entries.get(gatewayId)?.status === "cooldown") this.probing.add(gatewayId);
    return true;
  }

  releaseHalfOpenProbe(gatewayId: string, model?: string): void {
    this.probing.delete(gatewayId);
    const quota = model ? this.modelQuotas.get(gatewayId)?.get(model) : undefined;
    if (quota) quota.probing = false;
  }

  recordSuccess(gatewayId: string, model?: string): GatewayProviderHealth {
    if (model) this.modelQuotas.get(gatewayId)?.delete(model);
    this.probing.delete(gatewayId);
    const prev = this.get(gatewayId);
    this.periodicQuota.delete(gatewayId);
    this.transientFailures.delete(gatewayId);
    const next: GatewayProviderHealth = {
      status: "healthy",
      consecutiveFailures: 0,
      lastSuccessAt: new Date().toISOString(),
    };
    this.entries.set(gatewayId, next);
    if (prev.status !== "healthy" || prev.lastHttpStatus === 401 || prev.lastHttpStatus === 403) this.notify(gatewayId, next);
    return { ...next };
  }

  recordFailure(
    gatewayId: string,
    classification: GatewayProviderClassification,
    httpStatus?: number,
    errorCode?: string,
    defaultCooldownMs = DEFAULT_COOLDOWN_MS,
  ): GatewayProviderHealth {
    this.probing.delete(gatewayId);
    const now = Date.now();
    const prev = this.inferenceHealth(gatewayId, now);
    const isQuotaExhausted = classification.kind === "quota_exhausted";
    const isRateLimited = classification.kind === "rate_limited";
    const isTransient = classification.retryable && !isQuotaExhausted && !isRateLimited;
    const isNonCounting = !classification.retryable && !isQuotaExhausted && !isRateLimited;
    const consecutiveFailures = isNonCounting ? prev.consecutiveFailures : prev.consecutiveFailures + 1;
    const prevTransient = this.transientFailures.get(gatewayId) ?? 0;
    const nextTransient = isTransient ? prevTransient + 1 : isNonCounting ? prevTransient : 0;
    if (nextTransient > 0) this.transientFailures.set(gatewayId, nextTransient);
    else this.transientFailures.delete(gatewayId);
    const preserveExhausted = prev.status === "exhausted";
    const keepExhaustedMeta = preserveExhausted && !isQuotaExhausted;
    const nextMessage = keepExhaustedMeta
      ? (prev.message ?? classification.message)
      : (classification.message ?? prev.message);
    const nextErrorCode = keepExhaustedMeta ? (prev.lastErrorCode ?? errorCode) : errorCode;
    const nextHttpStatus = keepExhaustedMeta ? (prev.lastHttpStatus ?? httpStatus) : httpStatus;
    const base: GatewayProviderHealth = {
      status: prev.status,
      consecutiveFailures,
      ...(prev.cooldownUntil !== undefined && prev.cooldownUntil > now ? { cooldownUntil: prev.cooldownUntil } : {}),
      ...(nextErrorCode ? { lastErrorCode: nextErrorCode } : {}),
      ...(nextHttpStatus !== undefined ? { lastHttpStatus: nextHttpStatus } : {}),
      lastFailureAt: new Date(now).toISOString(),
      ...(prev.lastSuccessAt ? { lastSuccessAt: prev.lastSuccessAt } : {}),
      ...(nextMessage ? { message: nextMessage } : {}),
    };

    if (isQuotaExhausted && classification.quotaResetAtMs && classification.quotaResetAtMs > now) {
      base.status = "cooldown";
      base.cooldownUntil = classification.quotaResetAtMs;
    } else if (preserveExhausted || isQuotaExhausted) {
      base.status = "exhausted";
      delete base.cooldownUntil;
    } else if (isRateLimited) {
      const waitMs = classification.retryAfterMs ?? defaultCooldownMs;
      base.status = "cooldown";
      base.cooldownUntil = Math.max(now + Math.max(1_000, Math.min(600_000, waitMs)), classification.quotaResetAtMs ?? 0);
    } else if (isTransient && nextTransient >= TRANSIENT_COOLDOWN_THRESHOLD) {
      const waitMs = classification.retryAfterMs ?? defaultCooldownMs;
      base.status = "cooldown";
      base.cooldownUntil = now + Math.max(1_000, Math.min(600_000, waitMs));
    } else if (base.status === "cooldown" && base.cooldownUntil === undefined) {
      base.status = "healthy";
    }

    this.entries.set(gatewayId, base);
    if (base.status !== "healthy" || prev.status !== base.status || classification.kind === "auth_error") {
      this.notify(gatewayId, base);
    }
    return { ...base };
  }

  reset(gatewayId: string): GatewayProviderHealth {
    this.modelQuotas.delete(gatewayId);
    this.probing.delete(gatewayId);
    const prev = this.get(gatewayId);
    this.entries.delete(gatewayId);
    this.transientFailures.delete(gatewayId);
    this.periodicQuota.delete(gatewayId);
    const healthy: GatewayProviderHealth = { status: "healthy", consecutiveFailures: 0 };
    if (prev.status !== "healthy") this.notify(gatewayId, healthy);
    return healthy;
  }
}
