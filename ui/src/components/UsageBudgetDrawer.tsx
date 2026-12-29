import { useEffect, useId, useRef, useState } from "react";
import {
  ActionableErrorNotice,
  Button,
  ConfirmDialog,
  Field,
  fmtBudgetUsd,
  fmtCompactTokens,
  fmtProjectedBudgetUsd,
  LightDialog,
  Notice,
  focusFormField,
  usePaperToast,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import type { GatewayUsageBudgetConfig, GatewayUsageBudgetStatus } from "../../../src/contract.js";
import { parseOptionalPositiveBudget } from "../gate-validation.js";
import { errorText, gateErrorOverrides } from "../gateway-draft.js";
import { gt } from "../i18n.js";

export interface UsageBudgetDrawerProps {
  open: boolean;
  status?: GatewayUsageBudgetStatus;
  onClose: () => void;
  onSaved: () => void;
}

type BudgetFieldKey = "dailyUsd" | "monthlyUsd" | "dailyTokens" | "monthlyTokens";

function parseBudgetField(
  raw: string,
  opts?: { integer?: boolean },
): { ok: true; value: number | null } | { ok: false; message: string } {
  const parsed = parseOptionalPositiveBudget(raw, opts);
  if (parsed.ok) return parsed;
  return { ok: false, message: opts?.integer ? gt("gate.budget.invalidInt") : gt("gate.budget.invalidNum") };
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
  const [baselineLoaded, setBaselineLoaded] = useState(false);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<BudgetFieldKey, string>>>({});
  const initRef = useRef({ dailyUsd: "", monthlyUsd: "", dailyTokens: "", monthlyTokens: "" });
  const editedFieldsRef = useRef<Set<BudgetFieldKey>>(new Set());

  useEffect(() => {
    if (!open) {
      setDiscardConfirmOpen(false);
      return;
    }
    let cancelled = false;
    editedFieldsRef.current.clear();
    setFieldErrors({});
    setLoadError(null);
    setDiscardConfirmOpen(false);

    const applyBaseline = (cfg?: GatewayUsageBudgetConfig, respectEdited = false) => {
      if (cancelled) return;
      const next = {
        dailyUsd: cfg?.dailyUsd != null ? String(cfg.dailyUsd) : "",
        monthlyUsd: cfg?.monthlyUsd != null ? String(cfg.monthlyUsd) : "",
        dailyTokens: cfg?.dailyTokens != null ? String(cfg.dailyTokens) : "",
        monthlyTokens: cfg?.monthlyTokens != null ? String(cfg.monthlyTokens) : "",
      };
      initRef.current = next;
      if (!respectEdited || !editedFieldsRef.current.has("dailyUsd")) setDailyUsd(next.dailyUsd);
      if (!respectEdited || !editedFieldsRef.current.has("monthlyUsd")) setMonthlyUsd(next.monthlyUsd);
      if (!respectEdited || !editedFieldsRef.current.has("dailyTokens")) setDailyTokens(next.dailyTokens);
      if (!respectEdited || !editedFieldsRef.current.has("monthlyTokens")) setMonthlyTokens(next.monthlyTokens);
      if (cfg) {
        setBaselineLoaded(true);
        setLoadError(null);
      }
    };

    if (status?.config) {
      applyBaseline(status.config, false);
    } else {
      setBaselineLoaded(false);
      applyBaseline(undefined, false);
    }
    if (!bridge) return;
    void bridge
      .invoke<GatewayUsageBudgetConfig>("gateway.usage.budget.get", {})
      .then((cfg) => {
        applyBaseline(cfg, true);
      })
      .catch((err) => {
        if (cancelled) return;
        if (!status?.config) {
          setBaselineLoaded(false);
          setLoadError(err);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [bridge, open, reloadSeq, status?.config]);

  const hasDraft =
    dailyUsd !== initRef.current.dailyUsd ||
    monthlyUsd !== initRef.current.monthlyUsd ||
    dailyTokens !== initRef.current.dailyTokens ||
    monthlyTokens !== initRef.current.monthlyTokens;

  const requestClose = () => {
    if (saving) return;
    if (hasDraft) {
      setDiscardConfirmOpen(true);
      return;
    }
    onClose();
  };

  const handleSave = async () => {
    if (!bridge || saving || !baselineLoaded) return;
    const nextErrors: Partial<Record<BudgetFieldKey, string>> = {};
    let firstInvalidId: string | null = null;
    let firstInvalidMsg: string | null = null;
    const tryParse = (
      key: BudgetFieldKey,
      raw: string,
      fieldId: string,
      integer = false,
    ): number | null => {
      const parsed = parseBudgetField(raw, { integer });
      if (!parsed.ok) {
        nextErrors[key] = parsed.message;
        if (!firstInvalidId) {
          firstInvalidId = fieldId;
          firstInvalidMsg = parsed.message;
        }
        return null;
      }
      return parsed.value;
    };
    const payload: Omit<GatewayUsageBudgetConfig, "specVersion" | "updatedAt"> = {
      dailyUsd: tryParse("dailyUsd", dailyUsd, `${prefix}-dusd`),
      monthlyUsd: tryParse("monthlyUsd", monthlyUsd, `${prefix}-musd`),
      dailyTokens: tryParse("dailyTokens", dailyTokens, `${prefix}-dtok`, true),
      monthlyTokens: tryParse("monthlyTokens", monthlyTokens, `${prefix}-mtok`, true),
    };
    setFieldErrors(nextErrors);
    if (firstInvalidId) {
      toast.push({ tone: "error", text: firstInvalidMsg ?? gt("gate.budget.invalidNum") });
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
    <>
    <LightDialog
      open={open}
      onClose={requestClose}
      closeOnBackdrop={!hasDraft}
      size="sm"
      busy={saving}
      eyebrow={gt("gate.budget.eyebrow")}
      title={gt("gate.budget.title")}
      footer={
        <>
          <Button size="small" disabled={saving} onClick={requestClose}>
            {gt("gate.common.cancel")}
          </Button>
          <Button
            size="small"
            variant="primary"
            data-action="save-budget"
            busy={saving}
            disabled={!baselineLoaded || saving}
            onClick={() => void handleSave()}
          >
            {gt("gate.budget.saveBtn")}
          </Button>
        </>
      }
    >
      <div className="sp-form">
        <Notice tone="info" text={gt("gate.budget.info")} />
        {loadError != null && !baselineLoaded && (
          <ActionableErrorNotice
            error={loadError}
            title={gt("gate.budget.loadErrorTitle")}
            overrides={gateErrorOverrides()}
            onRetry={() => setReloadSeq((n) => n + 1)}
          />
        )}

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
                {(() => {
                  const monthText = fmtBudgetUsd(
                    status.monthUsd,
                    status.monthUnpricedRequests,
                    status.monthUsdKnown,
                  );
                  const incomplete =
                    status.monthUsdKnown === false || (status.monthUnpricedRequests ?? 0) > 0;
                  if (incomplete && status.projectedMonthUsd <= 0) {
                    return gt("gate.budget.projectedIncomplete", { month: monthText });
                  }
                  return gt("gate.budget.projectedArrow", {
                    month: monthText,
                    proj: fmtProjectedBudgetUsd(
                      status.projectedMonthUsd,
                      status.monthUnpricedRequests,
                      status.monthUsdKnown,
                    ),
                  });
                })()}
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
              min={0.01}
              step="0.5"
              data-drawer-autofocus=""
              value={dailyUsd}
              aria-invalid={fieldErrors.dailyUsd ? "true" : undefined}
              placeholder={gt("gate.common.unlimited")}
              onChange={(e) => {
                editedFieldsRef.current.add("dailyUsd");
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
              min={0.01}
              step="1"
              value={monthlyUsd}
              aria-invalid={fieldErrors.monthlyUsd ? "true" : undefined}
              placeholder={gt("gate.common.unlimited")}
              onChange={(e) => {
                editedFieldsRef.current.add("monthlyUsd");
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
              min={1}
              step="100000"
              value={dailyTokens}
              aria-invalid={fieldErrors.dailyTokens ? "true" : undefined}
              placeholder={gt("gate.common.unlimited")}
              onChange={(e) => {
                editedFieldsRef.current.add("dailyTokens");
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
              min={1}
              step="1000000"
              value={monthlyTokens}
              aria-invalid={fieldErrors.monthlyTokens ? "true" : undefined}
              placeholder={gt("gate.common.unlimited")}
              onChange={(e) => {
                editedFieldsRef.current.add("monthlyTokens");
                setMonthlyTokens(e.target.value);
                if (fieldErrors.monthlyTokens) setFieldErrors((prev) => ({ ...prev, monthlyTokens: undefined }));
              }}
            />
          </Field>
        </div>
      </div>
    </LightDialog>
    <ConfirmDialog
      open={open && discardConfirmOpen}
      title={gt("gate.budget.discardTitle")}
      text={gt("gate.budget.discardText")}
      confirmLabel={gt("gate.budget.discardConfirm")}
      cancelLabel={gt("gate.common.cancel")}
      danger
      onCancel={() => setDiscardConfirmOpen(false)}
      onConfirm={() => {
        setDiscardConfirmOpen(false);
        onClose();
      }}
    />
    </>
  );
}
