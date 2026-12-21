import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import type { GatewayCachedModels } from "../../src/contract.js";
import {
  GATEWAY_PROTOCOL_ORDER,
  GROUP_SECTIONS,
  PROTOCOL_SHORT,
  PROVIDER_SECTIONS,
  copyGatewaySection,
  createDraftFromGateway,
  isGatewaySectionDirty,
  isGatewaySectionEqual,
  type GatewayDraft,
  type GatewayListItem,
  type GatewayMergeCommitResult,
  type GatewaySection,
  type autoAssignRemoteModelsToDraft,
} from "./gateway-draft.js";
import { gt } from "./i18n.js";
import type { EgressPreset } from "./network-types.js";

export interface GatewayExternalMergeResult {
  mergedDraft: GatewayDraft;
  nextBaseline: GatewayDraft;
  autoMergedSections: GatewaySection[];
  conflictedSections: GatewaySection[];
  hasExternalChanges: boolean;
}

export interface GatewayExternalConflictState {
  gatewayId: string;
  baselineDraft: GatewayDraft;
  latestGateway: GatewayListItem;
  conflictedSections: GatewaySection[];
}

export interface GatewayExternalConflictResolution {
  resolvedDraft: GatewayDraft;
  nextBaseline: GatewayDraft;
  remainingDirty: boolean;
}

export interface GatewayConflictErrorInfo {
  isConflict: boolean;
  deletedOnDisk: boolean;
  currentDocDigest: string | null | undefined;
}

export function buildFallbackEgressPresets(): EgressPreset[] {
  return [
    { categoryId: "openai", label: "OpenAI", domains: ["api.openai.com", "auth.openai.com", "chatgpt.com", "*.oaistatic.com"] },
    { categoryId: "anthropic", label: "Anthropic", domains: ["api.anthropic.com", "claude.ai", "console.anthropic.com"] },
    { categoryId: "openrouter", label: "OpenRouter", domains: ["openrouter.ai", "*.openrouter.ai"] },
    { categoryId: "deepseek", label: "DeepSeek", domains: ["api.deepseek.com", "platform.deepseek.com"] },
    { categoryId: "google-gemini", label: "Google Gemini", domains: ["generativelanguage.googleapis.com", "aistudio.google.com"] },
    { categoryId: "ollama", label: gt("gate.preset.ollama"), domains: ["127.0.0.1", "localhost"], defaultRoute: "direct" },
    { categoryId: "channel-telegram", label: gt("gate.preset.telegram"), domains: ["api.telegram.org"] },
    { categoryId: "channel-whatsapp", label: gt("gate.preset.whatsapp"), domains: ["*.whatsapp.net", "*.whatsapp.com"] },
    { categoryId: "channel-line", label: gt("gate.preset.line"), domains: ["api.line.me", "api-data.line.me"] },
    { categoryId: "channel-lark", label: gt("gate.preset.lark"), domains: ["*.feishu.cn", "*.larksuite.com"] },
    { categoryId: "channel-wechat", label: gt("gate.preset.wechat"), domains: ["ilinkai.weixin.qq.com", "*.weixin.qq.com"] },
  ];
}

export function reconcileExternalGatewayUpdate(params: {
  baselineDraft: GatewayDraft;
  localDraft: GatewayDraft;
  incomingGateway: GatewayListItem;
}): GatewayExternalMergeResult {
  const { baselineDraft, localDraft, incomingGateway } = params;
  const incomingDraft = createDraftFromGateway(incomingGateway, incomingGateway.entryKind);
  const sections = incomingGateway.entryKind === "group" ? GROUP_SECTIONS : PROVIDER_SECTIONS;

  if (localDraft.entryKind !== incomingGateway.entryKind) {
    return {
      mergedDraft: localDraft,
      nextBaseline: incomingDraft,
      autoMergedSections: [],
      conflictedSections: [...sections],
      hasExternalChanges: true,
    };
  }

  let mergedDraft = localDraft;
  const autoMergedSections: GatewaySection[] = [];
  const conflictedSections: GatewaySection[] = [];

  for (const section of sections) {
    const localChanged = !isGatewaySectionEqual(section, localDraft, baselineDraft);
    const externalChanged = !isGatewaySectionEqual(section, incomingDraft, baselineDraft);
    if (!externalChanged) continue;
    if (!localChanged) {
      mergedDraft = copyGatewaySection(mergedDraft, incomingDraft, section);
      autoMergedSections.push(section);
    } else if (!isGatewaySectionEqual(section, localDraft, incomingDraft)) {
      conflictedSections.push(section);
    }
  }

  return {
    mergedDraft,
    nextBaseline: incomingDraft,
    autoMergedSections,
    conflictedSections,
    hasExternalChanges: autoMergedSections.length > 0 || conflictedSections.length > 0,
  };
}

