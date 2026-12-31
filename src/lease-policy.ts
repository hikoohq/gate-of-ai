import { invalidArgument } from "@hikoo-core/ai-law-contracts";

export interface GatewayThresholdPolicy {
  enabled: boolean;
  mode: "enforced" | "advisory";
  softThresholdPercent: number;
  hardThresholdPercent: number;
}

function empty(value: unknown): boolean {
  return value == null || value === "" || value === 0;
}

function percent(value: unknown): number {
  if (empty(value)) return 0;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
    throw invalidArgument("Quota thresholds must be finite numbers between 0 and 100.");
  }
  return value;
}

export function normalizeThresholdPolicy(raw?: unknown): GatewayThresholdPolicy {
  if (empty(raw)) return { enabled: false, mode: "advisory", softThresholdPercent: 0, hardThresholdPercent: 0 };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalidArgument("Invalid quota threshold policy.");
  const policy = raw as Record<string, unknown>;
  const { mode = "advisory", enabled } = policy;
  if ((mode !== "advisory" && mode !== "enforced") || (enabled !== undefined && typeof enabled !== "boolean")) {
    throw invalidArgument("Invalid quota threshold policy.");
  }
  const soft = percent(Object.hasOwn(policy, "softThresholdPercent") ? policy.softThresholdPercent : policy.soft);
  const hard = percent(Object.hasOwn(policy, "hardThresholdPercent") ? policy.hardThresholdPercent : policy.hard);
  if (hard > soft) throw invalidArgument("The hard quota threshold cannot exceed the soft threshold.");
  if (enabled === false) return { enabled: false, mode, softThresholdPercent: 0, hardThresholdPercent: 0 };
  return { enabled: soft > 0, mode, softThresholdPercent: soft, hardThresholdPercent: hard };
}

export function thresholdRouteError(previousResponseId: string | undefined) {
  return previousResponseId
    ? { status: 409, code: "GATEWAY_HARD_THRESHOLD_REQUIRES_FULL_CONTEXT",
      message: "会话绑定的供应商已触及额度保留线，请提交完整对话以开启新链。" }
    : { status: 503, code: "GATEWAY_GROUP_NO_READY_ROUTE",
      message: "当前模型没有超过额度保留线的可用供应商路线。", reason: "all_below_hard" };
}
