import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActionableErrorNotice,
  Button,
  Field,
  LightDialog,
  Notice,
  PaperSegmented,
  Select,
  StatusBadge,
  usePaperToast,
  useUiBridge,
  useUiLocale,
  type PaperSegmentedOption,
  type SelectOptionItem,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  PROTOCOL_SHORT,
  errorText,
  gateErrorOverrides,
  formatGatewayOptionLabel,
  gatewayNameIsDuplicate,
  shortGatewayId,
  type GatewayListItem,
  type GatewayMergeCandidateGroup,
  type GatewayMergeCommitResult,
  type GatewayMergePlan,
  type GatewayMergePreviewResponse,
} from "../gateway-draft.js";
import { gt } from "../i18n.js";

export interface ProviderMergeDialogProps {
  open: boolean;
  candidates: readonly GatewayMergeCandidateGroup[];
  allGateways: readonly GatewayListItem[];
  onClose: () => void;
  onMerged: (result: GatewayMergeCommitResult) => void;
}

export function ProviderMergeDialog({
  open,
  candidates,
  allGateways,
  onClose,
  onMerged,
}: ProviderMergeDialogProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const [groupIndex, setGroupIndex] = useState(0);
  const [targetId, setTargetId] = useState("");
  const [loading, setLoading] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [plan, setPlan] = useState<GatewayMergePlan | null>(null);
  const seqRef = useRef(0);

  const safeIndex = groupIndex < candidates.length ? groupIndex : 0;
  const activeGroup = candidates[safeIndex];
  const memberIds = useMemo(
    () => (activeGroup ? [activeGroup.targetId, ...activeGroup.sourceIds] : []),
    [activeGroup],
  );
  const effectiveTargetId = memberIds.includes(targetId) ? targetId : (activeGroup?.targetId ?? "");
  const effectiveSourceIds = useMemo(
    () => memberIds.filter((id) => id !== effectiveTargetId),
    [effectiveTargetId, memberIds],
  );

  useEffect(() => {
    if (!open) {
      seqRef.current += 1;
      setPlan(null);
      setLoadError(null);
      setLoading(false);
      setCommitting(false);
      return;
    }
    if (activeGroup && !memberIds.includes(targetId)) {
      setTargetId(activeGroup.targetId);
    }
  }, [activeGroup, memberIds, open, targetId]);

  useEffect(() => {
    if (!open || !bridge || !effectiveTargetId || effectiveSourceIds.length === 0) return;
    const seq = ++seqRef.current;
    setLoading(true);
    setLoadError(null);
    setPlan(null);
    void bridge
      .invoke<GatewayMergePreviewResponse>("gateways.merge.preview", {
        targetId: effectiveTargetId,
        sourceIds: effectiveSourceIds,
      })
      .then((res) => {
        if (seq !== seqRef.current) return;
        setPlan(res?.plan ?? null);
      })
      .catch((err) => {
        if (seq !== seqRef.current) return;
        setLoadError(err);
      })
      .finally(() => {
        if (seq === seqRef.current) setLoading(false);
      });
  }, [bridge, effectiveSourceIds, effectiveTargetId, open]);

  const byId = useMemo(() => new Map(allGateways.map((g) => [g.id, g])), [allGateways]);

  const groupTabs = useMemo<readonly PaperSegmentedOption<string>[]>(
    () =>
      candidates.map((c, idx) => ({
        value: String(idx),
        label: gt("gate.dupMerge.groupItemCount", { name: c.name, count: c.sourceIds.length + 1 }),
      })),
    [candidates],
  );

  const targetOptions = useMemo<SelectOptionItem[]>(
    () =>
      memberIds.map((id) => {
        const gw = byId.get(id);
        const proto = gw?.protocol ? (PROTOCOL_SHORT[gw.protocol] ?? gw.protocol) : "";
        return {
          value: id,
          // Never show "name (raw id)": duplicate names disambiguate with a short ID suffix; unknown falls back to the short ID.
          label: gw
            ? gatewayNameIsDuplicate(
                memberIds.map((mid) => byId.get(mid)).filter((g): g is GatewayListItem => Boolean(g)),
                gw,
              )
              ? formatGatewayOptionLabel(gw, true)
              : formatGatewayOptionLabel(gw)
            : shortGatewayId(id) || id,
          ...(proto ? { description: proto } : {}),
        };
      }),
    [byId, memberIds],
  );

  const handleConfirm = async () => {
    if (!bridge || !plan || !plan.canMerge || committing) return;
    setCommitting(true);
    try {
      const res = await bridge.invoke<GatewayMergeCommitResult>("gateways.merge", {
        targetId: effectiveTargetId,
        sourceIds: effectiveSourceIds,
        expectedFingerprint: plan.expectedFingerprint,
      });
      onMerged(res);
    } catch (err) {
      toast.push({ tone: "error", text: errorText(err) });
    } finally {
      setCommitting(false);
    }
  };

  const canSubmit = Boolean(plan?.canMerge && !loading && !committing);

  return (
    <LightDialog
      open={open}
      onClose={onClose}
      size="lg"
      busy={committing}
      title={gt("gate.dupMerge.dialogTitle")}
      footer={
        <div className="gate-dupmerge-actions">
          <Button size="small" disabled={committing} onClick={onClose}>
            {gt("gate.common.cancel")}
          </Button>
          <Button
            size="small"
            variant="primary"
            busy={committing}
            disabled={!canSubmit}
            data-action="confirm-provider-merge"
            onClick={() => void handleConfirm()}
          >
            {gt("gate.dupMerge.confirmBtn")}
          </Button>
        </div>
      }
    >
      <div className="gate-dupmerge-body">
        <p className="sp-field-hint" style={{ margin: 0 }}>{gt("gate.dupMerge.dialogSub")}</p>
        {candidates.length > 1 && (
          <PaperSegmented
            size="small"
            overflow="wrap"
            ariaLabel={gt("gate.dupMerge.groupAria")}
            options={groupTabs}
            value={String(safeIndex)}
            onChange={(val) => {
              const nextIdx = Number(val);
              setGroupIndex(nextIdx);
              setTargetId(candidates[nextIdx]?.targetId ?? "");
            }}
          />
        )}

        {targetOptions.length > 1 && (
          <Field label={gt("gate.dupMerge.targetLabel")} hint={gt("gate.dupMerge.targetHint")}>
            <Select
              ariaLabel={gt("gate.dupMerge.targetLabel")}
              options={targetOptions}
              value={effectiveTargetId}
              disabled={committing}
              onChange={setTargetId}
            />
          </Field>
        )}

        {loading && <Notice tone="info" text={gt("gate.dupMerge.loading")} />}
        {!plan && loadError != null && (
          <ActionableErrorNotice error={loadError} overrides={gateErrorOverrides()} />
        )}

        {plan && (
          <>
            <div className="gate-dupmerge-card">
              <div className="gate-dupmerge-card-head">
                <strong>
                  {gt("gate.dupMerge.previewTitle")}：{plan.target.name} (
                  <span className="sp-mono">{plan.target.id}</span>)
                </strong>
                <span className="gate-proto-badges-row">
                  {plan.target.protocols.map((proto, idx) => (
                    <StatusBadge key={proto} tone="ok">
                      {PROTOCOL_SHORT[proto] ?? proto}
                      {idx === 0 ? ` · ${gt("gate.proto.primaryTag")}` : ""}
                    </StatusBadge>
                  ))}
                </span>
              </div>
              <div className="sp-field-hint">
                {gt("gate.dupMerge.mergeSources", { list: effectiveSourceIds.join(", ") })}
                {plan.target.credentialSourceId
                  ? ` · ${gt("gate.dupMerge.credSource", { id: plan.target.credentialSourceId })}`
                  : ""}
              </div>
            </div>

            <div className="gate-dupmerge-impact-grid">
              <div className="gate-dupmerge-card">
                <div className="gate-dupmerge-card-head">
                  <strong>{gt("gate.dupMerge.identitiesTitle")}</strong>
                  <StatusBadge tone={plan.affectedIdentities.length > 0 ? "ok" : "idle"}>
                    {plan.affectedIdentities.length}
                  </StatusBadge>
                </div>
                {plan.affectedIdentities.length === 0 ? (
                  <span className="sp-field-hint">{gt("gate.dupMerge.noneAffected")}</span>
                ) : (
                  <ul className="gate-dupmerge-list">
                    {plan.affectedIdentities.map((item) => (
                      <li key={item.id}>
                        {item.name} (<span className="sp-mono">{item.id}</span>)
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="gate-dupmerge-card">
                <div className="gate-dupmerge-card-head">
                  <strong>{gt("gate.dupMerge.groupsTitle")}</strong>
                  <StatusBadge tone={plan.affectedGroups.length > 0 ? "ok" : "idle"}>
                    {plan.affectedGroups.length}
                  </StatusBadge>
                </div>
                {plan.affectedGroups.length === 0 ? (
                  <span className="sp-field-hint">{gt("gate.dupMerge.noneAffected")}</span>
                ) : (
                  <ul className="gate-dupmerge-list">
                    {plan.affectedGroups.map((item) => (
                      <li key={item.id}>
                        {item.name} (<span className="sp-mono">{item.id}</span>)
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="gate-dupmerge-card">
                <div className="gate-dupmerge-card-head">
                  <strong>{gt("gate.dupMerge.exportKeysTitle")}</strong>
                  <StatusBadge tone={(plan.affectedExportKeys?.length ?? 0) > 0 ? "ok" : "idle"}>
                    {plan.affectedExportKeys?.length ?? 0}
                  </StatusBadge>
                </div>
                {!plan.affectedExportKeys || plan.affectedExportKeys.length === 0 ? (
                  <span className="sp-field-hint">{gt("gate.dupMerge.noneAffected")}</span>
                ) : (
                  <>
                    <ul className="gate-dupmerge-list">
                      {plan.affectedExportKeys.map((item) => (
                        <li key={item.keyId}>
                          {item.name} (<span className="sp-mono">{item.sourceGatewayId}</span>)
                        </li>
                      ))}
                    </ul>
                    <span className="sp-field-hint">{gt("gate.dupMerge.exportKeysHint")}</span>
                  </>
                )}
              </div>
            </div>

            {plan.conflicts.length > 0 ? (
              <Notice
                tone="error"
                title={gt("gate.dupMerge.conflictTitle", { count: plan.conflicts.length })}
                text={plan.conflicts.map((c) => c.message).join("；")}
              />
            ) : (
              <Notice tone="ok" text={gt("gate.dupMerge.safetyNote")} />
            )}
          </>
        )}
      </div>
    </LightDialog>
  );
}
