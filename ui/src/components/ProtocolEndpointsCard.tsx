import { useEffect, useId, useMemo, useState } from "react";
import type { GatewayRemoteModel } from "@hikoo-core/ai-law-contracts";
import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import {
  AdvancedSection,
  Button,
  CascadingModelSelect,
  ConfigSectionCard,
  Field,
  Notice,
  PaperCombobox,
  StatusBadge,
  focusFormField,
  useUiLocale,
  type CascadingModelOption,
  type PaperComboboxOption,
} from "@hikoo-core/ai-weaver-ui/react";
import type { GatewayCachedModels } from "../../../src/contract.js";
import {
  CONTEXT_LENGTH_PRESETS,
  GATEWAY_PROTOCOL_ORDER,
  PROTOCOL_SHORT,
  collectProviderEndpointUrlErrors,
  discardDisabledEndpointDraft,
  draftDestinationSignature,
  draftEndpointDestinationSignature,
  extractDashscopeHkWorkspaceIdFromDraft,
  findCatalogModelByIdOrRequest,
  getDraftEnabledProtocols,
  isModelIdBlockedByCatalogForProtocol,
  isRemoteModelCompatibleWithProtocol,
  matchAdapterRegion,
  parseContextLengthInput,
  resolveAdapterEndpointUrl,
  resolveContextLengthCommit,
  resolveProtocolCachedModels,
  savedDestinationSignature,
  savedEndpointDestinationSignature,
  setPrimaryProtocolDraft,
  shouldShowDisabledEndpointEditor,
  toggleProtocolEndpointDraft,
  updateProtocolEndpointDraft,
  updateProtocolModelRowDraft,
  type GatewayDraft,
  type GatewayListItem,
  type ModelRow,
  type ProviderAdapterInfo,
} from "../gateway-draft.js";
import { gt } from "../i18n.js";
import type { DraftUpdater } from "./GatewayConnectionAuthForm.js";
import { RemoteModelsPanel, type DraftGatewayPayload } from "./RemoteModelsPanel.js";

const PROTOCOL_TAB_LABELS: Record<GatewayProtocol, string> = {
  "openai-chat": "OpenAI Chat",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic",
};

const CONTEXT_LENGTH_OPTIONS: readonly PaperComboboxOption[] = CONTEXT_LENGTH_PRESETS.map((preset) => ({
  value: String(preset.value),
  label: preset.label,
}));

export function ModelContextLengthField({
  id,
  name,
  ariaLabel,
  value,
  onChange,
}: {
  id: string;
  name: string;
  ariaLabel: string;
  value?: number;
  onChange: (next?: number) => void;
}) {
  const [draftText, setDraftText] = useState<string | null>(null);
  const displayText = draftText ?? (value !== undefined ? String(value) : "");
  const isInvalid = draftText !== null && parseContextLengthInput(draftText).kind === "invalid";

  const commit = (rawText: string) => {
    const { changed, nextValue } = resolveContextLengthCommit(rawText, value);
    setDraftText(null);
    if (changed) onChange(nextValue);
  };

  return (
    <div
      className="gate-model-ctx-wrap"
      title={isInvalid ? gt("gate.models.ctxInvalidHint") : undefined}
      onBlurCapture={(event) => {
        if (draftText === null) return;
        const target = event.target as { value?: unknown } | null;
        const raw = typeof target?.value === "string" ? target.value : draftText;
        commit(raw);
      }}
    >
      <PaperCombobox
        id={id}
        name={name}
        value={displayText}
        options={CONTEXT_LENGTH_OPTIONS}
        placeholder={gt("gate.models.ctxPh")}
        ariaLabel={ariaLabel}
        ariaInvalid={isInvalid}
        mono
        openOnFocus
        showAllOnFocus
        inputClassName="gate-model-num-input"
        onChange={(nextText) => setDraftText(nextText)}
        onCommit={(nextText) => commit(nextText)}
      />
    </div>
  );
}

