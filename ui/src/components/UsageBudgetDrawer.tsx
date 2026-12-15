import { useEffect, useId, useRef, useState } from "react";
import {
  Button,
  Field,
  fmtBudgetUsd,
  fmtCompactTokens,
  fmtUsd,
  LightDialog,
  Notice,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import type { GatewayUsageBudgetConfig, GatewayUsageBudgetStatus } from "../../../src/contract.js";
import { errorText } from "../gateway-draft.js";
import { gt } from "../i18n.js";

export interface UsageBudgetDrawerProps {
  open: boolean;
  status?: GatewayUsageBudgetStatus;
  onClose: () => void;
  onSaved: () => void;
}

function parseOptionalNonNeg(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) throw new Error(gt("gate.budget.invalidNum"));
  return num;
}

export function UsageBudgetDrawer({ open, status, onClose, onSaved }: UsageBudgetDrawerProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const prefix = useId();
  const [dailyUsd, setDailyUsd] = useState("");
  const [monthlyUsd, setMonthlyUsd] = useState("");
  const [dailyTokens, setDailyTokens] = useState("");
  const [monthlyTokens, setMonthlyTokens] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const initRef = useRef({ dailyUsd: "", monthlyUsd: "", dailyTokens: "", monthlyTokens: "" });

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setError(null);
    const apply = (cfg?: GatewayUsageBudgetConfig) => {
      if (cancelled) return;
      const next = {
        dailyUsd: cfg?.dailyUsd != null ? String(cfg.dailyUsd) : "",
        monthlyUsd: cfg?.monthlyUsd != null ? String(cfg.monthlyUsd) : "",
        dailyTokens: cfg?.dailyTokens != null ? String(cfg.dailyTokens) : "",
        monthlyTokens: cfg?.monthlyTokens != null ? String(cfg.monthlyTokens) : "",
      };
      initRef.current = next;
      setDailyUsd(next.dailyUsd);
      setMonthlyUsd(next.monthlyUsd);
      setDailyTokens(next.dailyTokens);
      setMonthlyTokens(next.monthlyTokens);
    };
    apply(status?.config);
    if (!bridge) return;
    void bridge
      .invoke<GatewayUsageBudgetConfig>("gateway.usage.budget.get", {})
      .then(apply)
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [bridge, open, status?.config]);

  const hasDraft =
    dailyUsd !== initRef.current.dailyUsd ||
    monthlyUsd !== initRef.current.monthlyUsd ||
    dailyTokens !== initRef.current.dailyTokens ||
    monthlyTokens !== initRef.current.monthlyTokens;

  const handleSave = async () => {
    if (!bridge || saving) return;
    setError(null);
    let payload: Omit<GatewayUsageBudgetConfig, "specVersion" | "updatedAt">;
    try {
      payload = {
        dailyUsd: parseOptionalNonNeg(dailyUsd),
        monthlyUsd: parseOptionalNonNeg(monthlyUsd),
        dailyTokens: parseOptionalNonNeg(dailyTokens),
        monthlyTokens: parseOptionalNonNeg(monthlyTokens),
      };
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    setSaving(true);
    try {
      await bridge.invoke("gateway.usage.budget.save", payload);
      onSaved();
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <LightDialog
      open={open}
      onClose={onClose}
      closeOnBackdrop={!hasDraft}
      size="sm"
      busy={saving}
      eyebrow={gt("gate.budget.eyebrow")}
      title={gt("gate.budget.title")}
      footer={
        <>
          <Button size="small" disabled={saving} onClick={onClose}>
            {gt("gate.common.cancel")}
          </Button>
          <Button size="small" variant="primary" data-action="save-budget" busy={saving} onClick={() => void handleSave()}>
            {gt("gate.budget.saveBtn")}
          </Button>
        </>
      }
    >
      <div className="sp-form">
        <Notice tone="info" text={gt("gate.budget.info")} />

        {status && (
          <div className="gate-obs-budget-summary">
            <div>
              <span className="sp-meta">{gt("gate.budget.todayUsed")}</span>
              <strong className="sp-mono">
                {`${fmtBudgetUsd(status.todayUsd, status.todayUnpricedRequests, status.todayUsdKnown)} · ${fmtCompactTokens(status.todayTokens)} Token`}
              </strong>
            </div>
            <div>
              <span className="sp-meta">{gt("gate.budget.monthUsed")}</span>
              <strong className="sp-mono">
                {gt("gate.budget.projectedArrow", {
                  month: fmtBudgetUsd(status.monthUsd, status.monthUnpricedRequests, status.monthUsdKnown),
                  proj: fmtUsd(status.projectedMonthUsd),
                })}
              </strong>
            </div>
          </div>
        )}

        <div className="sp-form-row">
          <Field label={gt("gate.budget.dailyUsd")} htmlFor={`${prefix}-dusd`} hint={gt("gate.budget.dailyUsdHint")}>
            <input
              id={`${prefix}-dusd`}
              className="sp-input sp-input--mono"
              type="number"
              min={0}
              step="0.5"
              data-drawer-autofocus=""
              value={dailyUsd}
              placeholder={gt("gate.common.unlimited")}
              onChange={(e) => setDailyUsd(e.target.value)}
            />
          </Field>
          <Field label={gt("gate.budget.monthlyUsd")} htmlFor={`${prefix}-musd`} hint={gt("gate.budget.monthlyUsdHint")}>
            <input
              id={`${prefix}-musd`}
              className="sp-input sp-input--mono"
              type="number"
              min={0}
              step="1"
              value={monthlyUsd}
              placeholder={gt("gate.common.unlimited")}
              onChange={(e) => setMonthlyUsd(e.target.value)}
            />
          </Field>
        </div>

        <div className="sp-form-row">
          <Field label={gt("gate.budget.dailyTok")} htmlFor={`${prefix}-dtok`} hint={gt("gate.budget.dailyTokHint")}>
            <input
              id={`${prefix}-dtok`}
              className="sp-input sp-input--mono"
              type="number"
              min={0}
              step="100000"
              value={dailyTokens}
              placeholder={gt("gate.common.unlimited")}
              onChange={(e) => setDailyTokens(e.target.value)}
            />
          </Field>
          <Field label={gt("gate.budget.monthlyTok")} htmlFor={`${prefix}-mtok`} hint={gt("gate.budget.monthlyTokHint")}>
            <input
              id={`${prefix}-mtok`}
              className="sp-input sp-input--mono"
              type="number"
              min={0}
              step="1000000"
              value={monthlyTokens}
              placeholder={gt("gate.common.unlimited")}
              onChange={(e) => setMonthlyTokens(e.target.value)}
            />
          </Field>
        </div>

        {error && <Notice tone="error" text={error} />}
      </div>
    </LightDialog>
  );
}
