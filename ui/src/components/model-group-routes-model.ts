import type { GatewayRemoteModel } from "@hikoo-core/ai-law-contracts";
import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import type { AdvancedSummaryItem, CascadingModelOption } from "@hikoo-core/ai-weaver-ui/react";
import {
  collectProviderCachedModels,
  collectProviderCatalogModels,
  findCatalogModelByIdOrRequest,
  isCachedModelSafelyRoutable,
  isRemoteModelCompatibleWithProtocol,
  resolveRemoteModelExecutableProtocols,
  type GatewayDraft,
  type GatewayListItem,
  type RouteRow,
  type VirtualModelDraft,
} from "../gateway-draft.js";
import { gt } from "../i18n.js";

export function parseMatrixRowIndex(rowId: string): number {
  const sep = rowId.lastIndexOf(":");
  const parsed = Number.parseInt(sep >= 0 ? rowId.slice(sep + 1) : rowId, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : -1;
}

export function buildRouteModelOptions(
  target: GatewayListItem | undefined,
  remoteModels: readonly GatewayRemoteModel[] | undefined,
  groupProtocol?: GatewayProtocol,
): CascadingModelOption[] {
  if (!target) return [];
  const remote = remoteModels ?? collectProviderCachedModels(target) ?? [];
  const byUpstream = new Map<string, CascadingModelOption>();
  const blockedDeclaredIds = new Set<string>();
  for (const m of collectProviderCatalogModels(target)) {
    const upstreamId = m.requestModel?.trim() || m.id;
    const catalogMatch = findCatalogModelByIdOrRequest(m, remote);
    if (catalogMatch) {
      const compatible = m.protocols.filter((p) => isRemoteModelCompatibleWithProtocol(catalogMatch, p));
      if (compatible.length === 0) {
        blockedDeclaredIds.add(upstreamId);
        blockedDeclaredIds.add(m.id);
        continue;
      }
    }
    if (!byUpstream.has(upstreamId)) {
      byUpstream.set(upstreamId, {
        id: upstreamId,
        ...(m.requestModel && m.requestModel !== m.id ? { description: m.id } : {}),
        ...(m.contextLength ? { contextLength: m.contextLength } : {}),
        ...(m.isDefault ? { isDefault: true } : {}),
      });
    }
  }
  for (const rm of remote) {
    if (byUpstream.has(rm.id) || blockedDeclaredIds.has(rm.id)) continue;
    const execProtos = resolveRemoteModelExecutableProtocols(rm);
    if (execProtos !== null && execProtos.length === 0) continue;
    if (execProtos !== null && !isCachedModelSafelyRoutable(rm, target, groupProtocol)) continue;
    byUpstream.set(rm.id, {
      id: rm.id,
      ...(rm.name && rm.name !== rm.id ? { label: rm.name } : {}),
      ...(rm.contextLength ? { contextLength: rm.contextLength } : {}),
    });
  }
  return Array.from(byUpstream.values());
}

export function isRouteModelBlockedForTarget(
  modelId: string,
  target: GatewayListItem | undefined,
  remoteModels: readonly GatewayRemoteModel[] | undefined,
  groupProtocol?: GatewayProtocol,
): "non-executable" | "unmapped" | null {
  const trimmed = modelId.trim();
  if (!trimmed || !target) return null;
  const remote = remoteModels ?? collectProviderCachedModels(target) ?? [];
  if (remote.length === 0) return null;
  const declared = collectProviderCatalogModels(target);
  const matchingDeclared = declared.filter((m) => m.id === trimmed || (m.requestModel?.trim() || m.id) === trimmed);
  if (matchingDeclared.length > 0) {
    for (const m of matchingDeclared) {
      const match = findCatalogModelByIdOrRequest(m, remote);
      if (!match) return null;
      const compatible = m.protocols.filter((p) => isRemoteModelCompatibleWithProtocol(match, p));
      if (compatible.length > 0) return null;
      const exec = resolveRemoteModelExecutableProtocols(match);
      return exec !== null && exec.length === 0 ? "non-executable" : "unmapped";
    }
  }
  const catalogMatch = remote.find((rm) => rm.id === trimmed);
  if (!catalogMatch) return null;
  const exec = resolveRemoteModelExecutableProtocols(catalogMatch);
  if (exec !== null && exec.length === 0) return "non-executable";
  if (exec !== null && !isCachedModelSafelyRoutable(catalogMatch, target, groupProtocol)) return "unmapped";
  return null;
}

/**
 * Builds public routable model options for a model group's `defaultModel` field.
 * - Virtual model mode: exposed virtual models only (matches `collectGroupModelIds` / `buildGatewayPayload`).
 * - Legacy routes mode: pinned `route.model` or target provider's public catalog `m.id` (NEVER upstream `requestModel`),
 *   matching `collectGroupModels` and `canRunModel`.
 */
export function buildGroupDefaultModelOptions(input: {
  virtualModels: readonly VirtualModelDraft[];
  routes: readonly RouteRow[];
  defaultModel: string;
  byId: ReadonlyMap<string, GatewayListItem>;
}): CascadingModelOption[] {
  const { virtualModels, routes, defaultModel, byId } = input;
  const currentDefault = defaultModel.trim();
  const byModelId = new Map<string, CascadingModelOption>();

  if (virtualModels.length > 0) {
    for (const vm of virtualModels) {
      const vmId = vm.id.trim();
      if (!vm.exposed || !vmId || byModelId.has(vmId)) continue;
      const primaryRoute = vm.routes.find((r) => r.enabled && r.gatewayId);
      const providerName = primaryRoute ? byId.get(primaryRoute.gatewayId)?.name?.trim() : undefined;
      byModelId.set(vmId, {
        id: vmId,
        ...(vm.displayName.trim() && vm.displayName.trim() !== vmId ? { label: vm.displayName.trim() } : {}),
        ...(providerName ? { group: providerName } : {}),
        ...(currentDefault === vmId ? { isDefault: true } : {}),
      });
    }
    return Array.from(byModelId.values());
  }

  for (const route of routes) {
    if (!route.enabled || !route.gatewayId) continue;
    const target = byId.get(route.gatewayId);
    if (!target || target.entryKind === "group" || target.entryKind === "external") continue;
    const providerName = target.name?.trim();
    const pinned = route.model.trim();
    if (pinned) {
      if (byModelId.has(pinned)) continue;
      const match = collectProviderCatalogModels(target).find(
        (m) => m.id === pinned || m.requestModel === pinned,
      );
      byModelId.set(pinned, {
        id: pinned,
        ...(providerName ? { group: providerName } : {}),
        ...(match?.contextLength ? { contextLength: match.contextLength } : {}),
        ...(currentDefault === pinned ? { isDefault: true } : {}),
      });
      continue;
    }
    for (const m of collectProviderCatalogModels(target)) {
      const id = m.id.trim();
      if (!id || byModelId.has(id)) continue;
      byModelId.set(id, {
        id,
        ...(providerName ? { group: providerName } : {}),
        ...(m.contextLength ? { contextLength: m.contextLength } : {}),
        ...(currentDefault === id ? { isDefault: true } : {}),
      });
    }
  }
  return Array.from(byModelId.values());
}

export function summarizeVmRoutes(vm: VirtualModelDraft, byId: ReadonlyMap<string, GatewayListItem>): string {
  const active = vm.routes.filter((r) => r.enabled && r.gatewayId);
  if (active.length === 0) return gt("gate.group.route.noneSummary");
  const names = active.map((r) => byId.get(r.gatewayId)?.name ?? r.gatewayId);
  return gt("gate.group.route.summary", { count: active.length, names: names.join(" → ") });
}

export function reconcileGroupDefault(
  prevDefault: string,
  nextVirtualModels: readonly VirtualModelDraft[],
): string {
  const cur = prevDefault.trim();
  if (!cur || nextVirtualModels.length === 0) return prevDefault;
  const exposedIds = nextVirtualModels.filter((vm) => vm.exposed && vm.id.trim()).map((vm) => vm.id.trim());
  if (exposedIds.includes(cur)) return prevDefault;
  return exposedIds[0] ?? "";
}

function formatDuration(raw: string): string {
  const milliseconds = Number(raw);
  if (!Number.isInteger(milliseconds) || milliseconds <= 0) return raw;
  return milliseconds % 1000 === 0 ? `${milliseconds / 1000}s` : `${milliseconds}ms`;
}

export function buildModelGroupAdvancedSummary(
  draft: Pick<GatewayDraft, "timeoutMs" | "description" | "failoverCooldownMs" |
    "failoverMaxAttempts" | "failoverRetryableStatuses" | "draftUserTags">,
): AdvancedSummaryItem[] {
  const items: AdvancedSummaryItem[] = [];
  const cooldown = draft.failoverCooldownMs.trim();
  const attempts = draft.failoverMaxAttempts.trim();
  const timeout = draft.timeoutMs.trim();
  if (cooldown) items.push({ key: "cooldown", label: gt("gate.adv.sum.cooldown", { val: formatDuration(cooldown) }) });
  if (attempts) items.push({ key: "maxAtt", label: gt("gate.adv.sum.maxAtt", { count: attempts }) });
  if (timeout) items.push({ key: "timeout", label: gt("gate.adv.sum.timeout", { val: formatDuration(timeout) }) });
  if (draft.failoverRetryableStatuses.trim()) items.push({ key: "codes", label: gt("gate.adv.sum.codes") });
  if (draft.description.trim()) items.push({ key: "desc", label: gt("gate.adv.sum.desc") });
  if (draft.draftUserTags.length) {
    items.push({ key: "tags", label: gt("gate.adv.sum.tags", { count: draft.draftUserTags.length }) });
  }
  return items;
}
