import type { GatewayAuthStatus } from "@hikoo-core/ai-law-contracts";
import { Button, Field, Notice, Select, StatusBadge, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import type { GatewayListItem, SubscriptionTargetInfo } from "../gateway-draft.js";
import { gt } from "../i18n.js";
import type { SubscriptionBusyAction } from "../useGatewaySubscription.js";

export interface SubscriptionAuthPanelProps {
  idPrefix: string;
  creating: boolean;
  dirty: boolean;
  selected?: GatewayListItem;
  subscriptionTarget: string;
  subscriptionTargets: readonly SubscriptionTargetInfo[];
  authStatus: GatewayAuthStatus | null;
  loading: boolean;
  busyAction: SubscriptionBusyAction;
  warning: string | null;
  onSelectTarget: (targetId: string) => void;
  onStart: () => void;
  onCancel: () => void;
  onLogout: () => void;
}

function formatExpiry(iso: string | undefined, locale: string): string | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return null;
  return new Date(ts).toLocaleString(locale || undefined, {
    hour12: false,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function reasonText(reason?: string): string {
  if (reason === "SUBSCRIPTION_SCOPE_MISSING") return gt("gate.sub.reason.scope");
  if (reason === "SUBSCRIPTION_DESTINATION_MISMATCH") return gt("gate.sub.reason.mismatch");
  if (reason === "SUBSCRIPTION_UNSUPPORTED") return gt("gate.sub.reason.unsupported");
  return gt("gate.sub.reason.generic");
}

export function SubscriptionAuthPanel({
  idPrefix,
  creating,
  dirty,
  selected,
  subscriptionTarget,
  subscriptionTargets,
  authStatus,
  loading,
  busyAction,
  warning,
  onSelectTarget,
  onStart,
  onCancel,
  onLogout,
}: SubscriptionAuthPanelProps) {
  const locale = useUiLocale();

  const options = subscriptionTargets.map((item) => ({
    value: item.targetId,
    label: `${item.displayName} (${item.targetId})`,
  }));
  if (subscriptionTarget && !subscriptionTargets.some((t) => t.targetId === subscriptionTarget)) {
    options.unshift({
      value: subscriptionTarget,
      label: gt("gate.sub.targetUnavailable", { id: subscriptionTarget }),
    });
  }

  const canAuthenticate = !creating && Boolean(selected) && selected!.authMode === "subscription" && !dirty;
  const pending = Boolean(authStatus?.pendingFlow);
  const scopeMissing = authStatus?.reason === "SUBSCRIPTION_SCOPE_MISSING";
  const isLoggedIn = authStatus?.state === "logged-in" && !scopeMissing;
  const isExpired = authStatus?.state === "expired";
  const isUnsupported = authStatus?.state === "unsupported";
  const hasStoredCred = isLoggedIn || isExpired || scopeMissing || Boolean(selected?.subscriptionAuthorized);
  const expiryText = formatExpiry(authStatus?.expiresAt, locale);

  return (
    <div className="gate-sub-panel">
      <Field
        label={gt("gate.sub.targetLabel")}
        htmlFor={`${idPrefix}-sub-target`}
        required
        hint={gt("gate.sub.targetHint")}
      >
        <Select
          id={`${idPrefix}-sub-target`}
          ariaLabel={gt("gate.sub.targetAria")}
          options={options.length ? options : [{ value: "", label: gt("gate.sub.targetNone") }]}
          value={subscriptionTarget}
          onChange={onSelectTarget}
        />
      </Field>

      {!canAuthenticate ? (
        <Notice
          tone="info"
          text={creating || !selected ? gt("gate.sub.saveFirstCreate") : gt("gate.sub.saveFirstDirty")}
        />
      ) : (
        <div className="gate-sub-card">
          <div className="gate-sub-status-row">
            <div className="gate-sub-status-meta">
              <span className="sp-field-label">{gt("gate.sub.statusLabel")}</span>
              <div className="gate-sub-badges">
                {loading && !authStatus ? (
                  <StatusBadge tone="idle">{gt("gate.sub.checking")}</StatusBadge>
                ) : pending ? (
                  <StatusBadge tone="waiting">{gt("gate.sub.waitingBrowser")}</StatusBadge>
                ) : scopeMissing ? (
                  <StatusBadge tone="error">{gt("gate.sub.scopeMissingBadge")}</StatusBadge>
                ) : isLoggedIn ? (
                  <StatusBadge tone="ok">{gt("gate.sub.loggedIn")}</StatusBadge>
                ) : isExpired ? (
                  <StatusBadge tone="waiting">{gt("gate.sub.expired")}</StatusBadge>
                ) : isUnsupported ? (
                  <StatusBadge tone="error">{gt("gate.sub.unsupported")}</StatusBadge>
                ) : (
                  <StatusBadge tone="waiting">{gt("gate.sub.loggedOut")}</StatusBadge>
                )}
                {authStatus?.accountLabel && (
                  <span className="sp-mono gate-sub-account">{authStatus.accountLabel}</span>
                )}
                {isLoggedIn && expiryText && (
                  <span className="gate-sub-expiry">{gt("gate.sub.expiry", { time: expiryText })}</span>
                )}
              </div>
            </div>

            <div className="gate-sub-actions">
              {pending ? (
                <Button
                  size="small"
                  data-action="subscription-cancel"
                  busy={busyAction === "cancel"}
                  onClick={onCancel}
                >
                  {gt("gate.sub.cancelLogin")}
                </Button>
              ) : (
                <Button
                  size="small"
                  variant={isLoggedIn ? "default" : "primary"}
                  data-action="subscription-start"
                  disabled={isUnsupported || Boolean(busyAction)}
                  busy={busyAction === "start"}
                  onClick={onStart}
                >
                  {isLoggedIn || isExpired || scopeMissing ? gt("gate.sub.relogin") : gt("gate.sub.openBrowser")}
                </Button>
              )}
              {hasStoredCred && (
                <Button
                  size="small"
                  variant="danger"
                  data-action="subscription-logout"
                  disabled={Boolean(busyAction)}
                  busy={busyAction === "logout"}
                  onClick={onLogout}
                >
                  {gt("gate.sub.logout")}
                </Button>
              )}
            </div>
          </div>

          {(isUnsupported || scopeMissing) && (
            <Notice tone="warn" text={reasonText(authStatus?.reason)} />
          )}
          {warning && <Notice tone="warn" text={warning} />}
          <span className="sp-field-hint">{gt("gate.sub.hint")}</span>
        </div>
      )}
    </div>
  );
}
