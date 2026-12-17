import { useEffect, useState } from "react";
import { ConfirmDialog, Notice, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import {
  GATEWAY_PROTOCOL_ORDER,
  PROTOCOL_SHORT,
  formatOptionLabel,
  resolveReadableName,
  shortGatewayId,
  type GatewayDestinationChangedField,
  type GatewayKeyDestinationChangedDetails,
  type ProviderAdapterInfo,
} from "../gateway-draft.js";
import { gt } from "../i18n.js";

export interface KeyReuseConfirmDialogProps {
  open: boolean;
  details: GatewayKeyDestinationChangedDetails | null;
  adapters: readonly ProviderAdapterInfo[];
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

interface DiffRow {
  key: string;
  label: string;
  before: string;
  after: string;
  mono?: boolean;
}

function formatAdapterDisplay(
  adapterId: string | undefined,
  adapters: readonly ProviderAdapterInfo[],
): string {
  const id = adapterId?.trim();
  if (!id) return gt("gate.adapter.autoLabel");
  const found = adapters.find((a) => a.id === id);
  if (!found) return id;
  // Keep the readable adapter name; only append the ID when two adapters share the same name.
  const duplicate = adapters.some((a) => a.id !== found.id && resolveReadableName(a.name, a.id) === resolveReadableName(found.name, ""));
  return duplicate
    ? formatOptionLabel(found.name, found.id, shortGatewayId(found.id))
    : resolveReadableName(found.name, found.id);
}

export function KeyReuseConfirmDialog({
  open,
  details,
  adapters,
  busy,
  onConfirm,
  onCancel,
}: KeyReuseConfirmDialogProps) {
  useUiLocale();
  const [cached, setCached] = useState<GatewayKeyDestinationChangedDetails | null>(details);

  useEffect(() => {
    if (details) setCached(details);
  }, [details]);

  const shown = details ?? cached;
  const changed = new Set<GatewayDestinationChangedField>(shown?.changedFields ?? []);
  const prev = shown?.previous ?? null;
  const next = shown?.next;

  const rows: DiffRow[] = [];
  if (shown && next) {
    if (changed.has("adapter") || (prev && prev.adapter !== next.adapter)) {
      rows.push({
        key: "adapter",
        label: gt("gate.keyReuse.field.adapter"),
        before: prev ? formatAdapterDisplay(prev.adapter, adapters) : gt("gate.keyReuse.unset"),
        after: formatAdapterDisplay(next.adapter, adapters),
      });
    }
    if (changed.has("protocol") || (prev && prev.protocol !== next.protocol)) {
      rows.push({
        key: "protocol",
        label: gt("gate.keyReuse.field.protocol"),
        before: prev?.protocol ? (PROTOCOL_SHORT[prev.protocol] ?? prev.protocol) : gt("gate.keyReuse.unset"),
        after: next.protocol ? (PROTOCOL_SHORT[next.protocol] ?? next.protocol) : gt("gate.keyReuse.unset"),
        mono: true,
      });
    }
    if (changed.has("upstreamUrl") || (prev && prev.upstreamUrl !== next.upstreamUrl)) {
      rows.push({
        key: "upstreamUrl",
        label: gt("gate.keyReuse.field.upstreamUrl"),
        before: prev?.upstreamUrl || gt("gate.keyReuse.unset"),
        after: next.upstreamUrl || gt("gate.keyReuse.unset"),
        mono: true,
      });
    }
    if (changed.has("endpoints")) {
      const shownPrimaryUrl = changed.has("upstreamUrl") || (prev && prev.upstreamUrl !== next.upstreamUrl);
      for (const proto of GATEWAY_PROTOCOL_ORDER) {
        const beforeUrl = prev?.endpoints?.[proto];
        const afterUrl = next.endpoints?.[proto];
        if (beforeUrl === afterUrl) continue;
        if (
          shownPrimaryUrl &&
          proto === next.protocol &&
          beforeUrl === prev?.upstreamUrl &&
          afterUrl === next.upstreamUrl
        ) {
          continue;
        }
        rows.push({
          key: `endpoint-${proto}`,
          label: `${gt("gate.keyReuse.field.endpoints")} · ${PROTOCOL_SHORT[proto] ?? proto}`,
          before: beforeUrl || gt("gate.keyReuse.unset"),
          after: afterUrl || gt("gate.keyReuse.endpointRemoved"),
          mono: true,
        });
      }
    }
    if (changed.has("authHeader") || (prev && prev.authHeader !== next.authHeader)) {
      rows.push({
        key: "authHeader",
        label: gt("gate.keyReuse.field.authHeader"),
        before: prev?.authHeader || gt("gate.keyReuse.unset"),
        after: next.authHeader || gt("gate.keyReuse.unset"),
        mono: true,
      });
    }
  }

  const extraTags: string[] = [];
  if (changed.has("authPrefix")) extraTags.push(gt("gate.keyReuse.field.authPrefix"));
  if (changed.has("headers")) extraTags.push(gt("gate.keyReuse.field.headers"));
  if (changed.has("proxy")) extraTags.push(gt("gate.keyReuse.field.proxy"));

  return (
    <ConfirmDialog
      open={open && Boolean(shown)}
      title={gt("gate.keyReuse.title")}
      confirmLabel={gt("gate.keyReuse.confirmBtn")}
      cancelLabel={gt("gate.keyReuse.cancelBtn")}
      busy={busy}
      danger={false}
      onConfirm={onConfirm}
      onCancel={onCancel}
      onExited={() => {
        if (!open) setCached(null);
      }}
      text={
        shown ? (
          <div className="gate-key-reuse-body" data-key-reuse-dialog="true">
            <p className="gate-key-reuse-lead">{gt("gate.keyReuse.lead")}</p>

            {rows.length > 0 && (
              <div className="gate-key-reuse-diff">
                {rows.map((row) => (
                  <div key={row.key} className="gate-key-reuse-row">
                    <span className="gate-key-reuse-label">{row.label}</span>
                    <div className={`gate-key-reuse-values${row.mono ? " sp-mono" : ""}`}>
                      <span className="gate-key-reuse-from" title={row.before}>
                        <span className="gate-key-reuse-side-tag">{gt("gate.keyReuse.before")}</span>
                        <span className="gate-key-reuse-val-text">{row.before}</span>
                      </span>
                      <span className="gate-key-reuse-arrow" aria-hidden="true">→</span>
                      <span className="gate-key-reuse-to" title={row.after}>
                        <span className="gate-key-reuse-side-tag">{gt("gate.keyReuse.after")}</span>
                        <span className="gate-key-reuse-val-text">{row.after}</span>
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {extraTags.length > 0 && (
              <div className="gate-key-reuse-tags">
                {extraTags.map((tag) => (
                  <span key={tag} className="gate-key-reuse-tag">{tag}</span>
                ))}
              </div>
            )}

            {shown.willClearManagementKey && (
              <Notice tone="warn" text={gt("gate.keyReuse.willClearMgmt")} />
            )}
          </div>
        ) : null
      }
    />
  );
}
