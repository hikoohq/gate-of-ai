import * as assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import {
  GATEWAY_PROVIDER_ADAPTER_METHODS, PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR,
  type CapabilityDeclaration, type PluginHostBridge, type RpcHandler,
} from "@hikoo-core/ai-law-contracts";
import { isProviderGateway, validateGateway, type ProviderGateway } from "@hikoo-core/ai-scroll-spec";
import { createEventBus, definePlugin } from "@hikoo-core/ai-tide-core/plugin";
import { AdapterRegistry } from "./adapters.js";
import { PLUGIN_ID } from "./contract.js";
import { BaseProviderAdapter, bindProviderAdapterMethods, getProviderAdapterCapability } from "./index.js";
import type { AdapterGateway } from "./provider-adapters/base.js";
import { BUILTIN_BY_ID } from "./provider-adapters/index.js";
import { OpenCodeGoAdapter, resolveProtocolBaseUrl } from "./provider-adapters/providers/opencode-go.js";
import { upstreamHeaders, upstreamUrl } from "./upstream.js";

const openCodeBase = "https://opencode.ai/inference/go";

function gateway(fields: Record<string, unknown> = {}): ProviderGateway {
  const value = validateGateway("fixture", {
    specVersion: "1", name: "Fixture", protocol: "openai-chat", upstreamUrl: `${openCodeBase}/openai/v1`,
    authMode: "api-key", adapter: "opencode-go", ...fields,
  });
  assert.ok(isProviderGateway(value));
  return value;
}

test("F-11 DeepSeek strips the Anthropic suffix before planning the balance endpoint", async () => {
  const adapter = BUILTIN_BY_ID.get("deepseek")!;
  const origin = "https://api.deepseek.com";
  for (const [base, protocol] of [
    [`${origin}/anthropic/v1`, "anthropic-messages"],
    [`${origin}/anthropic`, "anthropic-messages"],
    [`${origin}/v1`, "openai-chat"],
    ["https://proxy.example/custom/v1", "openai-chat"],
  ]) {
    const plan = await adapter.planQuotaQuery!(gateway({ adapter: "deepseek", protocol, upstreamUrl: base }));
    assert.equal(plan?.url, base.startsWith(origin) ? `${origin}/user/balance` : "https://proxy.example/custom/user/balance", base);
  }
});

test("F-11 Volcengine lists models on v3 from coding and compatible endpoints", async () => {
  const adapter = BUILTIN_BY_ID.get("volcengine-ark")!;
  const origin = "https://ark.cn-beijing.volces.com";
  for (const [suffix, protocol] of [
    ["/api/coding/v1", "anthropic-messages"],
    ["/api/compatible/v1", "anthropic-messages"],
    ["/api/coding", "anthropic-messages"],
    ["/api/compatible/v3", "openai-chat"],
    ["/api/v3", "openai-chat"],
  ]) {
    const plan = await adapter.planListModels(gateway({ adapter: "volcengine-ark", protocol, upstreamUrl: origin + suffix }));
    assert.equal(plan.url, `${origin}/api/v3/models`, suffix);
  }
});

test("F-11 Moonshot plans versioned Anthropic balance endpoints in both regions", async () => {
  const adapter = BUILTIN_BY_ID.get("moonshot")!;
  for (const origin of ["https://api.moonshot.cn", "https://api.moonshot.ai"]) {
    for (const [suffix, protocol] of [
      ["", "anthropic-messages"], ["/anthropic", "anthropic-messages"], ["/v1", "openai-chat"],
    ]) {
      const plan = await adapter.planQuotaQuery!(gateway({ adapter: "moonshot", protocol, upstreamUrl: origin + suffix }));
      assert.equal(plan?.url, `${origin}/v1/users/me/balance`, origin + suffix);
    }
  }
});

