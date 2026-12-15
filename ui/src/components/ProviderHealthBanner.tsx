import { useEffect, useRef, useState } from "react";
import type { GatewayProviderHealth } from "@hikoo-core/ai-law-contracts";
import { Button, Notice, formatVortexError, useUiBridge, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import type { GatewayQuotaSnapshot } from "../../../src/contract.js";
import { gt } from "../i18n.js";
import {
  formatProviderOutageGuidance,
  formatProviderQuotaGuidance,
  formatRecoveryEta,
  isOutageCooldownHealth,
  resolveOutageCooldownMs,
  resolveQuotaDisplayState,
  resolveRateLimitRecoveryMs,
} from "../quota-presentation.js";

export interface ProviderHealthBannerProps {
  gatewayId?: string;
  providerName?: string;
  health?: GatewayProviderHealth;
  quota?: GatewayQuotaSnapshot;
  onResetDone: () => void;
  onCooldownExpired?: (gatewayId: string) => void;
  onError: (message: string) => void;
}

export function ProviderHealthBanner({
  gatewayId,
  providerName,
  health,
  quota,
  onResetDone,
  onCooldownExpired,
  onError,
}: ProviderHealthBannerProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const [busy, setBusy] = useState(false);
  const [, setTick] = useState(0);
  const mountedRef = useRef(true);
  const activeIdRef = useRef(gatewayId);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    activeIdRef.current = gatewayId;
    setBusy(false);
  }, [gatewayId]);

  const displayState = resolveQuotaDisplayState(quota, health);
  const isExhausted = displayState === "exhausted";
  const isRateLimited = displayState === "rate_limited";
  const isOutageCooldown = !isExhausted && !isRateLimited && isOutageCooldownHealth(health);
  const recoveryMs = isRateLimited
    ? resolveRateLimitRecoveryMs(quota, health)
    : isOutageCooldown
      ? resolveOutageCooldownMs(health)
      : undefined;

  useEffect(() => {
    if (!gatewayId || recoveryMs === undefined) return;
    if (!isRateLimited && !isOutageCooldown) return;
    const timer = setTimeout(() => {
      if (!mountedRef.current || activeIdRef.current !== gatewayId) return;
      setTick((n) => n + 1);
      onCooldownExpired?.(gatewayId);
    }, recoveryMs + 50);
    return () => clearTimeout(timer);
  }, [gatewayId, isRateLimited, isOutageCooldown, recoveryMs, onCooldownExpired]);

  if (!gatewayId || (!isExhausted && !isRateLimited && !isOutageCooldown)) {
    return null;
  }

  const labelName = providerName?.trim() || gatewayId;
  const title = isExhausted
    ? gt("gate.health.exhaustedTitle")
    : isRateLimited
      ? recoveryMs !== undefined
        ? gt("gate.health.cooldownTitleSec", { eta: formatRecoveryEta(recoveryMs) })
        : gt("gate.health.cooldownTitle")
      : recoveryMs !== undefined
        ? gt("gate.health.outageTitleSec", { eta: formatRecoveryEta(recoveryMs) })
        : gt("gate.health.outageTitle");
  const description = isOutageCooldown
    ? formatProviderOutageGuidance(labelName, health)
    : formatProviderQuotaGuidance(labelName, quota, health) ??
      (isExhausted
        ? `${gt("gate.health.exhaustedFallback")} ${gt("gate.health.exhaustedHint")}`
        : gt("gate.health.cooldownFallback"));

  const handleReset = async () => {
    if (!bridge || busy) return;
    const targetId = gatewayId;
    setBusy(true);
    try {
      await bridge.invoke("gateways.resetHealth", { id: targetId });
      if (!mountedRef.current || activeIdRef.current !== targetId) return;
      onResetDone();
    } catch (error) {
      if (!mountedRef.current || activeIdRef.current !== targetId) return;
      onError(gt("gate.health.resetFail", { err: formatVortexError(error) }));
    } finally {
      if (mountedRef.current && activeIdRef.current === targetId) setBusy(false);
    }
  };

  return (
    <div className="gate-health-banner" aria-live="polite">
      <Notice
        tone={isExhausted ? "error" : "warn"}
        title={title}
        text={description}
        actions={
          <Button
            size="small"
            data-action="reset-health"
            busy={busy}
            onClick={() => void handleReset()}
          >
            {busy
              ? gt("gate.health.resetting")
              : isExhausted
                ? gt("gate.health.resetBtn")
                : gt("gate.health.resetNowBtn")}
          </Button>
        }
      />
    </div>
  );
}
