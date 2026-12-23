import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { conflict, failedPrecondition, MARKET_MARKER, type CoreIdentityDocumentItem, type PluginHostBridge } from "@hikoo-core/ai-law-contracts";
import {
  configDigest, effectiveGatewayAuth, getProviderNativeProtocols, isGatewayGroup, isProviderGateway, normalizeUserTags, readCatalog,
  resolveProviderModelEndpoint, resolveProviderProtocolEndpoints, validateGateway,
  type Document, type Gateway, type GatewayGroupRoute, type Identity, type ModelGroupGateway, type ProviderGateway,
  type ResolvedProviderProtocolEndpoint,
} from "@hikoo-core/ai-scroll-spec";
import {
  isOpenCodeGoUpstream, OPENCODE_GO_ADAPTER, usesOpenCodeGoQuota,
  type GatewayMergeCandidateGroup, type GatewayMergePlan, type GatewayMergeResult,
} from "./contract.js";
import type { ExportKeys } from "./export-keys.js";
import { isOpenRouterManagementGateway, type Gateways, type SaveGatewayInput } from "./gateways.js";
import { validateGroupRoutes } from "./groups.js";
import type { SettingsStore } from "./settings.js";
import { callGatewayCore } from "./subscriptions.js";

interface MergeInput { targetId: string; sourceIds: string[] }
type MergeConflictCode =
  | "MERGE_API_KEY_MISMATCH"
  | "MERGE_AUTH_HEADER_CONFLICT"
  | "MERGE_AUTH_MODE_CONFLICT"
  | "MERGE_GROUP_ROUTE_CONFLICT"
  | "MERGE_IDENTITY_MODEL_AMBIGUOUS"
  | "MERGE_INVALID_SOURCES"
  | "MERGE_MANAGEMENT_KEY_CONFLICT"
  | "MERGE_ORIGIN_CONFLICT"
  | "MERGE_PROTOCOL_CONFLICT"
  | "MERGE_PROVIDER_CONFIG_CONFLICT"
  | "MERGE_PROXY_CONFLICT"
  | "MERGE_REFERENCE_INVALID"
  | "MERGE_TAG_CONFLICT";

type Change<T> = { before: T; document: Document };
const ids = (rows: Array<{ id: string; name: string }>) => rows.map(({ id, name }) => ({ id, name }));
const auth = (provider: ProviderGateway, protocol = provider.protocol) => {
  const { authMode, authHeader, authPrefix } = effectiveGatewayAuth({ ...provider, protocol });
  return [authMode, authHeader?.toLowerCase(), authPrefix];
};
const proxyOf = (gateway: ProviderGateway) => gateway.proxy ?? { mode: "default" as const };
const hashKey = (value: string) => createHash("sha256").update(value).digest();
const equalKeys = (first: string, second: string) => timingSafeEqual(hashKey(first), hashKey(second));
const mergeChanged = () => conflict("供应商或引用已变化，请重新预览后再合并。", { code: "MERGE_STATE_CHANGED" });
const mergeConflictError = (code: MergeConflictCode, message: string) => failedPrecondition(message, { code });

function sourceKey(gateway: ProviderGateway): string | undefined {
  if (gateway.authMode === "subscription") return;
  const endpoints = resolveProviderProtocolEndpoints(gateway, { includeDisabled: true });
  const origin = new URL(gateway.upstreamUrl).origin;
  if (endpoints.some(({ upstreamUrl }) => new URL(upstreamUrl).origin !== origin)) return;
  const officialGo = usesOpenCodeGoQuota(gateway) && endpoints.every(({ upstreamUrl }) => isOpenCodeGoUpstream(upstreamUrl));
  if (gateway.adapter === OPENCODE_GO_ADAPTER && !officialGo) return;
  return JSON.stringify([officialGo, officialGo ? OPENCODE_GO_ADAPTER : gateway.adapter ?? "", origin]);
}

