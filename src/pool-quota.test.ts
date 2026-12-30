import * as assert from "node:assert/strict";
import { test } from "node:test";
import type { GatewayQuotaSnapshot } from "./contract.js";
import type { RouteHealthDecision } from "./health.js";
import { normalizeThresholdPolicy } from "./lease-policy.js";
import { assessRouteQuota } from "./pool-quota.js";

test("threshold bands distinguish reserve policy from exhausted, cooling and unauthorized routes", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  const reset = now + 60_000;
  const healthy = { state: "healthy" } as const;
  const cooling = { state: "cooldown", cooldownUntil: reset } as const;
  const snapshot = (left: number): GatewayQuotaSnapshot => ({
    source: "response-header", scope: "gateway", scopeId: "p", gatewayId: "p", checkedAt: new Date(now).toISOString(),
    state: "ok", resetsAt: new Date(reset + 60_000).toISOString(),
    windows: [{ key: "5h", unit: "percent", usedPercent: 100 - left, resetsAt: new Date(reset).toISOString() }],
  });
  for (const mode of ["advisory", "enforced"] as const) {
    for (const [soft, hard] of [[0, 0], [20, 0], [20, 5]]) {
      const policy = normalizeThresholdPolicy({ mode, soft, hard });
      const assess = (left: number, health: RouteHealthDecision = healthy, ready = true) => {
        const { band, available, reason, unblockAt } = assessRouteQuota(snapshot(left), health, policy, now, ready);
        return [band, available, reason, unblockAt];
      };
      const reserve = hard > 0 && mode === "enforced";
      const lowBand = soft > 0 ? "below-soft" : "above-soft";
      assert.deepEqual(assess(80), ["above-soft", true, undefined, undefined]);
      assert.deepEqual(assess(20), [lowBand, true, undefined, undefined]);
      assert.deepEqual(assess(5), [hard > 0 ? "below-hard" : lowBand, !reserve,
        reserve ? "all_below_hard" : undefined, reserve ? reset : undefined]);
      assert.deepEqual(assess(0), ["unavailable", false, "exhausted", reset]);
      assert.deepEqual(assess(80, cooling), ["unavailable", false, "cooldown", reset]);
      assert.deepEqual(assess(80, healthy, false), ["unavailable", false, "auth_unavailable", undefined]);
    }
  }
});