export function buildProtocolDefaultModelOptions(
  endpointModels: readonly ModelRow[],
  defaultModel: string,
  cachedModels: readonly GatewayRemoteModel[],
  effectiveProto: GatewayProtocol,
): CascadingModelOption[] {
  const byId = new Map<string, CascadingModelOption>();
  for (const row of endpointModels) {
    const mid = row.id.trim();
    if (!mid || byId.has(mid)) continue;
    const catalogMatch = findCatalogModelByIdOrRequest(row, cachedModels);
    if (catalogMatch && !isRemoteModelCompatibleWithProtocol(catalogMatch, effectiveProto)) continue;
    byId.set(mid, {
      id: mid,
      ...(row.requestModel.trim() && row.requestModel.trim() !== mid
        ? { description: row.requestModel.trim() }
        : {}),
      ...(row.contextLength ? { contextLength: row.contextLength } : {}),
      ...(defaultModel.trim() === mid ? { isDefault: true } : {}),
    });
  }
  for (const rm of cachedModels) {
    if (!rm.id || byId.has(rm.id)) continue;
    if (!isRemoteModelCompatibleWithProtocol(rm, effectiveProto)) continue;
    byId.set(rm.id, {
      id: rm.id,
      ...(rm.name && rm.name !== rm.id ? { label: rm.name } : {}),
      ...(rm.contextLength ? { contextLength: rm.contextLength } : {}),
    });
  }
  return Array.from(byId.values());
}

export interface ProtocolEndpointsCardProps {
  creating: boolean;
  dirty: boolean;
  selected?: GatewayListItem;
  draft: GatewayDraft;
  adapters: readonly ProviderAdapterInfo[];
  testingProtocol: GatewayProtocol | null;
  testingAll: boolean;
  apiKeyEditSeq: number;
  proxyCredEditSeq: number;
  urlError?: { protocol: GatewayProtocol; message: string; seq: number } | null;
  urlFieldIdPrefix?: string;
  onClearUrlError?: () => void;
  onUrlBlur?: () => void;
  onDraftChange: DraftUpdater;
  onTestProtocol: (protocol: GatewayProtocol) => void;
  collectRemoteDraft: () => DraftGatewayPayload;
  onModelsFetched: (cached: GatewayCachedModels, protocol?: GatewayProtocol) => void;
  onPickDefault: (model: GatewayRemoteModel, protocol?: GatewayProtocol) => void;
  onPickMapping: (model: GatewayRemoteModel, protocol?: GatewayProtocol) => void;
  onAutoAssignModels?: (models: readonly GatewayRemoteModel[]) => void;
  onStatus: (text: string, isError?: boolean) => void;
}

