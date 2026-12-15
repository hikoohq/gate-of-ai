import { useEffect, useId, useState } from "react";
import { Button, LightDialog, Notice, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import type { GatewayListItem } from "../gateway-draft.js";
import { gt } from "../i18n.js";

export interface DeleteGatewayDrawerProps {
  target: GatewayListItem | null;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: () => void;
}

export function DeleteGatewayDrawer({
  target,
  busy,
  error,
  onClose,
  onConfirm,
}: DeleteGatewayDrawerProps) {
  useUiLocale();
  const formId = useId();
  const [cached, setCached] = useState<GatewayListItem | null>(target);
  useEffect(() => {
    if (target) setCached(target);
  }, [target]);
  const shown = target ?? cached;
  const isGroup = shown?.entryKind === "group";
  const kind = isGroup ? gt("gate.common.group") : gt("gate.common.providerGateway");

  return (
    <LightDialog
      open={Boolean(target)}
      onClose={onClose}
      onExited={() => {
        if (!target) setCached(null);
      }}
      size="sm"
      busy={busy}
      eyebrow={isGroup ? gt("gate.delete.eyebrowGroup") : gt("gate.delete.eyebrowProvider")}
      title={shown ? gt("gate.delete.title", { name: shown.name }) : undefined}
      footer={
        shown ? (
          <>
            <Button size="small" disabled={busy} data-drawer-autofocus="" onClick={onClose}>
              {gt("gate.common.cancel")}
            </Button>
            <Button size="small" variant="danger" type="submit" form={formId} busy={busy}>
              {isGroup ? gt("gate.delete.confirmGroup") : gt("gate.delete.confirmProvider")}
            </Button>
          </>
        ) : undefined
      }
    >
      {shown && (
        <form
          id={formId}
          className="sp-form"
          onSubmit={(event) => {
            event.preventDefault();
            onConfirm();
          }}
        >
          <Notice
            tone="warn"
            title={gt("gate.delete.confirmTitle", { kind, name: shown.name })}
            text={isGroup ? gt("gate.delete.textGroup") : gt("gate.delete.textProvider")}
          />
          {error && <Notice tone="error" text={error} />}
        </form>
      )}
    </LightDialog>
  );
}
