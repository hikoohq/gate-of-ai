import { useMemo, useState } from "react";
import { Button, Notice, formatVortexError, useUiBridge, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { isProviderCredentialReady, type GatewayListItem, type RouteRow } from "../gateway-draft.js";
import { gt } from "../i18n.js";
import {
  formatGroupRateLimitedGuidance,
  isOutageCooldownHealth,
  isProviderHardExhausted,
  isProviderRateLimited,
  resolveGroupEarliestRecoveryMs,
  resolveRateLimitRecoveryMs,
} from "../quota-presentation.js";

export interface ModelGroupHealthBannerProps {
  creating: boolean;
  formDirty: boolean;
  selected?: GatewayListItem;
  referencedRoutes: readonly RouteRow[];
  byId: ReadonlyMap<string, GatewayListItem>;
  onHealthResetDone: () => void;
  onHealthError: (message: string) => void;
}

export function ModelGroupHealthBanner({
  creating,
  formDirty,
  selected,
  referencedRoutes,
  byId,
  onHealthResetDone,
  onHealthError,
}: ModelGroupHealthBannerProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const [resetting, setResetting] = useState(false);

  const enabledRoutes = referencedRoutes.filter((r) => r.enabled && r.gatewayId);
  const abnormalRoutes = enabledRoutes.filter((r) => {
    const t = byId.get(r.gatewayId);
    return isProviderHardExhausted(t) || isProviderRateLimited(t) || isOutageCooldownHealth(t?.health);
  });

  const hasUnsavedRouteMemberDiff = useMemo(() => {
    if (creating || !selected) return false;
    const savedRoutes = [
      ...(selected.routes ?? []),
      ...(selected.virtualModels ?? []).flatMap((vm) => vm.routes ?? []),
    ];
    const savedSig = [...new Set(savedRoutes.filter((r) => r.enabled !== false && r.gatewayId).map((r) => r.gatewayId))].sort().join(",");
    const draftSig = [...new Set(enabledRoutes.map((r) => r.gatewayId))].sort().join(",");
    return savedSig !== draftSig;
  }, [creating, enabledRoutes, selected]);

  if (creating || !selected || abnormalRoutes.length === 0) return null;

  const readyEnabledRoutes = enabledRoutes.filter((r) => {
    const t = byId.get(r.gatewayId);
    return Boolean(
      t &&
        t.entryKind !== "group" &&
        t.entryKind !== "external" &&
        isProviderCredentialReady(t) &&
        !isProviderHardExhausted(t) &&
        !isProviderRateLimited(t) &&
        !isOutageCooldownHealth(t.health),
    );
  });
  const exhaustedRoutes = abnormalRoutes.filter((r) => isProviderHardExhausted(byId.get(r.gatewayId)));
  const rateLimitedRoutes = abnormalRoutes.filter((r) => isProviderRateLimited(byId.get(r.gatewayId)));
  const outageRoutes = abnormalRoutes.filter((r) => isOutageCooldownHealth(byId.get(r.gatewayId)?.health));
  const allEnabledRateLimited =
    enabledRoutes.length > 0 && exhaustedRoutes.length === 0 && outageRoutes.length === 0 && rateLimitedRoutes.length === enabledRoutes.length;
  const outageOnlyAbnormal =
    abnormalRoutes.length > 0 && exhaustedRoutes.length === 0 && rateLimitedRoutes.length === 0 && outageRoutes.length === abnormalRoutes.length;
  const allEnabledBlocked = enabledRoutes.length > 0 && readyEnabledRoutes.length === 0;
  const earliestGroupRecoveryMs = resolveGroupEarliestRecoveryMs(
    rateLimitedRoutes.map((r) => {
      const t = byId.get(r.gatewayId);
      return resolveRateLimitRecoveryMs(t?.quota, t?.health);
    }),
  );

  // J5 / R4 guard: gateways.resetHealth operates on saved group members on disk.
  const resetDisabled = formDirty || hasUnsavedRouteMemberDiff;

  const handleResetGroupHealth = async () => {
    if (!bridge || !selected || resetting || resetDisabled) return;
    setResetting(true);
    try {
      await bridge.invoke("gateways.resetHealth", { id: selected.id });
      onHealthResetDone();
    } catch (error) {
      onHealthError(gt("gate.group.resetFail", { err: formatVortexError(error) }));
    } finally {
      setResetting(false);
    }
  };

  const bannerTitle = outageOnlyAbnormal
    ? gt("gate.group.outageOnlyTitle", { count: outageRoutes.length })
    : allEnabledRateLimited
      ? gt("gate.group.allRateLimitedTitle")
      : allEnabledBlocked
        ? gt("gate.group.allBlockedTitle", { count: abnormalRoutes.length })
        : gt("gate.group.abnormalTitle", { count: abnormalRoutes.length });

  const baseText = outageOnlyAbnormal
    ? gt("gate.group.outageOnlyText")
    : allEnabledRateLimited
      ? formatGroupRateLimitedGuidance(earliestGroupRecoveryMs)
      : allEnabledBlocked
        ? rateLimitedRoutes.length > 0
          ? `${formatGroupRateLimitedGuidance(earliestGroupRecoveryMs, {
              counts: {
                enabledCount: enabledRoutes.length,
                rateLimitedCount: rateLimitedRoutes.length,
                outageCooldownCount: outageRoutes.length,
                exhaustedCount: exhaustedRoutes.length,
                unreadyCount: Math.max(0, enabledRoutes.length - abnormalRoutes.length),
              },
            })} ${gt("gate.group.allBlockedText")}`
          : gt("gate.group.allBlockedText")
        : gt("gate.group.abnormalText");

  const bannerText = resetDisabled ? `${baseText} ${gt("gate.group.resetUnsavedHint")}` : baseText;

  return (
    <div className="gate-health-banner" aria-live="polite">
      <Notice
        tone={exhaustedRoutes.length > 0 ? "error" : "warn"}
        title={bannerTitle}
        text={bannerText}
        actions={
          <Button
            size="small"
            data-action="reset-health"
            busy={resetting}
            disabled={resetDisabled}
            title={resetDisabled ? gt("gate.group.resetUnsavedHint") : undefined}
            onClick={() => void handleResetGroupHealth()}
          >
            {resetting ? gt("gate.health.resetting") : gt("gate.group.resetAllBtn")}
          </Button>
        }
      />
    </div>
  );
}
