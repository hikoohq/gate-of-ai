import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { CORE_QUOTA_CHANGED_EVENT, failedPrecondition, forbidden, invalidArgument, isValidHikooId, MARKET_CAPABILITY, registerErrorRefs,
  type HarnessConfigureGatewayResult, type QuotaChangedEvent, type SubscriptionOverride } from "@hikoo-core/ai-law-contracts";
import { collectProviderModels, isExternalGateway, isGatewayGroup, isProviderGateway, resolveHikooHome,
  validateNetworkRoutingSave, type GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import { nonEmptyStringSchema, parseWithSchema, readJsonFile, redactSecrets, hikooIdSchema, writeJsonAtomic, z } from "@hikoo-core/ai-tide-core";
import { definePlugin, rpcMethod } from "@hikoo-core/ai-tide-core/plugin";
import { BUILTIN_EGRESS_PRESETS } from "./adapter-presets.js";
import { AdapterRegistry } from "./adapters.js";
import { GATEWAY_AUTH_CHANGED_EVENT, PLUGIN_MANIFEST, type GatewayScopedUsageSummary, type GatewayUsageBudgetConfig,
  type LocalAdapterGatewayRef, type SaveGatewayInput } from "./contract.js";
import { CORE_HARD_THRESHOLD_ERROR, PLUGIN_ERROR_REGISTRY } from "./error-registry.js";
import { ExportKeys, exportKeyGroup, exportKeyName, exportKeyRef, probeIdentifier, probeModelId, probeProtocol } from "./export-keys.js";
import { ExternalModelConfig, externalConfigList, externalConfigPreview, externalConfigRemove, externalConfigWrite } from "./external-config.js";
import { Gateways } from "./gateways.js";
import { canRunModel, collectGroupModelIds, groupModelLimits, providerModelLimits, type GatewayModelLimits } from "./groups.js";
import { ProviderMerge } from "./provider-merge.js";
import { HealthTracker } from "./health.js";
import { LocalAdapterStore } from "./local-adapters.js";
import { GatewayProxy } from "./proxy.js";
import { QuotaTracker } from "./quota.js";
import { listenPortSchema, SettingsStore } from "./settings.js";
import { callGatewayCore, CORE_ID } from "./subscriptions.js";
import { UNATTRIBUTED_USAGE, UsageLabelDirectory, UsageStore } from "./usage.js";
import { createUsageReport, PricingStore, pricingRulesSchema } from "./usage-pricing.js";

registerErrorRefs([...PLUGIN_ERROR_REGISTRY, CORE_HARD_THRESHOLD_ERROR]);

const FORBIDDEN_MSG = "This caller is not allowed to perform the gateway operation.";
const marketAccess = { kind: "plugin", allowPrivileges: ["market"] } as const;

const singleLineSchema = z
  .string()
  .refine((value) => !/[\x00\r\n]/.test(value), "Value must be a single-line string.");

const proxyCredSchema = singleLineSchema.refine(
  (value) => Buffer.byteLength(value, "utf8") <= 255,
  "Proxy credential must be at most 255 UTF-8 bytes.",
);
const nodePasswordSchema = singleLineSchema.refine(
  (value) => Buffer.byteLength(value, "utf8") <= 512,
  "Proxy password must be at most 512 UTF-8 bytes.",
);
const nodeUuidSchema = singleLineSchema.refine(
  (value) => value.length >= 1 && value.length <= 128 && /^[\x21-\x7e]+$/.test(value),
  "Proxy UUID must be 1 to 128 printable non-whitespace ASCII characters.",
);
const fourPartProtocolSchema = z.enum(["http", "socks5"]);

const idSchema = z.object({ id: hikooIdSchema });
const nodeIdSchema = z.object({ nodeId: hikooIdSchema });
const importNodeSchema = z.object({
  raw: nonEmptyStringSchema.optional(),
  url: nonEmptyStringSchema.optional(),
  defaultFourPartProtocol: fourPartProtocolSchema.optional(),
}).refine(({ raw, url }) => (raw === undefined) !== (url === undefined), "Supply proxy import text or a subscription URL.");
const importCommitSchema = z.object({
  importToken: nonEmptyStringSchema,
  items: z.array(z.object({
    candidateId: nonEmptyStringSchema,
    protocol: fourPartProtocolSchema.optional(),
    name: singleLineSchema.max(120).optional(),
  })).min(1).max(500),
});
const kernelInstallSchema = z.union([
  z.object({ mode: z.literal("download").optional() }),
  z.object({
    mode: z.literal("local"),
    binaryPath: singleLineSchema.refine(
      (value) => value.trim().length > 0 && value.length <= 1024,
      "Binary path must be a single-line path up to 1024 characters.",
    ),
  }),
]).optional();

const saveSchema = z.object({
  id: hikooIdSchema,
  document: z.unknown(),
  create: z.boolean().optional(),
  userTags: z.array(z.string()).max(32).optional(),
  apiKey: singleLineSchema.optional(),
  clearApiKey: z.boolean().optional(),
  confirmReuseApiKey: z.boolean().optional(),
  managementKey: singleLineSchema.max(4096).optional(),
  clearManagementKey: z.boolean().optional(),
  proxyUsername: proxyCredSchema.optional(),
  proxyPassword: proxyCredSchema.optional(),
  clearProxyAuth: z.boolean().optional(),
});

const testSchema = z.object({
  id: hikooIdSchema.optional(),
  document: z.unknown(),
  model: z.string().optional(),
  requireChatCompletion: z.boolean().optional(),
  protocol: probeProtocol.optional(),
  apiKey: singleLineSchema.optional(),
  proxyUsername: proxyCredSchema.optional(),
  proxyPassword: proxyCredSchema.optional(),
});

const listModelsSchema = z
  .object({
    id: hikooIdSchema.optional(),
    document: z.unknown().optional(),
    protocol: probeProtocol.optional(),
    apiKey: singleLineSchema.optional(),
    proxyUsername: proxyCredSchema.optional(),
    proxyPassword: proxyCredSchema.optional(),
  })
  .refine(
    (value) => value.id !== undefined || value.document !== undefined,
    "Either a gateway id or document is required.",
  );
const mergeSelection = z.strictObject({ targetId: hikooIdSchema, sourceIds: z.array(hikooIdSchema).min(1).max(2) });
const mergePreviewSchema = z.union([mergeSelection, z.strictObject({})]).optional();

const usageDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional();
const usageAttributionId = z.union([hikooIdSchema, z.literal(UNATTRIBUTED_USAGE), z.literal("")]).optional();
const usageSummarySchema = z.object({
  range: z.enum(["today", "24h", "7d", "30d", "90d", "custom"]).optional(),
  groupBy: z.enum(["detail", "provider", "model", "group", "target", "workspace", "identity", "member", "date", "account", "external-key", "source"]).optional(),
  source: z.enum(["all", "gateway", "account-pool", "native"]).optional(),
  gatewayId: hikooIdSchema.optional(),
  groupId: z.string().max(160).optional(), externalKeyId: z.string().max(160).optional(),
  fromDate: usageDate,
  toDate: usageDate,
  workspaceId: z.union([hikooIdSchema, z.literal(UNATTRIBUTED_USAGE)]).optional(),
  workspacePath: z.string().max(1024).optional(), identityId: usageAttributionId, memberId: usageAttributionId, accountId: usageAttributionId,
  secretaryId: hikooIdSchema.optional(), recordId: z.string().min(1).max(256).optional(),
  model: z.string().max(160).optional(), targetId: z.string().max(160).optional(),
});

const usageReportSchema = usageSummarySchema.extend({
  format: z.enum(["markdown", "csv", "json"]),
  exportDir: nonEmptyStringSchema.optional(),
});

const usageLedgerSchema = usageSummarySchema.extend({
  gatewayId: z.union([hikooIdSchema, z.literal("")]).optional(),
  externalKeyName: z.string().max(160).optional(),
  date: usageDate,
  status: z.union([z.enum(["all", "success", "ok", "error", "429", "5xx", "timeout", "network", "other"]),
    z.number().int().min(100).max(599)]).optional(),
  failoverOnly: z.boolean().optional(),
  preset: z.enum(["top-tokens", "slow-ttft", "errors-failover"]).optional(),
  sortBy: z.enum(["ts", "totalTokens", "estimatedCostUsd", "ttftMs", "durationMs", "tps"]).optional(),
  sortDir: z.enum(["asc", "desc"]).optional(),
  limit: z.number().int().min(1).max(500).optional(),
});

const usdLimit = z.number().finite().positive().max(1_000_000_000).nullable().optional();
const tokenLimit = z.number().int().min(1).max(1_000_000_000_000_000).nullable().optional();
const budgetSchema = z.object({ dailyUsd: usdLimit, monthlyUsd: usdLimit, dailyTokens: tokenLimit, monthlyTokens: tokenLimit });
const budgetDocument = budgetSchema.extend({
  specVersion: z.literal("1"),
  updatedAt: z.string().optional(),
  dailyUsd: usdLimit.catch(undefined),
  monthlyUsd: usdLimit.catch(undefined),
  dailyTokens: tokenLimit.catch(undefined),
  monthlyTokens: tokenLimit.catch(undefined),
});

const usageResetSchema = z.object({
  gatewayId: hikooIdSchema.optional(),
}).optional();

const quotaGetSchema = z.object({
  ids: z.array(hikooIdSchema).max(200).optional(),
  refresh: z.boolean().optional(),
  auto: z.boolean().optional(),
}).optional();
const quotaAutoRefreshOption = z.object({ autoRefresh: z.boolean().optional() });
const wizardInput = exportKeyRef.extend({
  targetId: z.enum(["qoder-cli", "qoder-cn-cli", "traework-desktop", "traework-cn-desktop"]),
  modelId: probeModelId, protocol: probeProtocol, name: probeModelId.optional(),
});

const issueEndpointSchema = z.object({
  gatewayId: hikooIdSchema,
  targetId: nonEmptyStringSchema,
  protocol: probeProtocol.optional(),
  identityId: hikooIdSchema.optional(),
  workspaceId: hikooIdSchema.optional(),
  memberId: hikooIdSchema.optional(),
  secretaryId: hikooIdSchema.optional(),
  recordId: z.string().min(1).max(256).optional(),
  workspacePath: z.string().max(4096).optional(),
  lockedModelId: z.string().optional(),
  sessionAffinityKey: nonEmptyStringSchema.optional(),
  thresholdPolicy: z.unknown().optional(),
});

const revokeEndpointSchema = z.object({
  leaseId: z.string().min(1, "A leaseId is required."),
});

const leasePolicyUpdates = z.object({
  updates: z.array(revokeEndpointSchema.extend({ thresholdPolicy: z.unknown().optional() })),
});

const poolEntriesSchema = z.object({
  entries: z.array(z.object({
    entryId: nonEmptyStringSchema,
    gatewayId: hikooIdSchema,
    lockedModelId: z.string().trim().min(1).refine(value => value !== "*", "A concrete model is required."),
    sessionAffinityKey: nonEmptyStringSchema.optional(),
    policy: z.unknown().optional(),
  })),
  nowMs: z.number().min(0).max(8_640_000_000_000_000).optional(),
});

export function createGateOfAiPlugin(options?: { sameRouteRetryDelayMs?: number }) {
  return definePlugin(PLUGIN_MANIFEST, async (context, kit) => {
  const home = resolveHikooHome(context.homeDir);
  const localAdapters = new LocalAdapterStore(home);
  await localAdapters.load();
  const adapters = new AdapterRegistry(context.host, kit.events, context.logger, localAdapters);
  const health = new HealthTracker((id, next) => {
    kit.events.emit("health.changed", { gatewayId: id, health: next });
    quota.onHealthChanged(id, next);
  });
  const settings = new SettingsStore(context.host);
  const pricing = new PricingStore(context.dataDir);
  const usage = new UsageStore(context.dataDir, () => pricing.listRules());
  const usageLabels = new UsageLabelDirectory(home);
  kit.events.onTopic("opendata.changed", () => usageLabels.invalidate());
  const budgetFile = join(context.dataDir, "usage-budget.json");
  const [, , savedBudget] = await Promise.all([usage.load(), pricing.load(), readJsonFile(budgetFile).catch(() => undefined)]);
  let budget: GatewayUsageBudgetConfig = budgetDocument.safeParse(savedBudget).data ?? { specVersion: "1" };

  const gateways = new Gateways(home, context.host, context.cacheDir, adapters, health, settings, kit.queue);
  const quotaCacheWarning = () => context.logger.warn("额度快照缓存读写失败。");
  const quota = new QuotaTracker(gateways, adapters, health, settings, kit.events, context.cacheDir, { onPersistenceError: quotaCacheWarning });
  await quota.load();
  const subscriptions = await callGatewayCore<{ items: Array<SubscriptionOverride & { scope: "gateway"; scopeId: string }> }>(
    context.host, "quota.subscription.list", { scope: "gateway" }).catch(() => undefined);
  for (const { scopeId, date, renewalMode } of subscriptions?.items ?? [])
    await quota.setSubscription(scopeId, { date, renewalMode }, false);
  kit.events.onTopic(CORE_QUOTA_CHANGED_EVENT, payload => {
    const event = payload as QuotaChangedEvent;
    if (event?.scope === "gateway" && isValidHikooId(event.scopeId))
      return quota.setSubscription(event.scopeId, event.snapshot?.subscriptionOverride).catch(quotaCacheWarning);
  });
  const withQuota = async (gateway: Awaited<ReturnType<Gateways["save"]>>) => {
    const catalog = await quota.invalidate([gateway.id]).catch(quotaCacheWarning);
    return { ...gateway, quota: quota.getSnapshot(gateway, catalog ?? undefined) };
  };
  const localAdapterRefs = async () => {
    const refs = new Map<string, LocalAdapterGatewayRef[]>();
    for (const gateway of await gateways.readAllGateways()) {
      if (!isProviderGateway(gateway) || !gateway.adapter) continue;
      const items = refs.get(gateway.adapter) ?? [];
      items.push({ id: gateway.id, name: gateway.name });
      refs.set(gateway.adapter, items);
    }
    return refs;
  };
  const invalidateLocalAdapterQuota = async (adapterId: string) => {
    const referencedBy = (await localAdapterRefs()).get(adapterId) ?? [];
    for (const { id } of referencedBy) health.reset(id);
    if (referencedBy.length) await quota.invalidate(referencedBy.map(({ id }) => id));
    return referencedBy;
  };
  kit.events.onTopic(GATEWAY_AUTH_CHANGED_EVENT, async (payload) => {
    if (!payload || typeof payload !== "object") return;
    const { gatewayId, state } = payload as { gatewayId?: unknown; state?: unknown };
    if (typeof gatewayId === "string" && (state === "logged-in" || state === "logged-out" || state === "expired")) {
      health.reset(gatewayId);
      await quota.invalidate([gatewayId]).catch(quotaCacheWarning);
    }
  });
  const keys = new ExportKeys(join(context.dataDir, "export-keys.json"), context.host);
  gateways.setExportKeyChecker((id) => keys.list(id).keys.length > 0);
  const proxy = new GatewayProxy(gateways, adapters, health, settings, usage, quota, keys, join(context.dataDir, "proxy-settings.json"), {
    ...options,
    onAffinityPersistenceError: () => context.logger.warn("会话亲和记录读写失败。"),
  });
  const externalConfig = new ExternalModelConfig(() => proxy.status());
  await keys.load();
  await proxy.start();
  const withGroup = <T>(id: string, run: () => Promise<T> | T) => gateways.serial(id, async () => {
    if (isExternalGateway(await gateways.read(id))) throw forbidden("导出 Key 仅支持托管模型组。");
    return run();
  });
  const withExternalGroup = <T>(input: { groupId: string; keyId?: string; modelId: string; protocol: GatewayProtocol },
    run: (limits: GatewayModelLimits) => Promise<T>) => gateways.serial(input.groupId, async () => {
    const gateway = await gateways.read(input.groupId);
    if (isExternalGateway(gateway)) throw forbidden("外部配置仅支持托管模型组。");
    const { modelId, protocol } = input;
    let limits: GatewayModelLimits;
    if (isGatewayGroup(gateway)) {
      const rows = await gateways.readAllGateways();
      const declared = collectGroupModelIds(gateway, rows);
      if ((gateway.virtualModels?.length || declared.length > 0) && !declared.includes(modelId))
        throw invalidArgument("所选模型未在此模型组中公开。");
      limits = groupModelLimits(gateway, new Map(rows.map(row => [row.id, row])), modelId, protocol);
    } else {
      const declared = collectProviderModels(gateway);
      if (declared.length > 0 && !declared.some(row => row.id === modelId))
        throw invalidArgument("所选模型未在此模型组中公开。");
      limits = providerModelLimits(gateway, modelId, protocol);
    }
    if (input.keyId !== undefined && !keys.list(input.groupId).keys.some(key => key.keyId === input.keyId && key.enabled))
      throw invalidArgument("请选择属于此模型组的有效导出 Key。");
    return run(limits);
  });
  const wizardBaseUrl = () => {
    const { running, host, configuredPort, actualPort, portFallback } = proxy.status();
    if (!running || host !== "127.0.0.1" || portFallback || !actualPort || actualPort !== configuredPort)
      throw failedPrecondition("模型网关未在所配置的本机回环端口监听。");
    return `http://127.0.0.1:${actualPort}/v1`;
  };
  const activeWizards = new Set<string>();
  const revokeGateway = async (id: string) => {
    await keys.revoke(id);
    await proxy.revokeGateway(id);
  };
  const deleteGateway = async ({ id }: { id: string }) => {
    const result = await gateways.delete(id, () => revokeGateway(id));
    await quota.forget(id);
    return result;
  };
  const providerMerge = new ProviderMerge(home, context.host, gateways, settings, keys, revokeGateway);
  const pricedUsageContext = async () => ({ gateways: await gateways.readProviderMap(), pricingRules: pricing.listRules() });
  const usageContext = async (labels: ReturnType<UsageLabelDirectory["read"]>, scopeWorkspaceId?: string) => {
    const [priced, names] = await Promise.all([pricedUsageContext(), labels]);
    return { ...priced, labels: names, scopeWorkspaceId, budget };
  };
  const summarizeUsage = async (input?: z.infer<typeof usageSummarySchema>) =>
    usage.summary(input, await usageContext(usageLabels.read(input?.workspaceId)));

  kit.onDispose(async () => {
    try {
      await proxy.dispose();
    } finally {
      adapters.dispose();
      await Promise.all([quota.dispose(), keys.dispose(), usage.dispose()]);
    }
  });

  const instance = {
    methods: kit.rpc({
      "gateways.list": rpcMethod({
        access: "trusted",
        forbiddenMessage: FORBIDDEN_MSG,
        input: quotaAutoRefreshOption.optional(),
        handler: async (input, caller) => {
          const list = await gateways.list();
          const catalog = new Map(list.gateways.map((gateway) => [gateway.id, gateway]));
          const items = list.gateways.map((gateway) => ({ ...gateway, quota: quota.getSnapshot(gateway, catalog) }));
          if (caller?.callerKind === "ui" && input?.autoRefresh !== false) quota.scheduleAutoRefresh(list.gateways, catalog, { mode: "batch" });
          return {
            ...list,
            gateways: items,
            proxy: proxy.status(),
          };
        },
      }),
      "gateways.get": rpcMethod({
        access: "trusted",
        forbiddenMessage: FORBIDDEN_MSG,
        input: idSchema.extend(quotaAutoRefreshOption.shape),
        handler: async (input, caller) => {
          const gateway = await gateways.get(input.id);
          const catalog = gateway.entryKind === "group" ? await gateways.readProviderMap() : undefined;
          const snapshot = quota.getSnapshot(gateway, catalog);
          if (caller?.callerKind === "ui" && input.autoRefresh !== false) quota.scheduleAutoRefresh([gateway], catalog, { mode: "single" });
          return { ...gateway, quota: snapshot };
        },
      }),
      "gateways.secret.reveal": rpcMethod({
        access: "ownUi",
        forbiddenMessage: FORBIDDEN_MSG,
        input: idSchema.extend({ kind: z.enum(["apiKey", "proxy", "managementKey"]) }),
        handler: ({ id, kind }) => kind === "apiKey" ? gateways.revealApiKey(id)
          : kind === "managementKey" ? gateways.revealManagementKey(id) : gateways.revealProxyAuth(id),
      }),
      "gateways.quota.get": rpcMethod({
        access: "trusted",
        forbiddenMessage: FORBIDDEN_MSG,
        input: quotaGetSchema,
        handler: (input) => quota.getSnapshots(input),
      }),
      "gateways.adapters": rpcMethod({
        access: "trusted",
        forbiddenMessage: FORBIDDEN_MSG,
        handler: async () => {
          const [loaded, subscriptionTargets] = await Promise.all([adapters.listAdapters(), gateways.subscriptions.listTargets()]);
          const presets = new Map(BUILTIN_EGRESS_PRESETS.map(preset => [preset.categoryId, preset]));
          for (const { egress } of loaded) {
            if (egress && !presets.has(egress.categoryId)) presets.set(egress.categoryId, egress);
          }
          return { adapters: loaded, subscriptionTargets, egressPresets: [...presets.values()], localIssues: localAdapters.listIssues() };
        },
      }),
      "gateways.adapters.listLocal": rpcMethod({
        access: "ownUi", forbiddenMessage: FORBIDDEN_MSG, input: z.strictObject({}).optional(),
        handler: async () => {
          const [, refs] = await Promise.all([localAdapters.reload(), localAdapterRefs()]);
          return {
            adapters: localAdapters.list().map(({ document, info }) => ({ document, info, referencedBy: refs.get(document.id) ?? [] })),
            issues: localAdapters.listIssues(),
          };
        },
      }),
      "gateways.adapters.save": rpcMethod({
        access: "ownUi", serialize: true, forbiddenMessage: FORBIDDEN_MSG,
        input: idSchema.extend({ document: z.unknown(), create: z.boolean().optional() }),
        handler: async ({ id, document, create }) => {
          const adapter = await localAdapters.save(id, document, create);
          const referencedBy = await invalidateLocalAdapterQuota(id);
          return { adapter: { document: adapter.document, info: adapter.info, referencedBy } };
        },
      }),
      "gateways.adapters.delete": rpcMethod({
        access: "ownUi", serialize: true, forbiddenMessage: FORBIDDEN_MSG, input: idSchema,
        handler: async ({ id }) => {
          await localAdapters.delete(id);
          const referencedBy = await invalidateLocalAdapterQuota(id);
          return { removed: true, id, referencedBy };
        },
      }),
      "gateways.subscription.status": rpcMethod({
        access: "ownUi", forbiddenMessage: FORBIDDEN_MSG, input: idSchema,
        handler: ({ id }) => gateways.subscriptions.status(id),
      }),
      "gateways.subscription.start": rpcMethod({
        access: "ownUi", forbiddenMessage: FORBIDDEN_MSG, input: idSchema,
        handler: ({ id }) => gateways.startSubscription(id),
      }),
      "gateways.subscription.cancel": rpcMethod({
        access: "ownUi", forbiddenMessage: FORBIDDEN_MSG, input: idSchema,
        handler: ({ id }) => gateways.subscriptions.cancel(id),
      }),
      "gateways.subscription.logout": rpcMethod({
        access: "ownUi", forbiddenMessage: FORBIDDEN_MSG, input: idSchema,
        handler: async ({ id }) => {
          const result = await gateways.logoutSubscription(id);
          health.reset(id);
          await quota.invalidate([id]);
          return result;
        },
      }),
      "gateway.status": rpcMethod({
        access: "trusted",
        forbiddenMessage: FORBIDDEN_MSG,
        handler: () => proxy.status(),
      }),
      "gateway.port.set": rpcMethod({
        access: "ownUi", input: z.strictObject({ port: listenPortSchema }), handler: ({ port }) => proxy.setPort(port),
      }),
      "gateways.exportKeys.list": rpcMethod({
        access: "ownUi", input: exportKeyGroup, handler: ({ groupId }) => withGroup(groupId, () => keys.list(groupId)),
      }),
      "gateways.exportKeys.create": rpcMethod({
        access: "ownUi", input: exportKeyGroup.extend({ name: exportKeyName.optional() }),
        handler: ({ groupId, name }) => withGroup(groupId, () => keys.create(groupId, name)),
      }),
      "gateways.exportKeys.update": rpcMethod({
        access: "ownUi", input: exportKeyRef.extend({ name: exportKeyName.optional(), enabled: z.boolean().optional() }),
        handler: input => withGroup(input.groupId, () => keys.update(input)),
      }),
      "gateways.exportKeys.rotate": rpcMethod({
        access: "ownUi", input: exportKeyRef, handler: ({ groupId, keyId }) => withGroup(groupId, () => keys.rotate(groupId, keyId)),
      }),
      "gateways.exportKeys.revoke": rpcMethod({
        access: "ownUi", input: exportKeyRef, handler: ({ groupId, keyId }) => gateways.serial(groupId, () => keys.revoke(groupId, keyId)),
      }),
      "gateways.exportKeys.reveal": rpcMethod({
        access: "ownUi", input: exportKeyRef, handler: ({ groupId, keyId }) => withGroup(groupId, () => keys.reveal(groupId, keyId)),
      }),
      "gateways.exportKeys.probe": rpcMethod({
        access: "ownUi", input: exportKeyRef.extend({ timeoutMs: z.number().int().positive().max(30_000).optional(),
          modelId: probeModelId.optional(), protocol: probeProtocol.optional(), probeId: probeIdentifier.optional() }),
        handler: ({ groupId, keyId, timeoutMs, ...target }) => keys.probe(groupId, keyId, timeoutMs, target,
          payload => kit.events.emit("exportKeys.probeFinished", payload)),
      }),
      "gateways.exportKeys.copySensitive": rpcMethod({
        access: "ownUi", input: exportKeyRef, handler: ({ groupId, keyId }) => withGroup(groupId, () => keys.copySensitive(groupId, keyId)),
      }),
      "gateways.externalConfig.runWizard": rpcMethod({
        access: "ownUi", input: wizardInput,
        handler: async input => {
          const { groupId, keyId, targetId, modelId, protocol, name } = input;
          if (activeWizards.has(targetId)) throw failedPrecondition("该引擎已有配置向导在运行。");
          activeWizards.add(targetId);
          try {
            const baseUrl = await withExternalGroup(input, async () => wizardBaseUrl());
            const probeToken = "hikoo-loopback-probe-" + randomBytes(12).toString("hex");
            const probe = proxy.registerLoopbackProbe(probeToken, { modelId, protocol });
            const request = { targetId, baseUrl, modelId, protocol, modelName: name, probeToken };
            const scrub = (result: HarnessConfigureGatewayResult, apiKey?: string): HarnessConfigureGatewayResult => {
              const clean = (value: string) => redactSecrets(value, [apiKey, probeToken]);
              return { ok: result.ok, saved: result.saved, stage: clean(result.stage), requiresLogin: result.requiresLogin,
                errorCode: result.errorCode, ...(result.message && { message: clean(result.message) }),
                stages: result.stages.map(({ stage, status, detail }) => ({ stage: clean(stage), status, ...(detail && { detail: clean(detail) }) })) };
            };
            const isQoder = targetId === "qoder-cli" || targetId === "qoder-cn-cli";
            try {
              const checked = scrub(await callGatewayCore<HarnessConfigureGatewayResult>(context.host, "harnesses.configureGateway", {
                ...request, phase: "probe", ...(isQoder && { timeoutMs: 660_000 }),
              }));
              if (!checked.ok) return { ...checked, saved: false };
              const abort = (): HarnessConfigureGatewayResult => ({
                ok: false, saved: false, stage: "destination", errorCode: "LOOPBACK_ABORT", stages: checked.stages,
                message: "未观测到客户端对本机回环的直达探测请求，已中止并拒绝读取真实导出 Key。",
              });
              if (!probe.observed()) return abort();
              const apiKey = await withExternalGroup(input, async () => {
                if (!probe.observed() || wizardBaseUrl() !== baseUrl) return;
                const revealed = await keys.reveal(groupId, keyId);
                if (!probe.observed() || wizardBaseUrl() !== baseUrl) throw failedPrecondition("网关监听端口已更改，请重试。");
                return revealed.apiKey;
              });
              if (!apiKey) return abort();
              return scrub(await callGatewayCore<HarnessConfigureGatewayResult>(context.host, "harnesses.configureGateway", {
                ...request, phase: "commit", apiKey, ...(isQoder && { timeoutMs: 90_000 }),
              }), apiKey);
            } catch {
              return { ok: false, saved: false, stage: "preflight", stages: [], errorCode: "FAILED",
                message: "配置向导未能完成，请检查引擎状态后重试。" } satisfies HarnessConfigureGatewayResult;
            } finally {
              probe.dispose();
            }
          } finally {
            activeWizards.delete(targetId);
          }
        },
      }),
      "gateways.externalConfig.list": rpcMethod({
        access: "ownUi", input: externalConfigList, handler: input => externalConfig.list(input),
      }),
      "gateways.externalConfig.preview": rpcMethod({
        access: "ownUi", input: externalConfigPreview, handler: input => withExternalGroup(input, model => externalConfig.preview(input, model)),
      }),
      "gateways.externalConfig.write": rpcMethod({
        access: "ownUi", input: externalConfigWrite, handler: input => withExternalGroup(input,
          model => externalConfig.write(input, async () => (await keys.reveal(input.groupId, input.keyId)).apiKey, model)),
      }),
      "gateways.externalConfig.remove": rpcMethod({
        access: "ownUi", input: externalConfigRemove, handler: input => externalConfig.remove(input),
      }),
      "gateway.network.routing.get": rpcMethod({
        access: "ownUi",
        handler: () => callGatewayCore(context.host, "network.routing.get", {}),
      }),
      "gateway.network.routing.save": rpcMethod({
        access: "ownUi", serialize: true,
        input: z.record(z.string(), z.unknown()),
        handler: async ({ listenPort, ...params }) => {
          const save = () => callGatewayCore<Record<string, unknown>>(context.host, "network.routing.save", params);
          if (listenPort === undefined) return save();
          const port = parseWithSchema(listenPortSchema, listenPort, "listenPort");
          validateNetworkRoutingSave(params);
          return { ...await proxy.saveWithPort(port, save), listenPort: port };
        },
      }),
      "gateway.network.nodes.setAuth": rpcMethod({
        access: "ownUi", serialize: true,
        input: nodeIdSchema.extend({
          username: proxyCredSchema.optional(),
          password: nodePasswordSchema.optional(),
          uuid: nodeUuidSchema.optional(),
        }),
        handler: (params) => callGatewayCore(context.host, "network.nodes.setAuth", params),
      }),
      "gateway.network.nodes.clearAuth": rpcMethod({
        access: "ownUi", serialize: true, input: nodeIdSchema,
        handler: (params) => callGatewayCore(context.host, "network.nodes.clearAuth", params),
      }),
      "gateway.network.nodes.revealSecret": rpcMethod({
        access: "ownUi", input: nodeIdSchema,
        handler: async (params) => {
          const auth = await callGatewayCore<{
            nodeId: string;
            hasAuth: boolean;
            username: string | null;
            password: string | null;
            uuid?: string | null;
          }>(
            context.host, "network.nodes.revealSecret", params,
          );
          return { ...auth, uuid: auth.uuid ?? null, configured: auth.hasAuth };
        },
      }),
      "gateway.network.nodes.test": rpcMethod({
        access: "ownUi", input: nodeIdSchema,
        handler: (params) => callGatewayCore(context.host, "network.nodes.test", params),
      }),
      "gateway.network.nodes.importParse": rpcMethod({
        access: "ownUi", input: importNodeSchema,
        handler: (params) => settings.importNetworkNodes(params),
      }),
      "gateway.network.nodes.importCommit": rpcMethod({
        access: "ownUi", serialize: true, input: importCommitSchema,
        handler: (params) => callGatewayCore(context.host, "network.nodes.importCommit", params),
      }),
      "gateway.network.kernel.status": rpcMethod({
        access: "ownUi",
        handler: () => callGatewayCore(context.host, "network.kernel.status", {}),
      }),
      "gateway.network.kernel.install": rpcMethod({
        access: "ownUi", serialize: true, input: kernelInstallSchema,
        handler: (params) => callGatewayCore(context.host, "network.kernel.install", params ?? { mode: "download" }),
      }),
      "gateway.network.kernel.uninstall": rpcMethod({
        access: "ownUi", serialize: true,
        handler: () => callGatewayCore(context.host, "network.kernel.uninstall", {}),
      }),
      "gateways.userTags.save": rpcMethod({
        access: "ownUi", serialize: true,
        input: idSchema.extend({
          kind: z.enum(["gateway", "proxy-node"]).optional(),
          tags: z.array(nonEmptyStringSchema).max(32),
        }),
        handler: ({ id, kind, tags }) => gateways.saveUserTags(id, tags, kind),
      }),
      "gateways.canRunModel": rpcMethod({
        access: { kind: "plugin", allowPrivileges: ["market", "identity-auth", "groups"] },
        input: z.strictObject({ gatewayId: hikooIdSchema, modelId: nonEmptyStringSchema, protocol: probeProtocol.optional() }),
        handler: async input => canRunModel(await gateways.readProviderMap(), input),
      }),
      "gateway.usage.feed": rpcMethod({
        access: { kind: "plugin", allowPlugins: [CORE_ID] },
        forbiddenMessage: FORBIDDEN_MSG,
        input: z.strictObject({}).optional(),
        handler: async () => usage.feed(await pricedUsageContext()),
      }),
      "gateway.usage.summary": rpcMethod({
        access: "trusted",
        forbiddenMessage: FORBIDDEN_MSG,
        handler: async (params, caller) => {
          if (caller?.callerKind === "plugin" && caller.callerPrivileges?.includes("groups")) {
            const { workspaceId, groupBy } = params;
            if (!isValidHikooId(workspaceId) || groupBy !== "member") throw forbidden(FORBIDDEN_MSG);
            const labels = usageLabels.read(workspaceId);
            if (!(await labels).workspaces.has(workspaceId)) throw forbidden(FORBIDDEN_MSG);
            const input = parseWithSchema(usageSummarySchema, params, "gateway.usage.summary");
            const summary = usage.summary(input, await usageContext(labels, workspaceId));
            const { budgetStatus: _budget, facets: _facets, updatedAt: _updated, ...scoped } = summary;
            return scoped satisfies GatewayScopedUsageSummary;
          }
          const input = parseWithSchema(usageSummarySchema, params, "gateway.usage.summary");
          if (caller?.callerKind !== "plugin" || caller.callerId === CORE_ID) return summarizeUsage(input);
          if (input.source && input.source !== "gateway" ||
              input.groupBy && ["workspace", "identity", "member", "account", "external-key"].includes(input.groupBy) ||
              input.workspaceId !== undefined || input.workspacePath !== undefined || input.identityId !== undefined || input.memberId !== undefined ||
              input.accountId !== undefined || input.externalKeyId !== undefined || input.secretaryId !== undefined || input.recordId !== undefined) {
            throw forbidden(FORBIDDEN_MSG);
          }
          const summary = usage.summary(input, await pricedUsageContext());
          const rows = summary.rows.map(({ identityId: _identity, memberId: _member, workspacePath: _path, workspaceId: _workspace,
            workspaceName: _workspaceName, identityName: _identityName, memberName: _memberName, ...row }) => row);
          return { ...summary, rows };
        },
      }),
      "gateway.usage.ledger": rpcMethod({
        access: "ownUi",
        input: usageLedgerSchema.optional(),
        handler: async (input) => usage.queryLedger(input, await usageContext(usageLabels.read(input?.workspaceId))),
      }),
      "gateway.usage.budget.get": rpcMethod({ access: "ownUi", handler: () => budget }),
      "gateway.usage.budget.save": rpcMethod({
        access: "ownUi",
        serialize: true,
        input: budgetSchema,
        handler: async limits => {
          const next = { ...budget, ...limits, updatedAt: new Date().toISOString() };
          await writeJsonAtomic(budgetFile, next, { mode: 0o600 });
          return budget = next;
        },
      }),
      "gateway.pricing.get": rpcMethod({
        access: "ownUi",
        handler: () => pricing.get(),
      }),
      "gateway.pricing.save": rpcMethod({
        access: "ownUi",
        serialize: true,
        input: z.object({ rules: pricingRulesSchema }),
        handler: ({ rules }) => pricing.save(rules),
      }),
      "gateway.usage.report": rpcMethod({
        access: "ownUi",
        input: usageReportSchema,
        handler: (input) => {
          const report = async () => createUsageReport(await summarizeUsage(input), input.format, input.exportDir, input);
          return input.exportDir === undefined ? report() : kit.queue.run("gateway.usage.report", report);
        },
      }),
      "gateway.usage.reset": rpcMethod({
        access: "ownUi",
        forbiddenMessage: FORBIDDEN_MSG,
        input: usageResetSchema,
        handler: (input) => usage.reset(input?.gatewayId),
      }),
      "gateways.save": rpcMethod({
        access: "ownUi",
        serialize: true,
        forbiddenMessage: FORBIDDEN_MSG,
        input: saveSchema,
        handler: async (input: SaveGatewayInput) => withQuota(await gateways.save(input)),
      }),
      "gateways.ensureApiKey": rpcMethod({
        access: "ownUi",
        serialize: true,
        forbiddenMessage: FORBIDDEN_MSG,
        input: z.object({
          id: hikooIdSchema, expectedDocument: z.record(z.string(), z.unknown()),
          apiKey: singleLineSchema.refine(value => value.trim().length > 0, "An API key is required."),
        }),
        handler: async ({ id, expectedDocument, apiKey }) => {
          if (await gateways.ensureApiKey(id, expectedDocument, apiKey)) await quota.invalidate([id]);
          const gateway = await gateways.get(id);
          return { ...gateway, quota: quota.getSnapshot(gateway) };
        },
      }),
      "gateways.delete": rpcMethod({
        access: "ownUi",
        serialize: true,
        forbiddenMessage: FORBIDDEN_MSG,
        input: idSchema,
        handler: deleteGateway,
      }),
      "gateways.merge.preview": rpcMethod({
        access: "ownUi", input: mergePreviewSchema,
        handler: input => providerMerge.preview(input?.targetId && input.sourceIds
          ? { targetId: input.targetId, sourceIds: input.sourceIds } : undefined),
      }),
      "gateways.merge": rpcMethod({
        access: "ownUi", serialize: true, input: mergeSelection.extend({ expectedFingerprint: nonEmptyStringSchema }),
        handler: async input => {
          const result = await providerMerge.commit(input);
          const [gateway] = await Promise.all([withQuota(result.gateway), ...result.mergedSourceIds.map(id => quota.forget(id))]);
          return { ...result, gateway };
        },
      }),
      "gateways.test": rpcMethod({
        access: "ownUi",
        forbiddenMessage: FORBIDDEN_MSG,
        input: testSchema,
        handler: (input) => gateways.test(input),
      }),
      "market.gateways.create": rpcMethod({
        access: marketAccess,
        serialize: true,
        input: z.strictObject({ id: hikooIdSchema, document: z.record(z.string(), z.unknown()), apiKey: singleLineSchema.optional() }),
        handler: async (input) => {
          const gateway = await gateways.save({ ...input, create: true });
          await quota.invalidate([gateway.id]);
          return { document: gateway.document };
        },
      }),
      "market.gateways.delete": rpcMethod({
        access: marketAccess,
        serialize: true,
        input: idSchema.strict(),
        handler: deleteGateway,
      }),
      "market.gateways.verifyRoutes": rpcMethod({
        access: marketAccess,
        input: z.strictObject({ id: hikooIdSchema, document: z.looseObject({ entryKind: z.literal('group') }), requireChatCompletion: z.boolean() }),
        handler: (input) => gateways.test(input),
      }),
      "market.gateways.validateRoutes": rpcMethod({
        access: marketAccess,
        input: z.strictObject({
          protocol: probeProtocol.optional(),
          routes: z.array(z.strictObject({ slotKey: nonEmptyStringSchema, gatewayId: hikooIdSchema, model: nonEmptyStringSchema.optional() })),
        }),
        handler: ({ routes }) => gateways.validateMarketRoutes(routes),
      }),
      "gateways.listModels": rpcMethod({
        access: "ownUi",
        forbiddenMessage: FORBIDDEN_MSG,
        input: listModelsSchema,
        handler: (input) => gateways.listModels(input),
      }),
      "gateways.resetHealth": rpcMethod({
        access: "ownUi",
        forbiddenMessage: FORBIDDEN_MSG,
        input: idSchema,
        handler: async (input) => {
          const result = await gateways.resetHealth(input.id);
          await quota.invalidate([input.id, ...(result.resetIds ?? [])]);
          return result;
        },
      }),
      "gateway.issueEndpoint": rpcMethod({
        access: { kind: "plugin", allowPlugins: [CORE_ID] },
        forbiddenMessage: FORBIDDEN_MSG,
        input: issueEndpointSchema,
        handler: (input) => proxy.issueEndpoint(input),
      }),
      "gateway.revokeEndpoint": rpcMethod({
        access: { kind: "plugin", allowPlugins: [CORE_ID] },
        forbiddenMessage: FORBIDDEN_MSG,
        input: revokeEndpointSchema,
        handler: (input) => proxy.revokeEndpoint(input.leaseId),
      }),
      "gateway.updateLeasePolicy": rpcMethod({
        access: { kind: "plugin", allowPlugins: [CORE_ID] },
        forbiddenMessage: FORBIDDEN_MSG,
        input: leasePolicyUpdates,
        handler: ({ updates }) => proxy.updateLeasePolicy(updates),
      }),
      "gateways.evaluatePoolEntries": rpcMethod({
        access: { kind: "plugin", allowPlugins: [CORE_ID] },
        forbiddenMessage: FORBIDDEN_MSG,
        input: poolEntriesSchema,
        handler: ({ entries, nowMs }) => proxy.evaluatePoolEntries(entries, nowMs),
      }),
    }),
  };
  const deleteNativeGateway = instance.methods["gateways.delete"];
  instance.methods["gateways.delete"] = async (params, caller) => {
    // Release the gateway write queue before calling back into Market.
    const result = await deleteNativeGateway(params, caller);
    await context.host.callCapability(MARKET_CAPABILITY, "market.adopted.forget", {
      type: "provider_preset", localId: params.id,
    }).catch(() => undefined);
    return result;
  };
  return instance;
  });
}

export const gateOfAiPlugin = createGateOfAiPlugin();

export default gateOfAiPlugin;
