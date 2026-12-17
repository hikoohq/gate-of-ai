import { useEffect, useMemo, useRef, useState } from "react";
import {
  isExecutableGatewayProtocol,
  type GatewayProtocol,
  type GatewayRemoteModel,
  type ProviderUpstreamProtocol,
} from "@hikoo-core/ai-law-contracts";
import { Button, Notice, StatusBadge, usePaperToast, useUiBridge, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import type { GatewayCachedModels, GatewayModelListResult } from "../../../src/contract.js";
import {
  PROTOCOL_SHORT,
  UPSTREAM_PROTOCOL_SHORT,
  isLegacyOpenCodeGoModelsCache,
  isRemoteModelCompatibleWithProtocol,
  isRemoteModelGeminiOnly,
  resolveRemoteModelDeclaredProtocols,
  resolveRemoteModelTargetProtocol,
} from "../gateway-draft.js";
import { gt } from "../i18n.js";
import { formatProbeFailureSummary } from "./DiagnosticsUsageSection.js";

export interface DraftGatewayPayload {
  id?: string;
  document: Record<string, unknown>;
  apiKey?: string;
  proxyUsername?: string;
  proxyPassword?: string;
}

export interface RemoteModelsPanelProps {
  gatewayKey: string;
  protocol?: GatewayProtocol;
  creating?: boolean;
  adapterIdHint?: string;
  draftSignature: string;
  canPersistCache: boolean;
  initialCache?: GatewayCachedModels;
  collectDraft: () => DraftGatewayPayload;
  onModelsFetched: (cached: GatewayCachedModels) => void;
  onPickDefault: (model: GatewayRemoteModel) => void;
  onPickMapping: (model: GatewayRemoteModel) => void;
  onAutoAssignModels?: (models: readonly GatewayRemoteModel[]) => void;
  onStatus: (text: string, isError?: boolean) => void;
}

const MAX_RENDERED_MODELS = 120;

function formatCompactTokens(tokens?: number): string | undefined {
  if (!tokens || tokens <= 0) return undefined;
  if (tokens >= 1_000_000) {
    const m = Number((tokens / 1_000_000).toFixed(1));
    return `${m}M`;
  }
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(tokens);
}

export function RemoteModelsPanel({
  gatewayKey,
  protocol,
  creating = false,
  adapterIdHint,
  draftSignature,
  canPersistCache,
  initialCache,
  collectDraft,
  onModelsFetched,
  onPickDefault,
  onPickMapping,
  onAutoAssignModels,
  onStatus,
}: RemoteModelsPanelProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const [models, setModels] = useState<GatewayRemoteModel[]>(canPersistCache ? (initialCache?.models ?? []) : []);
  const [fetchedAt, setFetchedAt] = useState<string | null>(canPersistCache ? (initialCache?.fetchedAt ?? null) : null);
  const [adapterId, setAdapterId] = useState<string | null>(canPersistCache ? (initialCache?.adapterId ?? null) : null);
  const [isDraftPreview, setIsDraftPreview] = useState(false);
  const [search, setSearch] = useState("");
  const [protoFilter, setProtoFilter] = useState<"all" | "current">("all");
  const [busy, setBusy] = useState(false);
  const generationRef = useRef(0);
  const prevDraftSigRef = useRef(draftSignature);
  const prevGatewayKeyRef = useRef(gatewayKey);

  useEffect(() => () => {
    generationRef.current += 1;
  }, []);

  useEffect(() => {
    const switchedGateway = prevGatewayKeyRef.current !== gatewayKey;
    const changedDraft = prevDraftSigRef.current !== draftSignature;
    prevGatewayKeyRef.current = gatewayKey;
    prevDraftSigRef.current = draftSignature;

    if (!switchedGateway && !changedDraft) {
      if (canPersistCache && initialCache) {
        setModels(initialCache.models);
        setFetchedAt(initialCache.fetchedAt);
        setAdapterId(initialCache.adapterId);
        setIsDraftPreview(false);
      }
      return;
    }

    generationRef.current += 1;
    setBusy(false);
    setSearch("");
    setProtoFilter("all");
    if (canPersistCache) {
      setModels(initialCache?.models ?? []);
      setFetchedAt(initialCache?.fetchedAt ?? null);
      setAdapterId(initialCache?.adapterId ?? null);
      setIsDraftPreview(false);
    } else {
      setModels([]);
      setFetchedAt(null);
      setAdapterId(null);
      setIsDraftPreview(false);
    }
  }, [gatewayKey, draftSignature, canPersistCache, initialCache?.fetchedAt]);

  const protocolStats = useMemo(() => {
    const distinctProtocols = new Set<ProviderUpstreamProtocol>();
    let executableRecommendedCount = 0;
    let hasCrossProtocol = false;
    let currentCompatibleCount = 0;
    for (const m of models) {
      const declared = resolveRemoteModelDeclaredProtocols(m);
      for (const p of declared) distinctProtocols.add(p);
      if (m.recommendedProtocol && isExecutableGatewayProtocol(m.recommendedProtocol)) {
        executableRecommendedCount += 1;
        if (protocol && m.recommendedProtocol !== protocol) hasCrossProtocol = true;
      } else if (m.recommendedProtocol && protocol) {
        hasCrossProtocol = true;
      }
      if (protocol && isRemoteModelCompatibleWithProtocol(m, protocol)) {
        currentCompatibleCount += 1;
      } else if (protocol && declared.length > 0) {
        hasCrossProtocol = true;
      }
    }
    const showProtocolFilter = Boolean(protocol && (distinctProtocols.size > 1 || hasCrossProtocol));
    const showAutoAssign = Boolean(
      onAutoAssignModels && executableRecommendedCount > 0 && (distinctProtocols.size > 1 || hasCrossProtocol),
    );
    return {
      executableRecommendedCount,
      currentCompatibleCount,
      showProtocolFilter,
      showAutoAssign,
    };
  }, [models, onAutoAssignModels, protocol]);

  const showLegacyRefreshHint = useMemo(
    () => isLegacyOpenCodeGoModelsCache(adapterId ?? adapterIdHint, models),
    [adapterId, adapterIdHint, models],
  );

  const filtered = useMemo(() => {
    const scoped =
      protoFilter === "current" && protocol
        ? models.filter((m) => isRemoteModelCompatibleWithProtocol(m, protocol))
        : models;
    const q = search.trim().toLocaleLowerCase();
    if (!q) return scoped;
    return scoped.filter((m) => {
      const protos = resolveRemoteModelDeclaredProtocols(m)
        .map((p) => `${p} ${UPSTREAM_PROTOCOL_SHORT[p]}`)
        .join(" ");
      const efforts = m.reasoningEfforts?.join(" ") ?? "";
      return `${m.id} ${m.name ?? ""} ${m.ownedBy ?? ""} ${protos} ${efforts}`.toLocaleLowerCase().includes(q);
    });
  }, [models, protoFilter, protocol, search]);

  const visible = filtered.slice(0, MAX_RENDERED_MODELS);

  const handleRefresh = async () => {
    if (!bridge || busy) return;
    const gen = ++generationRef.current;
    const persistable = canPersistCache;
    setBusy(true);

    try {
      const draft = collectDraft();
      const result = await bridge.invoke<GatewayModelListResult>("gateways.listModels", {
        ...(draft.id ? { id: draft.id } : {}),
        ...(protocol ? { protocol } : {}),
        document: draft.document,
        ...(draft.apiKey ? { apiKey: draft.apiKey } : {}),
        ...(draft.proxyUsername ? { proxyUsername: draft.proxyUsername } : {}),
        ...(draft.proxyPassword ? { proxyPassword: draft.proxyPassword } : {}),
      });
      if (gen !== generationRef.current) return;

      if (!result.ok) {
        const summary = formatProbeFailureSummary(result);
        toast.push({ tone: "error", title: gt("gate.remote.failTitle"), text: summary.message });
        onStatus(gt("gate.remote.failStatus", { reason: summary.badge }), true);
        return;
      }

      const nextFetchedAt = result.fetchedAt ?? new Date().toISOString();
      setModels(result.models);
      setFetchedAt(nextFetchedAt);
      setAdapterId(result.adapterId);
      setIsDraftPreview(!persistable);
      setProtoFilter("all");
      const cached: GatewayCachedModels = {
        count: result.models.length,
        fetchedAt: nextFetchedAt,
        adapterId: result.adapterId,
        models: result.models,
      };
      if (persistable) {
        onModelsFetched(cached);
      }
      const pages = result.pagesFetched && result.pagesFetched > 1 ? gt("gate.remote.pages", { count: result.pagesFetched }) : "";
      toast.push({
        tone: "ok",
        title: gt("gate.remote.okTitle", { count: result.models.length }),
        text: gt("gate.remote.okText", {
          adapter: result.adapterId,
          pages,
          ms: result.latencyMs,
          preview: persistable ? "" : gt("gate.remote.draftPreview"),
        }),
      });
      onStatus(gt("gate.remote.okStatus", { count: result.models.length }), false);
    } catch (error) {
      if (gen !== generationRef.current) return;
      const err = error as { code?: string; message?: string; details?: { code?: string } };
      const code = err?.details?.code ?? err?.code;
      const message = err?.message ?? String(error);
      toast.push({
        tone: "error",
        title: code ? gt("gate.remote.failTitleCode", { code }) : gt("gate.remote.failTitle"),
        text: message,
      });
      onStatus(gt("gate.remote.failStatus", { reason: message }), true);
    } finally {
      if (gen === generationRef.current) setBusy(false);
    }
  };

  const metaText = fetchedAt
    ? gt("gate.remote.metaCached", {
        mode: isDraftPreview ? gt("gate.remote.modePreview") : gt("gate.remote.modeCached"),
        count: models.length,
        time: new Date(fetchedAt).toLocaleTimeString(),
        adapter: adapterId ? gt("gate.remote.metaAdapter", { id: adapterId }) : "",
      })
    : canPersistCache
      ? gt("gate.remote.metaEmptySaved")
      : creating
        ? gt("gate.remote.metaEmptyCreatingProto", { proto: protocol ? (PROTOCOL_SHORT[protocol] ?? protocol) : "" })
        : gt("gate.remote.metaEmptyDraft");

  return (
    <div className="gate-remote-models">
      <div className="gate-remote-models-head">
        <div className="gate-remote-models-head-actions">
          <Button
            size="small"
            data-action="fetch-models"
            busy={busy}
            onClick={() => void handleRefresh()}
          >
            <svg className="icon" aria-hidden="true"><use href="#i-refresh" /></svg>
            <span>{busy ? gt("gate.remote.fetching") : gt("gate.remote.fetchBtn")}</span>
          </Button>
          {protocolStats.showAutoAssign && onAutoAssignModels && (
            <Button
              size="small"
              variant="primary"
              data-action="auto-assign-models"
              onClick={() => onAutoAssignModels(models)}
            >
              <span>
                {gt("gate.remote.autoAssignBtn", { count: protocolStats.executableRecommendedCount })}
              </span>
            </Button>
          )}
        </div>
        <span className="gate-remote-models-meta" id="gate-remote-models-meta">{metaText}</span>
      </div>

      {showLegacyRefreshHint && (
        <div data-legacy-cache-hint="opencode-go">
          <Notice tone="info" text={gt("gate.remote.legacyCacheRefreshHint")} />
        </div>
      )}

      {models.length > 0 && (
        <div className="gate-remote-models-body">
          <div className="gate-remote-models-toolbar">
            <input
              className="sp-input sp-input--mono gate-remote-models-search"
              id="gate-remote-models-search"
              value={search}
              placeholder={gt("gate.remote.searchPh")}
              onChange={(event) => setSearch(event.target.value)}
            />
            {protocolStats.showProtocolFilter && protocol && (
              <div
                className="gate-remote-proto-filter"
                role="group"
                aria-label={gt("gate.remote.filterProtoAria")}
              >
                <button
                  type="button"
                  data-remote-proto-filter="all"
                  aria-pressed={protoFilter === "all"}
                  className={`gate-remote-proto-pill${protoFilter === "all" ? " is-active" : ""}`}
                  onClick={() => setProtoFilter("all")}
                >
                  {gt("gate.remote.filterAll", { count: models.length })}
                </button>
                <button
                  type="button"
                  data-remote-proto-filter="current"
                  aria-pressed={protoFilter === "current"}
                  className={`gate-remote-proto-pill${protoFilter === "current" ? " is-active" : ""}`}
                  onClick={() => setProtoFilter("current")}
                >
                  {gt("gate.remote.filterCurrent", {
                    proto: PROTOCOL_SHORT[protocol] ?? protocol,
                    count: protocolStats.currentCompatibleCount,
                  })}
                </button>
              </div>
            )}
          </div>
          <div className="gate-remote-models-list">
            {visible.length === 0 ? (
              <p className="sld-list-empty">
                {search.trim()
                  ? gt("gate.remote.noMatch", { query: search })
                  : gt("gate.remote.noProtoMatch", { proto: protocol ? (PROTOCOL_SHORT[protocol] ?? protocol) : "" })}
              </p>
            ) : (
              visible.map((model) => {
                const declared = resolveRemoteModelDeclaredProtocols(model);
                const rec = model.recommendedProtocol;
                const isGeminiOnly =
                  isRemoteModelGeminiOnly(model) || (rec !== undefined && !isExecutableGatewayProtocol(rec));
                const targetExecProto = protocol
                  ? (resolveRemoteModelTargetProtocol(model, protocol) ?? undefined)
                  : (!isGeminiOnly && rec && isExecutableGatewayProtocol(rec) ? rec : undefined);
                const isIncompatibleOnTab = Boolean(!isGeminiOnly && protocol && !targetExecProto);
                const rowDisabled = isGeminiOnly || isIncompatibleOnTab;
                const isCrossProto = Boolean(targetExecProto && protocol && targetExecProto !== protocol);
                const extraProtocols = declared.filter((p) => p !== rec);
                const compatibleProtoList = declared
                  .filter(isExecutableGatewayProtocol)
                  .map((p) => UPSTREAM_PROTOCOL_SHORT[p])
                  .join(" / ");
                const ctxText = formatCompactTokens(model.contextLength);
                const outText = formatCompactTokens(model.maxOutputTokens);
                const extras = [
                  model.name,
                  ctxText ? `${ctxText} ctx` : undefined,
                  outText ? `${outText} out` : undefined,
                  model.ownedBy,
                ].filter(Boolean).join(" · ");
                const effortCount = model.reasoningEfforts?.length ?? 0;
                const disabledTip = isGeminiOnly
                  ? gt("gate.remote.geminiDisabledTip")
                  : isIncompatibleOnTab
                    ? gt("gate.remote.switchProtoTabHint", { protos: compatibleProtoList })
                    : undefined;
                const routeTip = isCrossProto && targetExecProto
                  ? gt("gate.remote.routeToProtoTip", { proto: PROTOCOL_SHORT[targetExecProto] ?? targetExecProto })
                  : undefined;

                return (
                  <div
                    className={`gate-remote-model-row${rowDisabled ? " is-readonly" : ""}`}
                    key={model.id}
                    data-remote-model-row={model.id}
                  >
                    <div className="gate-remote-model-info">
                      <div className="gate-remote-model-title">
                        <span className="gate-remote-model-id sp-selectable">{model.id}</span>
                        {rec && (
                          <StatusBadge
                            tone={
                              isGeminiOnly
                                ? "waiting"
                                : rec === protocol
                                  ? "ok"
                                  : "info"
                            }
                            plain
                          >
                            {rec === "google-gemini"
                              ? gt("gate.remote.protoGeminiBadge")
                              : UPSTREAM_PROTOCOL_SHORT[rec]}
                          </StatusBadge>
                        )}
                        {!rec && declared.map((p) => (
                          <StatusBadge key={p} tone={p === "google-gemini" ? "waiting" : "idle"} plain>
                            {p === "google-gemini" ? gt("gate.remote.protoGeminiBadge") : UPSTREAM_PROTOCOL_SHORT[p]}
                          </StatusBadge>
                        ))}
                        {rec && extraProtocols.map((p) => (
                          <StatusBadge key={p} tone="idle" plain>
                            +{UPSTREAM_PROTOCOL_SHORT[p]}
                          </StatusBadge>
                        ))}
                        {effortCount > 0 && model.reasoningEfforts && (
                          <span
                            className="gate-remote-model-effort"
                            title={gt("gate.remote.effortTitle", { levels: model.reasoningEfforts.join(" / ") })}
                          >
                            {gt("gate.remote.effortSummary", { count: effortCount })}
                          </span>
                        )}
                      </div>
                      {extras && <span className="gate-remote-model-sub">{extras}</span>}
                      {isGeminiOnly && (
                        <span className="gate-remote-model-readonly-hint" data-gemini-readonly-hint={model.id}>
                          {gt("gate.remote.geminiReadonlyHint")}
                        </span>
                      )}
                      {isIncompatibleOnTab && (
                        <span className="gate-remote-model-readonly-hint" data-incompatible-proto-hint={model.id}>
                          {gt("gate.remote.switchProtoTabHint", { protos: compatibleProtoList })}
                        </span>
                      )}
                    </div>
                    <div className="gate-remote-model-actions">
                      <Button
                        size="small"
                        data-pick-default={model.id}
                        disabled={rowDisabled}
                        title={disabledTip ?? routeTip}
                        onClick={() => onPickDefault(model)}
                      >
                        {gt("gate.remote.setDefault")}
                      </Button>
                      <Button
                        size="small"
                        data-pick-mapping={model.id}
                        disabled={rowDisabled}
                        title={disabledTip ?? routeTip}
                        onClick={() => onPickMapping(model)}
                      >
                        {isCrossProto && targetExecProto
                          ? gt("gate.remote.addMappingToProto", {
                              proto: PROTOCOL_SHORT[targetExecProto] ?? targetExecProto,
                            })
                          : gt("gate.remote.addMapping")}
                      </Button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
          {filtered.length > visible.length && (
            <span className="sp-field-hint">
              {gt("gate.remote.truncatedHint", { shown: visible.length, total: filtered.length })}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