function candidates(gateways: Gateway[]): GatewayMergeCandidateGroup[] {
  const groups = new Map<string, ProviderGateway[]>();
  for (const gateway of gateways) {
    if (!isProviderGateway(gateway)) continue;
    const source = sourceKey(gateway);
    if (source === undefined) continue;
    const key = JSON.stringify([source, auth(gateway)[0]]);
    const rows = groups.get(key) ?? [];
    rows.push(gateway);
    groups.set(key, rows);
  }
  return [...groups.values()].flatMap(rows => {
    const protocols = rows.flatMap(getProviderNativeProtocols);
    if (rows.length < 2 || new Set(protocols).size !== protocols.length) return [];
    const [target, ...sources] = rows;
    return [{ targetId: target.id, name: target.name, protocols, sourceIds: sources.map(({ id }) => id) }];
  });
}

export class ProviderMerge {
  private readonly fingerprintKey = randomBytes(32);

  constructor(
    private readonly home: string,
    private readonly host: PluginHostBridge,
    private readonly gateways: Gateways,
    private readonly settings: SettingsStore,
    private readonly keys: Pick<ExportKeys, "listByGroups" | "reassignGroup" | "restoreGroups">,
    private readonly revokeSource: (id: string) => Promise<void>,
  ) {}

  async preview(input?: MergeInput) {
    if (!input) {
      const { resources } = await readCatalog(this.home, ["gateway"]);
      return { candidates: candidates(resources.filter((entry): entry is Gateway => entry.kind === "gateway")) };
    }
    const catalog = await this.catalog();
    return { candidates: candidates(catalog.gateways), plan: (await this.plan(input, catalog)).preview };
  }

  private async catalog() {
    const { resources, errors } = await readCatalog(this.home, ["gateway", "identity"]);
    return { gateways: resources.filter((entry): entry is Gateway => entry.kind === "gateway"),
      identities: resources.filter((entry): entry is Identity => entry.kind === "identity"), errors };
  }

  private async credentials(gateway: ProviderGateway) {
    const { id } = gateway;
    const [key, management, proxy, item] = await Promise.all([
      this.gateways.revealApiKey(id),
      this.gateways.readManagementKey(id),
      this.settings.revealProviderProxyAuth(id),
      this.gateways.get(id),
    ]);
    return {
      id, apiKey: key.kind === "apiKey" ? key.value ?? undefined : undefined, management,
      proxy: proxy.kind === "proxy" && proxy.configured ? { username: proxy.username!, password: proxy.password! } : undefined,
      userTags: item.userTags,
    };
  }

