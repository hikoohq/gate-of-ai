import type { CoreIdentityItem } from "@hikoo-core/ai-law-contracts";
import {
  matchNormalizedModelKey,
  normalizeModelKey,
  type NormalizedModelKey,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  collectProviderCatalogModels,
  isProviderCredentialReady,
  readGatewayVirtualModels,
  summarizeGroupRoutes,
  type GatewayListItem,
} from "./gateway-summary.js";

export { matchNormalizedModelKey, normalizeModelKey, type NormalizedModelKey };

export interface PendingIdentityCatalogItem {
  id: string;
  ref?: { identity?: string; harness?: string };
  name?: string;
  default?: boolean;
  harnessId?: string;
  pendingSetup?: boolean;
  model?: string;
  marketRecommendations?: { model?: string; gateway?: string; harness?: string; reasoningEffort?: string };
  issues?: ReadonlyArray<{ code?: string }>;
  document?: Record<string, unknown>;
}

export interface PendingIdentityCatalogResponse {
  identities: ReadonlyArray<CoreIdentityItem | PendingIdentityCatalogItem>;
}

export interface PendingIdentityGatewayMatch {
  identityId: string;
  identityName: string;
  recommendedModel: string;
  matchedGatewayModel: string;
  exactMatch: boolean;
}

/**
 * Checks whether a saved gateway is enabled and credential-ready to serve requests.
 */
export function isGatewayReadyForPendingIdentityHint(
  gw: GatewayListItem,
  allGateways: readonly GatewayListItem[],
): boolean {
  if (gw.entryKind === "external") return false;
  if (gw.entryKind === "group") {
    return summarizeGroupRoutes(gw, allGateways).readyCount > 0;
  }
  return isProviderCredentialReady(gw);
}

/**
 * Collects all model IDs currently exposed by a saved provider or model group gateway.
 */
export function collectGatewayExposedModelIds(
  gw: GatewayListItem,
  allGateways: readonly GatewayListItem[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (raw?: string | null) => {
    const trimmed = raw?.trim() ?? "";
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };

  if (gw.entryKind === "group") {
    const byId = new Map(allGateways.map((item) => [item.id, item]));
    const vms = readGatewayVirtualModels(gw);
    if (vms.length > 0) {
      const hiddenVmIds = new Set<string>();
      for (const vm of vms) {
        if (vm.exposed === false) {
          hiddenVmIds.add(vm.id.trim().toLowerCase());
          continue;
        }
        const hasReadyRoute = (vm.routes ?? []).some((route) => {
          if (route.enabled === false) return false;
          const target = byId.get(route.gatewayId);
          return Boolean(target && target.entryKind !== "group" && isProviderCredentialReady(target));
        });
        if (hasReadyRoute) add(vm.id);
      }
      if (gw.defaultModel && !hiddenVmIds.has(gw.defaultModel.trim().toLowerCase()) && seen.size > 0) {
        if (seen.has(gw.defaultModel.trim().toLowerCase())) add(gw.defaultModel);
      }
      return out;
    } else {
      for (const route of gw.routes ?? []) {
        if (route.enabled === false) continue;
        const target = byId.get(route.gatewayId);
        if (!target || target.entryKind === "group" || !isProviderCredentialReady(target)) continue;
        if (route.model?.trim()) {
          add(route.model);
        } else {
          for (const m of collectProviderCatalogModels(target)) add(m.id);
        }
      }
    }
    if (gw.defaultModel) add(gw.defaultModel);
    return out;
  }

  for (const m of collectProviderCatalogModels(gw)) {
    add(m.id);
  }
  if (gw.defaultModel) add(gw.defaultModel);
  for (const m of gw.models ?? []) add(m.id);
  return out;
}

/**
 * Determines whether saving `saved` warrants checking for pending-setup identities
 * (newly created ready gateway, transitioned from unready to ready, or added models).
 */
export function shouldCheckPendingIdentitiesAfterSave(
  saved: GatewayListItem,
  prevSelected: GatewayListItem | undefined,
  allGateways: readonly GatewayListItem[],
): boolean {
  if (!isGatewayReadyForPendingIdentityHint(saved, allGateways)) return false;
  if (!prevSelected) return true;
  if (!isGatewayReadyForPendingIdentityHint(prevSelected, allGateways)) return true;

  const prevModels = new Set(
    collectGatewayExposedModelIds(prevSelected, allGateways).map((id) => id.toLowerCase()),
  );
  const nextModels = collectGatewayExposedModelIds(saved, allGateways);
  return nextModels.some((id) => !prevModels.has(id.toLowerCase()));
}

function isCatalogIdentityPendingSetup(item: PendingIdentityCatalogItem): boolean {
  if (item.default) return false;
  if (item.pendingSetup === true) return true;
  if (item.issues?.some((issue) => issue.code === "HARNESS_UNCONFIGURED")) return true;
  const docHarness = typeof item.document?.harness === "string" ? item.document.harness.trim() : "";
  const harnessId = typeof item.harnessId === "string" ? item.harnessId.trim() : "";
  return !docHarness && !harnessId;
}

function readPendingIdentityRecommendedModel(item: PendingIdentityCatalogItem): string {
  const fromRec = item.marketRecommendations?.model?.trim();
  if (fromRec) return fromRec;
  const fromDoc = typeof item.document?.model === "string" ? item.document.model.trim() : "";
  if (fromDoc) return fromDoc;
  return item.model?.trim() ?? "";
}

/**
 * Matches pending-setup identities from `core.identities.catalog` whose recommended model
 * is exposed by the saved ready gateway (Contract B normalized matching).
 * Never mutates or auto-rebinds any identity.
 */
export function findMatchingPendingIdentitiesForGateway(
  saved: GatewayListItem,
  identities: ReadonlyArray<CoreIdentityItem | PendingIdentityCatalogItem>,
  allGateways: readonly GatewayListItem[],
): PendingIdentityGatewayMatch[] {
  if (!isGatewayReadyForPendingIdentityHint(saved, allGateways)) return [];
  const exposedModels = collectGatewayExposedModelIds(saved, allGateways);
  if (exposedModels.length === 0) return [];

  const matches: Array<{ score: 1 | 2; match: PendingIdentityGatewayMatch }> = [];
  for (const raw of identities) {
    const item = raw as PendingIdentityCatalogItem;
    if (!isCatalogIdentityPendingSetup(item)) continue;
    const identityId = item.ref?.identity?.trim() || item.id?.trim() || "";
    if (!identityId) continue;
    const recommendedModel = readPendingIdentityRecommendedModel(item);
    const expected = normalizeModelKey(recommendedModel);
    if (!expected) continue;

    let best: { modelId: string; score: 1 | 2 } | undefined;
    for (const gwModelId of exposedModels) {
      const score = matchNormalizedModelKey(expected, gwModelId);
      if (score === 0) continue;
      if (
        !best ||
        score > best.score ||
        (score === best.score && gwModelId.localeCompare(best.modelId) < 0)
      ) {
        best = { modelId: gwModelId, score };
      }
    }
    if (!best) continue;

    matches.push({
      score: best.score,
      match: {
        identityId,
        identityName: item.name?.trim() || identityId,
        recommendedModel,
        matchedGatewayModel: best.modelId,
        exactMatch: best.score === 2,
      },
    });
  }

  matches.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    return a.match.identityId.localeCompare(b.match.identityId);
  });

  return matches.map((row) => row.match);
}