test("New API and LiteLLM plan Anthropic models and proxy quota on root and prefixed bases", async () => {
  for (const [id, quotaPath] of [["new-api", "/api/usage/token/"], ["litellm", "/key/info"]] as const) {
    const adapter = BUILTIN_BY_ID.get(id)!;
    for (const base of ["https://proxy.example", "https://proxy.example/mount"]) {
      for (const suffix of ["", "/", "/v1", "/v1/"]) {
        const input = gateway({ adapter: id, protocol: "anthropic-messages", upstreamUrl: base + suffix });
        assert.equal((await adapter.planListModels(input)).url, `${base}/v1/models`);
        assert.equal((await adapter.planQuotaQuery?.(input))?.url, base + quotaPath);
      }
    }
  }
});

test("F-11 OpenRouter normalizes official roots and preserves reverse-proxy prefixes", async () => {
  const adapter = BUILTIN_BY_ID.get("openrouter")!;
  for (const [upstreamUrl, protocol, modelsBase] of [
    ["https://openrouter.ai", "anthropic-messages", "https://openrouter.ai/api/v1"],
    ["https://openrouter.ai/api", "anthropic-messages", "https://openrouter.ai/api/v1"],
    ["https://openrouter.ai/api/v1", "openai-chat", "https://openrouter.ai/api/v1"],
    ["https://proxy.example/custom/v1", "anthropic-messages", "https://proxy.example/custom/v1"],
    ["https://proxy.example/custom", "openai-chat", "https://proxy.example/custom"],
  ]) {
    const input = gateway({ adapter: "openrouter", protocol, upstreamUrl });
    assert.equal((await adapter.planQuotaQuery!(input))?.url, modelsBase + "/key", upstreamUrl);
    assert.equal((await adapter.planListModels(input)).url, modelsBase + "/models", upstreamUrl);
  }
});

test("OpenRouter shares the resolved inference base with models and quota on each protocol", async t => {
  const adapter = BUILTIN_BY_ID.get("openrouter")!;
  for (const [protocol, requestPath] of [["openai-chat", "/chat/completions"], ["openai-responses", "/responses"], ["anthropic-messages", "/messages"]] as const) {
    await t.test(protocol, async () => {
      const official = "https://openrouter.ai", proxy = "https://proxy.example/custom";
      const bases = [
        [official, official + "/api/v1"], [official + "/api/", official + "/api/v1"], [official + "/api/v1", official + "/api/v1"],
        [proxy, proxy], [proxy + "/api", proxy + "/api"], [proxy + "/v1", proxy + "/v1"],
      ];
      const actual = await Promise.all(bases.map(async ([url]) => {
        const input = gateway({ adapter: "openrouter", protocol, upstreamUrl: url });
        return [upstreamUrl(input), upstreamUrl(input, true), (await adapter.planListModels(input)).url, (await adapter.planQuotaQuery!(input))?.url];
      }));
      assert.deepEqual(actual, bases.map(([, base]) => {
        const resolved = protocol === "anthropic-messages" && !base.endsWith("/v1") ? base + "/v1" : base;
        return [resolved + requestPath, resolved + "/models", resolved + "/models", resolved + "/key"];
      }));
    });
  }
});

test("OpenCode Go normalizes vendor bases and retains session, auth and legacy quota routing", async () => {
  const adapter = new OpenCodeGoAdapter();
  for (const suffix of ["/google/v1beta", "/google/v1", "/google", "/openai/v1", "/openai", "/anthropic/v1", "/anthropic", "/v1beta", "/v1"]) {
    assert.equal(resolveProtocolBaseUrl(openCodeBase + suffix + "/", "google-gemini"), `${openCodeBase}/google/v1beta`);
  }
  const input = gateway({ upstreamUrl: `${openCodeBase}/google/v1beta`, headers: { "x-opencode-session": "stored" } });
  assert.equal(upstreamUrl(input), `${openCodeBase}/openai/v1/chat/completions`);
  assert.equal(upstreamUrl({ ...input, protocol: "openai-responses" }), `${openCodeBase}/openai/v1/responses`);
  assert.equal(upstreamUrl({ ...input, protocol: "anthropic-messages" }), `${openCodeBase}/anthropic/v1/messages`);
  assert.equal(upstreamUrl({ ...input, upstreamUrl: "https://proxy.example/custom/v1" }), "https://proxy.example/custom/v1/chat/completions");
  assert.equal((await adapter.planListModels(input)).url, `${openCodeBase}/v1/models`);
  const routed = gateway({ upstreamUrl: "https://proxy.example/custom/v1", endpoints: { "anthropic-messages": { upstreamUrl: `${openCodeBase}/anthropic/v1` } } });
  assert.equal((await adapter.planQuotaQuery(routed)).url, `${openCodeBase}/v1/usage`);
  const headers = upstreamHeaders(input, "fixture-key", { "x-opencode-session": "client" }, true, { "x-opencode-session": "plan" });
  assert.equal(headers.get("x-opencode-session"), "client");
  assert.equal(headers.get("authorization"), "Bearer fixture-key");
});

