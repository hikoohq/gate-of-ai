import { useEffect, useId, useRef, useState } from "react";
import {
  Button,
  Field,
  fmtBudgetUsd,
  fmtCompactTokens,
  fmtUsd,
  LightDialog,
  Notice,
  focusFormField,
  usePaperToast,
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

function parseOptionalNonNeg(raw: string): { ok: true; value: number | null } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) return { ok: false, message: gt("gate.budget.invalidNum") };
  return { ok: true, value: num };
}

export function UsageBudgetDrawer({ open, status, onClose, onSaved }: UsageBudgetDrawerProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const prefix = useId();
  const [dailyUsd, setDailyUsd] = useState("");
  const [monthlyUsd, setMonthlyUsd] = useState("");
  const [dailyTokens, setDailyTokens] = useState("");
  const [monthlyTokens, setMonthlyTokens] = useState("");
  const [saving, setSaving] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<"dailyUsd" | "monthlyUsd" | "dailyTokens" | "monthlyTokens", string>>>({});
  const initRef = useRef({ dailyUsd: "", monthlyUsd: "", dailyTokens: "", monthlyTokens: "" });

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setFieldErrors({});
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
    const nextErrors: Partial<Record<"dailyUsd" | "monthlyUsd" | "dailyTokens" | "monthlyTokens", string>> = {};
    let firstInvalidId: string | null = null;
    const tryParse = (
      key: "dailyUsd" | "monthlyUsd" | "dailyTokens" | "monthlyTokens",
      raw: string,
      fieldId: string,
    ): number | null => {
      const parsed = parseOptionalNonNeg(raw);
      if (!parsed.ok) {
        nextErrors[key] = parsed.message;
        if (!firstInvalidId) firstInvalidId = fieldId;
        return null;
      }
      return parsed.value;
    };
    const payload: Omit<GatewayUsageBudgetConfig, "specVersion" | "updatedAt"> = {
      dailyUsd: tryParse("dailyUsd", dailyUsd, `${prefix}-dusd`),
      monthlyUsd: tryParse("monthlyUsd", monthlyUsd, `${prefix}-musd`),
      dailyTokens: tryParse("dailyTokens", dailyTokens, `${prefix}-dtok`),
      monthlyTokens: tryParse("monthlyTokens", monthlyTokens, `${prefix}-mtok`),
    };
    setFieldErrors(nextErrors);
    if (firstInvalidId) {
      toast.push({ tone: "error", text: gt("gate.budget.invalidNum") });
      focusFormField(firstInvalidId);
      return;
    }
    setSaving(true);
    try {
      await bridge.invoke("gateway.usage.budget.save", payload);
      onSaved();
      onClose();
    } catch (err) {
      toast.push({ tone: "error", text: errorText(err) });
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
          <Field
            label={gt("gate.budget.dailyUsd")}
            htmlFor={`${prefix}-dusd`}
            hint={gt("gate.budget.dailyUsdHint")}
            error={fieldErrors.dailyUsd}
            reserveMessageSlot
          >
            <input
              id={`${prefix}-dusd`}
              className="sp-input sp-input--mono"
              type="number"
              min={0}
              step="0.5"
              data-drawer-autofocus=""
              value={dailyUsd}
              aria-invalid={fieldErrors.dailyUsd ? "true" : undefined}
              placeholder={gt("gate.common.unlimited")}
              onChange={(e) => {
                setDailyUsd(e.target.value);
                if (fieldErrors.dailyUsd) setFieldErrors((prev) => ({ ...prev, dailyUsd: undefined }));
              }}
            />
          </Field>
          <Field
            label={gt("gate.budget.monthlyUsd")}
            htmlFor={`${prefix}-musd`}
            hint={gt("gate.budget.monthlyUsdHint")}
            error={fieldErrors.monthlyUsd}
            reserveMessageSlot
          >
            <input
              id={`${prefix}-musd`}
              className="sp-input sp-input--mono"
              type="number"
              min={0}
              step="1"
              value={monthlyUsd}
              aria-invalid={fieldErrors.monthlyUsd ? "true" : undefined}
              placeholder={gt("gate.common.unlimited")}
              onChange={(e) => {
                setMonthlyUsd(e.target.value);
                if (fieldErrors.monthlyUsd) setFieldErrors((prev) => ({ ...prev, monthlyUsd: undefined }));
              }}
            />
          </Field>
        </div>

        <div className="sp-form-row">
          <Field
            label={gt("gate.budget.dailyTok")}
            htmlFor={`${prefix}-dtok`}
            hint={gt("gate.budget.dailyTokHint")}
            error={fieldErrors.dailyTokens}
            reserveMessageSlot
          >
            <input
              id={`${prefix}-dtok`}
              className="sp-input sp-input--mono"
              type="number"
              min={0}
              step="100000"
              value={dailyTokens}
              aria-invalid={fieldErrors.dailyTokens ? "true" : undefined}
              placeholder={gt("gate.common.unlimited")}
              onChange={(e) => {
                setDailyTokens(e.target.value);
                if (fieldErrors.dailyTokens) setFieldErrors((prev) => ({ ...prev, dailyTokens: undefined }));
              }}
            />
          </Field>
          <Field
            label={gt("gate.budget.monthlyTok")}
            htmlFor={`${prefix}-mtok`}
            hint={gt("gate.budget.monthlyTokHint")}
            error={fieldErrors.monthlyTokens}
            reserveMessageSlot
          >
            <input
              id={`${prefix}-mtok`}
              className="sp-input sp-input--mono"
              type="number"
              min={0}
              step="1000000"
              value={monthlyTokens}
              aria-invalid={fieldErrors.monthlyTokens ? "true" : undefined}
              placeholder={gt("gate.common.unlimited")}
              onChange={(e) => {
                setMonthlyTokens(e.target.value);
                if (fieldErrors.monthlyTokens) setFieldErrors((prev) => ({ ...prev, monthlyTokens: undefined }));
              }}
            />
          </Field>
        </div>
      </div>
    </LightDialog>
  );
}
