import { useEffect, useMemo, useRef, useState } from "react";
import type { GatewayProtocol, GatewayRemoteModel } from "@hikoo-core/ai-law-contracts";
import { Button, Notice, useUiBridge, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import type { GatewayCachedModels, GatewayModelListResult } from "../../../src/contract.js";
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
  draftSignature: string;
  canPersistCache: boolean;
  initialCache?: GatewayCachedModels;
  collectDraft: () => DraftGatewayPayload;
  onModelsFetched: (cached: GatewayCachedModels) => void;
  onPickDefault: (modelId: string) => void;
  onPickMapping: (modelId: string, contextLength?: number, maxOutputTokens?: number) => void;
  onStatus: (text: string, isError?: boolean) => void;
}

interface PanelNotice {
  tone: "ok" | "error";
  title: string;
  text: string;
}

const MAX_RENDERED_MODELS = 120;

export function RemoteModelsPanel({
  gatewayKey,
  protocol,
  draftSignature,
  canPersistCache,
  initialCache,
  collectDraft,
  onModelsFetched,
  onPickDefault,
  onPickMapping,
  onStatus,
}: RemoteModelsPanelProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const [models, setModels] = useState<GatewayRemoteModel[]>(canPersistCache ? (initialCache?.models ?? []) : []);
  const [fetchedAt, setFetchedAt] = useState<string | null>(canPersistCache ? (initialCache?.fetchedAt ?? null) : null);
  const [adapterId, setAdapterId] = useState<string | null>(canPersistCache ? (initialCache?.adapterId ?? null) : null);
  const [isDraftPreview, setIsDraftPreview] = useState(false);
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<PanelNotice | null>(null);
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
    setNotice(null);
    setSearch("");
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

  const filtered = useMemo(() => {
    const q = search.trim().toLocaleLowerCase();
    if (!q) return models;
    return models.filter((m) => `${m.id} ${m.name ?? ""} ${m.ownedBy ?? ""}`.toLocaleLowerCase().includes(q));
  }, [models, search]);

  const visible = filtered.slice(0, MAX_RENDERED_MODELS);

  const handleRefresh = async () => {
    if (!bridge || busy) return;
    const gen = ++generationRef.current;
    const persistable = canPersistCache;
    setBusy(true);
    setNotice(null);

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
        setNotice({ tone: "error", title: gt("gate.remote.failTitle"), text: summary.message });
        onStatus(gt("gate.remote.failStatus", { reason: summary.badge }), true);
        return;
      }

      const nextFetchedAt = result.fetchedAt ?? new Date().toISOString();
      setModels(result.models);
      setFetchedAt(nextFetchedAt);
      setAdapterId(result.adapterId);
      setIsDraftPreview(!persistable);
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
      setNotice({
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
      setNotice({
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
      : gt("gate.remote.metaEmptyDraft");

  return (
    <div className="gate-remote-models">
      <div className="gate-remote-models-head">
        <Button
          size="small"
          data-action="fetch-models"
          busy={busy}
          onClick={() => void handleRefresh()}
        >
          <svg className="icon" aria-hidden="true"><use href="#i-refresh" /></svg>
          <span>{busy ? gt("gate.remote.fetching") : gt("gate.remote.fetchBtn")}</span>
        </Button>
        <span className="gate-remote-models-meta" id="gate-remote-models-meta">{metaText}</span>
      </div>

      {notice && (
        <div id="gate-models-notice" aria-live="polite">
          <Notice tone={notice.tone} title={notice.title} text={notice.text} />
        </div>
      )}

      {models.length > 0 && (
        <div className="gate-remote-models-body">
          <input
            className="sp-input sp-input--mono"
            id="gate-remote-models-search"
            value={search}
            placeholder={gt("gate.remote.searchPh")}
            onChange={(event) => setSearch(event.target.value)}
          />
          <div className="gate-remote-models-list">
            {visible.length === 0 ? (
              <p className="sld-list-empty">{gt("gate.remote.noMatch", { query: search })}</p>
            ) : (
              visible.map((model) => {
                const extras = [
                  model.name,
                  model.contextLength ? `${Math.round(model.contextLength / 1000)}k ctx` : undefined,
                  model.maxOutputTokens ? `${Math.round(model.maxOutputTokens / 1000)}k out` : undefined,
                  model.ownedBy,
                ].filter(Boolean).join(" · ");
                return (
                  <div className="gate-remote-model-row" key={model.id}>
                    <div className="gate-remote-model-info">
                      <span className="gate-remote-model-id sp-selectable">{model.id}</span>
                      {extras && <span className="gate-remote-model-sub">{extras}</span>}
                    </div>
                    <div className="gate-remote-model-actions">
                      <Button size="small" data-pick-default={model.id} onClick={() => onPickDefault(model.id)}>
                        {gt("gate.remote.setDefault")}
                      </Button>
                      <Button size="small" data-pick-mapping={model.id} onClick={() => onPickMapping(model.id, model.contextLength, model.maxOutputTokens)}>
                        {gt("gate.remote.addMapping")}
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
