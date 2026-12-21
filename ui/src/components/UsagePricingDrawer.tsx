import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Button,
  CascadingModelSelect,
  DataTable,
  EmptyState,
  Field,
  fmtRate,
  formatOptionLabel,
  LightDialog,
  Notice,
  Select,
  usePaperToast,
  useUiBridge,
  useUiLocale,
  type CascadingModelOption,
  type DataTableColumn,
  type SelectOptionItem,
} from "@hikoo-core/ai-weaver-ui/react";
import type {
  GatewayCustomPriceRule,
  GatewayDefaultPricePreset,
  GatewayPricingResponse,
} from "../../../src/contract.js";
import {
  collectProviderCatalogModels,
  errorText,
  gatewayDisplayName,
  gatewayNameIsDuplicate,
  readGatewayVirtualModels,
  shortGatewayId,
  type GatewayListItem,
} from "../gateway-draft.js";
import { MAX_MODEL_UNIT_PRICE, parseBoundedUnitPrice } from "../gate-validation.js";
import { gt } from "../i18n.js";

export interface PricingModelSuggestionsIndex {
  all: CascadingModelOption[];
  defaultsOnly: CascadingModelOption[];
  byGatewayId: ReadonlyMap<string, CascadingModelOption[]>;
}

/**
 * Pre-builds model pricing suggestions aligned with the API provider selector & pricing engine:
 * - Excludes subscription channels (`authMode === "subscription"`) and hidden virtual models (`exposed === false`).
 * - Uses `collectProviderCatalogModels` for non-group API providers so enabled secondary protocol models are included.
 */
export function buildPricingModelSuggestionsIndex(
  gateways: readonly GatewayListItem[],
  defaults: readonly GatewayDefaultPricePreset[],
): PricingModelSuggestionsIndex {
  const collectFor = (
    targets: readonly GatewayListItem[],
    scoped: boolean,
  ): CascadingModelOption[] => {
    const byId = new Map<string, CascadingModelOption>();
    const add = (id: string | undefined, contextLength?: number, providerName?: string) => {
      const trimmed = id?.trim() ?? "";
      if (!trimmed || byId.has(trimmed)) return;
      const group = !scoped ? providerName?.trim() : undefined;
      byId.set(trimmed, {
        id: trimmed,
        ...(group ? { group } : {}),
        ...(contextLength ? { contextLength } : {}),
      });
    };

    for (const gw of targets) {
      if (gw.authMode === "subscription") continue;
      if (gw.entryKind === "group") {
        for (const vm of readGatewayVirtualModels(gw)) {
          if (vm.exposed === false) continue;
          add(vm.id);
        }
        continue;
      }
      const providerName = gw.name;
      for (const m of collectProviderCatalogModels(gw)) {
        add(m.id, m.contextLength, providerName);
        if (m.requestModel) add(m.requestModel, m.contextLength, providerName);
      }
      if (gw.defaultModel) add(gw.defaultModel, undefined, providerName);
    }

    for (const d of defaults) add(d.pattern);
    return Array.from(byId.values()).sort((a, b) => a.id.localeCompare(b.id));
  };

  const all = collectFor(gateways, false);
  const defaultsOnly = collectFor([], true);
  const byGatewayId = new Map<string, CascadingModelOption[]>();
  for (const gw of gateways) {
    byGatewayId.set(gw.id, collectFor([gw], true));
  }
  return { all, defaultsOnly, byGatewayId };
}

export interface UsagePricingDrawerProps {
  open: boolean;
  gateways: readonly GatewayListItem[];
  onClose: () => void;
  onSaved: () => void;
}

interface DraftRule {
  localKey: string;
  id?: string;
  gatewayId: string;
  model: string;
  inputPerM: string;
  outputPerM: string;
  cacheReadPerM: string;
  cacheWritePerM: string;
  note: string;
}

function toDraft(rule: GatewayCustomPriceRule, idx: number): DraftRule {
  return {
    localKey: rule.id || `rule-${idx}`,
    id: rule.id,
    gatewayId: rule.gatewayId ?? "",
    model: rule.model ?? "",
    inputPerM: String(rule.inputPerM),
    outputPerM: String(rule.outputPerM),
    cacheReadPerM: String(rule.cacheReadPerM),
    cacheWritePerM: String(rule.cacheWritePerM),
    note: rule.note ?? "",
  };
}

