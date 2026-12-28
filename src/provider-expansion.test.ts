import * as assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { isProviderGateway, validateGateway, type GatewayProtocol, type ProviderGateway } from "@hikoo-core/ai-scroll-spec";
import { provider, setup } from "./gateway.test.js";
import { BUILTIN_BY_ID } from "./adapter-presets.js";
import { fetchUpstreamModels, probeUpstream, upstreamHeaders, upstreamUrl } from "./upstream.js";

const adapter = (id: string) => BUILTIN_BY_ID.get(id)!;
function gateway(id: string, protocol: GatewayProtocol = "openai-chat", url?: string): ProviderGateway {
  const { info } = adapter(id);
  const document = validateGateway(id, {
    name: id, specVersion: "1", entryKind: "provider", adapter: id, protocol,
    upstreamUrl: url ?? info.protocolUpstreamUrls?.[protocol] ?? info.defaultUpstreamUrl!,
    authMode: "api-key",
    ...(info.sharedAuthHeader ? { authHeader: info.defaultAuthHeader, authPrefix: info.defaultAuthPrefix } : {}),
  });
  if (!isProviderGateway(document)) throw new Error("Expected provider gateway");
  return document;
}
const response = (value: unknown) => ({ body: JSON.stringify(value), status: 200, headers: {} });

test("Anthropic bases share the same model discovery, no-model probe and balance paths with or without v1", async t => {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url!);
    const ok = req.url === "/proxy/v1/models";
    res.writeHead(ok ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "catalog-model" }] }));
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => new Promise<void>(done => server.close(() => done())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  for (const suffix of ["", "/v1/"]) {
    const base: string = "http://127.0.0.1:" + address.port + "/proxy";
    const gw = gateway("new-api", "anthropic-messages", base + suffix), spec = adapter(gw.id);
    assert.deepEqual((await fetchUpstreamModels(gw, spec, "fixture-key")).models.map(item => item.id), ["catalog-model"]);
    assert.equal((await probeUpstream(gw, undefined, undefined, undefined, undefined, undefined, false, spec)).ok, true);
    assert.equal((await spec.planQuotaQuery?.(gw))?.url, base + "/api/usage/token/");
    const step = gateway("stepfun", "anthropic-messages", "https://api.stepfun.com" + suffix);
    assert.equal((await adapter(step.id).planQuotaQuery?.(step))?.url, "https://api.stepfun.com/v1/accounts");
    const dashscope = gateway("dashscope", "anthropic-messages", "https://dashscope.aliyuncs.com/apps/anthropic" + suffix);
    assert.equal((await adapter(dashscope.id).planListModels(dashscope)).url, "https://dashscope.aliyuncs.com/compatible-mode/v1/models");
    const deepseek = gateway("deepseek", "anthropic-messages", "https://api.deepseek.com/anthropic" + suffix);
    assert.equal((await adapter(deepseek.id).planListModels(deepseek)).url, "https://api.deepseek.com/v1/models");
  }
  assert.deepEqual(requests, Array(4).fill("/proxy/v1/models"));
});

test("uses the matching protocol endpoint and documented credential header", async () => {
  const cases: [string, GatewayProtocol, string, string, string][] = [
    ["aws-bedrock", "anthropic-messages", "/anthropic/v1/messages", "authorization", "Bearer key"],
    ["vercel-ai-gateway", "openai-responses", "/v1/responses", "authorization", "Bearer key"],
    ["vercel-ai-gateway", "anthropic-messages", "/v1/messages", "x-api-key", "key"],
    ["novita", "openai-chat", "/openai/chat/completions", "authorization", "Bearer key"],
    ["novita", "anthropic-messages", "/anthropic/v1/messages", "authorization", "Bearer key"],
    ["infini-ai", "anthropic-messages", "/maas/v1/messages", "authorization", "Bearer key"],
    ["ppio", "anthropic-messages", "/anthropic/v1/messages", "authorization", "Bearer key"],
  ];
  for (const [id, protocol, path, header, value] of cases) {
    const gw = gateway(id, protocol);
    assert.equal(new URL(upstreamUrl(gw)).pathname, path, id);
    assert.equal(upstreamHeaders(gw, "key").get(header), value, id);
  }
  const azure = gateway("azure-openai", "anthropic-messages", "https://resource.services.ai.azure.com/anthropic");
  const plan = await adapter(azure.id).planListModels(azure);
  assert.equal(plan.url, "https://resource.services.ai.azure.com/openai/v1/models");
  assert.equal(upstreamHeaders(azure, "key", {}, false, plan.headers, plan.includeAuth, plan.authScheme).get("api-key"), "key");
  assert.equal(adapter("google-vertex").info.capabilities.listModels, false);
});

