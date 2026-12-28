import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type ProviderQuotaMode, type QuotaUnit } from "@hikoo-core/ai-law-contracts";
import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import {
  ActionableErrorNotice,
  AdvancedSection,
  Button,
  ConfirmDialog,
  ESCAPE_PRIORITY_POPOVER,
  EmptyState,
  Field,
  LightDialog,
  Notice,
  PaperSegmented,
  ResourceIdField,
  Select,
  StatusBadge,
  dialogStack,
  focusFormField,
  formatVortexError,
  usePaperToast,
  useUiBridge,
  useUiLocale,
  validateHikooIdInput,
  type PaperSegmentedOption,
  type SelectOptionItem,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  GATEWAY_PROTOCOL_ORDER,
  PROTOCOL_SHORT,
  errorText,
  gateErrorOverrides,
  type HeaderRow,
  type LocalAdapterDocument,
  type LocalAdapterGatewayRef,
  type LocalAdapterIssue,
  type LocalAdapterRecord,
  type ProviderAdapterInfo,
} from "../gateway-draft.js";
import { gt } from "../i18n.js";

function localAdapterFieldLabel(path: string): string | undefined {
  const clean = path.replace(/^document\./, "");
  if (clean === "id") return gt("gate.localAdapter.id.label");
  if (clean === "name") return gt("gate.localAdapter.name.label");
  if (clean === "description") return gt("gate.localAdapter.desc.label");
  if (clean === "supportedProtocols") return gt("gate.localAdapter.protos.label");
  if (clean === "defaultUpstreamUrl") return gt("gate.localAdapter.defaultUrl.label");
  if (clean.startsWith("protocolUpstreamUrls")) return gt("gate.localAdapter.advancedEndpoints");
  if (clean.startsWith("regionalEndpoints") && clean.includes(".protocolUpstreamUrls")) {
    return gt("gate.localAdapter.regions.protoUrlsLabel");
  }
  if (clean.startsWith("regionalEndpoints")) return gt("gate.localAdapter.regions.label");
  if (clean === "defaultAuthMode") return gt("gate.localAdapter.authMode.label");
  if (clean === "defaultAuthHeader") return gt("gate.localAdapter.authHeader.label");
  if (clean === "defaultAuthPrefix") return gt("gate.localAdapter.authPrefix.label");
  if (clean.startsWith("defaultHeaders")) return gt("gate.localAdapter.headers.label");
  if (clean === "models.path") return gt("gate.localAdapter.models.path");
  if (clean === "models.style") return gt("gate.localAdapter.models.style");
  if (clean === "consoleUrl") return gt("gate.localAdapter.consoleUrl.label");
  if (clean === "quotaMode") return gt("gate.localAdapter.quotaMode.label");
  if (clean === "quotaQuery.endpoint") return gt("gate.localAdapter.quotaQuery.endpoint");
  if (clean === "quotaQuery.remainingPath") return gt("gate.localAdapter.quotaQuery.remainingPath");
  if (clean === "quotaQuery.limitPath") return gt("gate.localAdapter.quotaQuery.limitPath");
  if (clean === "egressDomains" || clean.startsWith("egressDomains.")) return gt("gate.localAdapter.egress.label");
  return undefined;
}

export type AdapterLibraryLaunchMode =
  | { view: "list" }
  | { view: "create"; onCreatedApply?: "select" | "preset" }
  | { view: "edit"; adapterId: string };

export interface LocalAdapterLibraryDialogProps {
  launch: AdapterLibraryLaunchMode | null;
  adapters: readonly ProviderAdapterInfo[];
  onClose: () => void;
  onAdapterSaved: (record: LocalAdapterRecord, applyMode?: "select" | "preset") => void;
  onAdapterDeleted: (adapterId: string, referencedBy: readonly LocalAdapterGatewayRef[]) => void;
  onIssuesUpdated?: (issues: LocalAdapterIssue[]) => void;
}

interface RegionRow {
  rowKey: string;
  id: string;
  label: string;
  upstreamUrl: string;
  protocolUpstreamUrls: Partial<Record<GatewayProtocol, string>>;
}

let nextRegionRowKey = 1;
function makeRegionRowKey(): string {
  const key = `region-${nextRegionRowKey}`;
  nextRegionRowKey += 1;
  return key;
}

function pickSupportedProtocolUrls(
  urls: Partial<Record<GatewayProtocol, string>> | undefined,
  supportedProtocols: readonly GatewayProtocol[],
): Partial<Record<GatewayProtocol, string>> {
  const out: Partial<Record<GatewayProtocol, string>> = {};
  if (!urls) return out;
  for (const proto of supportedProtocols) {
    const val = urls[proto];
    if (val !== undefined) out[proto] = val;
  }
  return out;
}