  private async plan({ targetId, sourceIds }: MergeInput, catalog: Awaited<ReturnType<ProviderMerge["catalog"]>>) {
    type Credential = Awaited<ReturnType<ProviderMerge["credentials"]>>;
    const sourceSet = new Set(sourceIds);
    const target = catalog.gateways.find(row => row.id === targetId);
    const rows = [target, ...[...sourceSet].sort().map(id => catalog.gateways.find(row => row.id === id))];
    const providers = rows.filter((row): row is ProviderGateway => !!row && isProviderGateway(row));
    const conflicts: Array<{ code: MergeConflictCode; message: string }> = [];
    const issue = (code: MergeConflictCode, message: string) => conflicts.push({ code, message });
    const groups: Change<ModelGroupGateway>[] = [];
    const identities: Change<Identity>[] = [];
    const affectedExportKeys = this.keys.listByGroups([...sourceSet])
      .map(({ keyId, name, groupId }) => ({ keyId, name, sourceGatewayId: groupId }));
    const empty: GatewayMergePlan["target"] = { id: targetId, name: target?.name ?? targetId, protocols: [] };
    const result = (details: GatewayMergePlan["target"], snapshot?: unknown, commit?: {
      target: ProviderGateway; document: Document; previous: Credential; apiKey?: string; managementKey?: string; userTags: string[];
    }) => {
      const expectedFingerprint = snapshot === undefined ? "" : createHmac("sha256", this.fingerprintKey).update(configDigest(snapshot)).digest("hex");
      const preview = { canMerge: conflicts.length === 0, expectedFingerprint, target: details,
        affectedGroups: ids(groups.map(({ before }) => before)), affectedIdentities: ids(identities.map(({ before }) => before)),
        affectedExportKeys, conflicts } satisfies GatewayMergePlan;
      return { preview, groups, identities, commit };
    };
    if (rows.length !== providers.length || sourceSet.size !== sourceIds.length || sourceSet.has(targetId) || !sourceSet.size) {
      issue("MERGE_INVALID_SOURCES", "请选择一个保留的供应商，以及其他仍存在的供应商。");
      return result(empty);
    }
    const primary = providers[0], originalSource = sourceKey(primary);
    if (!originalSource || providers.some(row => sourceKey(row) !== originalSource))
      issue("MERGE_ORIGIN_CONFLICT", "这些供应商的实际接口地址不同源，或使用了订阅登录，无法共用凭证。");
    if (providers.some(row => auth(row)[0] !== auth(primary)[0]))
      issue("MERGE_AUTH_MODE_CONFLICT", "这些供应商的登录方式不同，无法合并。");
    if (providers.some(row => !isDeepStrictEqual(proxyOf(row), proxyOf(primary))))
      issue("MERGE_PROXY_CONFLICT", "这些供应商的网络代理不同，请先统一代理设置。");
    if (providers.slice(1).some(row => row.document[MARKET_MARKER] || (row.timeoutMs ?? 120_000) !== (primary.timeoutMs ?? 120_000)))
      issue("MERGE_PROVIDER_CONFIG_CONFLICT", "来源供应商包含独立的市场关联或超时设置，无法无损合并。");

    const endpoints = new Map<ResolvedProviderProtocolEndpoint["protocol"], { endpoint: ResolvedProviderProtocolEndpoint; owner: ProviderGateway }>();
    for (const owner of providers) for (const endpoint of resolveProviderProtocolEndpoints(owner, { includeDisabled: true })) {
      if (endpoints.has(endpoint.protocol)) issue("MERGE_PROTOCOL_CONFLICT", `多条记录配有 ${endpoint.protocol} 端点，请先处理重复协议。`);
      else endpoints.set(endpoint.protocol, { endpoint, owner });
    }
    const protocols = [...endpoints.values()].filter(({ endpoint }) => endpoint.enabled !== false).map(({ endpoint }) => endpoint.protocol);
    const details = { ...empty, protocols, proxy: primary.proxy };
    const sharedAuth = [primary, { authHeader: undefined, authPrefix: undefined }, ...providers.slice(1)].find(settings =>
      [...endpoints.values()].every(({ endpoint, owner }) =>
        isDeepStrictEqual(auth(owner, endpoint.protocol), auth({ ...primary, authHeader: settings.authHeader, authPrefix: settings.authPrefix }, endpoint.protocol))));
    if (!sharedAuth) issue("MERGE_AUTH_HEADER_CONFLICT", "合并后无法保留每条协议原有的认证头或前缀，请先统一认证设置。");
    if (catalog.errors.length) issue("MERGE_REFERENCE_INVALID", "有供应商或身份配置无法读取，无法确认全部引用。");
    if (conflicts.length) return result(details);

    const endpointValues = [...endpoints.values()].map(({ endpoint }) => endpoint);
    const lower = (headers?: Record<string, string>) => Object.fromEntries(
      Object.entries(headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
    const endpointHeaders = endpointValues.map(endpoint => lower(endpoint.headers));
    const headers = Object.fromEntries(Object.entries(endpointHeaders[0]).filter(([key, val]) =>
      endpointHeaders.every(row => row[key] === val)));
    const document = { ...primary.document, authHeader: sharedAuth?.authHeader, authPrefix: sharedAuth?.authPrefix, headers,
      endpoints: Object.fromEntries(endpointValues.map(({ protocol, ...endpoint }, index) => [protocol, {
        ...endpoint, headers: Object.fromEntries(Object.entries(endpointHeaders[index]).filter(([key]) => !Object.hasOwn(headers, key))),
      }])),
    };
    const merged = validateGateway(primary.id, document) as ProviderGateway;
    const byId = new Map(providers.map(row => [row.id, row]));
    for (const row of catalog.gateways) {
      if (!isGatewayGroup(row)) continue;
      const routes = [...row.routes, ...(row.virtualModels ?? []).flatMap(({ routes }) => routes)];
      if (!routes.some(route => sourceSet.has(route.gatewayId))) continue;
      const replace = (route: GatewayGroupRoute) => sourceSet.has(route.gatewayId) ? { ...route, gatewayId: targetId } : route;
      const migrated = { ...row.document, routes: row.routes.map(replace),
        virtualModels: row.virtualModels?.map(model => ({ ...model, routes: model.routes.map(replace) })) };
      groups.push({ before: row, document: migrated });
      try {
        const next = validateGateway(row.id, migrated) as ModelGroupGateway;
        const invalid = validateGroupRoutes(next, catalog.gateways.map(gateway => gateway.id === targetId ? merged : gateway));
        const changesEndpoint = (route: GatewayGroupRoute, requireModel: boolean) => {
          const source = byId.get(route.gatewayId);
          return Boolean(source && sourceSet.has(source.id) && (!requireModel || route.model !== undefined) &&
            resolveProviderModelEndpoint(source, route.model).endpoint.protocol !==
              resolveProviderModelEndpoint(merged, route.model).endpoint.protocol);
        };
        const changesRouteEndpoint = Boolean(
          row.virtualModels?.some(model => model.routes.some(route => changesEndpoint(route, false))) ||
          row.routes.some(route => changesEndpoint(route, true)),
        );
        if (invalid.length || changesRouteEndpoint) throw failedPrecondition("Invalid merged route.");
      } catch {
        issue("MERGE_GROUP_ROUTE_CONFLICT", `模型组「${row.name}」合并后存在重复路线或会更换原生端点，请先调整路线。`);
      }
    }
    for (const identity of catalog.identities) {
      const source = identity.gateway ? byId.get(identity.gateway) : undefined;
      if (!source) continue;
      const model = identity.model ?? source.defaultModel;
      const resolveModel = (provider: ProviderGateway) => {
        const { endpoint } = resolveProviderModelEndpoint(provider, model);
        const requested = model ?? endpoint.defaultModel;
        const upstream = endpoint.models?.find(({ id }) => id === requested)?.requestModel ?? requested;
        return [endpoint.protocol, upstream];
      };
      if (!isDeepStrictEqual(resolveModel(source), resolveModel(merged))) {
        issue("MERGE_IDENTITY_MODEL_AMBIGUOUS", `派生身份「${identity.name}」的模型「${model ?? "默认模型"}」合并后会改用其他协议或上游模型。请先调整模型别名。`);
      }
      if (!sourceSet.has(source.id)) continue;
      identities.push({ before: identity, document: { ...identity.document, gateway: targetId,
        ...(identity.model === undefined && model && { model }) } });
    }

    const credentials = await Promise.all(providers.map(row => this.credentials(row)));
    const [previous] = credentials;
    const keySource = credentials.find(row => row.apiKey !== undefined);
    const managementSource = credentials.find(row => row.management !== undefined);
    const apiKey = keySource?.apiKey, managementKey = managementSource?.management;
    if (apiKey && credentials.some(row => row.apiKey !== undefined && !equalKeys(apiKey, row.apiKey)))
      issue("MERGE_API_KEY_MISMATCH", "这些供应商配置了不同的 API Key，无法用同一份凭证。");
    if (managementKey && (!isOpenRouterManagementGateway(merged) ||
        credentials.some(row => row.management !== undefined && !equalKeys(managementKey, row.management))))
      issue("MERGE_MANAGEMENT_KEY_CONFLICT", "这些供应商的管理密钥不一致或无法保留。");
    if (credentials.some(row => !isDeepStrictEqual(row.proxy, previous.proxy)))
      issue("MERGE_PROXY_CONFLICT", "这些供应商的代理凭证不同，请先统一代理设置。");
    const userTags = [...new Set(credentials.flatMap(row => row.userTags))];
    try { normalizeUserTags(userTags); } catch { issue("MERGE_TAG_CONFLICT", "合并后的自定义标签超过保存限制，请先精简标签。"); }
    return result({ ...details, credentialSourceId: keySource?.id },
      [providers.map(row => row.document), groups.map(({ before }) => before.document),
        identities.map(({ before }) => before.document), affectedExportKeys, credentials],
      { target: primary, document: merged.document, apiKey, managementKey, previous, userTags });
  }

  async commit(input: MergeInput & { expectedFingerprint: string }): Promise<GatewayMergeResult> {
    const { preview, groups, identities, commit } = await this.plan(input, await this.catalog());
    if (preview.expectedFingerprint !== input.expectedFingerprint) throw mergeChanged();
    if (!preview.canMerge || !commit) {
      const first = preview.conflicts[0];
      throw mergeConflictError(first.code, first.message);
    }
    const { target, document, apiKey, managementKey, previous, userTags } = commit;
    const undo: Array<() => Promise<unknown>> = [];
    const save = (params: SaveGatewayInput) => this.gateways.save({ ...params, create: false });
    const saveIdentity = (id: string, document: Document, expectedDocument: Document) =>
      callGatewayCore<CoreIdentityDocumentItem>(this.host, "identities.save", { id, document, expectedDocument });
    let gateway: GatewayMergeResult["gateway"];
    let migratedExportKeyIds: string[] = [];
    const rollback = async () => {
      let rollbackFailed = false;
      for (const restore of undo.reverse()) {
        try { await restore(); } catch { rollbackFailed = true; }
      }
      if (rollbackFailed) {
        throw failedPrecondition("合并中止，部分引用未能回滚。源供应商仍保留，请检查后重新预览。", { code: "MERGE_ROLLBACK_INCOMPLETE" });
      }
    };
    try {
      undo.push(() => save({ id: target.id, document: target.document, apiKey: previous.apiKey, clearApiKey: previous.apiKey === undefined,
        managementKey: previous.management, clearManagementKey: managementKey !== undefined && previous.management === undefined,
        ...(userTags.length && { userTags: previous.userTags }) }));
      gateway = await save({ id: target.id, document, apiKey, managementKey, ...(userTags.length && { userTags }) });
      for (const change of groups) {
        undo.push(() => save({ id: change.before.id, document: change.before.document }));
        await save({ id: change.before.id, document: change.document });
      }
      for (const change of identities) {
        const { id, document: before } = change.before;
        const updated = await saveIdentity(id, change.document, before);
        undo.push(() => saveIdentity(id, before, updated.document));
      }
      const migratedKeys = await this.keys.reassignGroup(input.sourceIds, target.id);
      if (migratedKeys.length) {
        migratedExportKeyIds = migratedKeys.map(({ keyId }) => keyId);
        undo.push(() => this.keys.restoreGroups(migratedKeys));
      }
      const current = await this.catalog();
      if (current.identities.some(row => row.gateway && input.sourceIds.includes(row.gateway)) ||
          this.keys.listByGroups(input.sourceIds).length > 0) throw mergeChanged();
    } catch (error) {
      await rollback();
      throw error;
    }
    const deletedSourceIds: string[] = [];
    for (const id of input.sourceIds) {
      try {
        await this.gateways.delete(id, () => this.revokeSource(id));
        deletedSourceIds.push(id);
      } catch (error) {
        if (deletedSourceIds.length === 0) {
          await rollback();
          throw error;
        }
        throw failedPrecondition(
          "部分来源供应商删除失败，已完成迁移的引用无法自动回滚到已删来源；请刷新列表确认迁移状态并手动清理剩余来源。",
          {
            code: "MERGE_SOURCE_DELETE_INCOMPLETE",
            deletedSourceIds,
            remainingSourceIds: input.sourceIds.filter(s => !deletedSourceIds.includes(s)),
            migratedExportKeyIds,
          },
        );
      }
    }
    return { gateway, mergedSourceIds: input.sourceIds,
      updatedGroupIds: groups.map(({ before }) => before.id), updatedIdentityIds: identities.map(({ before }) => before.id),
      migratedExportKeyIds };
  }
}