test("maps OpenAI, Cohere and Cloudflare model catalogs and propagates cursors", async () => {
  const cohere = gateway("cohere");
  assert.deepEqual(await adapter(cohere.id).parseModels(cohere, response({
    models: [{ name: "command-a-03-2025" }], next_page_token: "token+two",
  })), { models: [{ id: "command-a-03-2025" }], nextCursor: "token+two" });
  const next = await adapter(cohere.id).planListModels(cohere, "token+two");
  assert.equal(next.url, "https://api.cohere.ai/v1/models?page_size=100&page_token=token%2Btwo");

  const cf = gateway("cloudflare-workers-ai", "openai-chat", "https://api.cloudflare.com/client/v4/accounts/sample/ai/v1");
  const page = await adapter(cf.id).parseModels(cf, response({
    success: true, result: [{ name: "@cf/example/model" }], result_info: { page: 1, total_pages: 2 },
  }));
  assert.deepEqual(page, { models: [{ id: "@cf/example/model" }], nextCursor: "2" });
  const plan = await adapter(cf.id).planListModels(cf, page.nextCursor);
  const url = new URL(plan.url);
  assert.equal(url.pathname, "/client/v4/accounts/sample/ai/models/search");
  assert.equal(url.searchParams.get("page"), "2");
  await assert.rejects(adapter(cf.id).parseModels(cf, response({ success: false, result: [] })));

  const novita = gateway("novita", "anthropic-messages");
  assert.equal((await adapter(novita.id).planListModels(novita)).url, "https://api.novita.ai/openai/models");
  assert.deepEqual(await adapter(novita.id).parseModels(novita, response({ data: [{ id: "owner/model" }] })),
    { models: [{ id: "owner/model" }] });
});

test("Cloudflare discovery and connection testing use the account catalog rather than the inference path", async t => {
  const requests: [string, string | undefined][] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://fixture.invalid");
    requests.push([url.pathname, req.headers.authorization]);
    if (!req.headers.authorization) {
      res.writeHead(401).end();
      return;
    }
    const page = Number(url.searchParams.get("page"));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      success: true, result: [{ name: "@cf/example/" + page }],
      result_info: { page, per_page: 1, total_count: 2 },
    }));
  });
  server.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await once(server, "listening");
  const port = server.address();
  assert.ok(port && typeof port !== "string");
  const path = "/client/v4/accounts/sample/ai";
  const gw = gateway("cloudflare-workers-ai", "openai-chat", `http://127.0.0.1:${port.port}${path}/v1`);
  const spec = adapter(gw.id);
  const catalog = await fetchUpstreamModels(gw, spec, "fixture-key");
  assert.equal(catalog.ok, true);
  assert.deepEqual(catalog.models.map(model => model.id), ["@cf/example/1", "@cf/example/2"]);
  const checked = await probeUpstream(gw, "fixture-key", undefined, undefined, undefined, undefined, false, spec);
  assert.deepEqual([checked.ok, checked.authVerified, checked.verificationMode], [true, true, "models-auth"]);
  assert.deepEqual(requests, [...Array.from({ length: 3 }, () => [path + "/models/search", "Bearer fixture-key"]),
    [path + "/models/search", undefined]]);
});

test("model discovery deadline covers adapter planning and parsing", async t => {
  let requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "example" }] }));
  });
  server.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const gw = gateway("generic-openai", "openai-chat", `http://127.0.0.1:${address.port}/v1`);
  const base = adapter("generic-openai"), never = () => new Promise<never>(() => {});
  const slowPlan = { ...base, planListModels: never };
  const slowParse = { ...base, parseModels: never };
  const planned = await fetchUpstreamModels(gw, slowPlan, "fixture-key", undefined, 500);
  assert.equal(planned.errorCode, "GATEWAY_UPSTREAM_TIMEOUT");
  assert.equal(requests, 0);
  const parsed = await fetchUpstreamModels(gw, slowParse, "fixture-key", undefined, 500);
  assert.equal(parsed.errorCode, "GATEWAY_UPSTREAM_TIMEOUT");
  assert.equal(requests, 1);
});

