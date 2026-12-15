import type { ReactNode } from "react";
import {
  Button,
  ConfigSectionCard,
  SaveBoundaryPill,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import type { GatewayDraft } from "../gateway-draft.js";
import { gt } from "../i18n.js";
import type { DraftUpdater } from "./GatewayConnectionAuthForm.js";

export interface GatewayHeadersModelsFormProps {
  creating: boolean;
  dirty?: boolean;
  headersDirty?: boolean;
  draft: GatewayDraft;
  footHint?: ReactNode;
  footActions?: ReactNode;
  headersFootHint?: ReactNode;
  headersFootActions?: ReactNode;
  onDraftChange: DraftUpdater;
}

export function GatewayHeadersModelsForm({
  creating,
  dirty = false,
  headersDirty,
  draft,
  footHint,
  footActions,
  headersFootHint,
  headersFootActions,
  onDraftChange,
}: GatewayHeadersModelsFormProps) {
  useUiLocale();

  const isHeadersDirty = headersDirty ?? dirty;
  const headersBadge = (
    <SaveBoundaryPill state={creating ? "pending" : isHeadersDirty ? "dirty" : "active"} />
  );

  return (
    <ConfigSectionCard
      title={gt("gate.proto.sharedHeadersTitle")}
      subtitle={gt("gate.proto.sharedHeadersSub")}
      count={draft.headers.length}
      badge={headersBadge}
      dirty={isHeadersDirty}
      footHint={headersFootHint ?? footHint}
      footActions={headersFootActions ?? footActions}
    >
      <div className="sp-form">
        <div className="gate-kv-list">
          {draft.headers.length === 0 ? (
            <p className="sp-field-hint">{gt("gate.headers.emptyHint")}</p>
          ) : (
            draft.headers.map((row, idx) => (
              <div className="gate-kv-row" key={idx}>
                <input
                  className="sp-input sp-input--mono"
                  value={row.key}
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
              </div>
            ))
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
