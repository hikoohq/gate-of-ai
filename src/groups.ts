import { invalidArgument } from "@hikoo-core/ai-law-contracts";
import {
  collectGroupModels, getProviderNativeProtocols, isAvailableVirtualModel, isExternalGateway, isGatewayGroup, isProviderGateway,
  projectProviderEndpoint, resolveProviderModelEndpoint, resolveProviderProtocolEndpoints,
  type Gateway,
  type GatewayGroupRoute,
  type GatewayModelMapping,
  type GatewayProtocol,
  type ModelGroupGateway,
  type ProviderGateway,
} from "@hikoo-core/ai-scroll-spec";
import type { AdapterRegistry } from "./adapters.js";
import type { GatewayCanRunModelResult, GatewayRouteTestResult, GatewayTestResult, GatewayVirtualModel } from "./contract.js";
import type { AuthorizedRouteTarget } from "./gateways.js";
import { resolveRouteModel, routeSupportsModel } from "./router-helpers.js";
import { probeUpstream, selectModel } from "./upstream.js";

export type RouteAuthResolver = (
  targetId: string,
  expectedProtocol: GatewayProtocol | undefined,
) => Promise<AuthorizedRouteTarget>;

export function groupRoutes(group: { routes?: GatewayGroupRoute[]; virtualModels?: GatewayVirtualModel[] }): GatewayGroupRoute[] {
  return group.virtualModels?.length ? group.virtualModels.flatMap((model) => model.routes) : group.routes ?? [];
}

export function defaultVirtualModel(models: string[], configured?: string): string | undefined {
  return configured && models.includes(configured) ? configured : models[0];
}

export function findReferencingGroups(targetId: string, allGateways: readonly Gateway[]): string[] {
  return allGateways
    .filter((gw): gw is ModelGroupGateway => isGatewayGroup(gw) && gw.id !== targetId && groupRoutes(gw).some((r) => r.gatewayId === targetId))
    .map((gw) => gw.id);
}

type RouteField = {
  field: "routes" | "gatewayId" | "model";
  routeIndex?: number;
  virtualModelIndex?: number;
};

type RouteIssue = RouteField & { reason: string; message: string; modelId?: string };

export function validateGroupDraftFields(document: unknown): void {
  if (!document || typeof document !== "object" || !("entryKind" in document) || document.entryKind !== "group") return;
  const row = document as { routes?: unknown; virtualModels?: unknown };
  const virtualModels = Array.isArray(row.virtualModels) ? row.virtualModels : [];
  const invalid = (message: string, location: RouteField) =>
    invalidArgument(message, { code: "GATEWAY_GROUP_INVALID", ...location });
  const validate = (routes: unknown, required: boolean, virtualModelIndex?: number) => {
    const location = virtualModelIndex === undefined ? {} : { virtualModelIndex };
    if (required && (!Array.isArray(routes) || !routes.length))
      throw invalid("请至少添加一条供应商路线。", { ...location, field: "routes" });
    if (!Array.isArray(routes)) return;
    for (const [routeIndex, route] of routes.entries()) {
      const target = route as { gatewayId?: unknown; model?: unknown } | null;
      if (typeof target?.gatewayId !== "string" || !target.gatewayId.trim())
        throw invalid("请选择这条路线的目标供应商。", { ...location, routeIndex, field: "gatewayId" });
      if (target.model !== undefined && (typeof target.model !== "string" || !target.model.trim()))
        throw invalid("请填写这条路线的目标模型。", { ...location, routeIndex, field: "model" });
    }
  };
  validate(row.routes, virtualModels.length === 0);
  virtualModels.forEach((model, virtualModelIndex) => validate(model?.routes, true, virtualModelIndex));
}

function locatedRoutes(group: ModelGroupGateway): { route: GatewayGroupRoute; routeIndex: number; virtualModelIndex?: number }[] {
  return group.virtualModels?.length
    ? group.virtualModels.flatMap((model, virtualModelIndex) => model.routes.map((route, routeIndex) => ({ route, routeIndex, virtualModelIndex })))
    : group.routes.map((route, routeIndex) => ({ route, routeIndex }));
}

