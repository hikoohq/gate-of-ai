import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import {
  clearExpiredRateLimitQuota,
  formatGroupQuotaSummaryLabel,
  formatGroupRateLimitedGuidance,
  formatProviderOutageGuidance,
  formatProviderQuotaGuidance,
  formatQuotaBreakdownItems,
  formatQuotaBurnRateText,
  formatQuotaShortLabel,
  isExpiredRateLimitSnapshot,
  isOutageCooldownHealth,
  isSafeHttpsUrl,
  quotaDisplayTone,
  resolveGroupDisplayTone,
  resolveGroupEarliestRecoveryMs,
  resolveQuotaDisplayState,
  resolveRateLimitRecoveryMs,
} from "../ui/src/quota-presentation.ts";

const NOW = Date.parse("2026-12-06T20:00:00.000Z");

describe("W5-C P0-08 rate_limited vs exhausted presentation separation", () => {
  it("displays temporary 429 rate-limit as yellow waiting with balance and recovery ETA, never exhausted", () => {
    const prev = i18n.get();
    i18n.set("zh-CN");
    try {
      const snap = {
        gatewayId: "openai-main",
        state: "rate_limited",
        remaining: 42.5,
        unit: "usd",
        resetsAt: new Date(NOW + 35_000).toISOString(),
        source: "response-header",
        checkedAt: new Date(NOW).toISOString(),
      };
      const state = resolveQuotaDisplayState(snap, undefined, NOW);
      assert.equal(state, "rate_limited");
      assert.equal(quotaDisplayTone(state), "waiting");
      const label = formatQuotaShortLabel(snap, undefined, NOW);
      assert.equal(label, "限流中 · 余额 $42.50");
      assert.doesNotMatch(label, /已耗尽|余额不足/);

      assert.equal(resolveRateLimitRecoveryMs(snap, undefined, NOW), 35_000);
      const guidance = formatProviderQuotaGuidance("OpenAI 主力", snap, undefined, NOW);
      assert.ok(guidance);
      assert.match(guidance, /OpenAI 主力.*约 35 秒后恢复/);
    } finally {
      i18n.set(prev);
    }
  });

  it("prevents contradictory '已耗尽 ($42.50)' on legacy 429 snapshots with positive balance or short Retry-After", () => {
    const prev = i18n.get();
    i18n.set("zh-CN");
    try {
      const legacyPositive = {
        gatewayId: "openai-main",
        state: "exhausted",
        remaining: 42.5,
        unit: "usd",
        resetsAt: new Date(NOW + 20_000).toISOString(),
        source: "response-header",
        checkedAt: new Date(NOW).toISOString(),
      };
      assert.equal(resolveQuotaDisplayState(legacyPositive, undefined, NOW), "rate_limited");
      assert.equal(quotaDisplayTone(resolveQuotaDisplayState(legacyPositive, undefined, NOW)), "waiting");
      const label = formatQuotaShortLabel(legacyPositive, undefined, NOW);
      assert.equal(label, "限流中 · 余额 $42.50");
      assert.doesNotMatch(label, /已耗尽/);

      const retryAfterOnly = {
        gatewayId: "anthropic-main",
        state: "exhausted",
        resetsAt: new Date(NOW + 25_000).toISOString(),
        source: "response-header",
        checkedAt: new Date(NOW).toISOString(),
      };
      assert.equal(resolveQuotaDisplayState(retryAfterOnly, undefined, NOW), "rate_limited");
      assert.equal(formatQuotaShortLabel(retryAfterOnly, undefined, NOW), "限流中 · 约 25 秒后恢复");
    } finally {
      i18n.set(prev);
    }
  });

  it("keeps 402 hard refusal red exhausted even with prior $42.50 balance and ordinary RPM headers (#W5-C delta #1)", () => {
    const prev = i18n.get();
    i18n.set("zh-CN");
    try {
      const hard402Health = { status: "exhausted", consecutiveFailures: 1, lastHttpStatus: 402 };
      const snapWithPriorBalanceAndRpm = {
        gatewayId: "openai-main",
        state: "exhausted",
        remaining: 42.5,
        unit: "usd",
        resetsAt: new Date(NOW + 60_000).toISOString(),
        windows: [{ key: "rpm", unit: "requests", remaining: 58, limit: 60, resetsAt: new Date(NOW + 60_000).toISOString() }],
        source: "runtime-error",
        checkedAt: new Date(NOW).toISOString(),
      };
      const state = resolveQuotaDisplayState(snapWithPriorBalanceAndRpm, hard402Health, NOW);
      assert.equal(state, "exhausted");
      assert.equal(quotaDisplayTone(state), "error");
      assert.equal(resolveRateLimitRecoveryMs(snapWithPriorBalanceAndRpm, hard402Health, NOW), undefined);

      const label = formatQuotaShortLabel(snapWithPriorBalanceAndRpm, hard402Health, NOW);
      assert.match(label, /额度已用完（先前余额 \$42\.50）/);
      assert.doesNotMatch(label, /限流中|余额不足 \(\$42\.50\)/);

      const guidance = formatProviderQuotaGuidance("OpenAI 主力", snapWithPriorBalanceAndRpm, hard402Health, NOW);
      assert.ok(guidance);
      assert.match(guidance, /先前查询余额 \$42\.50.*「网关」/);
      assert.doesNotMatch(guidance, /请求较频繁|约 60 秒后恢复/);
    } finally {
      i18n.set(prev);
    }
  });

  it("keeps HTTP 503 outage cooldown distinct from 429 rate-limiting (#W5-C delta #2)", () => {
    const prev = i18n.get();
    i18n.set("zh-CN");
    try {
      const okSnap = {
        gatewayId: "vendor-a",
        state: "ok",
        remaining: 42.5,
        unit: "usd",
        source: "adapter-query",
        checkedAt: new Date(NOW).toISOString(),
      };
      const outage503 = {
        status: "cooldown",
        consecutiveFailures: 2,
        lastHttpStatus: 503,
        cooldownUntil: NOW + 30_000,
      };
      assert.equal(isOutageCooldownHealth(outage503, NOW), true);
      assert.equal(resolveQuotaDisplayState(okSnap, outage503, NOW), "ok");
      assert.equal(formatQuotaShortLabel(okSnap, outage503, NOW), "余额 $42.50");
      assert.doesNotMatch(formatQuotaShortLabel(okSnap, outage503, NOW), /限流中/);

      const outageGuidance = formatProviderOutageGuidance("Vendor A", outage503, NOW);
      assert.match(outageGuidance, /服务暂时不可用.*故障冷却中.*约 30 秒后恢复/);
      assert.doesNotMatch(outageGuidance, /请求较频繁|限流/);

      const groupWith503 = {
        enabledCount: 2,
        readyCount: 1,
        rateLimitedCount: 0,
        outageCooldownCount: 1,
        exhaustedCount: 0,
        unreadyCount: 0,
      };
      assert.equal(formatGroupQuotaSummaryLabel(groupWith503), "1/2 正常（1 条冷却中）");
      assert.doesNotMatch(formatGroupQuotaSummaryLabel(groupWith503), /限流中/);
    } finally {
      i18n.set(prev);
    }
  });

  it("uses blocking deadline only for single provider ETA and earliest route for model group ETA (#W5-C delta #3 & #4)", () => {
    const prev = i18n.get();
    i18n.set("zh-CN");
    try {
      // Single provider: 429 Retry-After 120s + non-depleted TPM window (900/1000) resetting in 5s -> must stay 120s, NOT 5s!
      const snap = {
        gatewayId: "openai-main",
        state: "rate_limited",
        resetsAt: new Date(NOW + 120_000).toISOString(),
        windows: [
          { key: "tpm", unit: "tokens", remaining: 900, limit: 1000, resetsAt: new Date(NOW + 5_000).toISOString() },
        ],
        source: "response-header",
        checkedAt: new Date(NOW).toISOString(),
      };
      const health429 = {
        status: "cooldown",
        consecutiveFailures: 1,
        lastHttpStatus: 429,
        cooldownUntil: NOW + 120_000,
      };
      assert.equal(resolveRateLimitRecoveryMs(snap, health429, NOW), 120_000);
      const providerGuidance = formatProviderQuotaGuidance("OpenAI 主力", snap, health429, NOW);
      assert.ok(providerGuidance);
      assert.match(providerGuidance, /约 2 分钟后恢复/);
      assert.doesNotMatch(providerGuidance, /5 秒/);

      // Model group: routes limited for 10s and 120s -> group earliest retryable ETA must be 10s (min), NOT 2 minutes!
      const earliestMs = resolveGroupEarliestRecoveryMs([10_000, 120_000]);
      assert.equal(earliestMs, 10_000);
      const groupGuidance = formatGroupRateLimitedGuidance(earliestMs);
      assert.match(groupGuidance, /预计约 10 秒后恢复/);
      assert.doesNotMatch(groupGuidance, /2 分钟/);

      // All-rate-limited 1s / 5s group control keeps 1s earliest recovery copy.
      const allLimitedEarliest = resolveGroupEarliestRecoveryMs([1_000, 5_000]);
      assert.equal(allLimitedEarliest, 1_000);
      const allLimitedGuidance = formatGroupRateLimitedGuidance(allLimitedEarliest, {
        message: "全部 2 条启用路线限流中",
      });
      assert.match(allLimitedGuidance, /都在限流中/);
      assert.match(allLimitedGuidance, /约 1 秒后恢复/);

      // Mixed 402 + 429 group preserves both counts and earliest 30s recovery without claiming all routes are rate-limited (#W5-C item 6).
      const mixedFromRpc = formatGroupRateLimitedGuidance(30_000, {
        message: "模型组暂时没有可用路线（1 条限流中，1 条已耗尽）",
      });
      assert.match(mixedFromRpc, /1 条限流中/);
      assert.match(mixedFromRpc, /1 条已耗尽/);
      assert.match(mixedFromRpc, /约 30 秒后恢复/);
      assert.doesNotMatch(mixedFromRpc, /都在限流中|全部.*限流中/);

      const mixedFromCounts = formatGroupRateLimitedGuidance(30_000, {
        counts: {
          enabledCount: 2,
          rateLimitedCount: 1,
          outageCooldownCount: 0,
          exhaustedCount: 1,
          unreadyCount: 0,
        },
      });
      assert.match(mixedFromCounts, /1 条限流中/);
      assert.match(mixedFromCounts, /1 条已耗尽/);
      assert.match(mixedFromCounts, /约 30 秒后恢复/);
      assert.doesNotMatch(mixedFromCounts, /都在限流中|全部.*限流中/);

      i18n.set("en");
      const mixedEn = formatGroupRateLimitedGuidance(30_000, {
        counts: {
          enabledCount: 2,
          rateLimitedCount: 1,
          outageCooldownCount: 0,
          exhaustedCount: 1,
          unreadyCount: 0,
        },
      });
      assert.match(mixedEn, /1 rate-limited, 1 exhausted/);
      assert.match(mixedEn, /~30s/);
      assert.doesNotMatch(mixedEn, /All providers/i);
    } finally {
      i18n.set(prev);
    }
  });

  it("dismisses stale rate_limited snapshot once cooldown expires so screen returns to healthy balance (#W5-C delta #5)", () => {
    const prev = i18n.get();
    i18n.set("zh-CN");
    try {
      const staleRateLimited = {
        gatewayId: "openai-main",
        state: "rate_limited",
        remaining: 42.5,
        unit: "usd",
        resetsAt: new Date(NOW - 1000).toISOString(),
        source: "response-header",
        checkedAt: new Date(NOW - 2000).toISOString(),
      };
      const recoveredHealth = { status: "healthy", consecutiveFailures: 0 };

      assert.equal(isExpiredRateLimitSnapshot(staleRateLimited, recoveredHealth, NOW), true);
      assert.equal(resolveQuotaDisplayState(staleRateLimited, recoveredHealth, NOW), "ok");
      assert.equal(formatQuotaShortLabel(staleRateLimited, recoveredHealth, NOW), "余额 $42.50");
      assert.equal(formatProviderQuotaGuidance("OpenAI 主力", staleRateLimited, recoveredHealth, NOW), undefined);

      const cleared = clearExpiredRateLimitQuota(staleRateLimited, NOW);
      assert.equal(cleared?.state, "ok");
      assert.equal(cleared?.remaining, 42.5);
      assert.equal(cleared?.resetsAt, undefined);
    } finally {
      i18n.set(prev);
    }
  });

  it("keeps true zero-balance exhaustion red and separates group summary labels across zh/en", () => {
    const prev = i18n.get();
    i18n.set("zh-CN");
    try {
      const zeroBalance = {
        gatewayId: "deepseek-main",
        state: "exhausted",
        remaining: 0,
        unit: "usd",
        source: "adapter-query",
        checkedAt: new Date(NOW).toISOString(),
      };
      assert.equal(resolveQuotaDisplayState(zeroBalance, undefined, NOW), "exhausted");
      assert.equal(quotaDisplayTone("exhausted"), "error");
      assert.equal(formatQuotaShortLabel(zeroBalance, undefined, NOW), "余额不足 ($0.00)");

      const partial = { enabledCount: 2, readyCount: 1, rateLimitedCount: 1, exhaustedCount: 0, unreadyCount: 0 };
      assert.equal(resolveGroupDisplayTone(partial), "waiting");
      assert.equal(formatGroupQuotaSummaryLabel(partial), "1/2 正常（1 条限流中）");

      const allLimited = { enabledCount: 2, readyCount: 0, rateLimitedCount: 2, exhaustedCount: 0, unreadyCount: 0 };
      assert.equal(resolveGroupDisplayTone(allLimited), "waiting");
      assert.equal(formatGroupQuotaSummaryLabel(allLimited), "全部限流中");

      i18n.set("en");
      assert.equal(formatGroupQuotaSummaryLabel(allLimited), "All Rate Limited");
      assert.equal(formatGroupQuotaSummaryLabel(partial), "1/2 OK (1 rate-limited)");
    } finally {
      i18n.set(prev);
    }
  });

  it("0.3.12 surfaces multi-window remaining %, OpenRouter dual breakdown, burn rate, retired/auth labels, and strict https console links", () => {
    const prev = i18n.get();
    i18n.set("zh-CN");
    try {
      assert.equal(isSafeHttpsUrl("https://platform.deepseek.com/usage"), true);
      assert.equal(isSafeHttpsUrl("http://platform.deepseek.com/usage"), false);
      assert.equal(isSafeHttpsUrl("javascript:alert(1)"), false);

      const codexSub = {
        gatewayId: "codex-sub",
        state: "ok",
        windows: [
          { key: "5h", usedPercent: 28 },
          { key: "7d", usedPercent: 15 },
        ],
        source: "response-header",
        checkedAt: new Date(NOW).toISOString(),
      };
      assert.equal(formatQuotaShortLabel(codexSub, undefined, NOW), "5h 72% · 7d 85%");

      const openrouterDual = {
        gatewayId: "or-main",
        state: "ok",
        remaining: 10,
        unit: "usd",
        balanceBreakdown: [
          { label: "账户总余额", amount: 24.8, unit: "usd", kind: "account-credits" },
          { label: "单 Key 上限", amount: 10, unit: "usd", kind: "key-limit" },
        ],
        burnRate: {
          percentPerHour: 12.5,
          projectedExhaustedAt: new Date(NOW + 2 * 3_600_000).toISOString(),
          confidence: "high",
        },
        source: "adapter-query",
        checkedAt: new Date(NOW).toISOString(),
      };
      assert.deepEqual(formatQuotaBreakdownItems(openrouterDual, true), [
        "账户总余额 $24.80",
        "单 Key 上限 $10.00",
      ]);
      assert.match(formatQuotaBurnRateText(openrouterDual, NOW, true) ?? "", /13%\/h.*2 小时/);

      const retired = {
        gatewayId: "legacy-gw",
        state: "unknown",
        errorKind: "retired",
        source: "adapter-query",
        checkedAt: new Date(NOW).toISOString(),
      };
      assert.equal(formatQuotaShortLabel(retired, undefined, NOW), "端点已下线");

      const anthItpm = {
        gatewayId: "anth-main",
        state: "exhausted",
        windows: [{ key: "itpm", unit: "tokens", remaining: 0, limit: 40000, resetsAt: new Date(NOW + 25_000).toISOString() }],
        source: "response-header",
        checkedAt: new Date(NOW).toISOString(),
      };
      assert.equal(resolveQuotaDisplayState(anthItpm, undefined, NOW), "rate_limited");
      assert.equal(resolveRateLimitRecoveryMs(anthItpm, undefined, NOW), 25_000);
    } finally {
      i18n.set(prev);
    }
  });

  it("W10-25/26 & F-7: classifies cooldown by lastErrorCode (rate_limited/quota_exhausted) and keeps 5xx+403/400 outage cooldown distinct", () => {
    const inFlight402 = {
      status: "cooldown", consecutiveFailures: 1, lastHttpStatus: 402, lastErrorCode: "GATEWAY_RATE_LIMITED", cooldownUntil: NOW + 2_000,
    };
    const budget403 = {
      status: "cooldown", consecutiveFailures: 1, lastHttpStatus: 403, lastErrorCode: "GATEWAY_QUOTA_EXHAUSTED", cooldownUntil: NOW + 60_000,
    };
    const daily400 = {
      status: "cooldown", consecutiveFailures: 1, lastHttpStatus: 400, lastErrorCode: "GATEWAY_RATE_LIMITED", cooldownUntil: NOW + 60_000,
    };
    const outagePlusAuth403 = {
      status: "cooldown", consecutiveFailures: 2, lastHttpStatus: 403, lastErrorCode: "GATEWAY_AUTH_ERROR", cooldownUntil: NOW + 60_000,
    };
    const outagePlusClient400 = {
      status: "cooldown", consecutiveFailures: 2, lastHttpStatus: 400, lastErrorCode: "GATEWAY_UPSTREAM_HTTP_ERROR", cooldownUntil: NOW + 60_000,
    };
    const hard402 = { status: "exhausted", consecutiveFailures: 1, lastHttpStatus: 402 };
    assert.equal(resolveQuotaDisplayState(undefined, inFlight402, NOW), "rate_limited");
    assert.equal(resolveRateLimitRecoveryMs(undefined, inFlight402, NOW), 2_000);
    assert.equal(resolveQuotaDisplayState(undefined, budget403, NOW), "rate_limited");
    assert.equal(resolveQuotaDisplayState(undefined, daily400, NOW), "rate_limited");
    assert.equal(isOutageCooldownHealth(outagePlusAuth403, NOW), true);
    assert.notEqual(resolveQuotaDisplayState(undefined, outagePlusAuth403, NOW), "rate_limited");
    assert.equal(isOutageCooldownHealth(outagePlusClient400, NOW), true);
    assert.notEqual(resolveQuotaDisplayState(undefined, outagePlusClient400, NOW), "rate_limited");
    assert.equal(resolveQuotaDisplayState(undefined, hard402, NOW), "exhausted");
  });
});
