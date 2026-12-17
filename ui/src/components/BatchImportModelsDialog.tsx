import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { GatewayRemoteModel } from "@hikoo-core/ai-law-contracts";
import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import {
  Button,
  Field,
  LightDialog,
  Notice,
  Select,
  StatusBadge,
  useUiBridge,
  useUiLocale,
  type SelectOptionItem,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  PROTOCOL_SHORT,
  collectProviderCachedModels,
  formatGatewayOptionLabel,
  gatewayNameIsDuplicate,
  collectProviderCatalogModels,
  findCatalogModelByIdOrRequest,
  formatGatewayProtocolsShort,
  getProviderEnabledProtocols,
  isCachedModelSafelyRoutable,
  isRemoteModelCompatibleWithProtocol,
  resolveRemoteModelExecutableProtocols,
  type GatewayListItem,
  type VirtualModelDraft,
} from "../gateway-draft.js";
import { gt } from "../i18n.js";

export interface BatchImportModelsDialogProps {
  open: boolean;
  providers: readonly GatewayListItem[];
  existingModelIds: ReadonlySet<string>;
  cachedByProvider: Readonly<Record<string, GatewayRemoteModel[]>>;
  passthroughRouteCount?: number;
  onCacheLoaded?: (providerId: string, models: GatewayRemoteModel[]) => void;
  onClose: () => void;
  onImport: (models: VirtualModelDraft[]) => void;
}

export interface BatchImportCandidateRow {
  id: string;
  upstreamModel: string;
  displayName?: string;
  protocols: GatewayProtocol[];
  contextLength?: number;
  alreadyExists: boolean;
}

export function buildBatchImportCandidates(
  activeProvider: GatewayListItem | undefined,
  remoteModels: readonly GatewayRemoteModel[] | undefined,
  existingModelIds: ReadonlySet<string>,
): { candidates: BatchImportCandidateRow[]; skippedNonExecutableCount: number; skippedUnmappedCount: number } {
  if (!activeProvider) return { candidates: [], skippedNonExecutableCount: 0, skippedUnmappedCount: 0 };
  const byId = new Map<string, BatchImportCandidateRow>();
  const ordered: BatchImportCandidateRow[] = [];
  const remote = remoteModels ?? collectProviderCachedModels(activeProvider) ?? [];
  const declared = collectProviderCatalogModels(activeProvider);
  const countedSkippedCatalogIds = new Set<string>();
  let skippedNonExecutableCount = 0;
  let skippedUnmappedCount = 0;

  for (const m of declared) {
    const upstreamModel = m.requestModel?.trim() || m.id;
    const catalogMatch = findCatalogModelByIdOrRequest(m, remote);
    let effectiveProtocols = m.protocols;
    if (catalogMatch) {
      const execProtos = resolveRemoteModelExecutableProtocols(catalogMatch);
      if (execProtos !== null && execProtos.length === 0) {
        if (!countedSkippedCatalogIds.has(catalogMatch.id)) {
          countedSkippedCatalogIds.add(catalogMatch.id);
          skippedNonExecutableCount += 1;
        }
        continue;
      }
      effectiveProtocols = m.protocols.filter((p) => isRemoteModelCompatibleWithProtocol(catalogMatch, p));
      if (effectiveProtocols.length === 0) {
        if (!countedSkippedCatalogIds.has(catalogMatch.id)) {
          countedSkippedCatalogIds.add(catalogMatch.id);
          skippedUnmappedCount += 1;
        }
        continue;
      }
    }
    const row: BatchImportCandidateRow = {
      id: m.id,
      upstreamModel,
      ...(upstreamModel !== m.id ? { displayName: `→ ${upstreamModel}` } : {}),
      protocols: effectiveProtocols,
      contextLength: m.contextLength,
      alreadyExists: existingModelIds.has(m.id),
    };
    byId.set(m.id, row);
    ordered.push(row);
  }

  const fallbackProtos = getProviderEnabledProtocols(activeProvider);
  for (const rm of remote) {
    const id = rm.id?.trim();
    if (!id) continue;
    const existing = byId.get(id);
    if (existing) {
      if (!existing.displayName && rm.name && rm.name !== id) existing.displayName = rm.name;
      if (existing.contextLength === undefined && rm.contextLength) existing.contextLength = rm.contextLength;
      continue;
    }
    if (countedSkippedCatalogIds.has(id)) continue;
    const execProtos = resolveRemoteModelExecutableProtocols(rm);
    if (execProtos !== null && execProtos.length === 0) {
      countedSkippedCatalogIds.add(id);
      skippedNonExecutableCount += 1;
      continue;
    }
    if (execProtos !== null && !isCachedModelSafelyRoutable(rm, activeProvider)) {
      countedSkippedCatalogIds.add(id);
      skippedUnmappedCount += 1;
      continue;
    }
    const intersection =
      execProtos === null
        ? fallbackProtos
        : execProtos.filter((p) => fallbackProtos.includes(p));
    const resolvedProtocols =
      execProtos === null
        ? fallbackProtos
        : intersection;
    if (resolvedProtocols.length === 0) {
      countedSkippedCatalogIds.add(id);
      skippedUnmappedCount += 1;
      continue;
    }
    const row: BatchImportCandidateRow = {
      id,
      upstreamModel: id,
      ...(rm.name && rm.name !== id ? { displayName: rm.name } : {}),
      protocols: resolvedProtocols,
      ...(rm.contextLength ? { contextLength: rm.contextLength } : {}),
      alreadyExists: existingModelIds.has(id),
    };
    byId.set(id, row);
    ordered.push(row);
  }
  return { candidates: ordered, skippedNonExecutableCount, skippedUnmappedCount };
}