function parseUnitPriceField(raw: string, label: string): { ok: true; value: number } | { ok: false; message: string } {
  const parsed = parseBoundedUnitPrice(raw);
  if (parsed.ok) return parsed;
  if (parsed.reason === "exceeds_max") {
    return { ok: false, message: gt("gate.pricing.errMax", { label, max: MAX_MODEL_UNIT_PRICE.toLocaleString("en-US") }) };
  }
  return { ok: false, message: gt("gate.pricing.errNonNeg", { label }) };
}

export function UsagePricingDrawer({
  open,
  gateways,
  onClose,
  onSaved,
}: UsagePricingDrawerProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const idPrefix = useId();
  const [defaults, setDefaults] = useState<GatewayDefaultPricePreset[]>([]);
  const [rules, setRules] = useState<DraftRule[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const seqRef = useRef(0);
  const initRulesSigRef = useRef("[]");
  const pendingFocusKeyRef = useRef<string | null>(null);
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  useEffect(() => {
    if (!open || !bridge) return;
    let cancelled = false;
    setLoaded(false);
    setLoading(true);
    setFormError(null);
    void bridge
      .invoke<GatewayPricingResponse>("gateway.pricing.get")
      .then((res) => {
        if (cancelled) return;
        const nextRules = (res.rules ?? []).map(toDraft);
        initRulesSigRef.current = JSON.stringify(nextRules);
        setDefaults(res.defaults ?? []);
        setRules(nextRules);
        setLoaded(true);
      })
      .catch((err) => {
        if (!cancelled) {
          setLoaded(false);
          toast.push({ tone: "error", text: errorText(err) });
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [bridge, open, toast]);

  useEffect(() => {
    const key = pendingFocusKeyRef.current;
    if (!key) return;
    const card = cardRefs.current.get(key);
    if (!card) return;
    pendingFocusKeyRef.current = null;
    card.scrollIntoView({ block: "nearest" });
    card.querySelector<HTMLInputElement>("input")?.focus();
  }, [rules]);

  const providerOptions = useMemo<SelectOptionItem[]>(() => {
    const providers = gateways.filter((g) => g.entryKind !== "group" && g.authMode !== "subscription");
    const subById = new Map(
      gateways.filter((g) => g.entryKind !== "group" && g.authMode === "subscription").map((g) => [g.id, g]),
    );
    const known = new Set(providers.map((p) => p.id));
    const missing = [...new Set(rules.map((r) => r.gatewayId.trim()).filter((id) => id && !known.has(id)))].sort();
    return [
      { value: "", label: gt("gate.pricing.allApiProviders") },
      ...providers.map((p) => ({
        value: p.id,
        // Readable name only; duplicate names get a short ID suffix, no unconditional "(id)".
        label: gatewayNameIsDuplicate(providers, p)
          ? formatOptionLabel(p.name, gatewayDisplayName(p), shortGatewayId(p.id))
          : gatewayDisplayName(p),
      })),
      ...missing.map((id) => {
        const sub = subById.get(id);
        return {
          value: id,
          label: sub
            ? gt("gate.pricing.subExcluded", { name: sub.name })
            : gt("gate.pricing.deletedProvider", { id }),
        };
      }),
    ];
  }, [gateways, locale, rules]);

  const modelSuggestionsIndex = useMemo(
    () => buildPricingModelSuggestionsIndex(gateways, defaults),
    [defaults, gateways],
  );

  const appendRule = useCallback((preset?: Partial<DraftRule>, fromPresetLabel?: string) => {
    const nextSeq = ++seqRef.current;
    const localKey = `new-${nextSeq}`;
    pendingFocusKeyRef.current = localKey;
    setRules((prev) => [
      ...prev,
      {
        localKey,
        gatewayId: preset?.gatewayId ?? "",
        model: preset?.model ?? "",
        inputPerM: preset?.inputPerM ?? "0",
        outputPerM: preset?.outputPerM ?? "0",
        cacheReadPerM: preset?.cacheReadPerM ?? "0",
        cacheWritePerM: preset?.cacheWritePerM ?? "0",
        note: preset?.note ?? "",
      },
    ]);
    if (fromPresetLabel) {
      toast.push({ tone: "ok", text: gt("gate.pricing.copiedPreset", { label: fromPresetLabel }) });
    }
  }, [toast]);

  const updateRule = (localKey: string, patch: Partial<DraftRule>) => {
    setFormError(null);
    setRules((prev) => prev.map((r) => (r.localKey === localKey ? { ...r, ...patch } : r)));
  };

  const removeRule = (localKey: string) => {
    setFormError(null);
    setRules((prev) => prev.filter((r) => r.localKey !== localKey));
  };

  const handleSave = async () => {
    if (!bridge || saving || !loaded) return;
    setFormError(null);
    const seenScopes = new Set<string>();
    const payloadRules: Array<{
      id?: string;
      gatewayId?: string;
      model?: string;
      inputPerM: number;
      outputPerM: number;
      cacheReadPerM: number;
      cacheWritePerM: number;
      note?: string;
    }> = [];
    for (let idx = 0; idx < rules.length; idx += 1) {
      const r = rules[idx];
      const gatewayId = r.gatewayId.trim() || undefined;
      const model = r.model.trim() || undefined;
      if (!gatewayId && !model) {
        const msg = gt("gate.pricing.errNeedScope", { n: idx + 1 });
        setFormError(msg);
        toast.push({ tone: "error", text: msg });
        return;
      }
      const scope = `${gatewayId ?? ""}\0${(model ?? "").toLowerCase()}`;
      if (seenScopes.has(scope)) {
        const msg = gt("gate.pricing.errDupScope", {
          n: idx + 1,
          gw: gatewayId ?? gt("gate.pricing.scopeAll"),
          model: model ?? gt("gate.pricing.scopeAllModels"),
        });
        setFormError(msg);
        toast.push({ tone: "error", text: msg });
        return;
      }
      seenScopes.add(scope);
      const inRes = parseUnitPriceField(r.inputPerM, gt("gate.pricing.rateIn", { n: idx + 1 }));
      if (!inRes.ok) { setFormError(inRes.message); toast.push({ tone: "error", text: inRes.message }); return; }
      const outRes = parseUnitPriceField(r.outputPerM, gt("gate.pricing.rateOut", { n: idx + 1 }));
      if (!outRes.ok) { setFormError(outRes.message); toast.push({ tone: "error", text: outRes.message }); return; }
      const crRes = parseUnitPriceField(r.cacheReadPerM, gt("gate.pricing.rateCr", { n: idx + 1 }));
      if (!crRes.ok) { setFormError(crRes.message); toast.push({ tone: "error", text: crRes.message }); return; }
      const cwRes = parseUnitPriceField(r.cacheWritePerM, gt("gate.pricing.rateCw", { n: idx + 1 }));
      if (!cwRes.ok) { setFormError(cwRes.message); toast.push({ tone: "error", text: cwRes.message }); return; }
      const note = r.note.trim() || undefined;
      payloadRules.push({
        ...(r.id ? { id: r.id } : {}),
        ...(gatewayId ? { gatewayId } : {}),
        ...(model ? { model } : {}),
        inputPerM: inRes.value,
        outputPerM: outRes.value,
        cacheReadPerM: crRes.value,
        cacheWritePerM: cwRes.value,
        ...(note ? { note } : {}),
      });
    }
    setSaving(true);
    try {
      await bridge.invoke("gateway.pricing.save", { rules: payloadRules });
      onSaved();
      onClose();
    } catch (err) {
      const msg = errorText(err);
      setFormError(msg);
      toast.push({ tone: "error", text: msg });
    } finally {
      setSaving(false);
    }
  };

  const defaultColumns: readonly DataTableColumn<GatewayDefaultPricePreset>[] = useMemo(
    () => [
      { key: "model", header: gt("gate.pricing.colFamily"), cellClassName: "mono", render: (p) => p.label },
      { key: "in", header: gt("gate.pricing.colIn"), cellClassName: "mono", render: (p) => fmtRate(p.inputPerM) },
      { key: "out", header: gt("gate.pricing.colOut"), cellClassName: "mono", render: (p) => fmtRate(p.outputPerM) },
      {
        key: "cache",
        header: gt("gate.pricing.colCache"),
        cellClassName: "mono",
        render: (p) => `${fmtRate(p.cacheReadPerM)} / ${fmtRate(p.cacheWritePerM)}`,
      },
      {
        key: "act",
        header: "",
        render: (p) => (
          <Button
            size="small"
            variant="quiet"
            disabled={!loaded}
            onClick={() =>
              appendRule(
                {
                  model: p.pattern,
                  inputPerM: String(p.inputPerM),
                  outputPerM: String(p.outputPerM),
                  cacheReadPerM: String(p.cacheReadPerM),
                  cacheWritePerM: String(p.cacheWritePerM),
                },
                p.label,
              )
            }
          >
            {gt("gate.pricing.copyRate")}
          </Button>
        ),
      },
    ],
    [appendRule, loaded, locale],
  );

  const formId = `${idPrefix}-pricing-form`;
  const hasDraft = loaded && JSON.stringify(rules) !== initRulesSigRef.current;

  return (
    <LightDialog
      open={open}
      onClose={onClose}
      closeOnBackdrop={!hasDraft}
      size="md"
      busy={saving}
      eyebrow={gt("gate.pricing.eyebrow")}
      title={gt("gate.pricing.title")}
      footer={
        <>
          <Button size="small" disabled={saving} onClick={onClose}>
            {gt("gate.common.cancel")}
          </Button>
          <Button
            size="small"
            variant="primary"
            type="submit"
            form={formId}
            data-action="save-pricing"
            busy={saving}
            disabled={loading || !loaded}
          >
            {gt("gate.pricing.saveBtn")}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="sp-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void handleSave();
        }}
      >
        <Notice tone="info" text={gt("gate.pricing.info")} />
        {formError && <Notice tone="error" text={formError} />}

        <div className="gate-pricing-head">
          <span className="sp-field-label">{gt("gate.pricing.rulesHead", { count: rules.length })}</span>
          <Button size="small" data-action="add-price-rule" disabled={loading || saving || !loaded} onClick={() => appendRule()}>
            <svg className="icon" aria-hidden="true"><use href="#i-plus" /></svg>
            <span>{gt("gate.pricing.addRule")}</span>
          </Button>
        </div>

        {loading ? (
          <p className="sp-field-hint">{gt("gate.pricing.loading")}</p>
        ) : !loaded ? (
          <Notice tone="warn" text={gt("gate.pricing.loadFailed")} />
        ) : rules.length === 0 ? (
          <EmptyState inline text={gt("gate.pricing.empty")} />
        ) : (
          <div className="gate-pricing-list">
            {rules.map((rule, idx) => (
              <div
                className="gate-pricing-card"
                key={rule.localKey}
                ref={(el) => {
                  if (el) cardRefs.current.set(rule.localKey, el);
                  else cardRefs.current.delete(rule.localKey);
                }}
              >
                <div className="gate-pricing-scope-row">
                  <Field label={gt("gate.pricing.fieldProvider")} htmlFor={`${idPrefix}-gw-${idx}`}>
                    <Select
                      id={`${idPrefix}-gw-${idx}`}
                      ariaLabel={gt("gate.pricing.ariaProvider", { n: idx + 1 })}
                      value={rule.gatewayId}
                      options={providerOptions}
                      onChange={(gatewayId) => updateRule(rule.localKey, { gatewayId })}
                    />
                  </Field>
                  <Field
                    label={gt("gate.pricing.fieldModel")}
                    hint={gt("gate.pricing.fieldModelHint")}
                    htmlFor={`${idPrefix}-model-${idx}`}
                  >
                    <CascadingModelSelect
                      id={`${idPrefix}-model-${idx}`}
                      ariaLabel={gt("gate.pricing.ariaModel", { n: idx + 1 })}
                      value={rule.model}
                      options={
                        rule.gatewayId.trim()
                          ? (modelSuggestionsIndex.byGatewayId.get(rule.gatewayId.trim()) ??
                            modelSuggestionsIndex.defaultsOnly)
                          : modelSuggestionsIndex.all
                      }
                      grouping={rule.gatewayId.trim() ? "none" : "provider"}
                      mono
                      clearable
                      placeholder={gt("gate.pricing.modelPh")}
                      onChange={(model) => updateRule(rule.localKey, { model })}
                    />
                  </Field>
                </div>

                <div className="gate-pricing-rates-row">
                  <Field label={gt("gate.pricing.inPerM")} htmlFor={`${idPrefix}-in-${idx}`}>
                    <input
                      id={`${idPrefix}-in-${idx}`}
                      className="sp-input sp-input--mono"
                      type="number"
                      min={0}
                      max={MAX_MODEL_UNIT_PRICE}
                      step="any"
                      value={rule.inputPerM}
                      onChange={(e) => updateRule(rule.localKey, { inputPerM: e.target.value })}
                    />
                  </Field>
                  <Field label={gt("gate.pricing.outPerM")} htmlFor={`${idPrefix}-out-${idx}`}>
                    <input
                      id={`${idPrefix}-out-${idx}`}
                      className="sp-input sp-input--mono"
                      type="number"
                      min={0}
                      max={MAX_MODEL_UNIT_PRICE}
                      step="any"
                      value={rule.outputPerM}
                      onChange={(e) => updateRule(rule.localKey, { outputPerM: e.target.value })}
                    />
                  </Field>
                  <Field label={gt("gate.pricing.crPerM")} htmlFor={`${idPrefix}-cr-${idx}`}>
                    <input
                      id={`${idPrefix}-cr-${idx}`}
                      className="sp-input sp-input--mono"
                      type="number"
                      min={0}
                      max={MAX_MODEL_UNIT_PRICE}
                      step="any"
                      value={rule.cacheReadPerM}
                      onChange={(e) => updateRule(rule.localKey, { cacheReadPerM: e.target.value })}
                    />
                  </Field>
                  <Field label={gt("gate.pricing.cwPerM")} htmlFor={`${idPrefix}-cw-${idx}`}>
                    <input
                      id={`${idPrefix}-cw-${idx}`}
                      className="sp-input sp-input--mono"
                      type="number"
                      min={0}
                      max={MAX_MODEL_UNIT_PRICE}
                      step="any"
                      value={rule.cacheWritePerM}
                      onChange={(e) => updateRule(rule.localKey, { cacheWritePerM: e.target.value })}
                    />
                  </Field>
                </div>

                <div className="gate-pricing-card-foot">
                  <input
                    className="sp-input"
                    aria-label={gt("gate.pricing.noteAria", { n: idx + 1 })}
                    value={rule.note}
                    maxLength={120}
                    placeholder={gt("gate.pricing.notePh")}
                    onChange={(e) => updateRule(rule.localKey, { note: e.target.value })}
                  />
                  <Button
                    size="small"
                    variant="quiet"
                    onClick={() =>
                      updateRule(rule.localKey, {
                        inputPerM: "0",
                        outputPerM: "0",
                        cacheReadPerM: "0",
                        cacheWritePerM: "0",
                      })
                    }
                  >
                    {gt("gate.pricing.setZero")}
                  </Button>
                  <Button
                    size="small"
                    variant="quiet"
                    aria-label={gt("gate.pricing.deleteRule")}
                    title={gt("gate.pricing.deleteRule")}
                    onClick={() => removeRule(rule.localKey)}
                  >
                    <svg className="icon" aria-hidden="true"><use href="#i-trash" /></svg>
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}

        <details className="sp-tech gate-pricing-defaults">
          <summary>{gt("gate.pricing.defaultsSummary", { count: defaults.length })}</summary>
          <DataTable
            columns={defaultColumns}
            rows={defaults}
            rowKey={(p) => p.pattern}
          />
        </details>
      </form>
    </LightDialog>
  );
}