test("uses documented quota endpoints, units and effective credentials", async () => {
  const cases: [string, string, object, number, string][] = [
    ["vercel-ai-gateway", "https://ai-gateway.vercel.sh/v1/credits", { balance: "6.50" }, 6.5, "usd"],
    ["novita", "https://api.novita.ai/openapi/v1/billing/balance/detail", { availableBalance: "75000" }, 7.5, "usd"],
    ["hyperbolic", "https://api.hyperbolic.ai/v2/customer/balance", { balanceCents: 459 }, 4.59, "usd"],
    ["chutes", "https://api.chutes.ai/users/me", { balance: 9 }, 9, "usd"],
    ["ppio", "https://api.ppio.com/openapi/v1/billing/balance/detail", { availableBalance: "270000" }, 27, "cny"],
    ["new-api", "https://proxy.invalid/prefix/api/usage/token/", { code: true, data: { total_available: 30, total_granted: 40 } }, 30, "credits"],
    ["litellm", "https://proxy.invalid/prefix/key/info", { info: { max_budget: 50, spend: 46 } }, 4, "usd"],
  ];
  for (const [id, url, body, remaining, unit] of cases) {
    const spec = adapter(id);
    const gw = gateway(id, "openai-chat", spec.info.defaultUpstreamUrl ?? "https://proxy.invalid/prefix/v1");
    const plan = await spec.planQuotaQuery!(gw);
    assert.equal(plan?.url, url, id);
    assert.equal(plan?.method, "GET", id);
    assert.equal(plan?.includeAuth, true, id);
    assert.deepEqual(await spec.parseQuota!(gw, response(body)), {
      state: "ok", remaining, unit, ...(id === "new-api" ? { limit: 40 } : id === "litellm" ? { limit: 50 } : {}),
    }, id);
    assert.deepEqual(await spec.parseQuota!(gw, response({})), { state: "unknown" }, id);
    if (spec.info.defaultUpstreamUrl) {
      assert.equal(await spec.planQuotaQuery!({ ...gw, upstreamUrl: "https://proxy.invalid/v1" }), undefined, id);
    }
  }
  const nova = adapter("novita");
  assert.deepEqual(await nova.parseQuota!(gateway("novita"), response({ availableBalance: "-100" })),
    { state: "exhausted", remaining: 0, unit: "usd" });
  assert.deepEqual(await adapter("chutes").parseQuota!(gateway("chutes"), response({ balance: 0 })),
    { state: "unknown", remaining: 0, unit: "usd", message: "钱包余额为零，订阅余量按模型查询。" });
  assert.deepEqual(await adapter("new-api").parseQuota!(gateway("new-api", "openai-chat", "https://proxy.invalid/v1"), response({
    code: true, data: { total_available: 0, unlimited_quota: true },
  })), { state: "unknown" });
});

test("classifies documented auth, quota and throttling errors independently", async () => {
  const vercel = adapter("vercel-ai-gateway");
  const v = gateway("vercel-ai-gateway");
  assert.equal((await vercel.classifyError(v, 401, new Headers(), "{}")).kind, "auth_error");
  assert.equal((await vercel.classifyError(v, 402, new Headers(), "{}")).kind, "quota_exhausted");
  const limited = await vercel.classifyError(v, 429, new Headers({ "Retry-After": "2" }), "{}");
  assert.deepEqual([limited.kind, limited.retryAfterMs], ["rate_limited", 2000]);
  const infini = adapter("infini-ai");
  assert.equal((await infini.classifyError(gateway("infini-ai"), 403, new Headers(), '{"code":10024}')).kind,
    "quota_exhausted");
});

test("W10-27 DashScope HK needs a workspace host and the correct protocol base", async t => {
  const app = await setup(t), hk = adapter("dashscope").info.regionalEndpoints!.find(r => r.id === "hk")!;
  const base = "https://space.cn-hongkong.maas.aliyuncs.com";
  const doc = (url: string) => provider(url, { adapter: "dashscope", protocol: "anthropic-messages" });
  for (const url of [hk.upstreamUrl, base + "/compatible-mode/v1"]) {
    await assert.rejects(app.save("hk", doc(url)), /香港/);
  }
  const url = hk.protocolUpstreamUrls!["anthropic-messages"]!.replace("https://", "https://space.");
  await app.save("hk", doc(url));
  const gw = gateway("dashscope", "anthropic-messages", url);
  assert.equal(upstreamUrl(gw), base + "/apps/anthropic/v1/messages");
  assert.equal((await adapter("dashscope").planListModels(gw)).url, base + "/compatible-mode/v1/models");
});