function formatCompactContext(tokens?: number): string | null {
  if (!tokens || tokens <= 0) return null;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(tokens);
}

export function BatchImportModelsDialog({
  open,
  providers,
  existingModelIds,
  cachedByProvider,
  passthroughRouteCount = 0,
  onCacheLoaded,
  onClose,
  onImport,
}: BatchImportModelsDialogProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const idPrefix = useId();
  const [providerId, setProviderId] = useState("");
  const [query, setQuery] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [loadingCache, setLoadingCache] = useState(false);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setProviderId((prev) => (prev && providers.some((p) => p.id === prev) ? prev : (providers[0]?.id ?? "")));
      setQuery("");
      setSelectedIds(new Set());
    }
    wasOpenRef.current = open;
  }, [open, providers]);

  useEffect(() => {
    if (!open) return;
    if (providerId && providers.some((p) => p.id === providerId)) return;
    const fallbackId = providers[0]?.id ?? "";
    if (fallbackId !== providerId) {
      setProviderId(fallbackId);
      setSelectedIds(new Set());
    }
  }, [open, providerId, providers]);

  const activeProvider = useMemo(
    () => providers.find((p) => p.id === providerId) ?? providers[0],
    [providerId, providers],
  );

  useEffect(() => {
    if (!open || !bridge || !activeProvider) return;
    if (cachedByProvider[activeProvider.id] || !activeProvider.cachedModelsMeta) return;
    let alive = true;
    setLoadingCache(true);
    void bridge
      .invoke<GatewayListItem>("gateways.get", { id: activeProvider.id, autoRefresh: false })
      .then((full) => {
        const models = collectProviderCachedModels(full);
        if (!alive || !models) return;
        onCacheLoaded?.(activeProvider.id, models);
      })
      .catch(() => undefined)
      .finally(() => {
        if (alive) setLoadingCache(false);
      });
    return () => {
      alive = false;
    };
  }, [activeProvider, bridge, cachedByProvider, onCacheLoaded, open]);

  const providerOptions = useMemo<SelectOptionItem[]>(
    () =>
      providers.map((p) => {
        const protos = getProviderEnabledProtocols(p);
        const protoText = protos.length > 0 ? formatGatewayProtocolsShort(protos) : "";
        const subTag = p.authMode === "subscription" ? gt("gate.group.route.subTag") : "";
        return {
          value: p.id,
          label: gatewayNameIsDuplicate(providers, p) ? formatGatewayOptionLabel(p, true) : formatGatewayOptionLabel(p),
          description: [subTag, protoText].filter(Boolean).join(" · "),
        };
      }),
    [providers],
  );

  const { candidates, skippedNonExecutableCount, skippedUnmappedCount } = useMemo(
    () =>
      buildBatchImportCandidates(
        activeProvider,
        activeProvider ? cachedByProvider[activeProvider.id] : undefined,
        existingModelIds,
      ),
    [activeProvider, cachedByProvider, existingModelIds],
  );

  const visibleCandidates = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter((c) => `${c.id} ${c.displayName ?? ""}`.toLowerCase().includes(q));
  }, [candidates, query]);

  const selectableVisible = useMemo(
    () => visibleCandidates.filter((c) => !c.alreadyExists),
    [visibleCandidates],
  );

  const toggleId = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSelectAllVisible = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const c of selectableVisible) next.add(c.id);
      return next;
    });
  };

  const handleConfirm = () => {
    if (!activeProvider || selectedIds.size === 0) return;
    const picked = candidates.filter((c) => !c.alreadyExists && selectedIds.has(c.id));
    if (picked.length === 0) return;
    const drafts: VirtualModelDraft[] = picked.map((c) => ({
      id: c.id,
      displayName: c.displayName && !c.displayName.startsWith("→ ") ? c.displayName : "",
      exposed: true,
      strategy: "",
      routes: [{ gatewayId: activeProvider.id, model: c.upstreamModel, enabled: true }],
    }));
    onImport(drafts);
    onClose();
  };

  return (
    <LightDialog
      open={open}
      onClose={onClose}
      size="md"
      title={gt("gate.batch.title")}
      footer={
        <div className="gate-dupmerge-actions">
          <Button size="small" onClick={onClose}>
            {gt("gate.common.cancel")}
          </Button>
          <Button
            size="small"
            variant="primary"
            disabled={selectedIds.size === 0 || !activeProvider}
            data-action="confirm-batch-import"
            onClick={handleConfirm}
          >
            {gt("gate.batch.importConfirm", { count: selectedIds.size })}
          </Button>
        </div>
      }
    >
      <div className="gate-batch-import-body" data-batch-import-dialog="">
        <p className="sp-field-hint" style={{ margin: 0 }}>
          {gt("gate.batch.sub")}
        </p>

        {passthroughRouteCount > 0 && (
          <Notice
            tone="warn"
            title={gt("gate.batch.passthroughWarnTitle")}
            text={gt("gate.batch.passthroughWarnText", { count: passthroughRouteCount })}
          />
        )}

        <Field label={gt("gate.batch.providerLabel")} htmlFor={`${idPrefix}-provider`}>
          <Select
            id={`${idPrefix}-provider`}
            ariaLabel={gt("gate.batch.providerLabel")}
            options={providerOptions}
            value={activeProvider?.id ?? ""}
            onChange={(val) => {
              setProviderId(val);
              setSelectedIds(new Set());
              setQuery("");
            }}
          />
        </Field>

        <div className="gate-batch-import-toolbar">
          <input
            type="search"
            className="sp-input gate-batch-import-search"
            value={query}
            placeholder={gt("gate.batch.searchPh")}
            aria-label={gt("gate.batch.searchPh")}
            onChange={(e) => setQuery(e.target.value)}
          />
          <Button
            size="small"
            variant="quiet"
            disabled={selectableVisible.length === 0}
            onClick={handleSelectAllVisible}
          >
            {gt("gate.batch.selectAll")}
          </Button>
          <Button
            size="small"
            variant="quiet"
            disabled={selectedIds.size === 0}
            onClick={() => setSelectedIds(new Set())}
          >
            {gt("gate.batch.clearSel")}
          </Button>
        </div>

        {loadingCache && <Notice tone="info" text={gt("gate.batch.loadingCache")} />}

        {skippedNonExecutableCount > 0 && (
          <p className="sp-field-hint gate-batch-filtered-hint" data-batch-filtered-non-exec={skippedNonExecutableCount}>
            {gt("gate.batch.filteredNonExecHint", { count: skippedNonExecutableCount })}
          </p>
        )}

        {skippedUnmappedCount > 0 && (
          <p className="sp-field-hint gate-batch-filtered-hint" data-batch-filtered-unmapped={skippedUnmappedCount}>
            {gt("gate.batch.filteredUnmappedHint", { count: skippedUnmappedCount })}
          </p>
        )}

        {visibleCandidates.length === 0 ? (
          <Notice
            tone="info"
            text={
              candidates.length > 0 && query.trim()
                ? gt("gate.batch.noSearchMatch", { query: query.trim() })
                : gt("gate.batch.emptyModels")
            }
          />
        ) : (
          <div className="gate-batch-import-list" role="group" aria-label={gt("gate.batch.title")}>
            {visibleCandidates.map((c) => {
              const checked = c.alreadyExists || selectedIds.has(c.id);
              const ctxText = formatCompactContext(c.contextLength);
              return (
                <label
                  key={c.id}
                  className={`gate-batch-import-row${checked ? " is-selected" : ""}${c.alreadyExists ? " is-existing" : ""}`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={c.alreadyExists}
                    onChange={() => toggleId(c.id)}
                  />
                  <span className="gate-batch-import-main">
                    {c.displayName ? (
                      <>
                        <span className="gate-batch-import-id" title={c.displayName}>
                          {c.displayName}
                        </span>
                        <span className="gate-batch-import-alias sp-mono" title={c.id}>
                          {c.id}
                        </span>
                      </>
                    ) : (
                      <span className="gate-batch-import-id sp-mono" title={c.id}>
                        {c.id}
                      </span>
                    )}
                  </span>
                  <span className="gate-batch-import-badges">
                    {ctxText && <StatusBadge tone="idle" plain>{ctxText}</StatusBadge>}
                    {c.protocols.map((p) => (
                      <StatusBadge key={p} tone="idle" plain>
                        {PROTOCOL_SHORT[p] ?? p}
                      </StatusBadge>
                    ))}
                    {c.alreadyExists && (
                      <StatusBadge tone="ok" plain>
                        {gt("gate.batch.existsTag")}
                      </StatusBadge>
                    )}
                  </span>
                </label>
              );
            })}
          </div>
        )}
      </div>
    </LightDialog>
  );
}