export function resolveExternalGatewayConflict(params: {
  baselineDraft: GatewayDraft;
  localDraft: GatewayDraft;
  latestGateway: GatewayListItem;
  choice: "external" | "local";
}): GatewayExternalConflictResolution {
  const { baselineDraft, localDraft, latestGateway, choice } = params;
  const mergeRes = reconcileExternalGatewayUpdate({
    baselineDraft,
    localDraft,
    incomingGateway: latestGateway,
  });
  let resolvedDraft = mergeRes.mergedDraft;
  if (choice === "external") {
    for (const section of mergeRes.conflictedSections) {
      resolvedDraft = copyGatewaySection(resolvedDraft, mergeRes.nextBaseline, section);
    }
  }
  return {
    resolvedDraft,
    nextBaseline: mergeRes.nextBaseline,
    remainingDirty: !isGatewayDraftEqual(resolvedDraft, mergeRes.nextBaseline),
  };
}

export function reconcileExternalGatewayDeletion(params: {
  activeId: string | undefined;
  gateways: readonly Pick<GatewayListItem, "id">[];
  dirty: boolean;
}): { deletedExternally: boolean; clearSelection: boolean } {
  if (!params.activeId) return { deletedExternally: false, clearSelection: false };
  const exists = params.gateways.some((g) => g.id === params.activeId);
  if (exists) return { deletedExternally: false, clearSelection: false };
  return params.dirty
    ? { deletedExternally: true, clearSelection: false }
    : { deletedExternally: false, clearSelection: true };
}

export function stripStaleHealthForDeletedGateway(gateway: GatewayListItem): GatewayListItem {
  return {
    ...gateway,
    health: { status: "healthy", consecutiveFailures: 0 },
    quota: undefined,
  };
}

function allocateCopyGatewayId(
  rawBase: string,
  fallbackPrefix: string,
  existingIds: ReadonlySet<string>,
): string {
  const slug = rawBase
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  const base = (slug || fallbackPrefix).replace(/-copy(?:-\d+)?$/, "").slice(0, 48) || fallbackPrefix;
  let candidate = `${base}-copy`;
  let seq = 2;
  while (existingIds.has(candidate)) {
    candidate = `${base.slice(0, Math.max(1, 56 - String(seq).length - 6))}-copy-${seq}`;
    seq += 1;
  }
  return candidate;
}

export function buildSaveAsNewDraft(
  localDraft: GatewayDraft,
  existingIds: ReadonlySet<string>,
  excludedId?: string,
): GatewayDraft {
  const prefix = localDraft.entryKind === "group" ? "group" : "provider";
  const takenIds = new Set(existingIds);
  if (localDraft.id.trim()) takenIds.add(localDraft.id.trim());
  if (excludedId?.trim()) takenIds.add(excludedId.trim());
  const nextId = allocateCopyGatewayId(localDraft.id || localDraft.name || prefix, prefix, takenIds);
  return {
    ...localDraft,
    id: nextId,
    clearApiKey: false,
    clearManagementKey: false,
    clearProxyAuth: false,
  };
}

export function parseGatewayConflictError(error: unknown): GatewayConflictErrorInfo {
  if (!error || typeof error !== "object") {
    return { isConflict: false, deletedOnDisk: false, currentDocDigest: undefined };
  }
  const err = error as { details?: Record<string, unknown> };
  const details = err.details;
  if (!details || details.code !== "GATEWAY_CONFLICT") {
    return { isConflict: false, deletedOnDisk: false, currentDocDigest: undefined };
  }
  const digest =
    details.currentDocDigest === null
      ? null
      : typeof details.currentDocDigest === "string"
        ? details.currentDocDigest
        : undefined;
  return {
    isConflict: true,
    deletedOnDisk: digest === null,
    currentDocDigest: digest,
  };
}

export function readRpcErrorCode(error: unknown): unknown {
  return error && typeof error === "object" && "code" in error
    ? (error as { code?: unknown }).code
    : undefined;
}