export interface PendingIdentityToastPayload {
  id: string;
  tone: "info";
  durationMs: number;
  title: string;
  text: string;
  action?: {
    label: string;
    onClick: () => void;
  };
}

export type PendingMatchMessageKey =
  | "gate.pendingMatch.toastTitle"
  | "gate.pendingMatch.toastSingle"
  | "gate.pendingMatch.toastMultiple"
  | "gate.pendingMatch.toastAction";

export interface CheckPendingIdentityHintParams {
  bridge: { invoke: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T> };
  saved: GatewayListItem;
  prevSelected: GatewayListItem | undefined;
  allGateways: readonly GatewayListItem[];
  isMounted?: () => boolean;
  onOpenIdentity?: (identityId: string) => void;
  pushToast: (toast: PendingIdentityToastPayload) => void;
  translate: (key: PendingMatchMessageKey, vars?: Record<string, string | number>) => string;
}

/**
 * Checks `core.identities.catalog` (`{ includeDocument: true }`) after a gateway save/enable
 * and emits at most one deduplicated info Toast when pending-setup identities match.
 * Never mutates or auto-rebinds any identity.
 */
export async function checkAndNotifyMatchingPendingIdentities({
  bridge,
  saved,
  prevSelected,
  allGateways,
  isMounted,
  onOpenIdentity,
  pushToast,
  translate,
}: CheckPendingIdentityHintParams): Promise<PendingIdentityGatewayMatch[]> {
  if (!shouldCheckPendingIdentitiesAfterSave(saved, prevSelected, allGateways)) return [];
  try {
    const catalog = await bridge.invoke<PendingIdentityCatalogResponse>("core.identities.catalog", {
      includeDocument: true,
    });
    if ((isMounted && !isMounted()) || !Array.isArray(catalog?.identities)) return [];
    const matches = findMatchingPendingIdentitiesForGateway(saved, catalog.identities, allGateways);
    if (matches.length === 0) return [];
    const first = matches[0];
    pushToast({
      id: `gate-pending-match:${saved.id}`,
      tone: "info",
      durationMs: 7000,
      title: translate("gate.pendingMatch.toastTitle"),
      text:
        matches.length === 1
          ? translate("gate.pendingMatch.toastSingle", {
              identity: first.identityName,
              model: first.recommendedModel,
              gateway: saved.name || saved.id,
            })
          : translate("gate.pendingMatch.toastMultiple", {
              identity: first.identityName,
              count: matches.length,
              gateway: saved.name || saved.id,
            }),
      ...(onOpenIdentity
        ? {
            action: {
              label: translate("gate.pendingMatch.toastAction"),
              onClick: () => onOpenIdentity(first.identityId),
            },
          }
        : {}),
    });
    return matches;
  } catch {
    return [];
  }
}