export function validateGroupRoutes(
  group: ModelGroupGateway, allGateways: readonly Gateway[], includeDisabled = false,
): RouteIssue[] {
  const routes = locatedRoutes(group);
  const byId = new Map(allGateways.map((g) => [g.id, g]));
  const issues: RouteIssue[] = [];
  for (const [virtualModelIndex, model] of (group.virtualModels ?? []).entries()) {
    if (model.exposed !== false && !isAvailableVirtualModel(model)) {
      issues.push({ field: "routes", virtualModelIndex, modelId: model.id, reason: "NO_ENABLED_ROUTES",
        message: `请为公开模型「${model.id}」至少启用一条供应商路线，或下架该模型。` });
    }
  }
  if (!issues.length && !routes.some(({ route }) => route.enabled !== false)) {
    issues.push({ field: "routes", reason: "NO_ENABLED_ROUTES", message: "请至少启用一条供应商路线。" });
  }
  const external = (gatewayId: string) => ({
    reason: `ROUTE_EXTERNAL_UNSUPPORTED:${gatewayId}`, message: "模型组路线暂不支持外部网关。",
  });
  if (group.virtualModels?.length) {
    for (const [routeIndex, route] of group.routes.entries()) {
      const target = byId.get(route.gatewayId);
      if (target && isExternalGateway(target)) issues.push({ field: "gatewayId", routeIndex, ...external(route.gatewayId) });
    }
  }
  for (const { route, ...position } of routes) {
    const location = { ...position, field: "gatewayId" } as const;
    const target = byId.get(route.gatewayId);
    if (target && isExternalGateway(target)) {
      issues.push({ ...location, ...external(route.gatewayId) });
      continue;
    }
    if (!includeDisabled && route.enabled === false) continue;
    if (!target) issues.push({ ...location, reason: `ROUTE_TARGET_NOT_FOUND:${route.gatewayId}`,
      message: `未找到目标供应商「${route.gatewayId}」，请重新选择。` });
    else if (isGatewayGroup(target)) issues.push({ ...location, reason: `ROUTE_NESTED_GROUP:${route.gatewayId}`,
      message: "请选择供应商作为路线目标。" });
  }
  return issues;
}

export function collectGroupModelIds(
  group: Pick<ModelGroupGateway, "defaultModel" | "routes" | "virtualModels">,
  allGateways: readonly Gateway[],
): string[] {
  return collectGroupModels(group, allGateways)
    .filter(model => !group.virtualModels?.length || model.providerId !== undefined)
    .map(({ id }) => id);
}

export type GatewayModelLimits = Pick<GatewayModelMapping, "contextLength" | "maxOutputTokens">;

function modelLimits(contextLength: number | undefined, maxOutputTokens: number | undefined): GatewayModelLimits {
  return { ...(contextLength !== undefined && { contextLength }), ...(maxOutputTokens !== undefined && { maxOutputTokens }) };
}

export function providerModelLimits(gateway: ProviderGateway, modelId: string, protocol: GatewayProtocol): GatewayModelLimits {
  const { endpoint } = resolveProviderModelEndpoint(gateway, modelId, protocol);
  const model = selectModel(endpoint, modelId);
  return modelLimits(model.declaredContextLength, model.declaredMaxOutputTokens);
}

function smallerKnownLimit(current: number | undefined, candidate: number | undefined) {
  return current === undefined || candidate === undefined ? current ?? candidate : Math.min(current, candidate);
}

// A default name added by the group itself can use any fixed route.
export function fixedRouteModel(group: ModelGroupGateway, byId: ReadonlyMap<string, Gateway>, requested?: string) {
  if (!requested || requested !== group.defaultModel) return requested;
  const declared = group.routes.some(route => {
    const target = byId.get(route.gatewayId);
    if (route.enabled === false || !target || !isProviderGateway(target)) return false;
    if (route.model) return route.model === requested;
    return resolveProviderProtocolEndpoints(target).some(endpoint =>
      endpoint.defaultModel === requested || endpoint.models?.some(model => model.id === requested));
  });
  return declared ? requested : undefined;
}