export function isKeyReuseStateDrifted(
  latest: Pick<GatewayListItem, "docDigest" | "diskDigest" | "confirmedDigest" | "adapter" | "apiKeyConfigured">,
  expected: {
    expectedDocDigest: string;
    expectedDestinationDigest: string;
    expectedConfirmedDigest: string | null;
    expectedAdapter: string;
    expectedApiKeyConfigured: boolean;
  },
): boolean {
  return (
    latest.docDigest !== expected.expectedDocDigest ||
    latest.diskDigest !== expected.expectedDestinationDigest ||
    latest.confirmedDigest !== expected.expectedConfirmedDigest ||
    (latest.adapter ?? "") !== expected.expectedAdapter ||
    latest.apiKeyConfigured !== expected.expectedApiKeyConfigured
  );
}

export function mergeGatewayPreservingCache(
  current: GatewayListItem | undefined,
  updated: GatewayListItem,
): GatewayListItem {
  if (!current) return updated;
  return {
    ...updated,
    ...(current.cachedModels && updated.cachedModelsMeta?.fetchedAt === current.cachedModels.fetchedAt
      ? { cachedModels: current.cachedModels }
      : {}),
  };
}

export function hasGatewayDocumentChanged(
  current: GatewayListItem | undefined,
  incoming: GatewayListItem,
): boolean {
  if (!current) return true;
  if (current.docDigest && incoming.docDigest && current.docDigest !== incoming.docDigest) return true;
  if (JSON.stringify(current.userTags ?? []) !== JSON.stringify(incoming.userTags ?? [])) return true;
  if (current.apiKeyConfigured !== incoming.apiKeyConfigured) return true;
  if (current.proxyAuthConfigured !== incoming.proxyAuthConfigured) return true;
  if (current.managementKeyConfigured !== incoming.managementKeyConfigured) return true;
  return false;
}

export const EMPTY_GATEWAY_SECTION_DIRTY: Record<GatewaySection, boolean> = {
  connBasic: false,
  connAuth: false,
  proxy: false,
  models: false,
  headers: false,
  tags: false,
  groupBasic: false,
  groupRoutes: false,
  groupFailover: false,
};

export function isGatewayDraftEqual(a: GatewayDraft, b: GatewayDraft): boolean {
  if (a.entryKind !== b.entryKind || a.id !== b.id) return false;
  const sections = a.entryKind === "group" ? GROUP_SECTIONS : PROVIDER_SECTIONS;
  return sections.every((s) => isGatewaySectionEqual(s, a, b));
}

export function computeGatewaySectionDirty(
  creating: boolean,
  draft: GatewayDraft,
  baselineDraft: GatewayDraft | null,
): Record<GatewaySection, boolean> {
  if (creating || !baselineDraft) return EMPTY_GATEWAY_SECTION_DIRTY;
  return {
    connBasic: isGatewaySectionDirty("connBasic", draft, baselineDraft),
    connAuth: isGatewaySectionDirty("connAuth", draft, baselineDraft),
    proxy: isGatewaySectionDirty("proxy", draft, baselineDraft),
    models: isGatewaySectionDirty("models", draft, baselineDraft),
    headers: isGatewaySectionDirty("headers", draft, baselineDraft),
    tags: isGatewaySectionDirty("tags", draft, baselineDraft),
    groupBasic: isGatewaySectionDirty("groupBasic", draft, baselineDraft),
    groupRoutes: isGatewaySectionDirty("groupRoutes", draft, baselineDraft),
    groupFailover: isGatewaySectionDirty("groupFailover", draft, baselineDraft),
  };
}

export function formatGatewaySectionLabels(
  sections: readonly GatewaySection[],
  draft: Pick<GatewayDraft, "authMode">,
  locale = "zh-CN",
): string {
  const sep = locale.toLowerCase().startsWith("zh") ? "、" : ", ";
  return sections
    .map((section) => {
      switch (section) {
        case "connBasic":
          return gt("gate.conn.card1.title");
        case "connAuth":
          return gt("gate.conn.card2.title");
        case "proxy":
          return gt("gate.proxySec.title");
        case "models":
          return draft.authMode === "subscription" ? gt("gate.models.card.title") : gt("gate.proto.cardTitle");
        case "headers":
          return gt("gate.proto.sharedHeadersTitle");
        case "tags":
          return gt("gate.detail.tags.title");
        case "groupBasic":
          return gt("gate.group.card1.title");
        case "groupRoutes":
          return gt("gate.group.card2.title");
        case "groupFailover":
          return gt("gate.group.card3.title");
      }
    })
    .join(sep);
}