test("OpenCode Go filters non-chat rows and resolves only unambiguous native catalog protocols", async () => {
  const data = [
    { id: "minimax-m4", type: "chat", recommended_api: "chat-completions", api: { messages: {} } },
    { id: "responses", type: "chat", api: { responses: {} } },
    { id: "messages", type: "chat", api: { native: { base_url: `${openCodeBase}/anthropic/v1` } } },
    {
      id: "gemini-4-argon", type: "chat", recommended_api: "interactions", api: { "generate-content": {} },
      limit: { context: 1_048_576, output: 65_536 }, capabilities: { reasoning: { effort: ["low", "high", "low", "bad\nvalue"] } },
    },
    { id: "ambiguous", type: "chat", api: { native: { base_url: `${openCodeBase}/openai/v1` } } },
    { id: "multi", type: "chat", api: { responses: {}, messages: {} } },
    { id: "legacy" },
    { id: "embedding", type: "embedding" },
    { id: "decision", type: "decision", recommended_api: "messages" },
    { id: "legacy-audio", recommended_api: "audio" },
    { id: "legacy-embedding", api: { embeddings: {} } },
  ];
  const result = await new OpenCodeGoAdapter().parseModels(gateway(), { status: 200, headers: {}, body: JSON.stringify({ data }) });
  assert.deepEqual(result.models, [
    { id: "minimax-m4", recommendedProtocol: "openai-chat", supportedProtocols: ["openai-chat", "anthropic-messages"] },
    { id: "responses", recommendedProtocol: "openai-responses", supportedProtocols: ["openai-responses"] },
    { id: "messages", recommendedProtocol: "anthropic-messages", supportedProtocols: ["anthropic-messages"] },
    {
      id: "gemini-4-argon", recommendedProtocol: "google-gemini", supportedProtocols: ["google-gemini"],
      contextLength: 1_048_576, maxOutputTokens: 65_536, reasoningEfforts: ["low", "high"],
    },
    { id: "ambiguous" },
    { id: "multi", supportedProtocols: ["openai-responses", "anthropic-messages"] },
    { id: "legacy" },
  ]);
});

function providerHost(
  capability: CapabilityDeclaration,
  invoke: (method: string, params: Record<string, unknown>, pluginId?: string) => unknown,
  pluginIds = ["fixture.adapter"],
): PluginHostBridge {
  const events = new EventEmitter();
  return {
    listCapabilities: () => [capability],
    listCapabilityProviders: name => name === capability.name ? pluginIds.map(pluginId => ({ pluginId, capability })) : [],
    async callCapability<T>(_name: string, method: string, params: Record<string, unknown> = {}, options?: { pluginId?: string }): Promise<T> {
      return invoke(method, params, options?.pluginId) as T;
    },
    emitEvent: (topic, payload) => { events.emit(topic, payload); },
    onEvent: (topic, handler) => { events.on(topic, handler); return () => { events.off(topic, handler); }; },
  };
}