function serializeProtocolUrls(
  urls: Partial<Record<GatewayProtocol, string>> | undefined,
  supportedProtocols: readonly GatewayProtocol[],
): Partial<Record<GatewayProtocol, string>> | undefined {
  const out: Partial<Record<GatewayProtocol, string>> = {};
  for (const proto of supportedProtocols) {
    const val = (urls?.[proto] ?? "").trim();
    if (val) out[proto] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function countNonEmptyProtocolUrls(
  urls: Partial<Record<GatewayProtocol, string>> | undefined,
  supportedProtocols: readonly GatewayProtocol[],
): number {
  let count = 0;
  for (const proto of supportedProtocols) {
    if (urls?.[proto]?.trim()) count += 1;
  }
  return count;
}

interface LocalAdapterFormDraft {
  id: string;
  name: string;
  description: string;
  supportedProtocols: GatewayProtocol[];
  defaultUpstreamUrl: string;
  protocolUpstreamUrls: Partial<Record<GatewayProtocol, string>>;
  regionalEndpoints: RegionRow[];
  defaultAuthMode: "api-key" | "none";
  defaultAuthHeader: string;
  defaultAuthPrefix: string;
  defaultAuthPrefixNone: boolean;
  sharedAuthHeader: boolean;
  defaultHeaders: HeaderRow[];
  modelsEnabled: boolean;
  modelsPath: string;
  modelsStyle: "" | "openai" | "anthropic";
  consoleUrl: string;
  quotaMode: ProviderQuotaMode;
  quotaEndpoint: string;
  quotaMethod: "GET" | "POST";
  quotaRemainingPath: string;
  quotaLimitPath: string;
  quotaUnit: QuotaUnit;
  egressDomainsText: string;
}

const PROTOCOL_LABELS: Record<GatewayProtocol, string> = {
  "openai-chat": "OpenAI Chat",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
};

const METHOD_OPTIONS: readonly PaperSegmentedOption<"GET" | "POST">[] = [
  { value: "GET", label: "GET" },
  { value: "POST", label: "POST" },
];

function getRegionRowIdError(
  regions: readonly RegionRow[],
  idx: number,
  submitAttempted: boolean,
  supportedProtocols: readonly GatewayProtocol[],
): string | null {
  const row = regions[idx];
  if (!row) return null;
  const trimmed = row.id.trim();
  const hasProtoUrl = countNonEmptyProtocolUrls(row.protocolUpstreamUrls, supportedProtocols) > 0;
  const rowHasAny = Boolean(trimmed || row.label.trim() || row.upstreamUrl.trim() || hasProtoUrl);
  if (!rowHasAny) return null;
  if (!trimmed && !submitAttempted) return null;
  const otherIds = new Set<string>();
  for (let j = 0; j < regions.length; j += 1) {
    if (j === idx) continue;
    const other = regions[j]?.id.trim().toLowerCase();
    if (other) otherIds.add(other);
  }
  const check = validateHikooIdInput(trimmed, {
    required: rowHasAny,
    existingIds: otherIds,
  });
  return check.valid ? null : check.message;
}

const QUOTA_UNIT_OPTIONS: readonly SelectOptionItem[] = [
  { value: "usd", label: "USD ($)" },
  { value: "cny", label: "CNY (¥)" },
  { value: "credits", label: "Credits" },
  { value: "requests", label: "Requests" },
  { value: "tokens", label: "Tokens" },
  { value: "percent", label: "Percent (%)" },
];

function createEmptyDraft(): LocalAdapterFormDraft {
  return {
    id: "", name: "", description: "",
    supportedProtocols: ["openai-chat"], defaultUpstreamUrl: "", protocolUpstreamUrls: {}, regionalEndpoints: [],
    defaultAuthMode: "api-key", defaultAuthHeader: "", defaultAuthPrefix: "", defaultAuthPrefixNone: false,
    sharedAuthHeader: false, defaultHeaders: [],
    modelsEnabled: true, modelsPath: "", modelsStyle: "",
    consoleUrl: "", quotaMode: "manual-only",
    quotaEndpoint: "", quotaMethod: "GET", quotaRemainingPath: "", quotaLimitPath: "", quotaUnit: "usd",
    egressDomainsText: "",
  };
}

function sameProtocolUrls(
  a: Partial<Record<GatewayProtocol, string>>,
  b: Partial<Record<GatewayProtocol, string>>,
): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<GatewayProtocol>;
  for (const key of keys) {
    if ((a[key] ?? "") !== (b[key] ?? "")) return false;
  }
  return true;
}

export function isLocalAdapterDraftDirty(
  draft: LocalAdapterFormDraft,
  baseline: LocalAdapterFormDraft,
): boolean {
  if (
    draft.id !== baseline.id ||
    draft.name !== baseline.name ||
    draft.description !== baseline.description ||
    draft.defaultUpstreamUrl !== baseline.defaultUpstreamUrl ||
    draft.defaultAuthMode !== baseline.defaultAuthMode ||
    draft.defaultAuthHeader !== baseline.defaultAuthHeader ||
    draft.defaultAuthPrefix !== baseline.defaultAuthPrefix ||
    draft.defaultAuthPrefixNone !== baseline.defaultAuthPrefixNone ||
    draft.sharedAuthHeader !== baseline.sharedAuthHeader ||
    draft.modelsEnabled !== baseline.modelsEnabled ||
    draft.modelsPath !== baseline.modelsPath ||
    draft.modelsStyle !== baseline.modelsStyle ||
    draft.consoleUrl !== baseline.consoleUrl ||
    draft.quotaMode !== baseline.quotaMode ||
    draft.quotaEndpoint !== baseline.quotaEndpoint ||
    draft.quotaMethod !== baseline.quotaMethod ||
    draft.quotaRemainingPath !== baseline.quotaRemainingPath ||
    draft.quotaLimitPath !== baseline.quotaLimitPath ||
    draft.quotaUnit !== baseline.quotaUnit ||
    draft.egressDomainsText !== baseline.egressDomainsText
  ) {
    return true;
  }
  if (
    draft.supportedProtocols.length !== baseline.supportedProtocols.length ||
    draft.supportedProtocols.some((p, idx) => p !== baseline.supportedProtocols[idx])
  ) {
    return true;
  }
  if (!sameProtocolUrls(draft.protocolUpstreamUrls, baseline.protocolUpstreamUrls)) return true;
  if (
    draft.defaultHeaders.length !== baseline.defaultHeaders.length ||
    draft.defaultHeaders.some(
      (h, idx) => h.key !== baseline.defaultHeaders[idx]?.key || h.value !== baseline.defaultHeaders[idx]?.value,
    )
  ) {
    return true;
  }
  if (draft.regionalEndpoints.length !== baseline.regionalEndpoints.length) return true;
  return draft.regionalEndpoints.some((region, idx) => {
    const baseRegion = baseline.regionalEndpoints[idx];
    return (
      !baseRegion ||
      region.id !== baseRegion.id ||
      region.label !== baseRegion.label ||
      region.upstreamUrl !== baseRegion.upstreamUrl ||
      !sameProtocolUrls(region.protocolUpstreamUrls, baseRegion.protocolUpstreamUrls)
    );
  });
}

function draftFromBase(
  src: Pick<
    ProviderAdapterInfo,
    | "description" | "supportedProtocols" | "defaultUpstreamUrl" | "protocolUpstreamUrls"
    | "regionalEndpoints" | "defaultAuthMode" | "defaultAuthHeader" | "defaultAuthPrefix"
    | "sharedAuthHeader" | "defaultHeaders" | "consoleUrl" | "quotaMode"
  >,
  overrides: Partial<LocalAdapterFormDraft>,
): LocalAdapterFormDraft {
  const supportedProtocols: GatewayProtocol[] =
    src.supportedProtocols.length > 0 ? [...src.supportedProtocols] : ["openai-chat"];
  return {
    ...createEmptyDraft(),
    description: src.description ?? "",
    supportedProtocols,
    defaultUpstreamUrl: src.defaultUpstreamUrl ?? "",
    protocolUpstreamUrls: pickSupportedProtocolUrls(src.protocolUpstreamUrls, supportedProtocols),
    regionalEndpoints: (src.regionalEndpoints ?? []).slice(0, 12).map((r) => ({
      rowKey: makeRegionRowKey(),
      id: r.id,
      label: r.label,
      upstreamUrl: r.upstreamUrl,
      protocolUpstreamUrls: pickSupportedProtocolUrls(r.protocolUpstreamUrls, supportedProtocols),
    })),
    defaultAuthMode: src.defaultAuthMode ?? "api-key",
    defaultAuthHeader: src.defaultAuthHeader ?? "",
    defaultAuthPrefix: src.defaultAuthPrefix ?? "",
    defaultAuthPrefixNone: src.defaultAuthPrefix === "",
    sharedAuthHeader: Boolean(src.sharedAuthHeader),
    defaultHeaders: Object.entries(src.defaultHeaders ?? {}).map(([key, value]) => ({ key, value })),
    consoleUrl: src.consoleUrl ?? "",
    quotaMode: src.quotaMode ?? "manual-only",
    ...overrides,
  };
}

export function draftFromDocument(doc: LocalAdapterDocument): LocalAdapterFormDraft {
  return draftFromBase(doc, {
    id: doc.id,
    name: doc.name,
    modelsEnabled: doc.models ? doc.models.enabled : true,
    modelsPath: doc.models?.path ?? "",
    modelsStyle: doc.models?.style ?? "",
    quotaEndpoint: doc.quotaQuery?.endpoint ?? "",
    quotaMethod: doc.quotaQuery?.method ?? "GET",
    quotaRemainingPath: doc.quotaQuery?.remainingPath ?? "",
    quotaLimitPath: doc.quotaQuery?.limitPath ?? "",
    quotaUnit: doc.quotaQuery?.unit ?? "usd",
    egressDomainsText: (doc.egressDomains ?? []).join("\n"),
  });
}

function makeDerivedId(baseId: string, takenIds: ReadonlySet<string>): string {
  const clean = baseId.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 52) || "custom";
  const candidate = `${clean}-custom`;
  if (!takenIds.has(candidate)) return candidate;
  for (let n = 2; n < 1000; n += 1) {
    const next = `${clean}-custom-${n}`.slice(0, 64);
    if (!takenIds.has(next)) return next;
  }
  return `${clean.slice(0, 48)}-${Date.now().toString(36)}`;
}

export function deriveDraftFromBuiltin(
  builtin: ProviderAdapterInfo,
  takenIds: ReadonlySet<string>,
): { draft: LocalAdapterFormDraft; downgradedBalanceApi: boolean } {
  const downgradedBalanceApi = builtin.quotaMode === "balance-api";
  const singleAnthropic = builtin.supportedProtocols.length === 1 && builtin.supportedProtocols[0] === "anthropic-messages";
  return {
    downgradedBalanceApi,
    draft: draftFromBase(builtin, {
      id: makeDerivedId(builtin.id, takenIds),
      name: `${builtin.name} (${gt("gate.adapter.customTag")})`.slice(0, 80),
      modelsEnabled: builtin.capabilities.listModels,
      modelsStyle: singleAnthropic ? "anthropic" : "",
      quotaMode: downgradedBalanceApi ? "manual-only" : (builtin.quotaMode ?? "manual-only"),
      egressDomainsText: (builtin.egress?.domains ?? []).join("\n"),
    }),
  };
}

export function shouldShowRegionProtocolOverrides(
  region: Pick<RegionRow, "protocolUpstreamUrls">,
  supportedProtocols: readonly GatewayProtocol[],
  isExpanded = false,
): boolean {
  return isExpanded || countNonEmptyProtocolUrls(region.protocolUpstreamUrls, supportedProtocols) > 0;
}

