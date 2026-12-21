import type { ReactNode } from "react";
import { AdvancedSection, Field, HelpTip, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { findDisallowedRetryCodes, type GatewayDraft, type GroupRouteValidationError } from "../gateway-draft.js";
import { gt } from "../i18n.js";
import type { DraftUpdater } from "./GatewayConnectionAuthForm.js";
import { buildModelGroupAdvancedSummary } from "./model-group-routes-model.js";

export interface ModelGroupAdvancedPolicySectionProps {
  idPrefix: string;
  draft: GatewayDraft;
  dirty?: boolean;
  routeErrors?: readonly GroupRouteValidationError[];
  tagsSlot?: ReactNode;
  onDraftChange: DraftUpdater;
}

export function ModelGroupAdvancedPolicySection({
  idPrefix,
  draft,
  dirty = false,
  routeErrors = [],
  tagsSlot,
  onDraftChange,
}: ModelGroupAdvancedPolicySectionProps) {
  useUiLocale();

  const disallowedCodes = findDisallowedRetryCodes(draft.failoverRetryableStatuses);
  const backendErrorFor = (fieldId: string) => routeErrors.find((item) => item.fieldId === fieldId)?.message;
  const timeoutError = backendErrorFor("gate-group-timeout");
  const cooldownError = backendErrorFor("gate-group-cooldown");
  const maxAttemptsError = backendErrorFor("gate-group-maxattempts");
  const retryError =
    disallowedCodes.length > 0
      ? gt("gate.group.disallowedWarn", { codes: Array.from(new Set(disallowedCodes)).join(", ") })
      : backendErrorFor("gate-group-retrycodes");

  const summaryItems = buildModelGroupAdvancedSummary(draft);
  const hasAnyError = Boolean(timeoutError || cooldownError || maxAttemptsError || retryError);

  return (
    <AdvancedSection
      id="gate-group-advanced"
      title={gt("gate.adv.groupPolicy")}
      summaryItems={summaryItems}
      dirty={dirty}
      hasError={hasAnyError}
    >
      <div className="sp-form">
        <div className="sp-form-row">
          <Field
            label={gt("gate.group.timeout.labelShort")}
            helpTip={<HelpTip fieldLabel={gt("gate.group.timeout.labelShort")} content={gt("gate.tip.group.timeout")} />}
            htmlFor="gate-group-timeout"
            fieldId="gate-group-timeout"
            error={timeoutError}
            reserveMessageSlot
          >
            <input
              id="gate-group-timeout"
              className="sp-input sp-input--mono"
              type="number"
              min={5000}
              max={600000}
              step={1000}
              name="timeoutMs"
              value={draft.timeoutMs}
              aria-invalid={timeoutError ? "true" : undefined}
              placeholder={gt("gate.group.timeout.ph")}
              onChange={(event) => onDraftChange((prev) => ({ ...prev, timeoutMs: event.target.value }))}
            />
          </Field>

          <Field label={gt("gate.conn.desc.labelShort")} htmlFor={`${idPrefix}-desc`}>
            <input
              id={`${idPrefix}-desc`}
              className="sp-input"
              name="description"
              value={draft.description}
              placeholder={gt("gate.group.desc.ph")}
              onChange={(event) => onDraftChange((prev) => ({ ...prev, description: event.target.value }))}
            />
          </Field>
        </div>

        <div className="sp-form-row">
          <Field
            label={gt("gate.group.cooldownLabelShort")}
            helpTip={<HelpTip fieldLabel={gt("gate.group.cooldownLabelShort")} content={gt("gate.tip.group.cooldown")} />}
            htmlFor="gate-group-cooldown"
            fieldId="gate-group-cooldown"
            error={cooldownError}
            reserveMessageSlot
          >
            <input
              id="gate-group-cooldown"
              className="sp-input sp-input--mono"
              type="number"
              min={5000}
              max={600000}
              step={1000}
              value={draft.failoverCooldownMs}
              aria-invalid={cooldownError ? "true" : undefined}
              placeholder={gt("gate.group.cooldownPh")}
              onChange={(event) => onDraftChange((prev) => ({ ...prev, failoverCooldownMs: event.target.value }))}
            />
          </Field>

          <Field
            label={gt("gate.group.maxAttLabelShort")}
            helpTip={<HelpTip fieldLabel={gt("gate.group.maxAttLabelShort")} content={gt("gate.tip.group.maxAttemptsV2")} />}
            htmlFor="gate-group-maxattempts"
            fieldId="gate-group-maxattempts"
            error={maxAttemptsError}
            reserveMessageSlot
          >
            <input
              id="gate-group-maxattempts"
              className="sp-input sp-input--mono"
              type="number"
              min={1}
              max={10}
              step={1}
              value={draft.failoverMaxAttempts}
              aria-invalid={maxAttemptsError ? "true" : undefined}
              placeholder={gt("gate.group.maxAttPhAccurate")}
              onChange={(event) => onDraftChange((prev) => ({ ...prev, failoverMaxAttempts: event.target.value }))}
            />
          </Field>
        </div>

        <Field
          label={gt("gate.group.retryLabelShort")}
          helpTip={<HelpTip fieldLabel={gt("gate.group.retryLabelShort")} content={gt("gate.tip.group.retryStatusesV2")} />}
          htmlFor="gate-group-retrycodes"
          error={retryError}
          messageId="gate-group-retrycodes-msg"
          reserveMessageSlot
        >
          <input
            id="gate-group-retrycodes"
            className="sp-input sp-input--mono"
            value={draft.failoverRetryableStatuses}
            aria-invalid={retryError ? "true" : undefined}
            aria-describedby="gate-group-retrycodes-msg"
            placeholder="402, 408, 429, 500, 502, 503, 504, 529"
            onChange={(event) => onDraftChange((prev) => ({ ...prev, failoverRetryableStatuses: event.target.value }))}
          />
        </Field>

        {tagsSlot && (
          <div className="gate-adv-tags-block">
            <span className="gate-adv-tags-label">{gt("gate.detail.tags.title")}</span>
            {tagsSlot}
          </div>
        )}
      </div>
    </AdvancedSection>
  );
}
