import type { ReactNode } from "react";
import { AdvancedSection, Field, HelpTip, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { findDisallowedRetryCodes, type GatewayDraft } from "../gateway-draft.js";
import { gt } from "../i18n.js";
import type { DraftUpdater } from "./GatewayConnectionAuthForm.js";
import { buildModelGroupAdvancedSummary } from "./model-group-routes-model.js";

export interface ModelGroupAdvancedPolicySectionProps {
  idPrefix: string;
  draft: GatewayDraft;
  dirty?: boolean;
  tagsSlot?: ReactNode;
  onDraftChange: DraftUpdater;
}

export function ModelGroupAdvancedPolicySection({
  idPrefix,
  draft,
  dirty = false,
  tagsSlot,
  onDraftChange,
}: ModelGroupAdvancedPolicySectionProps) {
  useUiLocale();

  const disallowedCodes = findDisallowedRetryCodes(draft.failoverRetryableStatuses);
  const retryError =
    disallowedCodes.length > 0
      ? gt("gate.group.disallowedWarn", { codes: Array.from(new Set(disallowedCodes)).join(", ") })
      : undefined;

  const summaryItems = buildModelGroupAdvancedSummary(draft);

  return (
    <AdvancedSection
      id="gate-group-advanced"
      title={gt("gate.adv.groupPolicy")}
      summaryItems={summaryItems}
      dirty={dirty}
      hasError={Boolean(retryError)}
    >
      <div className="sp-form">
        <div className="sp-form-row">
          <Field
            label={gt("gate.group.timeout.labelShort")}
            helpTip={<HelpTip fieldLabel={gt("gate.group.timeout.labelShort")} content={gt("gate.tip.group.timeout")} />}
            htmlFor="gate-group-timeout"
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
          >
            <input
              id="gate-group-cooldown"
              className="sp-input sp-input--mono"
              type="number"
              min={5000}
              max={600000}
              step={1000}
              value={draft.failoverCooldownMs}
              placeholder={gt("gate.group.cooldownPh")}
              onChange={(event) => onDraftChange((prev) => ({ ...prev, failoverCooldownMs: event.target.value }))}
            />
          </Field>

          <Field
            label={gt("gate.group.maxAttLabelShort")}
            helpTip={<HelpTip fieldLabel={gt("gate.group.maxAttLabelShort")} content={gt("gate.tip.group.maxAttemptsV2")} />}
            htmlFor="gate-group-maxattempts"
          >
            <input
              id="gate-group-maxattempts"
              className="sp-input sp-input--mono"
              type="number"
              min={1}
              max={10}
              step={1}
              value={draft.failoverMaxAttempts}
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
