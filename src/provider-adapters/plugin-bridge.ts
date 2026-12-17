import { GATEWAY_PROVIDER_ADAPTER_CAPABILITY, type CapabilityDeclaration, type ProviderRequestPlan } from "@hikoo-core/ai-law-contracts";
import { GATEWAY_PROTOCOL_ORDER } from "@hikoo-core/ai-scroll-spec";
import { z } from "@hikoo-core/ai-tide-core";
import { rpcMethod } from "@hikoo-core/ai-tide-core/plugin";
import { PLUGIN_ID } from "../contract.js";
import type { AdapterRequestPlan, BaseProviderAdapter } from "./base.js";

const access = { kind: "plugin", allowPlugins: [PLUGIN_ID] } as const;
const gateway = z.object({
  id: z.string(),
  name: z.string(),
  protocol: z.enum(GATEWAY_PROTOCOL_ORDER),
  upstreamUrl: z.string(),
  authMode: z.enum(["api-key", "none", "subscription"]),
  adapter: z.string().optional(),
  defaultModel: z.string().optional(),
});
const headers = z.record(z.string(), z.string());
const status = z.number().int();
const responseInput = z.object({ gateway, response: z.object({ status, headers, body: z.string() }) });

function wirePlan({ authScheme: _authScheme, ...plan }: AdapterRequestPlan): ProviderRequestPlan {
  return plan;
}

export function bindProviderAdapterMethods(adapter: BaseProviderAdapter) {
  const planQuota = typeof adapter.planQuotaQuery === "function" ? adapter.planQuotaQuery.bind(adapter) : undefined;
  const parseQuota = typeof adapter.parseQuota === "function" ? adapter.parseQuota.bind(adapter) : undefined;
  const queryQuota = adapter.info.capabilities.queryQuota && planQuota !== undefined && parseQuota !== undefined;
  return {
    "providerAdapter.info": rpcMethod({
      access,
      handler: () => ({ ...adapter.info, capabilities: { ...adapter.info.capabilities, queryQuota } }),
    }),
    "providerAdapter.planListModels": rpcMethod({
      access,
      input: z.object({ gateway, cursor: z.string().optional() }),
      handler: async ({ gateway, cursor }) => wirePlan(await adapter.planListModels(gateway, cursor)),
    }),
    "providerAdapter.parseModels": rpcMethod({
      access,
      input: responseInput,
      handler: ({ gateway, response }) => adapter.parseModels(gateway, response),
    }),
    "providerAdapter.classifyError": rpcMethod({
      access,
      input: z.object({ gateway, status, headers, bodySnippet: z.string() }),
      handler: ({ gateway, status, headers, bodySnippet }) => adapter.classifyError(gateway, status, new Headers(headers), bodySnippet),
    }),
    ...(queryQuota ? {
      "providerAdapter.planQuotaQuery": rpcMethod({
        access,
        input: z.object({ gateway }),
        handler: async ({ gateway }) => {
          const plan = await planQuota(gateway);
          return plan && wirePlan(plan);
        },
      }),
      "providerAdapter.parseQuota": rpcMethod({
        access,
        input: responseInput,
        handler: ({ gateway, response }) => parseQuota(gateway, response),
      }),
    } : {}),
  };
}

export function getProviderAdapterCapability(adapter: BaseProviderAdapter): CapabilityDeclaration {
  return { name: GATEWAY_PROVIDER_ADAPTER_CAPABILITY, version: 1, methods: Object.keys(bindProviderAdapterMethods(adapter)) };
}
