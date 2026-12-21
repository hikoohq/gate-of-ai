import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { type ProviderQuotaMode, type QuotaUnit } from "@hikoo-core/ai-law-contracts";
import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import {
  ActionableErrorNotice,
  Button,
  ConfirmDialog,
  EmptyState,
  Field,
  LightDialog,
  Notice,
  PaperSegmented,
  ResourceIdField,
  Select,
  StatusBadge,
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
import {
  isValidAdapterEgressDomain,
  isValidAdapterHttpUrl,
  isValidAdapterQuotaEndpoint,
  isValidAdapterQuotaPath,
  isValidAdapterRelativePath,
  parseCustomRoutePatterns,
  routePatternPreview,
} from "../gate-validation.js";
import { gt } from "../i18n.js";

function localAdapterFieldLabel(path: string): string | undefined {
  const clean = path.replace(/^document\./, "");
  if (clean === "id") return gt("gate.localAdapter.id.label");
  if (clean === "name") return gt("gate.localAdapter.name.label");
  if (clean === "description") return gt("gate.localAdapter.desc.label");
  if (clean === "supportedProtocols") return gt("gate.localAdapter.protos.label");
  if (clean === "defaultUpstreamUrl") return gt("gate.localAdapter.defaultUrl.label");
  if (clean.startsWith("protocolUpstreamUrls")) return gt("gate.localAdapter.advancedEndpoints");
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
  id: string;
  label: string;
  upstreamUrl: string;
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

const HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FORBIDDEN_DEFAULT_HEADERS = new Set([
  "authorization", "x-api-key", "cookie",
  "host", "content-length", "transfer-encoding", "connection", "keep-alive",
  "te", "trailer", "upgrade", "proxy-authorization", "proxy-connection",
  "proxy-authenticate", "forwarded", "via", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto",
  "__proto__", "prototype", "constructor",
  "managementkey", "management_key", "management-key",
  "apikey", "api_key", "api-key", "secret", "secretkey", "secret_key",
  "token", "password", "accesstoken", "access_token", "bearertoken", "bearer_token",
  "authtoken", "auth_token", "privatekey", "private_key", "credentials",
  "proxypassword", "proxy_password", "proxy-password", "proxyauth", "proxy_auth", "proxy-auth",
  "refreshtoken", "refresh_token", "refresh-token", "oauthtoken", "oauth_token", "oauth-token",
]);

function validateDefaultHeaders(draft: LocalAdapterFormDraft): { message: string; rowIdx: number } | null {
  const authHeader = draft.defaultAuthMode === "api-key" ? draft.defaultAuthHeader.trim().toLowerCase() : "";
  const seen = new Set<string>();
  const forbidden: string[] = [];
  let forbiddenIdx = -1;
  const invalid: string[] = [];
  let invalidIdx = -1;
  const duplicates: string[] = [];
  let dupIdx = -1;
  for (let idx = 0; idx < draft.defaultHeaders.length; idx += 1) {
    const row = draft.defaultHeaders[idx];
    const key = row.key.trim();
    if (!key) {
      if (row.value.trim()) return { message: gt("gate.localAdapter.err.emptyHeaderKey"), rowIdx: idx };
      continue;
    }
    const lower = key.toLowerCase();
    if (FORBIDDEN_DEFAULT_HEADERS.has(lower) || (authHeader && lower === authHeader)) {
      if (forbiddenIdx < 0) forbiddenIdx = idx;
      forbidden.push(key);
      continue;
    }
    if (!HEADER_TOKEN_RE.test(key)) {
      if (invalidIdx < 0) invalidIdx = idx;
      invalid.push(key);
      continue;
    }
    if (seen.has(lower)) {
      if (dupIdx < 0) dupIdx = idx;
      duplicates.push(key);
    } else {
      seen.add(lower);
    }
  }
  if (forbidden.length > 0) {
    return { message: gt("gate.localAdapter.err.forbiddenHeader", { keys: forbidden.join(", ") }), rowIdx: forbiddenIdx };
  }
  if (invalid.length > 0) {
    return { message: gt("gate.localAdapter.err.invalidHeader", { keys: invalid.join(", ") }), rowIdx: invalidIdx };
  }
  if (duplicates.length > 0) {
    return { message: gt("gate.localAdapter.err.dupHeader", { keys: duplicates.join(", ") }), rowIdx: dupIdx };
  }
  return null;
}

function getRegionRowIdError(
  regions: readonly RegionRow[],
  idx: number,
  submitAttempted: boolean,
): string | null {
  const row = regions[idx];
  if (!row) return null;
  const trimmed = row.id.trim();
  const rowHasAny = Boolean(trimmed || row.label.trim() || row.upstreamUrl.trim());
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

function draftFromBase(
  src: Pick<
    ProviderAdapterInfo,
    | "description" | "supportedProtocols" | "defaultUpstreamUrl" | "protocolUpstreamUrls"
    | "regionalEndpoints" | "defaultAuthMode" | "defaultAuthHeader" | "defaultAuthPrefix"
    | "sharedAuthHeader" | "defaultHeaders" | "consoleUrl" | "quotaMode"
  >,
  overrides: Partial<LocalAdapterFormDraft>,
): LocalAdapterFormDraft {
  return {
    ...createEmptyDraft(),
    description: src.description ?? "",
    supportedProtocols: src.supportedProtocols.length > 0 ? [...src.supportedProtocols] : ["openai-chat"],
    defaultUpstreamUrl: src.defaultUpstreamUrl ?? "",
    protocolUpstreamUrls: { ...(src.protocolUpstreamUrls ?? {}) },
    regionalEndpoints: (src.regionalEndpoints ?? []).slice(0, 12).map((r) => ({
      id: r.id, label: r.label, upstreamUrl: r.upstreamUrl,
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

function draftFromDocument(doc: LocalAdapterDocument): LocalAdapterFormDraft {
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

function deriveDraftFromBuiltin(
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

function buildDocumentFromDraft(draft: LocalAdapterFormDraft): LocalAdapterDocument {
  const description = draft.description.trim();
  const defaultUpstreamUrl = draft.defaultUpstreamUrl.trim();
  const supportedProtocols = GATEWAY_PROTOCOL_ORDER.filter((p) => draft.supportedProtocols.includes(p));
  const protocolUpstreamUrls: Partial<Record<GatewayProtocol, string>> = {};
  for (const proto of supportedProtocols) {
    const val = (draft.protocolUpstreamUrls[proto] ?? "").trim();
    if (val) protocolUpstreamUrls[proto] = val;
  }
  const regionalEndpoints = draft.regionalEndpoints
    .map((r) => ({ id: r.id.trim(), label: r.label.trim(), upstreamUrl: r.upstreamUrl.trim() }))
    .filter((r) => r.id || r.label || r.upstreamUrl);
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
    ...(Object.keys(protocolUpstreamUrls).length > 0 ? { protocolUpstreamUrls } : {}),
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
  const [formDirty, setFormDirty] = useState(false);
  const [derivedNotice, setDerivedNotice] = useState<string | null>(null);
  const [deriveOpen, setDeriveOpen] = useState(false);
  const [deriveQuery, setDeriveQuery] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const [saving, setSaving] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [formResetTick, setFormResetTick] = useState(0);

  const [deleteTarget, setDeleteTarget] = useState<LocalAdapterRecord | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadSeqRef = useRef(0);
  const applyModeRef = useRef<"select" | "preset" | undefined>(undefined);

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
      setFormDirty(false);
      setDerivedNotice(notice ?? null);
      setDeriveOpen(false);
      setDeriveQuery("");
      setSubmitAttempted(false);
      setFormResetTick((n) => n + 1);
      setAdvancedOpen(
        Object.values(nextDraft.protocolUpstreamUrls).some((v) => Boolean(v?.trim())) ||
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
    setFormDirty(false);
    setSubmitAttempted(false);
    setDerivedNotice(null);
  }, []);

  useEffect(() => {
    if (!launch) {
      loadSeqRef.current += 1;
      setDeleteTarget(null);
      setDeriveOpen(false);
      setDeriveQuery("");
      setFormDirty(false);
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

  const patchDraft = <K extends keyof LocalAdapterFormDraft>(key: K, value: LocalAdapterFormDraft[K]) => {
    setFormDirty(true);
    setDraft((prev) => ({ ...prev, [key]: value }));
  };

  const mutateDraft = (fn: (prev: LocalAdapterFormDraft) => LocalAdapterFormDraft) => {
    setFormDirty(true);
    setDraft(fn);
  };

  const updateRegion = (idx: number, patch: Partial<RegionRow>) =>
    mutateDraft((prev) => ({
      ...prev,
      regionalEndpoints: prev.regionalEndpoints.map((r, i) => (i === idx ? { ...r, ...patch } : r)),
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
    mutateDraft((prev) => {
      const has = prev.supportedProtocols.includes(proto);
      if (has && prev.supportedProtocols.length <= 1) return prev;
      const nextProtos = has
        ? prev.supportedProtocols.filter((p) => p !== proto)
        : GATEWAY_PROTOCOL_ORDER.filter((p) => prev.supportedProtocols.includes(p) || p === proto);
      return { ...prev, supportedProtocols: nextProtos };
    });
  };

  const handlePickDerive = (builtin: ProviderAdapterInfo) => {
    const { draft: nextDraft, downgradedBalanceApi } = deriveDraftFromBuiltin(builtin, takenIds);
    enterCreate(
      nextDraft,
      downgradedBalanceApi ? gt("gate.localAdapter.deriveQuotaNote", { name: builtin.name }) : null,
    );
  };

  const defaultUrlError = useMemo(() => {
    void locale;
    if (!draft.defaultUpstreamUrl.trim()) return undefined;
    return isValidAdapterHttpUrl(draft.defaultUpstreamUrl)
      ? undefined
      : gt("gate.localAdapter.err.invalidUpstreamUrl");
  }, [draft.defaultUpstreamUrl, locale]);

  const modelsPathError = useMemo(() => {
    void locale;
    if (!draft.modelsEnabled || !draft.modelsPath.trim()) return undefined;
    return isValidAdapterRelativePath(draft.modelsPath)
      ? undefined
      : gt("gate.localAdapter.err.invalidModelsPath");
  }, [draft.modelsEnabled, draft.modelsPath, locale]);

  const consoleUrlError = useMemo(() => {
    void locale;
    if (!draft.consoleUrl.trim()) return undefined;
    return isValidAdapterHttpUrl(draft.consoleUrl, { httpsOnly: true, allowQuery: true })
      ? undefined
      : gt("gate.localAdapter.err.invalidConsoleUrl");
  }, [draft.consoleUrl, locale]);

  const quotaEndpointError = useMemo(() => {
    void locale;
    if (draft.quotaMode !== "balance-api") return undefined;
    if (!draft.quotaEndpoint.trim()) {
      return submitAttempted ? gt("gate.localAdapter.err.quotaQueryRequired") : undefined;
    }
    return isValidAdapterQuotaEndpoint(draft.quotaEndpoint)
      ? undefined
      : gt("gate.localAdapter.err.invalidQuotaEndpoint");
  }, [draft.quotaEndpoint, draft.quotaMode, locale, submitAttempted]);

  const quotaRemainingError = useMemo(() => {
    void locale;
    if (draft.quotaMode !== "balance-api") return undefined;
    if (!draft.quotaRemainingPath.trim()) {
      return submitAttempted ? gt("gate.localAdapter.err.quotaQueryRequired") : undefined;
    }
    return isValidAdapterQuotaPath(draft.quotaRemainingPath)
      ? undefined
      : gt("gate.localAdapter.err.invalidQuotaPath");
  }, [draft.quotaMode, draft.quotaRemainingPath, locale, submitAttempted]);

  const quotaLimitError = useMemo(() => {
    void locale;
    if (draft.quotaMode !== "balance-api" || !draft.quotaLimitPath.trim()) return undefined;
    return isValidAdapterQuotaPath(draft.quotaLimitPath)
      ? undefined
      : gt("gate.localAdapter.err.invalidQuotaPath");
  }, [draft.quotaLimitPath, draft.quotaMode, locale]);

  const egressDomainsError = useMemo(() => {
    void locale;
    const raw = draft.egressDomainsText.trim();
    if (!raw) return undefined;
    const items = parseCustomRoutePatterns(raw);
    const invalid = items
      .filter((item) => !isValidAdapterEgressDomain(item))
      .map((item) => routePatternPreview(item));
    if (invalid.length === 0) return undefined;
    return gt("gate.localAdapter.err.invalidEgressDomains", { items: invalid.slice(0, 4).join("、") });
  }, [draft.egressDomainsText, locale]);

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
    if (defaultUrlError) {
      return showFormError(defaultUrlError, `${idPrefix}-url`);
    }
    for (const proto of draft.supportedProtocols) {
      const pUrl = (draft.protocolUpstreamUrls[proto] ?? "").trim();
      if (pUrl && !isValidAdapterHttpUrl(pUrl)) {
        setAdvancedOpen(true);
        const msg = gt("gate.localAdapter.err.invalidUpstreamUrl");
        toast.push({ tone: "error", text: msg });
        window.requestAnimationFrame(() => focusFormField(`${idPrefix}-purl-${proto}`));
        return;
      }
    }
    for (let idx = 0; idx < draft.regionalEndpoints.length; idx += 1) {
      const regionErr = getRegionRowIdError(draft.regionalEndpoints, idx, true);
      if (regionErr) {
        setAdvancedOpen(true);
        toast.push({ tone: "error", text: regionErr });
        const targetId = `${idPrefix}-region-id-${idx}`;
        window.requestAnimationFrame(() => focusFormField(targetId));
        return;
      }
      const rUrl = draft.regionalEndpoints[idx].upstreamUrl.trim();
      if (!rUrl || !isValidAdapterHttpUrl(rUrl)) {
        setAdvancedOpen(true);
        const msg = gt("gate.localAdapter.err.regionUrlRequired", { n: idx + 1 });
        toast.push({ tone: "error", text: msg });
        window.requestAnimationFrame(() => focusFormField(`${idPrefix}-region-url-${idx}`));
        return;
      }
    }
    const headerErr = validateDefaultHeaders(draft);
    if (headerErr) return showFormError(headerErr.message, `${idPrefix}-hdr-key-${headerErr.rowIdx}`);
    if (modelsPathError) return showFormError(modelsPathError, `${idPrefix}-mpath`);
    if (consoleUrlError) return showFormError(consoleUrlError, `${idPrefix}-curl`);
    if (draft.quotaMode === "balance-api") {
      if (!draft.quotaEndpoint.trim()) {
        return showFormError(gt("gate.localAdapter.err.quotaQueryRequired"), `${idPrefix}-qep`);
      }
      if (!isValidAdapterQuotaEndpoint(draft.quotaEndpoint)) {
        return showFormError(gt("gate.localAdapter.err.invalidQuotaEndpoint"), `${idPrefix}-qep`);
      }
      if (!draft.quotaRemainingPath.trim()) {
        return showFormError(gt("gate.localAdapter.err.quotaQueryRequired"), `${idPrefix}-qrem`);
      }
      if (!isValidAdapterQuotaPath(draft.quotaRemainingPath)) {
        return showFormError(gt("gate.localAdapter.err.invalidQuotaPath"), `${idPrefix}-qrem`);
      }
      if (quotaLimitError) {
        return showFormError(quotaLimitError, `${idPrefix}-qlim`);
      }
    }
    if (egressDomainsError) {
      return showFormError(egressDomainsError, `${idPrefix}-egress`);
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
      <Button size="small" onClick={onClose}>
        {gt("gate.common.close")}
      </Button>
    ) : (
      <>
        <Button
          size="small"
          disabled={saving}
          onClick={() => {
            if (applyModeRef.current && mode === "create") onClose();
            else resetToList();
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
    <div className="gate-lad-derive-panel" data-derive-picker="true">
      <input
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
        onClose={onClose}
        closeOnBackdrop={!(mode !== "list" && formDirty)}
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
              <Button size="small" variant="quiet" disabled={saving} onClick={resetToList}>
                ← {gt("gate.localAdapter.backToList")}
              </Button>
              {mode === "create" && (
                <Button
                  size="small"
                  variant="quiet"
                  disabled={saving}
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
                  error={defaultUrlError}
                  reserveMessageSlot
                >
                  <input
                    id={`${idPrefix}-url`}
                    name="defaultUpstreamUrl"
                    className="sp-input sp-input--mono"
                    value={draft.defaultUpstreamUrl}
                    aria-invalid={defaultUrlError ? "true" : undefined}
                    placeholder={gt("gate.localAdapter.defaultUrl.ph")}
                    onChange={(e) => patchDraft("defaultUpstreamUrl", e.target.value)}
                  />
                </Field>

                <details
                  className="gate-lad-details"
                  open={advancedOpen}
                  onToggle={(e) => setAdvancedOpen((e.currentTarget as HTMLDetailsElement).open)}
                >
                  <summary className="gate-lad-details-summary">
                    <span>{gt("gate.localAdapter.advancedEndpoints")}</span>
                  </summary>
                  <div className="gate-lad-details-body">
                    {draft.supportedProtocols.map((proto) => {
                      const pUrl = draft.protocolUpstreamUrls[proto] ?? "";
                      const pUrlErr =
                        pUrl.trim() && !isValidAdapterHttpUrl(pUrl)
                          ? gt("gate.localAdapter.err.invalidUpstreamUrl")
                          : undefined;
                      return (
                        <Field
                          key={proto}
                          label={gt("gate.localAdapter.protoUrl.label", { proto: PROTOCOL_SHORT[proto] ?? proto })}
                          htmlFor={`${idPrefix}-purl-${proto}`}
                          error={pUrlErr}
                          reserveMessageSlot
                        >
                          <input
                            id={`${idPrefix}-purl-${proto}`}
                            className="sp-input sp-input--mono"
                            value={pUrl}
                            aria-invalid={pUrlErr ? "true" : undefined}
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
                                regionalEndpoints: [...prev.regionalEndpoints, { id: "", label: "", upstreamUrl: "" }],
                              }))
                            }
                          >
                            {gt("gate.localAdapter.regions.add")}
                          </Button>
                        )}
                      </div>
                      {draft.regionalEndpoints.map((region, idx) => {
                        const regionErr = getRegionRowIdError(draft.regionalEndpoints, idx, submitAttempted);
                        const regionIdInput = `${idPrefix}-region-id-${idx}`;
                        const regionMsgId = `${regionIdInput}-msg`;
                        return (
                          <div key={idx} className="gate-lad-region-item" data-invalid={regionErr ? "true" : undefined}>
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
                                aria-invalid={
                                  region.upstreamUrl.trim() && !isValidAdapterHttpUrl(region.upstreamUrl)
                                    ? "true"
                                    : undefined
                                }
                                placeholder={gt("gate.localAdapter.regions.urlPh")}
                                aria-label={gt("gate.localAdapter.regions.urlPh")}
                                onChange={(e) => updateRegion(idx, { upstreamUrl: e.target.value })}
                              />
                              <Button
                                size="small"
                                variant="quiet"
                                iconOnly
                                aria-label={gt("gate.common.remove")}
                                onClick={() =>
                                  mutateDraft((prev) => ({
                                    ...prev,
                                    regionalEndpoints: prev.regionalEndpoints.filter((_, i) => i !== idx),
                                  }))
                                }
                              >
                                <svg className="icon" aria-hidden="true"><use href="#i-trash" /></svg>
                              </Button>
                            </div>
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
                </details>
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
                      error={modelsPathError}
                      reserveMessageSlot
                    >
                      <input
                        id={`${idPrefix}-mpath`}
                        className="sp-input sp-input--mono"
                        value={draft.modelsPath}
                        aria-invalid={modelsPathError ? "true" : undefined}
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
                    error={consoleUrlError}
                    reserveMessageSlot
                  >
                    <input
                      id={`${idPrefix}-curl`}
                      className="sp-input sp-input--mono"
                      value={draft.consoleUrl}
                      aria-invalid={consoleUrlError ? "true" : undefined}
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
                      error={quotaEndpointError}
                      reserveMessageSlot
                      hint={gt("gate.localAdapter.quotaQuery.endpointHint")}
                    >
                      <input
                        id={`${idPrefix}-qep`}
                        className="sp-input sp-input--mono"
                        value={draft.quotaEndpoint}
                        aria-invalid={quotaEndpointError ? "true" : undefined}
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
                        error={quotaRemainingError}
                        reserveMessageSlot
                      >
                        <input
                          id={`${idPrefix}-qrem`}
                          className="sp-input sp-input--mono"
                          value={draft.quotaRemainingPath}
                          aria-invalid={quotaRemainingError ? "true" : undefined}
                          placeholder={gt("gate.localAdapter.quotaQuery.remainingPh")}
                          onChange={(e) => patchDraft("quotaRemainingPath", e.target.value)}
                        />
                      </Field>
                      <Field
                        label={gt("gate.localAdapter.quotaQuery.limitPath")}
                        htmlFor={`${idPrefix}-qlim`}
                        error={quotaLimitError}
                        reserveMessageSlot
                      >
                        <input
                          id={`${idPrefix}-qlim`}
                          className="sp-input sp-input--mono"
                          value={draft.quotaLimitPath}
                          aria-invalid={quotaLimitError ? "true" : undefined}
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
                  error={egressDomainsError}
                  reserveMessageSlot
                >
                  <textarea
                    id={`${idPrefix}-egress`}
                    className="sp-input sp-input--mono gate-lad-textarea"
                    rows={3}
                    value={draft.egressDomainsText}
                    aria-invalid={egressDomainsError ? "true" : undefined}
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