test("a bound provider serves the six published RPCs through the external registry", async (t) => {
  let received: AdapterGateway | undefined;
  const adapter = new class extends OpenCodeGoAdapter {
    override async planListModels(input: AdapterGateway, cursor?: string) {
      received = input;
      assert.equal(cursor, "next");
      return { ...await super.planListModels(input), authScheme: "bearer" as const };
    }
  }();
  // The registry reserves the built-in ID for the built-in adapter.
  adapter.info.id = "external-go";
  const pluginId = "fixture.adapter";
  const capability = getProviderAdapterCapability(adapter);
  const calls = new Set<string>();
  let methods: Record<string, RpcHandler>;
  const host = providerHost(capability, (method, params) => {
    calls.add(method);
    return methods[method](params, { callerKind: "plugin", callerId: PLUGIN_ID });
  });
  const instance = await definePlugin({
    manifestVersion: PLUGIN_MANIFEST_VERSION, protocolMajor: PLUGIN_PROTOCOL_MAJOR, id: pluginId,
    name: "Fixture adapter", version: "1.0.0", kind: "capability", capabilities: [capability], entry: { module: "./index.js" },
  }, (_context, kit) => ({ methods: kit.rpc(bindProviderAdapterMethods(adapter)) })).activate({
    pluginId, host, dataDir: ".", configDir: ".", cacheDir: ".",
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  methods = instance.methods!;
  const events = createEventBus(host, PLUGIN_ID);
  const registry = new AdapterRegistry(host, events);
  t.after(async () => { registry.dispose(); events.dispose(); await instance.dispose?.(); });

  const input = gateway({
    adapter: adapter.info.id, headers: { "x-fixture-private": "only-at-the-gateway" }, defaultModel: "fixture-default",
  });
  const resolved = await registry.resolve(input);
  assert.ok(resolved?.isExternal);
  assert.deepEqual(resolved.info.defaultEnabledProtocols, adapter.info.defaultEnabledProtocols);
  assert.deepEqual(resolved.info.upstreamProtocolUrls, adapter.info.upstreamProtocolUrls);
  assert.equal(resolved.info.sharedAuthHeader, true);
  const plan = await resolved.planListModels(input, "next");
  assert.deepEqual(plan, { url: `${openCodeBase}/v1/models`, method: "GET", includeAuth: true });
  assert.deepEqual(received, {
    id: input.id, name: input.name, protocol: input.protocol, upstreamUrl: input.upstreamUrl, authMode: "api-key", adapter: input.adapter,
    defaultModel: input.defaultModel,
  });
  const parsed = await resolved.parseModels(input, {
    status: 200, headers: {}, body: JSON.stringify({ data: [{ id: "gemini", type: "chat", recommended_api: "generate-content", reasoningEfforts: ["high"] }] }),
  });
  assert.deepEqual(parsed.models, [{ id: "gemini", recommendedProtocol: "google-gemini", supportedProtocols: ["google-gemini"], reasoningEfforts: ["high"] }]);
  assert.equal((await resolved.classifyError(input, 429, new Headers({ "retry-after": "3" }), "busy")).retryAfterMs, 3_000);
  assert.equal((await resolved.planQuotaQuery?.(input))?.url, `${openCodeBase}/v1/usage`);
  const quota = await resolved.parseQuota?.(input, { status: 200, headers: {}, body: '{"rolling":{"usedPercent":10}}' });
  assert.equal((quota as { state: string }).state, "ok");
  assert.deepEqual(calls, new Set<string>(GATEWAY_PROVIDER_ADAPTER_METHODS));
});

test("the bridge only advertises quota RPCs when both quota hooks are implemented", () => {
  const adapter = new class extends BaseProviderAdapter {
    override async planQuotaQuery() { return { url: `${openCodeBase}/v1/usage`, method: "GET" as const }; }
  }(new OpenCodeGoAdapter().info);
  const methods = getProviderAdapterCapability(adapter).methods!;
  assert.ok(methods.includes("providerAdapter.planListModels"));
  assert.ok(!methods.includes("providerAdapter.planQuotaQuery"));
  assert.ok(!methods.includes("providerAdapter.parseQuota"));
});

for (const topic of ["throne.plugin.updated", "throne.registry.changed"]) {
  test(`${topic} discards an adapter info response from before the update`, async (t) => {
    const adapterInfo = { ...new OpenCodeGoAdapter().info, id: "external-go", name: "New provider" };
    let beginOldRequest!: () => void;
    let finishOldRequest!: () => void;
    const oldRequestStarted = new Promise<void>(resolve => { beginOldRequest = resolve; });
    const oldResponse = new Promise<typeof adapterInfo>(resolve => {
      finishOldRequest = () => resolve({ ...adapterInfo, name: "Old provider" });
    });
    let first = true;
    const host = providerHost({ name: "gateway.provider-adapter", version: 1 }, () => {
      if (!first) return adapterInfo;
      first = false;
      beginOldRequest();
      return oldResponse;
    });
    const events = createEventBus(host, PLUGIN_ID);
    const registry = new AdapterRegistry(host, events);
    t.after(() => { registry.dispose(); events.dispose(); });
    const input = gateway({ adapter: adapterInfo.id });
    const initial = registry.resolve(input);
    await oldRequestStarted;
    host.emitEvent(topic, { pluginId: "fixture.adapter" });
    assert.equal((await registry.resolve(input))?.info.name, "New provider");
    finishOldRequest();
    assert.equal(await initial, undefined);
    assert.equal((await registry.resolve(input))?.info.name, "New provider");
  });
}

test("discovery drops a cached plugin version invalidated while its sibling is still loading", async (t) => {
  const builtin = new OpenCodeGoAdapter().info;
  const updated = { ...builtin, id: "fast-fixture", name: "Updated provider" };
  const sibling = { ...builtin, id: "slow-fixture", name: "Slow provider" };
  const pluginIds = ["fixture.adapter"];
  let current = { ...updated, name: "Old provider" };
  let startSibling!: () => void;
  let finishSibling!: () => void;
  const siblingStarted = new Promise<void>(resolve => { startSibling = resolve; });
  const siblingReply = new Promise<typeof sibling>(resolve => { finishSibling = () => resolve(sibling); });
  const host = providerHost({ name: "gateway.provider-adapter", version: 1 }, (_method, _params, pluginId) => {
    if (pluginId === "fixture.adapter") return current;
    startSibling();
    return siblingReply;
  }, pluginIds);
  const events = createEventBus(host, PLUGIN_ID);
  const registry = new AdapterRegistry(host, events);
  t.after(() => { registry.dispose(); events.dispose(); });
  const input = gateway({ adapter: updated.id });
  assert.equal((await registry.resolve(input))?.info.name, "Old provider");

  pluginIds.push("fixture.sibling");
  const discovering = registry.listAdapters();
  await siblingStarted;
  current = updated;
  host.emitEvent("throne.plugin.updated", { pluginId: "fixture.adapter" });
  finishSibling();

  const listed = await discovering;
  assert.equal(listed.find(({ id }) => id === sibling.id)?.name, sibling.name);
  assert.ok(!listed.some(({ id, name }) => id === updated.id && name === "Old provider"));
  assert.equal((await registry.resolve(input))?.info.name, updated.name);
});

const marketPreset = new URL("../../market-of-ai/provider-presets/opencode-go/preset.json", import.meta.url);
test("OpenCode Go market preset follows the Gate adapter contract", { skip: !existsSync(marketPreset) }, () => {
  const preset = JSON.parse(readFileSync(marketPreset, "utf8"));
  const info = BUILTIN_BY_ID.get("opencode-go")!.info;
  for (const key of ["supportedProtocols", "defaultEnabledProtocols", "protocolUpstreamUrls", "upstreamProtocolUrls",
    "capabilities", "defaultAuthMode", "defaultAuthHeader", "defaultAuthPrefix", "sharedAuthHeader", "defaultHeaders"] as const) {
    assert.deepEqual(preset[key], info[key], key);
  }
  assert.equal(BUILTIN_BY_ID.get("google-vertex")?.info.capabilities.listModels, false);
});
