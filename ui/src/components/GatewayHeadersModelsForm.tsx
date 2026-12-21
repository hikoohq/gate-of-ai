import {
  Button,
  ConfigSectionCard,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import type { GatewayDraft } from "../gateway-draft.js";
import { sharedHeaderFieldId, type GatewayHeaderValidationIssue } from "../gateway-validation.js";
import { gt } from "../i18n.js";
import type { DraftUpdater } from "./GatewayConnectionAuthForm.js";

export interface GatewayHeadersModelsFormProps {
  dirty?: boolean;
  draft: GatewayDraft;
  headerErrors?: readonly GatewayHeaderValidationIssue[];
  showErrors?: boolean;
  onDraftChange: DraftUpdater;
}

export function GatewayHeadersModelsForm({
  dirty = false,
  draft,
  headerErrors = [],
  showErrors = false,
  onDraftChange,
}: GatewayHeadersModelsFormProps) {
  useUiLocale();
  const errorByRow = new Map<number, GatewayHeaderValidationIssue>();
  if (showErrors) {
    for (const issue of headerErrors) {
      if (issue.scope === "shared" && issue.rowIndex !== undefined && !errorByRow.has(issue.rowIndex)) {
        errorByRow.set(issue.rowIndex, issue);
      }
    }
  }

  return (
    <ConfigSectionCard
      title={gt("gate.proto.sharedHeadersTitle")}
      subtitle={gt("gate.proto.sharedHeadersSub")}
      count={draft.headers.length}
      dirty={dirty}
    >
      <div className="sp-form">
        <div className="gate-kv-list">
          {draft.headers.length === 0 ? (
            <p className="sp-field-hint">{gt("gate.headers.emptyHint")}</p>
          ) : (
            draft.headers.map((row, idx) => {
              const rowError = errorByRow.get(idx);
              return (
                <div className="gate-kv-row" key={idx}>
                  <input
                    id={sharedHeaderFieldId(idx)}
                    className="sp-input sp-input--mono"
                    value={row.key}
                    aria-invalid={rowError ? "true" : undefined}
                    placeholder={gt("gate.headers.keyPh")}
                    onChange={(event) => {
                      const key = event.target.value;
                      onDraftChange(
                        (prev) => ({
                          ...prev,
                          headers: prev.headers.map((r, i) => (i === idx ? { ...r, key } : r)),
                        }),
                        { invalidateTest: true },
                      );
                    }}
                  />
                  <input
                    className="sp-input sp-input--mono"
                    value={row.value}
                    placeholder={gt("gate.headers.valPh")}
                    onChange={(event) => {
                      const value = event.target.value;
                      onDraftChange(
                        (prev) => ({
                          ...prev,
                          headers: prev.headers.map((r, i) => (i === idx ? { ...r, value } : r)),
                        }),
                        { invalidateTest: true },
                      );
                    }}
                  />
                  <Button
                    size="small"
                    title={gt("gate.common.remove")}
                    aria-label={gt("gate.headers.removeAria")}
                    onClick={() =>
                      onDraftChange(
                        (prev) => ({ ...prev, headers: prev.headers.filter((_, i) => i !== idx) }),
                        { invalidateTest: true },
                      )
                    }
                  >
                    <svg className="icon" aria-hidden="true"><use href="#i-trash" /></svg>
                  </Button>
                  {rowError && (
                    <div className="gate-kv-row-error" role="alert">
                      {rowError.message}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
        <div className="gate-kv-actions">
          <Button
            size="small"
            onClick={() =>
              onDraftChange((prev) => ({ ...prev, headers: [...prev.headers, { key: "", value: "" }] }))
            }
          >
            <svg className="icon" aria-hidden="true"><use href="#i-plus" /></svg>
            <span>{gt("gate.headers.addBtn")}</span>
          </Button>
        </div>
        <span className="sp-field-hint">{gt("gate.headers.forbidHint")}</span>
      </div>
    </ConfigSectionCard>
  );
}