export function groupModelLimits(
  group: ModelGroupGateway, byId: ReadonlyMap<string, Gateway>, modelId: string, protocol: GatewayProtocol,
): GatewayModelLimits {
  const virtualModel = group.virtualModels?.find(model => model.id === modelId && model.exposed !== false);
  const fixed = !virtualModel ? fixedRouteModel(group, byId, modelId) : undefined;
  let contextLength: number | undefined;
  let maxOutputTokens: number | undefined;
  for (const route of virtualModel?.routes ?? group.routes) {
    const target = byId.get(route.gatewayId);
    if (route.enabled === false || !target || !isProviderGateway(target)) continue;
    const provider = projectGroupRoute(target, protocol, route.model ?? modelId);
    if (!virtualModel && !routeSupportsModel(route, provider, route.model ? fixed : modelId)) continue;
    const resolved = resolveRouteModel(group, route, provider, modelId, Boolean(virtualModel));
    contextLength = smallerKnownLimit(contextLength, resolved.declaredContextLength);
    maxOutputTokens = smallerKnownLimit(maxOutputTokens, resolved.declaredMaxOutputTokens);
  }
  return modelLimits(contextLength, maxOutputTokens);
}

type ModelCompatibility = Pick<GatewayCanRunModelResult, "status" | "reasonCode">;

function providerCanRunModel(provider: ProviderGateway, modelId: string): ModelCompatibility {
  if (provider.authMode === "subscription") return { status: "unknown", reasonCode: "PROVIDER_SUBSCRIPTION" };
  const endpoints = resolveProviderProtocolEndpoints(provider);
  if (endpoints.some(endpoint => endpoint.models?.length &&
      (endpoint.defaultModel === modelId || endpoint.models.some(model => model.id === modelId)))) {
    return { status: "supported", reasonCode: "PROVIDER_DECLARED_MATCH" };
  }
  if (endpoints.some(endpoint => !endpoint.models?.length)) {
    return { status: "unknown", reasonCode: "PROVIDER_PASSTHROUGH_UNDECLARED" };
  }
  return { status: "unsupported", reasonCode: "PROVIDER_DECLARED_MISS" };
}

export function canRunModel(byId: ReadonlyMap<string, Gateway>, { gatewayId, modelId, protocol }: {
  gatewayId: string; modelId: string; protocol?: GatewayProtocol;
}): GatewayCanRunModelResult {
  const gateway = byId.get(gatewayId);
  if (!gateway) return { status: "unsupported", reasonCode: "GATEWAY_NOT_FOUND" };
  const gatewayName = gateway.name;
  if (isProviderGateway(gateway)) {
    return { gatewayName, entryKind: "provider", ...providerCanRunModel(gateway, modelId) };
  }
  if (isExternalGateway(gateway)) {
    const external = { gatewayName, entryKind: "external" as const };
    if (protocol && protocol !== gateway.protocol) return { ...external, status: "unsupported", reasonCode: "PROVIDER_DECLARED_MISS" };
    if (gateway.defaultModel === modelId || gateway.models?.some(model => model.id === modelId)) {
      return { ...external, status: "supported", reasonCode: "PROVIDER_DECLARED_MATCH" };
    }
    return gateway.models?.length ? { ...external, status: "unsupported", reasonCode: "PROVIDER_DECLARED_MISS" }
      : { ...external, status: "unknown", reasonCode: "PROVIDER_PASSTHROUGH_UNDECLARED" };
  }
  const group = { gatewayName, entryKind: "group" as const };
  if (gateway.virtualModels?.length) {
    return collectGroupModelIds(gateway, [...byId.values()]).includes(modelId)
      ? { ...group, status: "supported", reasonCode: "GROUP_VIRTUAL_MATCH" }
      : { ...group, status: "unsupported", reasonCode: "GROUP_VIRTUAL_MISS" };
  }
  const routes = gateway.routes.filter(route => route.enabled !== false);
  if (!routes.length) return { ...group, status: "unsupported", reasonCode: "GROUP_NO_ENABLED_ROUTES" };
  let passthrough = false;
  const fixed = fixedRouteModel(gateway, byId, modelId);
  for (const route of routes) {
    const target = byId.get(route.gatewayId);
    if (!target || !isProviderGateway(target)) continue;
    const status = route.model === undefined ? providerCanRunModel(target, modelId).status : undefined;
    if ((route.model && routeSupportsModel(route, target, fixed)) || status === "supported") {
      return { ...group, status: "supported", reasonCode: "GROUP_FLAT_ROUTE_MATCH" };
    }
    if (status === "unknown") passthrough = true;
  }
  if (gateway.defaultModel === modelId && passthrough) {
    return { ...group, status: "supported", reasonCode: "GROUP_FLAT_ROUTE_MATCH" };
  }
  return passthrough ? { ...group, status: "unknown", reasonCode: "GROUP_FLAT_PASSTHROUGH_UNKNOWN" }
    : { ...group, status: "unsupported", reasonCode: "GROUP_FLAT_NO_MATCHING_ROUTE" };
}