export function mergeSavedGatewayWithCache(
  saved: GatewayListItem,
  prevSelected: GatewayListItem,
): GatewayListItem {
  return {
    ...saved,
    ...(prevSelected.cachedModels && !saved.cachedModels && saved.cachedModelsMeta?.fetchedAt === prevSelected.cachedModels.fetchedAt
      ? { cachedModels: prevSelected.cachedModels }
      : {}),
    ...(prevSelected.cachedModelsByProtocol && !saved.cachedModelsByProtocol && saved.cachedModelsMeta?.fetchedAt === prevSelected.cachedModelsMeta?.fetchedAt
      ? { cachedModelsByProtocol: prevSelected.cachedModelsByProtocol }
      : {}),
  };
}

export function reconcilePostSubmitDraft(
  savedWithCache: GatewayListItem,
  latestDraft: GatewayDraft,
  submittedDraft: GatewayDraft,
): { nextBase: GatewayDraft; mergedDraft: GatewayDraft; hasPostSubmitEdit: boolean } {
  const nextBase = createDraftFromGateway(savedWithCache, savedWithCache.entryKind);
  const sections = savedWithCache.entryKind === "group" ? GROUP_SECTIONS : PROVIDER_SECTIONS;
  let mergedDraft = nextBase;
  let hasPostSubmitEdit = false;
  for (const s of sections) {
    if (!isGatewaySectionEqual(s, latestDraft, submittedDraft)) {
      mergedDraft = copyGatewaySection(mergedDraft, latestDraft, s);
      hasPostSubmitEdit = true;
    }
  }
  return { nextBase, mergedDraft, hasPostSubmitEdit };
}

export function applyFetchedModelsToGateway(
  gw: GatewayListItem,
  cached: GatewayCachedModels,
  targetProto: GatewayProtocol,
  sameBase: boolean,
  meta: { count: number; fetchedAt: string; adapterId: string },
  updateMetaOnDifferentBase: boolean,
): GatewayListItem {
  return {
    ...gw,
    cachedModelsByProtocol: { ...(gw.cachedModelsByProtocol ?? {}), [targetProto]: cached },
    ...(sameBase
      ? { cachedModels: cached, cachedModelsMeta: meta }
      : updateMetaOnDifferentBase
        ? { cachedModelsMeta: meta }
        : {}),
  };
}

export function formatAutoAssignResultToast(
  result: ReturnType<typeof autoAssignRemoteModelsToDraft>,
): { tone: "ok" | "info"; title: string; text: string } {
  const protoParts = GATEWAY_PROTOCOL_ORDER
    .filter((p) => result.byProtocol[p].total > 0)
    .map((p) => `${PROTOCOL_SHORT[p] ?? p} ${result.byProtocol[p].total}`);
  const sep = gt("gate.remote.listSep");
  const skippedParts: string[] = [];
  if (result.skippedUnsupportedCount > 0) {
    skippedParts.push(gt("gate.remote.autoAssignSkippedGemini", { count: result.skippedUnsupportedCount }));
  }
  if (result.skippedUnassignedCount > 0) {
    skippedParts.push(gt("gate.remote.autoAssignSkippedUndeclared", { count: result.skippedUnassignedCount }));
  }
  const skippedSuffix = skippedParts.length > 0
    ? gt("gate.remote.autoAssignSkippedSuffix", { items: skippedParts.join(sep) })
    : "";
  const text = result.changed
    ? gt("gate.remote.autoAssignDone", {
        added: result.addedCount,
        updated: result.updatedCount,
        breakdown: protoParts.join(" / "),
        skipped: skippedSuffix,
      })
    : gt("gate.remote.autoAssignNoop", { skipped: skippedSuffix });
  return {
    tone: result.changed ? "ok" : "info",
    title: result.changed ? gt("gate.remote.autoAssignTitle") : gt("gate.remote.autoAssignNoopTitle"),
    text,
  };
}

export function formatMergedProvidersText(result: GatewayMergeCommitResult): string {
  const migratedKeys = result.migratedExportKeyIds?.length ?? 0;
  return migratedKeys > 0
    ? gt("gate.dupMerge.toastTextWithKeys", {
        name: result.gateway.name,
        sources: result.mergedSourceIds.length,
        identities: result.updatedIdentityIds.length,
        groups: result.updatedGroupIds.length,
        keys: migratedKeys,
      })
    : gt("gate.dupMerge.toastText", {
        name: result.gateway.name,
        sources: result.mergedSourceIds.length,
        identities: result.updatedIdentityIds.length,
        groups: result.updatedGroupIds.length,
      });
}