export function ProtocolEndpointsCard({
  creating,
  dirty,
  selected,
  draft,
  adapters,
  testingProtocol,
  testingAll,
  apiKeyEditSeq,
  proxyCredEditSeq,
  urlError,
  urlFieldIdPrefix,
  onClearUrlError,
  onUrlBlur,
  onDraftChange,
  onTestProtocol,
  collectRemoteDraft,
  onModelsFetched,
  onPickDefault,
  onPickMapping,
  onAutoAssignModels,
  onStatus,
}: ProtocolEndpointsCardProps) {
  useUiLocale();
  const autoIdPrefix = useId();
  const idPrefix = urlFieldIdPrefix ?? autoIdPrefix;
  const [activeProto, setActiveProto] = useState<GatewayProtocol>(draft.protocol);
  const [openDisabledDrafts, setOpenDisabledDrafts] = useState<Partial<Record<GatewayProtocol, boolean>>>({});

  useEffect(() => {
    setActiveProto(draft.protocol);
    setOpenDisabledDrafts({});
  }, [selected?.id, creating]);

  useEffect(() => {
    if (!urlError || urlError.seq <= 0) return;
    setActiveProto(urlError.protocol);
    queueMicrotask(() => {
      focusFormField(`${idPrefix}-url-${urlError.protocol}`);
    });
  }, [idPrefix, urlError?.protocol, urlError?.seq]);

  const isSubscription = draft.authMode === "subscription";
  const effectiveProto: GatewayProtocol = isSubscription ? draft.protocol : activeProto;
  const endpoint = draft.endpoints[effectiveProto];
  const enabledProtocols = useMemo(() => getDraftEnabledProtocols(draft), [draft]);
  const endpointUrlErrors = useMemo(
    () => (isSubscription ? {} : collectProviderEndpointUrlErrors(draft)),
    [draft, isSubscription],
  );
  const isPrimary = effectiveProto === draft.protocol;
  const isOnlyEnabled = endpoint.enabled && enabledProtocols.length <= 1;

  const selectedAdapter = !isSubscription && draft.adapter
    ? adapters.find((item) => item.id === draft.adapter)
    : undefined;
  const activeRegion = matchAdapterRegion(selectedAdapter, draft.upstreamUrl);
  const hkWorkspaceId = extractDashscopeHkWorkspaceIdFromDraft(draft);
  const officialPresetUrl = selectedAdapter
    ? resolveAdapterEndpointUrl(selectedAdapter, effectiveProto, activeRegion?.id, hkWorkspaceId)
    : undefined;
  const showFillPresetUrl = Boolean(
    officialPresetUrl &&
      endpoint.upstreamUrl.trim().replace(/\/+$/, "") !== officialPresetUrl.replace(/\/+$/, ""),
  );

  const destSig = draftDestinationSignature(draft);
  const endpointDestSig = draftEndpointDestinationSignature(draft, effectiveProto);
  const destChanged = !creating && Boolean(selected) && destSig !== savedDestinationSignature(selected!);
  const endpointDestMatchesSaved =
    !creating &&
    Boolean(selected) &&
    endpointDestSig === savedEndpointDestinationSignature(selected!, effectiveProto) &&
    draft.adapter === (selected!.adapter ?? "") &&
    !draft.apiKey.trim() &&
    !(draft.proxyUsername || draft.proxyPassword);
  const gatewayKey = `${creating ? "__creating__" : (selected?.id ?? "__none__")}:${effectiveProto}`;
  const hasDraftProxyCreds = Boolean(draft.proxyUsername || draft.proxyPassword);
  const remoteDraftSignature = JSON.stringify({
    dest: endpointDestSig,
    protocol: effectiveProto,
    adapter: draft.adapter,
    keySeq: draft.apiKey.trim() ? apiKeyEditSeq : 0,
    proxyCredSeq: hasDraftProxyCreds ? proxyCredEditSeq : 0,
  });
  const canPersistCache =
    !creating &&
    Boolean(selected) &&
    !destChanged &&
    draft.adapter === (selected!.adapter ?? "") &&
    !draft.apiKey.trim() &&
    !hasDraftProxyCreds;

  const initialCache = useMemo(
    () => resolveProtocolCachedModels(selected, effectiveProto),
    [selected, effectiveProto],
  );
  const activeCachedModels = endpointDestMatchesSaved ? (initialCache?.models ?? []) : [];
  const declaredGeminiUpstreamUrl = !isSubscription
    ? selectedAdapter?.upstreamProtocolUrls?.["google-gemini"]
    : undefined;

  const cardBadge = !isSubscription ? (
    <StatusBadge tone="ok">
      {gt("gate.proto.enabledCount", { count: enabledProtocols.length })}
    </StatusBadge>
  ) : undefined;

  return (
    <ConfigSectionCard
      title={isSubscription ? gt("gate.models.card.title") : gt("gate.proto.cardTitle")}
      badge={cardBadge}
      dirty={dirty}
    >
      <div className="sp-form">
        {!isSubscription && (
          <div
            className="gate-proto-tabs"
            role="tablist"
            aria-label={gt("gate.proto.tablistAria")}
          >
            {GATEWAY_PROTOCOL_ORDER.map((proto) => {
              const ep = draft.endpoints[proto];
              const active = proto === effectiveProto;
              const primary = proto === draft.protocol;
              const protoErr = endpointUrlErrors[proto];
              const hasTabError = Boolean(
                urlError?.protocol === proto || (protoErr && protoErr.code === "invalid_url"),
              );
              return (
                <button
                  key={proto}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-proto-tab={proto}
                  data-proto-error={hasTabError ? "true" : undefined}
                  className={`gate-proto-tab${active ? " is-active" : ""}${hasTabError ? " has-error" : ""}`}
                  onClick={() => setActiveProto(proto)}
                >
                  <span
                    className={`gate-proto-dot${hasTabError ? " is-error" : ep.enabled ? " is-enabled" : ""}`}
                    aria-hidden="true"
                  />
                  <span>{PROTOCOL_TAB_LABELS[proto]}</span>
                  {primary && <span className="gate-proto-primary-pill">{gt("gate.proto.primaryTag")}</span>}
                </button>
              );
            })}
          </div>
        )}

        {!isSubscription && declaredGeminiUpstreamUrl && (
          <div className="gate-proto-declared-extra" data-declared-upstream-proto="google-gemini">
            <StatusBadge tone="info" plain>Google Gemini</StatusBadge>
            <span className="gate-proto-declared-url sp-selectable">{declaredGeminiUpstreamUrl}</span>
            <span className="gate-proto-declared-note">{gt("gate.proto.declaredGeminiReadonly")}</span>
          </div>
        )}

        <div className="gate-proto-panel" data-proto-panel={effectiveProto}>
          {!isSubscription && (
            <div className="gate-proto-panel-head">
              <div className="gate-proto-panel-toggle">
                <label className="sp-check" title={isOnlyEnabled ? gt("gate.proto.minOneHint") : undefined}>
                  <input
                    type="checkbox"
                    checked={endpoint.enabled}
                    disabled={isOnlyEnabled}
                    data-proto-enable={effectiveProto}
                    onChange={(event) => {
                      const nextEnabled = event.target.checked;
                      setOpenDisabledDrafts((prev) => ({
                        ...prev,
                        [effectiveProto]: !nextEnabled && Boolean(endpoint.upstreamUrl.trim()),
                      }));
                      onDraftChange(
                        (prev) => toggleProtocolEndpointDraft(prev, effectiveProto, nextEnabled, selectedAdapter),
                        { invalidateTest: true },
                      );
                    }}
                  />
                  <span>{gt("gate.proto.enableToggle", { proto: PROTOCOL_SHORT[effectiveProto] })}</span>
                </label>
                {isPrimary ? (
                  <StatusBadge tone="ok">{gt("gate.proto.primaryBadge")}</StatusBadge>
                ) : endpoint.enabled ? (
                  <Button
                    size="small"
                    variant="quiet"
                    data-action="set-primary-proto"
                    onClick={() =>
                      onDraftChange((prev) => setPrimaryProtocolDraft(prev, effectiveProto), {
                        invalidateTest: true,
                      })
                    }
                  >
                    {gt("gate.proto.setPrimary")}
                  </Button>
                ) : null}
              </div>

              {endpoint.enabled && (
                <div className="gate-proto-panel-actions">
                  <Button
                    size="small"
                    data-action={`test-proto-${effectiveProto}`}
                    busy={testingProtocol === effectiveProto}
                    disabled={testingAll || !endpoint.upstreamUrl.trim()}
                    onClick={() => onTestProtocol(effectiveProto)}
                  >
                    <svg className="icon" aria-hidden="true"><use href="#i-zap" /></svg>
                    <span>{gt("gate.proto.testOne")}</span>
                  </Button>
                </div>
              )}
            </div>
          )}

          {!isSubscription && !endpoint.enabled ? (
            shouldShowDisabledEndpointEditor({
              upstreamUrl: endpoint.upstreamUrl,
              hasUrlError: urlError?.protocol === effectiveProto,
              keptOpen: Boolean(openDisabledDrafts[effectiveProto]),
            }) ? (
              <>
                <p className="sp-field-hint">{gt("gate.proto.disabledDraftHint")}</p>
                <Field
                  label={gt("gate.proto.disabledUrlLabel", { proto: PROTOCOL_SHORT[effectiveProto] })}
                  htmlFor={`${idPrefix}-url-${effectiveProto}`}
                  fieldId={`${idPrefix}-url-${effectiveProto}`}
                  hint={gt("gate.conn.url.apiHint")}
                  error={
                    urlError && urlError.protocol === effectiveProto
                      ? urlError.message
                      : endpointUrlErrors[effectiveProto]?.message
                  }
                >
                  <div className="gate-proto-url-row">
                    <input
                      id={`${idPrefix}-url-${effectiveProto}`}
                      className="sp-input sp-input--mono"
                      name={`upstreamUrl-${effectiveProto}`}
                      value={endpoint.upstreamUrl}
                      aria-invalid={
                        (urlError && urlError.protocol === effectiveProto) ||
                        Boolean(endpointUrlErrors[effectiveProto])
                          ? "true"
                          : undefined
                      }
                      placeholder={officialPresetUrl || gt("gate.conn.url.placeholder")}
                      onFocus={() =>
                        setOpenDisabledDrafts((prev) =>
                          prev[effectiveProto] ? prev : { ...prev, [effectiveProto]: true },
                        )
                      }
                      onBlur={() => onUrlBlur?.()}
                      onChange={(event) => {
                        const url = event.target.value;
                        setOpenDisabledDrafts((prev) =>
                          prev[effectiveProto] ? prev : { ...prev, [effectiveProto]: true },
                        );
                        onClearUrlError?.();
                        onDraftChange(
                          (prev) =>
                            updateProtocolEndpointDraft(prev, effectiveProto, (ep) => ({
                              ...ep,
                              upstreamUrl: url,
                            })),
                          { invalidateTest: true },
                        );
                      }}
                    />
                    {showFillPresetUrl && officialPresetUrl && (
                      <Button
                        size="small"
                        variant="quiet"
                        onClick={() => {
                          onClearUrlError?.();
                          onDraftChange(
                            (prev) =>
                              updateProtocolEndpointDraft(prev, effectiveProto, (ep) => ({
                                ...ep,
                                upstreamUrl: officialPresetUrl,
                              })),
                            { invalidateTest: true },
                          );
                        }}
                      >
                        {gt("gate.proto.fillPresetUrl")}
                      </Button>
                    )}
                    <Button
                      size="small"
                      variant="quiet"
                      data-action={`discard-disabled-proto-${effectiveProto}`}
                      onClick={() => {
                        setOpenDisabledDrafts((prev) => ({ ...prev, [effectiveProto]: false }));
                        onClearUrlError?.();
                        onDraftChange(
                          (prev) => discardDisabledEndpointDraft(prev, effectiveProto),
                          { invalidateTest: true },
                        );
                      }}
                    >
                      {gt("gate.proto.discardDisabledDraft")}
                    </Button>
                  </div>
                </Field>
              </>
            ) : (
              <p className="sp-field-hint">{gt("gate.proto.disabledHint")}</p>
            )
          ) : (
            <>
              {!isSubscription && (
                <Field
                  label={gt("gate.proto.urlLabel", { proto: PROTOCOL_SHORT[effectiveProto] })}
                  htmlFor={`${idPrefix}-url-${effectiveProto}`}
                  fieldId={`${idPrefix}-url-${effectiveProto}`}
                  required
                  hint={gt("gate.conn.url.apiHint")}
                  error={urlError && urlError.protocol === effectiveProto ? urlError.message : undefined}
                >
                  <div className="gate-proto-url-row">
                    <input
                      id={`${idPrefix}-url-${effectiveProto}`}
                      className="sp-input sp-input--mono"
                      name={`upstreamUrl-${effectiveProto}`}
                      value={endpoint.upstreamUrl}
                      aria-invalid={urlError && urlError.protocol === effectiveProto ? "true" : undefined}
                      placeholder={officialPresetUrl || gt("gate.conn.url.placeholder")}
                      onBlur={() => onUrlBlur?.()}
                      onChange={(event) => {
                        const url = event.target.value;
                        onClearUrlError?.();
                        onDraftChange(
                          (prev) =>
                            updateProtocolEndpointDraft(prev, effectiveProto, (ep) => ({
                              ...ep,
                              upstreamUrl: url,
                            })),
                          { invalidateTest: true },
                        );
                      }}
                    />
                    {showFillPresetUrl && officialPresetUrl && (
                      <Button
                        size="small"
                        variant="quiet"
                        onClick={() => {
                          onClearUrlError?.();
                          onDraftChange(
                            (prev) =>
                              updateProtocolEndpointDraft(prev, effectiveProto, (ep) => ({
                                ...ep,
                                upstreamUrl: officialPresetUrl,
                              })),
                            { invalidateTest: true },
                          );
                        }}
                      >
                        {gt("gate.proto.fillPresetUrl")}
                      </Button>
                    )}
                  </div>
                </Field>
              )}

              <Field
                label={
                  isSubscription
                    ? gt("gate.models.defaultLabel")
                    : gt("gate.proto.defModelLabel", { proto: PROTOCOL_SHORT[effectiveProto] })
                }
                htmlFor={`${idPrefix}-defmodel-${effectiveProto}`}
                className="gate-field-compact"
              >
                {(() => {
                  const defaultModelOptions = buildProtocolDefaultModelOptions(
                    endpoint.models,
                    endpoint.defaultModel,
                    activeCachedModels,
                    effectiveProto,
                  );
                  return (
                    <CascadingModelSelect
                      id={`${idPrefix}-defmodel-${effectiveProto}`}
                      name={`defaultModel-${effectiveProto}`}
                      value={endpoint.defaultModel}
                      options={defaultModelOptions}
                      grouping="none"
                      placeholder={gt("gate.models.defaultPh")}
                      ariaLabel={
                        isSubscription
                          ? gt("gate.models.defaultLabel")
                          : gt("gate.proto.defModelLabel", { proto: PROTOCOL_SHORT[effectiveProto] })
                      }
                      mono
                      clearable
                      onChange={(value) => {
                        const trimmed = value.trim();
                        if (trimmed) {
                          const localRow = endpoint.models.find((r) => r.id.trim() === trimmed);
                          const localMatch = localRow ? findCatalogModelByIdOrRequest(localRow, activeCachedModels) : undefined;
                          const blocked =
                            isModelIdBlockedByCatalogForProtocol(trimmed, effectiveProto, activeCachedModels) ||
                            Boolean(localMatch && !isRemoteModelCompatibleWithProtocol(localMatch, effectiveProto));
                          if (blocked) {
                            onStatus(
                              gt("gate.models.incompatibleModelBlocked", {
                                model: trimmed,
                                proto: PROTOCOL_SHORT[effectiveProto] ?? effectiveProto,
                              }),
                              true,
                            );
                            return;
                          }
                        }
                        onDraftChange(
                          (prev) =>
                            updateProtocolEndpointDraft(prev, effectiveProto, (ep) => ({
                              ...ep,
                              defaultModel: value,
                            })),
                          { invalidateTest: true },
                        );
                      }}
                    />
                  );
                })()}
              </Field>

              <div className="sp-field">
                <span className="sp-field-label">
                  {isSubscription
                    ? gt("gate.models.listLabel")
                    : gt("gate.proto.modelsLabel", { proto: PROTOCOL_SHORT[effectiveProto] })}
                </span>
                {(() => {
                  const conflictingModels = endpoint.models
                    .filter((row) => {
                      const match = findCatalogModelByIdOrRequest(row, activeCachedModels);
                      return Boolean(match && !isRemoteModelCompatibleWithProtocol(match, effectiveProto));
                    })
                    .map((row) => row.id.trim() || row.requestModel.trim())
                    .filter(Boolean);
                  if (conflictingModels.length === 0) return null;
                  return (
                    <div data-legacy-mapping-conflict={effectiveProto}>
                      <Notice
                        tone="warn"
                        text={gt("gate.models.mappingConflictHint", {
                          models: conflictingModels.slice(0, 4).join(", "),
                          proto: PROTOCOL_SHORT[effectiveProto] ?? effectiveProto,
                        })}
                      />
                    </div>
                  );
                })()}
                <div className="gate-kv-list gate-kv-list--models">
                  {endpoint.models.length === 0 ? (
                    <p className="sp-field-hint">{gt("gate.models.emptyHint")}</p>
                  ) : (
                    <>
                      <div className="gate-model-head" aria-hidden="true">
                        <span>{gt("gate.models.colId")}</span>
                        <span>{gt("gate.models.colReq")}</span>
                        <span>{gt("gate.models.colCtx")}</span>
                        <span>{gt("gate.models.colOut")}</span>
                        <span className="gate-model-head-action" />
                      </div>
                      {endpoint.models.map((row, idx) => {
                        const rowTarget = row.id.trim() || row.requestModel.trim() || `#${idx + 1}`;
                        return (
                        <div className="gate-kv-row gate-kv-row--model" key={`${effectiveProto}-${idx}`}>
                          <div className="gate-model-cell gate-model-cell--id">
                            <label className="gate-model-cell-label" htmlFor={`${idPrefix}-mid-${effectiveProto}-${idx}`}>
                              {gt("gate.models.colId")}
                            </label>
                            <input
                              id={`${idPrefix}-mid-${effectiveProto}-${idx}`}
                              className="sp-input sp-input--mono"
                              value={row.id}
                              placeholder={gt("gate.models.idPh")}
                              aria-label={gt("gate.models.colId")}
                              onChange={(event) => {
                                const id = event.target.value;
                                onDraftChange(
                                  (prev) => updateProtocolModelRowDraft(prev, effectiveProto, idx, { id }),
                                  { invalidateTest: true },
                                );
                              }}
                            />
                          </div>
                          <div className="gate-model-cell gate-model-cell--req">
                            <label className="gate-model-cell-label" htmlFor={`${idPrefix}-mreq-${effectiveProto}-${idx}`}>
                              {gt("gate.models.colReq")}
                            </label>
                            <input
                              id={`${idPrefix}-mreq-${effectiveProto}-${idx}`}
                              className="sp-input sp-input--mono"
                              value={row.requestModel}
                              placeholder={gt("gate.models.reqPh")}
                              title={gt("gate.models.reqTitle")}
                              aria-label={gt("gate.models.colReq")}
                              onChange={(event) => {
                                const requestModel = event.target.value;
                                onDraftChange(
                                  (prev) => updateProtocolModelRowDraft(prev, effectiveProto, idx, { requestModel }),
                                  { invalidateTest: true },
                                );
                              }}
                            />
                          </div>
                          <div className="gate-model-cell gate-model-cell--ctx">
                            <label className="gate-model-cell-label" htmlFor={`${idPrefix}-mctx-${effectiveProto}-${idx}`}>
                              {gt("gate.models.colCtx")}
                            </label>
                            <ModelContextLengthField
                              id={`${idPrefix}-mctx-${effectiveProto}-${idx}`}
                              name={`model-context-${effectiveProto}-${idx}`}
                              ariaLabel={gt("gate.models.ctxAriaFor", { model: rowTarget })}
                              value={row.contextLength}
                              onChange={(contextLength) =>
                                onDraftChange(
                                  (prev) => updateProtocolModelRowDraft(prev, effectiveProto, idx, { contextLength }),
                                  { invalidateTest: false },
                                )
                              }
                            />
                          </div>
                          <div className="gate-model-cell gate-model-cell--out">
                            <label className="gate-model-cell-label" htmlFor={`${idPrefix}-mout-${effectiveProto}-${idx}`}>
                              {gt("gate.models.colOut")}
                            </label>
                            <input
                              id={`${idPrefix}-mout-${effectiveProto}-${idx}`}
                              className="sp-input sp-input--mono gate-model-num-input"
                              type="number"
                              min={1}
                              step={1024}
                              aria-label={gt("gate.models.maxOutAriaFor", { model: rowTarget })}
                              value={row.maxOutputTokens ?? ""}
                              placeholder={gt("gate.models.maxOutPh")}
                              onChange={(event) => {
                                const raw = event.target.value.trim();
                                const parsed = raw ? Number(raw) : undefined;
                                const maxOutputTokens =
                                  parsed !== undefined && Number.isSafeInteger(parsed) && parsed > 0
                                    ? parsed
                                    : undefined;
                                onDraftChange(
                                  (prev) => updateProtocolModelRowDraft(prev, effectiveProto, idx, { maxOutputTokens }),
                                  { invalidateTest: false },
                                );
                              }}
                            />
                          </div>
                          <div className="gate-model-cell--remove">
                            <Button
                              size="small"
                              title={gt("gate.common.remove")}
                              aria-label={gt("gate.models.removeAria")}
                              onClick={() =>
                                onDraftChange(
                                  (prev) =>
                                    updateProtocolEndpointDraft(prev, effectiveProto, (ep) => ({
                                      ...ep,
                                      models: ep.models.filter((_, i) => i !== idx),
                                    })),
                                  { invalidateTest: true },
                                )
                              }
                            >
                              <svg className="icon" aria-hidden="true"><use href="#i-trash" /></svg>
                            </Button>
                          </div>
                        </div>
                        );
                      })}
                    </>
                  )}
                </div>
                {endpoint.models.length > 0 && (
                  <span className="sp-field-hint gate-model-ctx-hint">{gt("gate.models.ctxHint")}</span>
                )}
                <div className="gate-kv-actions">
                  <Button
                    size="small"
                    onClick={() =>
                      onDraftChange((prev) =>
                        updateProtocolEndpointDraft(prev, effectiveProto, (ep) => ({
                          ...ep,
                          models: [...ep.models, { id: "", requestModel: "" }],
                        })),
                      )
                    }
                  >
                    <svg className="icon" aria-hidden="true"><use href="#i-plus" /></svg>
                    <span>{gt("gate.models.addBtn")}</span>
                  </Button>
                </div>
              </div>

              {isSubscription ? (
                <Notice tone="info" text={gt("gate.models.subNotice")} />
              ) : (
                <>
                  <RemoteModelsPanel
                    gatewayKey={gatewayKey}
                    protocol={effectiveProto}
                    creating={creating}
                    adapterIdHint={draft.adapter || selected?.adapter}
                    draftSignature={remoteDraftSignature}
                    canPersistCache={canPersistCache}
                    initialCache={initialCache}
                    collectDraft={collectRemoteDraft}
                    onModelsFetched={(cached) => onModelsFetched(cached, effectiveProto)}
                    onPickDefault={(model) => onPickDefault(model, effectiveProto)}
                    onPickMapping={(model) => onPickMapping(model, effectiveProto)}
                    onAutoAssignModels={onAutoAssignModels}
                    onStatus={onStatus}
                  />

                  <AdvancedSection
                    id={`gate-proto-headers-${effectiveProto}`}
                    title={gt("gate.proto.headersToggle")}
                    summaryItems={
                      endpoint.headers.length > 0
                        ? [{ key: "headers", label: gt("gate.adv.sum.headers", { count: endpoint.headers.length }) }]
                        : []
                    }
                  >
                    <div className="gate-kv-list">
                      {endpoint.headers.length === 0 ? (
                        <p className="sp-field-hint">{gt("gate.proto.headersEmpty")}</p>
                      ) : (
                        endpoint.headers.map((row, idx) => (
                          <div className="gate-kv-row" key={idx}>
                            <input
                              id={`gate-ep-header-key-${effectiveProto}-${idx}`}
                              className="sp-input sp-input--mono"
                              value={row.key}
                              placeholder={gt("gate.headers.keyPh")}
                              onChange={(event) => {
                                const key = event.target.value;
                                onDraftChange(
                                  (prev) =>
                                    updateProtocolEndpointDraft(prev, effectiveProto, (ep) => ({
                                      ...ep,
                                      headers: ep.headers.map((r, i) => (i === idx ? { ...r, key } : r)),
                                    })),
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
                                  (prev) =>
                                    updateProtocolEndpointDraft(prev, effectiveProto, (ep) => ({
                                      ...ep,
                                      headers: ep.headers.map((r, i) => (i === idx ? { ...r, value } : r)),
                                    })),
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
                                  (prev) =>
                                    updateProtocolEndpointDraft(prev, effectiveProto, (ep) => ({
                                      ...ep,
                                      headers: ep.headers.filter((_, i) => i !== idx),
                                    })),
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
                          onDraftChange((prev) =>
                            updateProtocolEndpointDraft(prev, effectiveProto, (ep) => ({
                              ...ep,
                              headers: [...ep.headers, { key: "", value: "" }],
                            })),
                          )
                        }
                      >
                        <svg className="icon" aria-hidden="true"><use href="#i-plus" /></svg>
                        <span>{gt("gate.headers.addBtn")}</span>
                      </Button>
                    </div>
                  </AdvancedSection>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </ConfigSectionCard>
  );
}