export async function probeModelGroup(
  group: ModelGroupGateway,
  byId: ReadonlyMap<string, Gateway>,
  authorizeTarget: RouteAuthResolver,
  explicitModel?: string,
  requireChatCompletion?: boolean,
  probeProtocol?: GatewayProtocol,
  adapters?: Pick<AdapterRegistry, "resolve">,
): Promise<GatewayTestResult> {
  const started = performance.now();
  const virtual = Boolean(group.virtualModels?.length);
  const routes = locatedRoutes(group);
  if (requireChatCompletion) {
    const missing = routes.find(({ route }) => !route.model);
    if (missing) {
      const { route: _route, ...location } = missing;
      throw invalidArgument("Chat Completions verification requires a model group with explicit route models.",
        { code: "GATEWAY_GROUP_INVALID", field: "model", ...location });
    }
  }
  const groupResults: GatewayRouteTestResult[] = await Promise.all(
    routes.map(async ({ route, ...location }): Promise<GatewayRouteTestResult> => {
      const enabled = route.enabled !== false;
      const base = { gatewayId: route.gatewayId, ...(route.model ? { model: route.model } : {}), enabled, ...location };
      if (!enabled) return { ...base, ok: true, latencyMs: 0 };

      const target = byId.get(route.gatewayId);
      if (!target) {
        return { ...base, field: "gatewayId", ok: false, latencyMs: 0, errorCode: "GATEWAY_ROUTE_NOT_READY", error: `未找到目标供应商「${route.gatewayId}」。` };
      }
      if (isGatewayGroup(target)) {
        return { ...base, ok: false, latencyMs: 0, errorCode: "GATEWAY_GROUP_INVALID", error: "模型组路线不能嵌套指向另一个模型组。" };
      }
      if (isExternalGateway(target)) {
        return { ...base, ok: false, latencyMs: 0, errorCode: "GATEWAY_GROUP_INVALID", error: "模型组路线暂不支持外部网关。" };
      }
      if (requireChatCompletion && !getProviderNativeProtocols(target).includes("openai-chat")) {
        return { ...base, ok: false, latencyMs: 0, errorCode: "PROTOCOL_MISMATCH", error: `协议不匹配（需要 openai-chat，实际 ${target.protocol}）。` };
      }
      const auth = await authorizeTarget(target.id, requireChatCompletion ? "openai-chat" : undefined);
      if (!auth.ok) {
        return {
          ...base,
          ...(probeProtocol !== undefined && !getProviderNativeProtocols(target).includes(probeProtocol) && { protocolBridged: true }),
          ok: false, latencyMs: 0, errorCode: auth.code, error: auth.message,
        };
      }
      const preferredProto = requireChatCompletion ? "openai-chat" : probeProtocol;
      const model = location.virtualModelIndex !== undefined ? group.virtualModels?.[location.virtualModelIndex].id
        : explicitModel ?? group.defaultModel;
      const endpoint = projectGroupRoute(auth.gateway, preferredProto, route.model ?? model);
      if (requireChatCompletion && endpoint.protocol !== "openai-chat") {
        return {
          ...base,
          upstreamProtocol: endpoint.protocol,
          ok: false,
          latencyMs: 0,
          errorCode: "PROTOCOL_MISMATCH",
          error: `协议不匹配（需要 openai-chat，实际 ${endpoint.protocol}）。`,
        };
      }
      const override = virtual ? resolveRouteModel(group, route, endpoint, model, true).upstreamModel : route.model;
      const probedModel = override ?? model ?? endpoint.defaultModel ?? endpoint.models?.[0]?.id;
      const outputLimitWarning =
        (probeProtocol === undefined || endpoint.protocol !== probeProtocol) &&
        (endpoint.protocol === "anthropic-messages" || endpoint.protocol === "openai-chat") &&
        selectModel(endpoint, probedModel).declaredMaxOutputTokens === undefined;
      const res = await probeUpstream(
        endpoint, auth.apiKey, model, override, auth.proxy, auth.refreshAccessToken, requireChatCompletion,
        endpoint.adapter ? await adapters?.resolve(endpoint) : undefined,
      );
      return {
        ...base,
        upstreamProtocol: endpoint.protocol,
        ...(probeProtocol !== undefined && endpoint.protocol !== probeProtocol ? { protocolBridged: true } : {}),
        ...(outputLimitWarning ? { outputLimitWarning: true } : {}),
        ok: res.ok,
        latencyMs: res.latencyMs,
        testedUrl: res.testedUrl,
        endpointReachable: res.endpointReachable,
        authVerified: res.authVerified,
        ...(res.authRejected === true && { authRejected: true }),
        verificationMode: res.verificationMode,
        ...(res.modelUsed !== undefined ? { modelUsed: res.modelUsed } : {}),
        ...(res.httpStatus !== undefined ? { httpStatus: res.httpStatus } : {}),
        ...(res.errorCode ? { errorCode: res.errorCode, error: res.error } : {}),
      };
    }),
  );

  const enabledResults = groupResults.filter((r) => r.enabled);
  const totalLatency = Math.round(performance.now() - started);
  if (enabledResults.length === 0) {
    return {
      ok: false,
      latencyMs: totalLatency,
      testedUrl: `group://${group.id}`,
      errorCode: "GATEWAY_GROUP_INVALID",
      error: "模型组没有启用的供应商路线。",
      groupResults,
    };
  }
  const passed = enabledResults.filter((r) => r.ok).length;
  const allOk = passed === enabledResults.length;
  const firstErr = enabledResults.find((r) => !r.ok);
  return {
    ok: allOk,
    endpointReachable: enabledResults.every(route => route.endpointReachable === true),
    authVerified: enabledResults.every(route => route.authVerified === true),
    ...(enabledResults.every(route => route.authRejected === true) && { authRejected: true }),
    ...(enabledResults.every(route => route.verificationMode === "auth-not-required") && { verificationMode: "auth-not-required" }),
    latencyMs: totalLatency,
    testedUrl: `group://${group.id}`,
    ...(allOk
      ? {}
      : {
          errorCode: passed > 0 ? "GATEWAY_GROUP_PARTIAL_FAILURE" : (firstErr?.errorCode ?? "GATEWAY_GROUP_NO_READY_ROUTE"),
          error: passed > 0
            ? `${passed}/${enabledResults.length} 条启用路线连通正常，另有 ${enabledResults.length - passed} 条失败。`
            : `全部 ${enabledResults.length} 条启用路线探测失败。`,
        }),
    groupResults,
  };
}

export function deriveGroupProtocol(
  group: Pick<ModelGroupGateway, "routes" | "virtualModels">,
  byId: ReadonlyMap<string, Gateway>,
): GatewayProtocol {
  const firstTarget = groupRoutes(group)
    .filter((r) => r.enabled !== false)
    .map((r) => byId.get(r.gatewayId))
    .find((g): g is ProviderGateway => Boolean(g && isProviderGateway(g)));
  return firstTarget?.protocol ?? "openai-chat";
}

export function projectGroupRoute(provider: ProviderGateway, protocol?: GatewayProtocol, model?: string): ProviderGateway {
  const { endpoint } = resolveProviderModelEndpoint(provider, model, protocol);
  return projectProviderEndpoint(provider, endpoint.protocol);
}