export function toggleLocalAdapterDraftProtocol(
  prev: LocalAdapterFormDraft,
  proto: GatewayProtocol,
): LocalAdapterFormDraft {
  const has = prev.supportedProtocols.includes(proto);
  if (has && prev.supportedProtocols.length <= 1) return prev;
  const nextProtos = has
    ? prev.supportedProtocols.filter((p) => p !== proto)
    : GATEWAY_PROTOCOL_ORDER.filter((p) => prev.supportedProtocols.includes(p) || p === proto);
  return { ...prev, supportedProtocols: nextProtos };
}

export function buildDocumentFromDraft(draft: LocalAdapterFormDraft): LocalAdapterDocument {
  const description = draft.description.trim();
  const defaultUpstreamUrl = draft.defaultUpstreamUrl.trim();
  const supportedProtocols = GATEWAY_PROTOCOL_ORDER.filter((p) => draft.supportedProtocols.includes(p));
  const protocolUpstreamUrls = serializeProtocolUrls(draft.protocolUpstreamUrls, supportedProtocols);
  const regionalEndpoints = draft.regionalEndpoints
    .map((r) => {
      const regionProtocolUrls = serializeProtocolUrls(r.protocolUpstreamUrls, supportedProtocols);
      return {
        id: r.id.trim(),
        label: r.label.trim(),
        upstreamUrl: r.upstreamUrl.trim(),
        ...(regionProtocolUrls ? { protocolUpstreamUrls: regionProtocolUrls } : {}),
      };
    })
    .filter((r) => Boolean(r.id || r.label || r.upstreamUrl || r.protocolUpstreamUrls));
  const defaultHeaders: Record<string, string> = {};
  for (const row of draft.defaultHeaders) {
    const key = row.key.trim();
    if (!key && !row.value.trim()) continue;
    defaultHeaders[key] = row.value;
  }
  const modelsPath = draft.modelsPath.trim();
  const models = !draft.modelsEnabled
    ? { enabled: false }
    : modelsPath || draft.modelsStyle
      ? { enabled: true, ...(modelsPath ? { path: modelsPath } : {}), ...(draft.modelsStyle ? { style: draft.modelsStyle } : {}) }
      : undefined;
  const consoleUrl = draft.consoleUrl.trim();
  const quotaLimitPath = draft.quotaLimitPath.trim();
  const egressDomains = draft.egressDomainsText.split(/[\s,，\r\n]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  const isKeyAuth = draft.defaultAuthMode === "api-key";
  const authHeader = draft.defaultAuthHeader.trim();
  return {
    specVersion: "1",
    id: draft.id.trim(),
    name: draft.name.trim(),
    ...(description ? { description } : {}),
    supportedProtocols,
    ...(defaultUpstreamUrl ? { defaultUpstreamUrl } : {}),
    ...(protocolUpstreamUrls ? { protocolUpstreamUrls } : {}),
    ...(regionalEndpoints.length > 0 ? { regionalEndpoints } : {}),
    defaultAuthMode: draft.defaultAuthMode,
    ...(isKeyAuth && authHeader ? { defaultAuthHeader: authHeader } : {}),
    ...(isKeyAuth && draft.defaultAuthPrefixNone
      ? { defaultAuthPrefix: "" }
      : isKeyAuth && draft.defaultAuthPrefix !== ""
        ? { defaultAuthPrefix: draft.defaultAuthPrefix }
        : {}),
    ...(isKeyAuth && draft.sharedAuthHeader ? { sharedAuthHeader: true } : {}),
    ...(Object.keys(defaultHeaders).length > 0 ? { defaultHeaders } : {}),
    ...(models ? { models } : {}),
    quotaMode: draft.quotaMode,
    ...(consoleUrl ? { consoleUrl } : {}),
    ...(draft.quotaMode === "balance-api"
      ? {
          quotaQuery: {
            endpoint: draft.quotaEndpoint.trim(),
            method: draft.quotaMethod,
            remainingPath: draft.quotaRemainingPath.trim(),
            ...(quotaLimitPath ? { limitPath: quotaLimitPath } : {}),
            unit: draft.quotaUnit,
          },
        }
      : {}),
    ...(egressDomains.length > 0 ? { egressDomains } : {}),
  };
}

function quotaModeLabel(mode?: ProviderQuotaMode): string {
  if (mode === "balance-api") return gt("gate.adapter.quota.balanceApi");
  if (mode === "rate-limit-headers") return gt("gate.adapter.quota.rateHeaders");
  return gt("gate.adapter.quota.manualOnly");
}

export function LocalAdapterLibraryDialog({
  launch,
  adapters,
  onClose,
  onAdapterSaved,
  onAdapterDeleted,
  onIssuesUpdated,
}: LocalAdapterLibraryDialogProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const idPrefix = useId();
  const open = Boolean(launch);

  const [records, setRecords] = useState<LocalAdapterRecord[]>([]);
  const [issues, setIssues] = useState<LocalAdapterIssue[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<unknown>(null);

  const [mode, setMode] = useState<"list" | "create" | "edit">("list");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<LocalAdapterFormDraft>(() => createEmptyDraft());
  const [baselineDraft, setBaselineDraft] = useState<LocalAdapterFormDraft>(() => createEmptyDraft());
  const [pendingLeave, setPendingLeave] = useState<"close" | "list" | null>(null);
  const [derivedNotice, setDerivedNotice] = useState<string | null>(null);
  const [deriveOpen, setDeriveOpen] = useState(false);
  const [deriveQuery, setDeriveQuery] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [expandedRegionProtos, setExpandedRegionProtos] = useState<Record<string, boolean>>({});

  const [saving, setSaving] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [formResetTick, setFormResetTick] = useState(0);

  const [deleteTarget, setDeleteTarget] = useState<LocalAdapterRecord | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadSeqRef = useRef(0);
  const applyModeRef = useRef<"select" | "preset" | undefined>(undefined);
  const derivePanelRef = useRef<HTMLDivElement | null>(null);
  const deriveSearchRef = useRef<HTMLInputElement | null>(null);
  const formDirty = mode !== "list" && isLocalAdapterDraftDirty(draft, baselineDraft);

  const showFormError = useCallback(
    (message: string, fieldId?: string) => {
      toast.push({ tone: "error", text: message });
      if (fieldId) focusFormField(fieldId);
    },
    [toast],
  );

  const builtinAdapters = useMemo(
    () => adapters.filter((a) => a.source !== "local" && a.source !== "plugin"),
    [adapters],
  );
  const builtinIdSet = useMemo(() => new Set(builtinAdapters.map((a) => a.id)), [builtinAdapters]);
  const takenIds = useMemo(() => {
    const set = new Set<string>(builtinIdSet);
    for (const rec of records) set.add(rec.document.id);
    return set;
  }, [builtinIdSet, records]);

  const filteredBuiltins = useMemo(() => {
    const q = deriveQuery.trim().toLocaleLowerCase();
    if (!q) return builtinAdapters;
    return builtinAdapters.filter((a) =>
      `${a.name} ${a.id} ${a.defaultUpstreamUrl ?? ""}`.toLocaleLowerCase().includes(q),
    );
  }, [builtinAdapters, deriveQuery]);

  const loadLocalList = useCallback(async () => {
    if (!bridge) return null;
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const res = await bridge.invoke<{ adapters: LocalAdapterRecord[]; issues: LocalAdapterIssue[] }>(
        "gateways.adapters.listLocal",
        {},
      );
      if (seq !== loadSeqRef.current) return null;
      const nextAdapters = Array.isArray(res?.adapters) ? res.adapters : [];
      const nextIssues = Array.isArray(res?.issues) ? res.issues : [];
      setRecords(nextAdapters);
      setIssues(nextIssues);
      onIssuesUpdated?.(nextIssues);
      return nextAdapters;
    } catch (err) {
      if (seq !== loadSeqRef.current) return null;
      setLoadError(err);
      return null;
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [bridge, onIssuesUpdated]);

  const openForm = useCallback(
    (nextMode: "create" | "edit", nextDraft: LocalAdapterFormDraft, nextEditingId: string | null, notice?: string | null) => {
      setMode(nextMode);
      setEditingId(nextEditingId);
      setDraft(nextDraft);
      setBaselineDraft(nextDraft);
      setPendingLeave(null);
      setDerivedNotice(notice ?? null);
      setDeriveOpen(false);
      setDeriveQuery("");
      setSubmitAttempted(false);
      setFormResetTick((n) => n + 1);
      const nextExpandedRegionProtos: Record<string, boolean> = {};
      for (const region of nextDraft.regionalEndpoints) {
        if (countNonEmptyProtocolUrls(region.protocolUpstreamUrls, nextDraft.supportedProtocols) > 0) {
          nextExpandedRegionProtos[region.rowKey] = true;
        }
      }
      setExpandedRegionProtos(nextExpandedRegionProtos);
      setAdvancedOpen(
        countNonEmptyProtocolUrls(nextDraft.protocolUpstreamUrls, nextDraft.supportedProtocols) > 0 ||
          nextDraft.regionalEndpoints.length > 0,
      );
    },
    [],
  );

  const enterCreate = useCallback(
    (initial?: LocalAdapterFormDraft, notice?: string | null) => openForm("create", initial ?? createEmptyDraft(), null, notice),
    [openForm],
  );

  const enterEdit = useCallback(
    (record: LocalAdapterRecord) => openForm("edit", draftFromDocument(record.document), record.document.id),
    [openForm],
  );

  const resetToList = useCallback(() => {
    setMode("list");
    setEditingId(null);
    setPendingLeave(null);
    setDeriveOpen(false);
    setDeriveQuery("");
    setSubmitAttempted(false);
    setDerivedNotice(null);
  }, []);

  useEffect(() => {
    if (!launch) {
      loadSeqRef.current += 1;
      setDeleteTarget(null);
      setPendingLeave(null);
      setDeriveOpen(false);
      setDeriveQuery("");
      setSubmitAttempted(false);
      setDerivedNotice(null);
      applyModeRef.current = undefined;
      return;
    }
    applyModeRef.current = launch.view === "create" ? launch.onCreatedApply : undefined;
    if (launch.view === "create") {
      enterCreate();
      void loadLocalList();
      return;
    }
    if (launch.view === "list") {
      resetToList();
      void loadLocalList();
      return;
    }
    resetToList();
    void loadLocalList().then((loaded) => {
      const found = loaded?.find((r) => r.document.id === launch.adapterId);
      if (found) enterEdit(found);
    });
  }, [enterCreate, enterEdit, launch, loadLocalList, resetToList]);

  useLayoutEffect(() => {
    if (!open || !deriveOpen) return;
    return dialogStack.registerEscapeInterceptor(
      () => derivePanelRef.current,
      () => {
        const dialogEl = derivePanelRef.current?.closest<HTMLElement>('[role="dialog"]');
        setDeriveOpen(false);
        setDeriveQuery("");
        window.requestAnimationFrame(() => {
          dialogEl?.querySelector<HTMLElement>('[data-action="derive-builtin-adapter"]')?.focus({ preventScroll: true });
        });
        return true;
      },
      ESCAPE_PRIORITY_POPOVER,
    );
  }, [open, deriveOpen]);

  useEffect(() => {
    if (!open || !deriveOpen) return;
    window.requestAnimationFrame(() => {
      deriveSearchRef.current?.focus({ preventScroll: true });
    });
  }, [open, deriveOpen]);

  const requestCloseDialog = useCallback(() => {
    if (saving || deleting) return;
    if (formDirty) {
      setPendingLeave("close");
      return;
    }
    onClose();
  }, [deleting, formDirty, onClose, saving]);

  const requestBackToList = useCallback(() => {
    if (saving || deleting) return;
    if (formDirty) {
      setPendingLeave("list");
      return;
    }
    resetToList();
  }, [deleting, formDirty, resetToList, saving]);

  const patchDraft = <K extends keyof LocalAdapterFormDraft>(key: K, value: LocalAdapterFormDraft[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
  };

  const mutateDraft = (fn: (prev: LocalAdapterFormDraft) => LocalAdapterFormDraft) => {
    setDraft(fn);
  };

  const updateRegion = (idx: number, patch: Partial<RegionRow>) =>
    mutateDraft((prev) => ({
      ...prev,
      regionalEndpoints: prev.regionalEndpoints.map((r, i) => (i === idx ? { ...r, ...patch } : r)),
    }));

  const updateRegionProtoUrl = (idx: number, proto: GatewayProtocol, value: string) =>
    mutateDraft((prev) => ({
      ...prev,
      regionalEndpoints: prev.regionalEndpoints.map((r, i) =>
        i === idx ? { ...r, protocolUpstreamUrls: { ...r.protocolUpstreamUrls, [proto]: value } } : r,
      ),
    }));

  const updateHeader = (idx: number, patch: Partial<HeaderRow>) =>
    mutateDraft((prev) => ({
      ...prev,
      defaultHeaders: prev.defaultHeaders.map((h, i) => (i === idx ? { ...h, ...patch } : h)),
    }));

  const authModeOptions = useMemo<readonly PaperSegmentedOption<"api-key" | "none">[]>(
    () => [
      { value: "api-key", label: gt("gate.localAdapter.authMode.apiKey") },
      { value: "none", label: gt("gate.localAdapter.authMode.none") },
    ],
    [locale],
  );

  const modelStyleOptions = useMemo<readonly SelectOptionItem[]>(
    () => [
      { value: "", label: gt("gate.localAdapter.models.styleAuto") },
      { value: "openai", label: gt("gate.localAdapter.models.styleOpenai") },
      { value: "anthropic", label: gt("gate.localAdapter.models.styleAnthropic") },
    ],
    [locale],
  );

  const quotaModeOptions = useMemo<readonly SelectOptionItem[]>(
    () => [
      { value: "manual-only", label: gt("gate.localAdapter.quotaMode.manual") },
      { value: "rate-limit-headers", label: gt("gate.localAdapter.quotaMode.headers") },
      { value: "balance-api", label: gt("gate.localAdapter.quotaMode.balance") },
    ],
    [locale],
  );

  const handleToggleProtocol = (proto: GatewayProtocol) => {
    const exists = draft.supportedProtocols.includes(proto);
    if (exists && draft.supportedProtocols.length <= 1) return;
    mutateDraft((prev) => toggleLocalAdapterDraftProtocol(prev, proto));
  };

  const handlePickDerive = (builtin: ProviderAdapterInfo) => {
    const { draft: nextDraft, downgradedBalanceApi } = deriveDraftFromBuiltin(builtin, takenIds);
    enterCreate(
      nextDraft,
      downgradedBalanceApi ? gt("gate.localAdapter.deriveQuotaNote", { name: builtin.name }) : null,
    );
  };

  const handleSaveForm = async () => {
    if (!bridge || saving) return;
    setSubmitAttempted(true);
    if (!draft.name.trim()) return showFormError(gt("gate.localAdapter.err.nameRequired"), `${idPrefix}-name`);
    const id = draft.id.trim();
    if (mode === "create") {
      if (builtinIdSet.has(id)) return showFormError(gt("gate.localAdapter.err.idBuiltin"), `${idPrefix}-id`);
      const idCheck = validateHikooIdInput(draft.id, { required: true, existingIds: takenIds });
      if (!idCheck.valid) return showFormError(idCheck.message, `${idPrefix}-id`);
    }
    for (let idx = 0; idx < draft.regionalEndpoints.length; idx += 1) {
      const regionErr = getRegionRowIdError(draft.regionalEndpoints, idx, true, draft.supportedProtocols);
      if (regionErr) {
        setAdvancedOpen(true);
        toast.push({ tone: "error", text: regionErr });
        window.requestAnimationFrame(() => focusFormField(`${idPrefix}-region-id-${idx}`));
        return;
      }
      if (!draft.regionalEndpoints[idx].upstreamUrl.trim()) {
        setAdvancedOpen(true);
        const msg = gt("gate.localAdapter.err.regionUrlRequired", { n: idx + 1 });
        toast.push({ tone: "error", text: msg });
        window.requestAnimationFrame(() => focusFormField(`${idPrefix}-region-url-${idx}`));
        return;
      }
    }
    if (draft.quotaMode === "balance-api") {
      if (!draft.quotaEndpoint.trim()) {
        return showFormError(gt("gate.localAdapter.err.quotaQueryRequired"), `${idPrefix}-qep`);
      }
      if (!draft.quotaRemainingPath.trim()) {
        return showFormError(gt("gate.localAdapter.err.quotaQueryRequired"), `${idPrefix}-qrem`);
      }
    }

    const doc = buildDocumentFromDraft(draft);
    setSaving(true);
    try {
      const res = await bridge.invoke<{ adapter: LocalAdapterRecord }>("gateways.adapters.save", {
        id: mode === "edit" && editingId ? editingId : id,
        document: doc,
        create: mode === "create",
      });
      const saved = res.adapter;
      toast.push({
        tone: "ok",
        text: gt("gate.localAdapter.toastSaved", { name: saved.document.name }),
        sound: false,
      });
      const pendingApply = mode === "create" ? applyModeRef.current : undefined;
      onAdapterSaved(saved, pendingApply);
      if (pendingApply) {
        onClose();
      } else {
        await loadLocalList();
        resetToList();
      }
    } catch (err) {
      showFormError(formatVortexError(err, gateErrorOverrides(), { fieldLabels: localAdapterFieldLabel }));
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!bridge || !deleteTarget || deleting) return;
    const target = deleteTarget;
    setDeleting(true);
    try {
      const res = await bridge.invoke<{
        removed: true;
        id: string;
        referencedBy: LocalAdapterGatewayRef[];
      }>("gateways.adapters.delete", { id: target.document.id });
      setDeleteTarget(null);
      toast.push({
        tone: "ok",
        text: gt("gate.localAdapter.toastDeleted", { name: target.document.name }),
        sound: false,
      });
      onAdapterDeleted(res.id ?? target.document.id, res.referencedBy ?? target.referencedBy);
      await loadLocalList();
    } catch (err) {
      setDeleteTarget(null);
      toast.push({ tone: "error", text: errorText(err) });
    } finally {
      setDeleting(false);
    }
  };

  const dialogTitle =
    mode === "create"
      ? gt("gate.localAdapter.titleCreate")
      : mode === "edit" && editingId
        ? gt("gate.localAdapter.titleEdit", { id: editingId })
        : gt("gate.localAdapter.titleList");

  const dialogFooter =
    mode === "list" ? (
      <Button size="small" onClick={requestCloseDialog}>
        {gt("gate.common.close")}
      </Button>
    ) : (
      <>
        <Button
          size="small"
          disabled={saving}
          onClick={() => {
            if (applyModeRef.current && mode === "create") requestCloseDialog();
            else requestBackToList();
          }}
        >
          {gt("gate.common.cancel")}
        </Button>
        <Button
          size="small"
          variant="primary"
          busy={saving}
          data-action="save-local-adapter"
          onClick={() => void handleSaveForm()}
        >
          {gt("gate.localAdapter.saveBtn")}
        </Button>
      </>
    );

  const derivePicker = deriveOpen ? (
    <div ref={derivePanelRef} className="gate-lad-derive-panel" data-derive-picker="true">
      <input
        ref={deriveSearchRef}
        type="search"
        className="sp-input gate-lad-derive-search"
        value={deriveQuery}
        placeholder={gt("gate.localAdapter.deriveSearchPh")}
        aria-label={gt("gate.localAdapter.deriveSearchPh")}
        onChange={(e) => setDeriveQuery(e.target.value)}
      />
      {filteredBuiltins.length === 0 ? (
        <p className="gate-lad-muted">{gt("gate.localAdapter.deriveEmpty")}</p>
      ) : (
        <div className="gate-lad-derive-grid">
          {filteredBuiltins.map((builtin) => (
            <button
              key={builtin.id}
              type="button"
              className="gate-lad-derive-item"
              data-derive-id={builtin.id}
              onClick={() => handlePickDerive(builtin)}
            >
              <span className="gate-lad-derive-name">{builtin.name}</span>
              <span className="gate-lad-derive-id sp-mono">{builtin.id}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  ) : null;

  return (
    <>
      <LightDialog
        open={open}
        onClose={requestCloseDialog}
        closeOnBackdrop
        size="lg"
        busy={saving || deleting}
        eyebrow={gt("gate.localAdapter.eyebrow")}
        title={dialogTitle}
        footer={dialogFooter}
        className="gate-local-adapter-dialog"
      >
        {mode === "list" ? (
          <div className="gate-lad-body" data-local-adapter-view="list">
            <div className="gate-lad-head-bar">
              <p className="gate-lad-intro">{gt("gate.localAdapter.intro")}</p>
              <div className="gate-lad-head-actions">
                <Button
                  size="small"
                  variant="default"
                  data-action="derive-builtin-adapter"
                  onClick={() => {
                    setDeriveOpen((v) => !v);
                    setDeriveQuery("");
                  }}
                >
                  {gt("gate.localAdapter.deriveBtn")}
                </Button>
                <Button
                  size="small"
                  variant="primary"
                  data-action="new-local-adapter"
                  data-drawer-autofocus=""
                  onClick={() => enterCreate()}
                >
                  <svg className="icon" aria-hidden="true"><use href="#i-plus" /></svg>
                  <span>{gt("gate.localAdapter.newBtn")}</span>
                </Button>
              </div>
            </div>

            {derivePicker}

            {loadError != null && (
              <ActionableErrorNotice
                error={loadError}
                overrides={gateErrorOverrides()}
                onRetry={() => void loadLocalList()}
              />
            )}

            {issues.length > 0 && (
              <Notice
                tone="warn"
                title={gt("gate.localAdapter.issuesTitle", { count: issues.length })}
                text={issues.map((i) => `${i.file} (${i.code}): ${i.message}`).join("；")}
              />
            )}

            {loading && records.length === 0 ? (
              <p className="gate-lad-muted">{gt("gate.localAdapter.loading")}</p>
            ) : records.length === 0 ? (
              <EmptyState
                center
                title={gt("gate.localAdapter.emptyTitle")}
                text={gt("gate.localAdapter.emptyText")}
              />
            ) : (
              <div className="gate-lad-list">
                {records.map((rec) => {
                  const doc = rec.document;
                  const refCount = rec.referencedBy.length;
                  const egressCount = doc.egressDomains?.length ?? 0;
                  return (
                    <div key={doc.id} className="gate-lad-card" data-local-adapter-id={doc.id}>
                      <div className="gate-lad-card-main">
                        <div className="gate-lad-card-head">
                          <span className="gate-lad-card-name">{doc.name}</span>
                          <span className="gate-adapter-source-pill">{gt("gate.adapter.localTag")}</span>
                          <span className="gate-lad-card-id sp-mono">{doc.id}</span>
                        </div>
                        {doc.description && <p className="gate-lad-card-desc">{doc.description}</p>}
                        <div className="gate-lad-card-meta">
                          <span className="gate-lad-meta-pill">
                            {doc.supportedProtocols.map((p) => PROTOCOL_SHORT[p] ?? p).join(" / ")}
                          </span>
                          <span className="gate-lad-meta-pill">{quotaModeLabel(doc.quotaMode)}</span>
                          <span
                            className="gate-lad-meta-url sp-mono"
                            title={doc.defaultUpstreamUrl || gt("gate.localAdapter.noDefaultUrl")}
                          >
                            {doc.defaultUpstreamUrl || gt("gate.localAdapter.noDefaultUrl")}
                          </span>
                          {egressCount > 0 && (
                            <span className="gate-lad-meta-pill">
                              {gt("gate.localAdapter.egressCount", { count: egressCount })}
                            </span>
                          )}
                          {refCount > 0 && (
                            <StatusBadge tone="ok">
                              <span
                                title={rec.referencedBy.map((r) => `${r.name} (${r.id})`).join(", ")}
                                className="gate-lad-tabular"
                              >
                                {gt("gate.localAdapter.refCount", { count: refCount })}
                              </span>
                            </StatusBadge>
                          )}
                        </div>
                      </div>
                      <div className="gate-lad-card-actions">
                        <Button size="small" data-action="edit-local-adapter" onClick={() => enterEdit(rec)}>
                          {gt("gate.localAdapter.editBtn")}
                        </Button>
                        <Button
                          size="small"
                          variant="quiet"
                          data-action="delete-local-adapter"
                          onClick={() => setDeleteTarget(rec)}
                        >
                          {gt("gate.localAdapter.deleteBtn")}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <div className="gate-lad-body" data-local-adapter-view={mode}>
            <div className="gate-lad-form-nav">
              <Button size="small" variant="quiet" disabled={saving} onClick={requestBackToList}>
                ← {gt("gate.localAdapter.backToList")}
              </Button>
              {mode === "create" && (
                <Button
                  size="small"
                  variant="quiet"
                  disabled={saving}
                  data-action="derive-builtin-adapter"
                  onClick={() => {
                    setDeriveOpen((v) => !v);
                    setDeriveQuery("");
                  }}
                >
                  {gt("gate.localAdapter.deriveBtn")}
                </Button>
              )}
            </div>

            {mode === "create" && derivePicker}

            {derivedNotice && <Notice tone="info" text={derivedNotice} />}

            {/* Section 1: Identity & Protocol Endpoints */}
            <section className="gate-lad-section">
              <h3 className="gate-lad-section-title">{gt("gate.localAdapter.sec1.title")}</h3>
              <div className="sp-form">
                <div className="sp-form-row">
                  <Field
                    label={gt("gate.localAdapter.name.label")}
                    htmlFor={`${idPrefix}-name`}
                    required
                    error={submitAttempted && !draft.name.trim() ? gt("gate.localAdapter.err.nameRequired") : undefined}
                    reserveMessageSlot
                  >
                    <input
                      id={`${idPrefix}-name`}
                      name="adapterName"
                      className="sp-input"
                      value={draft.name}
                      aria-invalid={Boolean(submitAttempted && !draft.name.trim()) || undefined}
                      data-drawer-autofocus=""
                      placeholder={gt("gate.localAdapter.name.ph")}
                      onChange={(e) => patchDraft("name", e.target.value)}
                    />
                  </Field>
                  <ResourceIdField
                    id={`${idPrefix}-id`}
                    name="adapterId"
                    label={gt("gate.localAdapter.id.label")}
                    value={draft.id}
                    onChange={(nextId) => patchDraft("id", nextId)}
                    sourceName={mode === "create" ? draft.name : undefined}
                    fallbackPrefix="adapter"
                    existingIds={mode === "create" ? takenIds : undefined}
                    externalError={
                      mode === "create" && builtinIdSet.has(draft.id.trim())
                        ? gt("gate.localAdapter.err.idBuiltin")
                        : undefined
                    }
                    required={mode === "create"}
                    readOnly={mode === "edit"}
                    showEmptyError={submitAttempted}
                    hint={mode === "create" ? gt("gate.localAdapter.id.hint") : undefined}
                    placeholder={gt("gate.localAdapter.id.ph")}
                    resetKey={`${mode}:${editingId ?? "new"}:${formResetTick}`}
                    reserveMessageSlot={2}
                  />
                </div>

                <Field label={gt("gate.localAdapter.desc.label")} htmlFor={`${idPrefix}-desc`}>
                  <input
                    id={`${idPrefix}-desc`}
                    name="adapterDescription"
                    className="sp-input"
                    value={draft.description}
                    placeholder={gt("gate.localAdapter.desc.ph")}
                    onChange={(e) => patchDraft("description", e.target.value)}
                  />
                </Field>

                <Field label={gt("gate.localAdapter.protos.label")} required>
                  <div className="gate-lad-proto-chips" role="group" aria-label={gt("gate.localAdapter.protos.label")}>
                    {GATEWAY_PROTOCOL_ORDER.map((proto) => {
                      const active = draft.supportedProtocols.includes(proto);
                      return (
                        <button
                          key={proto}
                          type="button"
                          className={`gate-lad-proto-chip${active ? " is-active" : ""}`}
                          aria-pressed={active}
                          data-proto-chip={proto}
                          onClick={() => handleToggleProtocol(proto)}
                        >
                          <span className={`gate-proto-dot${active ? " is-enabled" : ""}`} aria-hidden="true" />
                          <span>{PROTOCOL_LABELS[proto]}</span>
                        </button>
                      );
                    })}
                  </div>
                </Field>

                <Field
                  label={gt("gate.localAdapter.defaultUrl.label")}
                  htmlFor={`${idPrefix}-url`}
                  hint={gt("gate.localAdapter.defaultUrl.hint")}
                  reserveMessageSlot
                >
                  <input
                    id={`${idPrefix}-url`}
                    name="defaultUpstreamUrl"
                    className="sp-input sp-input--mono"
                    value={draft.defaultUpstreamUrl}
                    placeholder={gt("gate.localAdapter.defaultUrl.ph")}
                    onChange={(e) => patchDraft("defaultUpstreamUrl", e.target.value)}
                  />
                </Field>

                <AdvancedSection
                  id={`${idPrefix}-advanced-endpoints`}
                  title={gt("gate.localAdapter.advancedEndpoints")}
                  open={advancedOpen}
                  onOpenChange={setAdvancedOpen}
                  summaryItems={[
                    ...(countNonEmptyProtocolUrls(draft.protocolUpstreamUrls, draft.supportedProtocols) > 0 ||
                    draft.regionalEndpoints.some(
                      (r) => countNonEmptyProtocolUrls(r.protocolUpstreamUrls, draft.supportedProtocols) > 0,
                    )
                      ? [{ key: "protoUrls", label: gt("gate.adv.sum.protoUrls") }]
                      : []),
                    ...(draft.regionalEndpoints.length > 0
                      ? [{ key: "regions", label: gt("gate.adv.sum.regions", { count: draft.regionalEndpoints.length }) }]
                      : []),
                  ]}
                >
                  <div className="gate-lad-details-body">
                    {draft.supportedProtocols.map((proto) => {
                      const pUrl = draft.protocolUpstreamUrls[proto] ?? "";
                      return (
                        <Field
                          key={proto}
                          label={gt("gate.localAdapter.protoUrl.label", { proto: PROTOCOL_SHORT[proto] ?? proto })}
                          htmlFor={`${idPrefix}-purl-${proto}`}
                          reserveMessageSlot
                        >
                          <input
                            id={`${idPrefix}-purl-${proto}`}
                            className="sp-input sp-input--mono"
                            value={pUrl}
                            placeholder={draft.defaultUpstreamUrl || gt("gate.localAdapter.defaultUrl.ph")}
                            onChange={(e) =>
                              mutateDraft((prev) => ({
                                ...prev,
                                protocolUpstreamUrls: { ...prev.protocolUpstreamUrls, [proto]: e.target.value },
                              }))
                            }
                          />
                        </Field>
                      );
                    })}

                    <div className="gate-lad-subblock">
                      <div className="gate-lad-subblock-head">
                        <span className="sp-field-label">{gt("gate.localAdapter.regions.label")}</span>
                        {draft.regionalEndpoints.length < 12 && (
                          <Button
                            size="small"
                            variant="quiet"
                            onClick={() =>
                              mutateDraft((prev) => ({
                                ...prev,
                                regionalEndpoints: [
                                  ...prev.regionalEndpoints,
                                  { rowKey: makeRegionRowKey(), id: "", label: "", upstreamUrl: "", protocolUpstreamUrls: {} },
                                ],
                              }))
                            }
                          >
                            {gt("gate.localAdapter.regions.add")}
                          </Button>
                        )}
                      </div>
                      {draft.regionalEndpoints.map((region, idx) => {
                        const regionErr = getRegionRowIdError(
                          draft.regionalEndpoints,
                          idx,
                          submitAttempted,
                          draft.supportedProtocols,
                        );
                        const regionIdInput = `${idPrefix}-region-id-${idx}`;
                        const regionMsgId = `${regionIdInput}-msg`;
                        const regionProtoCount = countNonEmptyProtocolUrls(
                          region.protocolUpstreamUrls,
                          draft.supportedProtocols,
                        );
                        const regionProtoOpen = Boolean(expandedRegionProtos[region.rowKey]);
                        const showRegionProtoSection = shouldShowRegionProtocolOverrides(
                          region,
                          draft.supportedProtocols,
                          regionProtoOpen,
                        );
                        const regionDisplayName = region.label.trim() || region.id.trim() || `#${idx + 1}`;
                        return (
                          <div key={region.rowKey} className="gate-lad-region-item" data-invalid={regionErr ? "true" : undefined}>
                            <div className="gate-lad-region-row">
                              <input
                                id={regionIdInput}
                                className="sp-input sp-input--mono"
                                value={region.id}
                                placeholder={gt("gate.localAdapter.regions.idPh")}
                                aria-label={gt("gate.localAdapter.regions.idPh")}
                                aria-invalid={regionErr ? "true" : undefined}
                                aria-describedby={regionMsgId}
                                onChange={(e) => updateRegion(idx, { id: e.target.value })}
                              />
                              <input
                                className="sp-input"
                                value={region.label}
                                placeholder={gt("gate.localAdapter.regions.labelPh")}
                                aria-label={gt("gate.localAdapter.regions.labelPh")}
                                onChange={(e) => updateRegion(idx, { label: e.target.value })}
                              />
                              <input
                                id={`${idPrefix}-region-url-${idx}`}
                                className="sp-input sp-input--mono"
                                value={region.upstreamUrl}
                                placeholder={gt("gate.localAdapter.regions.urlPh")}
                                aria-label={gt("gate.localAdapter.regions.urlPh")}
                                onChange={(e) => updateRegion(idx, { upstreamUrl: e.target.value })}
                              />
                              <Button
                                size="small"
                                variant="quiet"
                                iconOnly
                                aria-label={gt("gate.common.remove")}
                                onClick={() => {
                                  setExpandedRegionProtos((prev) => {
                                    if (!prev[region.rowKey]) return prev;
                                    const next = { ...prev };
                                    delete next[region.rowKey];
                                    return next;
                                  });
                                  mutateDraft((prev) => ({
                                    ...prev,
                                    regionalEndpoints: prev.regionalEndpoints.filter((_, i) => i !== idx),
                                  }));
                                }}
                              >
                                <svg className="icon" aria-hidden="true"><use href="#i-trash" /></svg>
                              </Button>
                            </div>
                            {showRegionProtoSection && (
                              <div className="gate-lad-region-protos" data-region-proto-section={idx}>
                                <button
                                  type="button"
                                  className={`gate-lad-region-protos-toggle${regionProtoOpen ? " is-open" : ""}`}
                                  aria-expanded={regionProtoOpen}
                                  data-region-proto-toggle={idx}
                                  onClick={() =>
                                    setExpandedRegionProtos((prev) => ({
                                      ...prev,
                                      [region.rowKey]: !prev[region.rowKey],
                                    }))
                                  }
                                >
                                  <svg
                                    className="gate-lad-region-protos-chevron"
                                    viewBox="0 0 12 12"
                                    width="12"
                                    height="12"
                                    fill="none"
                                    stroke="currentColor"
                                    strokeWidth="1.5"
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    aria-hidden="true"
                                  >
                                    <path d="M4.25 2.75 7.75 6l-3.5 3.25" />
                                  </svg>
                                  <span>
                                    {regionProtoCount > 0
                                      ? gt("gate.localAdapter.regions.protoUrlsToggleCount", { count: regionProtoCount })
                                      : gt("gate.localAdapter.regions.protoUrlsLabel")}
                                  </span>
                                </button>
                                {regionProtoOpen && (
                                  <div className="gate-lad-region-protos-grid">
                                    {draft.supportedProtocols.map((proto) => {
                                      const inputId = `${idPrefix}-region-${idx}-purl-${proto}`;
                                      const protoLabel = PROTOCOL_SHORT[proto] ?? proto;
                                      return (
                                        <div key={proto} className="gate-lad-region-proto-row">
                                          <label htmlFor={inputId} className="gate-lad-region-proto-label">
                                            {protoLabel}
                                          </label>
                                          <input
                                            id={inputId}
                                            className="sp-input sp-input--mono"
                                            value={region.protocolUpstreamUrls[proto] ?? ""}
                                            placeholder={
                                              region.upstreamUrl.trim() || gt("gate.localAdapter.regions.protoUrlPh")
                                            }
                                            aria-label={gt("gate.localAdapter.regions.protoUrlAria", {
                                              region: regionDisplayName,
                                              proto: protoLabel,
                                            })}
                                            data-region-proto-url={`${idx}:${proto}`}
                                            onChange={(e) => updateRegionProtoUrl(idx, proto, e.target.value)}
                                          />
                                        </div>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>
                            )}
                            <p
                              id={regionMsgId}
                              className={`sp-field-slot sp-field-slot--1 ${regionErr ? "sp-field-error" : "sp-field-slot--empty"}`}
                              data-state={regionErr ? "error" : "empty"}
                              aria-live="polite"
                              aria-atomic="true"
                              title={regionErr ?? undefined}
                            >
                              {regionErr}
                            </p>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </AdvancedSection>
              </div>
            </section>

            {/* Section 2: Auth & Default Headers */}
            <section className="gate-lad-section">
              <h3 className="gate-lad-section-title">{gt("gate.localAdapter.sec2.title")}</h3>
              <div className="sp-form">
                <Field label={gt("gate.localAdapter.authMode.label")}>
                  <PaperSegmented
                    options={authModeOptions}
                    value={draft.defaultAuthMode}
                    ariaLabel={gt("gate.localAdapter.authMode.label")}
                    size="small"
                    onChange={(val) => patchDraft("defaultAuthMode", val)}
                  />
                </Field>

                {draft.defaultAuthMode === "api-key" && (
                  <>
                    <div className="sp-form-row">
                      <Field label={gt("gate.localAdapter.authHeader.label")} htmlFor={`${idPrefix}-ah`}>
                        <input
                          id={`${idPrefix}-ah`}
                          className="sp-input sp-input--mono"
                          value={draft.defaultAuthHeader}
                          placeholder={gt("gate.localAdapter.authHeader.ph")}
                          onChange={(e) => patchDraft("defaultAuthHeader", e.target.value)}
                        />
                      </Field>
                      <div className="sp-field">
                        <label className="sp-field-label" htmlFor={`${idPrefix}-ap`}>
                          {gt("gate.localAdapter.authPrefix.label")}
                        </label>
                        <input
                          id={`${idPrefix}-ap`}
                          className="sp-input sp-input--mono"
                          value={draft.defaultAuthPrefixNone ? "" : draft.defaultAuthPrefix}
                          disabled={draft.defaultAuthPrefixNone}
                          placeholder={gt("gate.localAdapter.authPrefix.ph")}
                          onChange={(e) => patchDraft("defaultAuthPrefix", e.target.value)}
                        />
                        <label className="sp-check gate-lad-check-inline">
                          <input
                            type="checkbox"
                            checked={draft.defaultAuthPrefixNone}
                            onChange={(e) => patchDraft("defaultAuthPrefixNone", e.target.checked)}
                          />
                          <span>{gt("gate.localAdapter.authPrefix.none")}</span>
                        </label>
                      </div>
                    </div>

                    <label className="sp-check">
                      <input
                        type="checkbox"
                        checked={draft.sharedAuthHeader}
                        onChange={(e) => patchDraft("sharedAuthHeader", e.target.checked)}
                      />
                      <span>{gt("gate.localAdapter.sharedAuth")}</span>
                    </label>
                  </>
                )}

                <div className="gate-lad-subblock">
                  <div className="gate-lad-subblock-head">
                    <span className="sp-field-label">{gt("gate.localAdapter.headers.label")}</span>
                    {draft.defaultHeaders.length < 24 && (
                      <Button
                        size="small"
                        variant="quiet"
                        onClick={() =>
                          mutateDraft((prev) => ({
                            ...prev,
                            defaultHeaders: [...prev.defaultHeaders, { key: "", value: "" }],
                          }))
                        }
                      >
                        {gt("gate.localAdapter.headers.add")}
                      </Button>
                    )}
                  </div>
                  <p className="gate-lad-hint">{gt("gate.localAdapter.headers.hint")}</p>
                  {draft.defaultHeaders.map((row, idx) => (
                    <div key={idx} className="gate-lad-kv-row">
                      <input
                        id={`${idPrefix}-hdr-key-${idx}`}
                        className="sp-input sp-input--mono"
                        value={row.key}
                        placeholder={gt("gate.localAdapter.headers.keyPh")}
                        aria-label={gt("gate.localAdapter.headers.keyPh")}
                        onChange={(e) => updateHeader(idx, { key: e.target.value })}
                      />
                      <input
                        className="sp-input sp-input--mono"
                        value={row.value}
                        placeholder={gt("gate.localAdapter.headers.valPh")}
                        aria-label={gt("gate.localAdapter.headers.valPh")}
                        onChange={(e) => updateHeader(idx, { value: e.target.value })}
                      />
                      <Button
                        size="small"
                        variant="quiet"
                        iconOnly
                        aria-label={gt("gate.common.remove")}
                        onClick={() =>
                          mutateDraft((prev) => ({
                            ...prev,
                            defaultHeaders: prev.defaultHeaders.filter((_, i) => i !== idx),
                          }))
                        }
                      >
                        <svg className="icon" aria-hidden="true"><use href="#i-trash" /></svg>
                      </Button>
                    </div>
                  ))}
                </div>
              </div>
            </section>

            {/* Section 3: Models & Quota */}
            <section className="gate-lad-section">
              <h3 className="gate-lad-section-title">{gt("gate.localAdapter.sec3.title")}</h3>
              <div className="sp-form">
                <label className="sp-check">
                  <input
                    type="checkbox"
                    checked={draft.modelsEnabled}
                    onChange={(e) => patchDraft("modelsEnabled", e.target.checked)}
                  />
                  <span>{gt("gate.localAdapter.models.enabled")}</span>
                </label>

                {draft.modelsEnabled && (
                  <div className="sp-form-row">
                    <Field
                      label={gt("gate.localAdapter.models.path")}
                      htmlFor={`${idPrefix}-mpath`}
                      reserveMessageSlot
                    >
                      <input
                        id={`${idPrefix}-mpath`}
                        className="sp-input sp-input--mono"
                        value={draft.modelsPath}
                        placeholder="/models"
                        onChange={(e) => patchDraft("modelsPath", e.target.value)}
                      />
                    </Field>
                    <Field label={gt("gate.localAdapter.models.style")} htmlFor={`${idPrefix}-mstyle`}>
                      <Select
                        id={`${idPrefix}-mstyle`}
                        ariaLabel={gt("gate.localAdapter.models.style")}
                        options={modelStyleOptions}
                        value={draft.modelsStyle}
                        onChange={(value) => patchDraft("modelsStyle", value as "" | "openai" | "anthropic")}
                      />
                    </Field>
                  </div>
                )}

                <div className="sp-form-row">
                  <Field label={gt("gate.localAdapter.quotaMode.label")} htmlFor={`${idPrefix}-qmode`}>
                    <Select
                      id={`${idPrefix}-qmode`}
                      ariaLabel={gt("gate.localAdapter.quotaMode.label")}
                      options={quotaModeOptions}
                      value={draft.quotaMode}
                      onChange={(value) => patchDraft("quotaMode", value as ProviderQuotaMode)}
                    />
                  </Field>
                  <Field
                    label={gt("gate.localAdapter.consoleUrl.label")}
                    htmlFor={`${idPrefix}-curl`}
                    reserveMessageSlot
                  >
                    <input
                      id={`${idPrefix}-curl`}
                      className="sp-input sp-input--mono"
                      value={draft.consoleUrl}
                      placeholder={gt("gate.localAdapter.consoleUrl.ph")}
                      onChange={(e) => patchDraft("consoleUrl", e.target.value)}
                    />
                  </Field>
                </div>

                {draft.quotaMode === "balance-api" && (
                  <div className="gate-lad-quota-box" data-quota-query-fields="true">
                    <Field
                      label={gt("gate.localAdapter.quotaQuery.endpoint")}
                      htmlFor={`${idPrefix}-qep`}
                      required
                      error={submitAttempted && !draft.quotaEndpoint.trim() ? gt("gate.localAdapter.err.quotaQueryRequired") : undefined}
                      reserveMessageSlot
                      hint={gt("gate.localAdapter.quotaQuery.endpointHint")}
                    >
                      <input
                        id={`${idPrefix}-qep`}
                        className="sp-input sp-input--mono"
                        value={draft.quotaEndpoint}
                        aria-invalid={submitAttempted && !draft.quotaEndpoint.trim() ? "true" : undefined}
                        placeholder={gt("gate.localAdapter.quotaQuery.endpointPh")}
                        onChange={(e) => patchDraft("quotaEndpoint", e.target.value)}
                      />
                    </Field>
                    <div className="sp-form-row">
                      <Field label={gt("gate.localAdapter.quotaQuery.method")}>
                        <PaperSegmented
                          options={METHOD_OPTIONS}
                          value={draft.quotaMethod}
                          ariaLabel={gt("gate.localAdapter.quotaQuery.method")}
                          size="small"
                          onChange={(val) => patchDraft("quotaMethod", val)}
                        />
                      </Field>
                      <Field label={gt("gate.localAdapter.quotaQuery.unit")} htmlFor={`${idPrefix}-qunit`}>
                        <Select
                          id={`${idPrefix}-qunit`}
                          ariaLabel={gt("gate.localAdapter.quotaQuery.unit")}
                          options={QUOTA_UNIT_OPTIONS}
                          value={draft.quotaUnit}
                          onChange={(value) => patchDraft("quotaUnit", value as QuotaUnit)}
                        />
                      </Field>
                    </div>
                    <div className="sp-form-row">
                      <Field
                        label={gt("gate.localAdapter.quotaQuery.remainingPath")}
                        htmlFor={`${idPrefix}-qrem`}
                        required
                        error={submitAttempted && !draft.quotaRemainingPath.trim() ? gt("gate.localAdapter.err.quotaQueryRequired") : undefined}
                        reserveMessageSlot
                      >
                        <input
                          id={`${idPrefix}-qrem`}
                          className="sp-input sp-input--mono"
                          value={draft.quotaRemainingPath}
                          aria-invalid={submitAttempted && !draft.quotaRemainingPath.trim() ? "true" : undefined}
                          placeholder={gt("gate.localAdapter.quotaQuery.remainingPh")}
                          onChange={(e) => patchDraft("quotaRemainingPath", e.target.value)}
                        />
                      </Field>
                      <Field
                        label={gt("gate.localAdapter.quotaQuery.limitPath")}
                        htmlFor={`${idPrefix}-qlim`}
                        reserveMessageSlot
                      >
                        <input
                          id={`${idPrefix}-qlim`}
                          className="sp-input sp-input--mono"
                          value={draft.quotaLimitPath}
                          placeholder={gt("gate.localAdapter.quotaQuery.limitPh")}
                          onChange={(e) => patchDraft("quotaLimitPath", e.target.value)}
                        />
                      </Field>
                    </div>
                  </div>
                )}
              </div>
            </section>

            {/* Section 4: Egress Domains */}
            <section className="gate-lad-section">
              <h3 className="gate-lad-section-title">{gt("gate.localAdapter.sec4.title")}</h3>
              <div className="sp-form">
                <Field
                  label={gt("gate.localAdapter.egress.label")}
                  htmlFor={`${idPrefix}-egress`}
                  hint={gt("gate.localAdapter.egress.hint")}
                  reserveMessageSlot
                >
                  <textarea
                    id={`${idPrefix}-egress`}
                    className="sp-input sp-input--mono gate-lad-textarea"
                    rows={3}
                    value={draft.egressDomainsText}
                    placeholder={gt("gate.localAdapter.egress.ph")}
                    onChange={(e) => patchDraft("egressDomainsText", e.target.value)}
                  />
                </Field>
              </div>
            </section>
          </div>
        )}
      </LightDialog>

      <ConfirmDialog
        open={Boolean(pendingLeave)}
        title={mode === "create" ? gt("gate.discard.titleCreate") : gt("gate.discard.titleEdit")}
        text={mode === "create" ? gt("gate.discard.textCreate") : gt("gate.localAdapter.discardTextEdit")}
        confirmLabel={pendingLeave === "close" ? gt("gate.discard.confirmCreate") : gt("gate.discard.confirmEdit")}
        cancelLabel={gt("gate.discard.cancel")}
        danger
        onCancel={() => setPendingLeave(null)}
        onConfirm={() => {
          const action = pendingLeave;
          setPendingLeave(null);
          if (action === "close") onClose();
          else if (action === "list") resetToList();
        }}
      />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={gt("gate.localAdapter.deleteTitle")}
        confirmLabel={gt("gate.localAdapter.deleteConfirm")}
        cancelLabel={gt("gate.common.cancel")}
        danger
        busy={deleting}
        onCancel={() => {
          if (!deleting) setDeleteTarget(null);
        }}
        onConfirm={() => void handleConfirmDelete()}
        text={
          deleteTarget ? (
            <div className="gate-lad-delete-body" data-local-adapter-delete="true">
              <p>
                {gt("gate.localAdapter.deleteText", {
                  name: deleteTarget.document.name,
                  id: deleteTarget.document.id,
                })}
              </p>
              {deleteTarget.referencedBy.length > 0 && (
                <Notice
                  tone="warn"
                  text={gt("gate.localAdapter.deleteRefWarn", {
                    count: deleteTarget.referencedBy.length,
                    list: deleteTarget.referencedBy.map((r) => `${r.name} (${r.id})`).join("、"),
                  })}
                />
              )}
            </div>
          ) : null
        }
      />
    </>
  );
}
