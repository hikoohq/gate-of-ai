import * as assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { failedPrecondition, type HarnessModelEndpoint } from "@hikoo-core/ai-law-contracts";
import { isProviderGateway, readResource, validateGateway, writeResource, type Document, type GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import type { GatewayListItem, GatewayMergeCandidateGroup, GatewayMergePlan, GatewayMergeResult, GatewayModelListResult, GatewayTestResult } from "./contract.js";
import { apiKey, group, http, json, post, provider, setup, ui } from "./gateway.test.js";
import { probeUpstream } from "./upstream.js";

test("gateway draft RPCs return a validation error without echoing the rejected value", async t => {
  const app = await setup(t);
  const document = provider("https://example.invalid", { protocol: "unrecognized-protocol" });
  for (const method of ["save", "test", "listModels"]) {
    await assert.rejects(app.call("gateways." + method, { id: "draft", document }, ui), {
      code: "INVALID_ARGUMENT", message: "网关配置无效。请检查地址、协议、请求头、模型、代理和路线后重试。",
    });
  }
});

test("W16-M12 gateway save locates an invalid disabled endpoint without echoing its URL", async t => {
  const app = await setup(t);
  const endpoint = { enabled: false, upstreamUrl: "https://example.invalid/v1?private=1" };
  const draft = { ...provider("https://example.invalid"), endpoints: { "anthropic-messages": endpoint } };
  await assert.rejects(app.save("draft", draft), { code: "INVALID_ARGUMENT",
    details: { field: "upstreamUrl", protocol: "anthropic-messages" }, message: /^(?!.*private)/ });
  endpoint.upstreamUrl = "https://example.invalid/v1";
  assert.equal((await app.save("draft", draft)).id, "draft");
});

test("model groups identify missing routes, suppliers and explicit route models", async t => {
  const app = await setup(t);
  for (const [document, fields] of [
    [group([]), { field: "routes" }],
    [group([""]), { field: "gatewayId", routeIndex: 0 }],
    [group(["missing"]), { field: "gatewayId", routeIndex: 0, reasons: ["ROUTE_TARGET_NOT_FOUND:missing"] }],
    [group([], { virtualModels: [{ id: "assistant", routes: [{ gatewayId: "missing", model: "  " }] }] }),
      { field: "model", routeIndex: 0, virtualModelIndex: 0 }],
  ] as const) {
    await assert.rejects(app.save("draft", document), {
      code: "INVALID_ARGUMENT", details: { code: "GATEWAY_GROUP_INVALID", ...fields },
    });
  }
});

test("public model lists cannot verify a key and a provider auth check is shared across protocols", async t => {
  let keyChecks = 0;
  let balanceDenied = false;
  const origin = await http(t, (req, res) => {
    const valid = req.headers.authorization === "Bearer " + apiKey;
    if (req.url === "/api/v1/key") {
      keyChecks++;
      if (balanceDenied) return json(res, { error: { message: "insufficient account balance" } }, 403);
      return json(res, valid ? { data: { label: "fixture" } } : { error: { message: "Invalid API key" } }, valid ? 200 : 401);
    }
    if (req.url === "/protected/models" && !valid) return json(res, {}, 403);
    if (req.method === "POST" && !valid) return json(res, {}, 401);
    return json(res, { data: [{ id: "model" }] });
  });
  const app = await setup(t);
  const testDraft = (document: Document, key = apiKey, model?: string) =>
    app.call<GatewayTestResult>("gateways.test", { document, apiKey: key, model }, ui);
  const openrouter = provider(origin + "/api/v1", {
    defaultModel: undefined,
    authMode: "api-key", authHeader: "Authorization", authPrefix: "Bearer ", adapter: "openrouter",
    endpoints: {
      "openai-responses": { upstreamUrl: origin + "/api/v1" },
      "anthropic-messages": { upstreamUrl: origin + "/api" },
    },
  });
  const project = ({ ok, endpointReachable, authVerified, verificationMode }: GatewayTestResult) =>
    [ok, endpointReachable, authVerified, verificationMode];
  const rejected = await testDraft(openrouter, "fixture-bad-key");
  assert.deepEqual(rejected.protocolResults?.map(project), Array(3).fill([false, true, false, "auth-check"]));
  assert.equal(rejected.authRejected, true);
  assert.ok(rejected.protocolResults?.every(result => result.authRejected === true));
  assert.deepEqual([rejected.errorCode, rejected.httpStatus, keyChecks], ["GATEWAY_AUTH_ERROR", 401, 1]);
  const verified = await testDraft(openrouter);
  assert.deepEqual(verified.protocolResults?.map(project), Array(3).fill([true, true, true, "auth-check"]));
  assert.ok(verified.protocolResults?.every(result => result.authRejected === undefined));
  assert.equal(keyChecks, 2);

  balanceDenied = true;
  const inconclusive = await testDraft(openrouter);
  assert.deepEqual(inconclusive.protocolResults?.map(project), Array(3).fill([true, true, false, "models-public"]));
  assert.ok(inconclusive.protocolResults?.every(result => result.authRejected === undefined));
  assert.equal(keyChecks, 3);

  const open = provider(origin + "/public", { authMode: "api-key", authPrefix: "Bearer ", defaultModel: undefined });
  assert.deepEqual(project(await testDraft(open, "fixture-bad-key")), [true, true, false, "models-public"]);
  assert.deepEqual(project(await testDraft({ ...open, upstreamUrl: origin + "/protected" })), [true, true, true, "models-auth"]);
  assert.deepEqual(project(await testDraft(open, "fixture-bad-key", "model")), [false, true, false, "inference"]);
  assert.deepEqual(project(await testDraft(open, apiKey, "model")), [true, true, true, "inference"]);
});

test("gateway tests distinguish rejected keys from HTTP, response and no-auth outcomes", async t => {
  let status = 200, malformed = false, sentKey: string | undefined, errorMessage = "Invalid API key";
  const origin = await http(t, (req, res) => {
    sentKey = req.headers.authorization;
    if (req.url?.startsWith("/requires-auth/")) return json(res, { error: { message: "Invalid API key" } }, 401);
    if (malformed) return res.writeHead(200, { "content-type": "text/html" }).end("<html>Not the model API</html>");
    if (status === 200) return json(res, { choices: [{ message: { role: "assistant", content: "OK" } }] });
    return json(res, { error: { message: errorMessage } }, status);
  });
  const app = await setup(t);
  const document = provider(origin + "/v1", { authMode: "api-key" });
  const probe = (doc: Document = document) => app.call<GatewayTestResult>("gateways.test", { document: doc, apiKey }, ui);

  for (const [httpStatus, errorCode, authRejected] of [
    [401, "GATEWAY_AUTH_ERROR", true],
    [403, "GATEWAY_AUTH_ERROR", true],
    [404, "GATEWAY_UPSTREAM_HTTP_ERROR", undefined],
    [429, "GATEWAY_RATE_LIMITED", undefined],
    [500, "GATEWAY_UPSTREAM_HTTP_ERROR", undefined],
    [200, "GATEWAY_INVALID_RESPONSE", undefined],
  ] as const) {
    status = httpStatus;
    malformed = httpStatus === 200;
    const result = await probe();
    assert.deepEqual([result.ok, result.endpointReachable, result.authVerified, result.httpStatus, result.errorCode, result.authRejected],
      [false, true, false, httpStatus, errorCode, authRejected]);
    assert.equal(sentKey, "Bearer " + apiKey);
  }
  status = 404;
  malformed = false;
  const mixed = await probe({ ...document, endpoints: { "openai-responses": { upstreamUrl: origin + "/requires-auth/v1" } } });
  assert.deepEqual([mixed.httpStatus, mixed.authRejected], [401, true]);
  assert.deepEqual(mixed.protocolResults?.map(({ httpStatus, authRejected }) => [httpStatus, authRejected]),
    [[404, undefined], [401, true]]);

  status = 403;
  errorMessage = "insufficient account balance";
  const quota = await probe();
  assert.deepEqual([quota.errorCode, quota.authRejected], ["GATEWAY_QUOTA_EXHAUSTED", undefined]);

  status = 401;
  const noAuth = provider(origin + "/v1", { authMode: "none" });
  const missingAuth = await probe(noAuth);
  assert.deepEqual([missingAuth.errorCode, missingAuth.authRejected, sentKey], ["GATEWAY_UPSTREAM_HTTP_ERROR", undefined, undefined]);

  status = 200;
  const withoutKey = await probe(noAuth);
  assert.deepEqual([withoutKey.ok, withoutKey.endpointReachable, withoutKey.authVerified, withoutKey.verificationMode, sentKey],
    [true, true, false, "auth-not-required", undefined]);
  const apiGateway = validateGateway("draft", document);
  assert.ok(isProviderGateway(apiGateway));
  const withoutToken = await probeUpstream(apiGateway);
  assert.deepEqual([withoutToken.ok, withoutToken.authVerified, withoutToken.verificationMode], [true, false, "auth-not-required"]);

  const saved = await app.save("no-auth", noAuth);
  const modelGroup = group([saved.id]);
  const groupResult = await probe(modelGroup);
  assert.deepEqual([groupResult.authVerified, groupResult.verificationMode, groupResult.groupResults?.[0].verificationMode],
    [false, "auth-not-required", "auth-not-required"]);
  const keyed = await app.save("needs-key", document, { apiKey });
  status = 401;
  const groupRejection = await probe(group([keyed.id]));
  assert.deepEqual([groupRejection.authRejected, groupRejection.groupResults?.[0].authRejected], [true, true]);
});

test("HTTP 200 API errors cannot verify a key", async t => {
  let error: { message: string } | null = { message: "Invalid API key" };
  const origin = await http(t, (_req, res) => json(res, { error }));
  const gateway = validateGateway("draft", provider(origin + "/v1", { authMode: "api-key" }));
  assert.ok(isProviderGateway(gateway));
  const probe = () => probeUpstream(gateway, apiKey);
  assert.partialDeepStrictEqual(await probe(), { httpStatus: 200, ok: false, endpointReachable: true,
    authVerified: false, authRejected: true, errorCode: "GATEWAY_AUTH_ERROR" });
  error = { message: "Model unavailable" };
  const failed = await probe();
  assert.deepEqual([failed.ok, failed.authVerified, failed.authRejected], [false, false, undefined]);
  error = null;
  assert.partialDeepStrictEqual(await probe(), { ok: true, authVerified: true });
});

test("gateway probe timeouts keep credential verification unknown", async t => {
  let received!: () => void;
  const requestSeen = new Promise<void>(resolve => { received = resolve; });
  const origin = await http(t, () => { received(); });
  const gateway = validateGateway("draft", provider(origin + "/v1", { authMode: "api-key" }));
  assert.ok(isProviderGateway(gateway));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const probing = probeUpstream(gateway, apiKey);
  await requestSeen;
  t.mock.timers.tick(15_000);
  const result = await probing;
  assert.deepEqual([result.ok, result.endpointReachable, result.authVerified, result.authRejected, result.errorCode],
    [false, false, false, undefined, "GATEWAY_UPSTREAM_TIMEOUT"]);
});

test("proxy authentication failure points to the gateway proxy settings", async t => {
  const proxy = await http(t, (_req, res) => { res.writeHead(407).end(); });
  const gateway = validateGateway("draft", provider(proxy + "/v1", { authMode: "api-key" }));
  assert.ok(isProviderGateway(gateway));
  const result = await probeUpstream(gateway, apiKey, undefined, undefined, { mode: "custom", url: proxy });
  assert.equal(result.errorCode, "PROXY_AUTH_FAILED");
  assert.equal(result.authRejected, undefined);
  assert.match(result.error ?? "", /「网关 → 网络代理」/);
});

test("one provider serves native endpoint protocols, bridges a model, and keeps model discovery scoped", async t => {
  const requests: Array<{ url?: string; model?: string; key?: string }> = [];
  const origin = await http(t, async (req, res) => {
    const native = req.url?.startsWith("/native");
    let raw = "";
    for await (const bytes of req) raw += bytes;
    requests.push({ url: req.url, model: raw ? JSON.parse(raw).model : undefined,
      key: native ? String(req.headers["x-api-key"]) : req.headers.authorization });
    if (req.method === "GET") return json(res, { data: [{
      id: native ? "remote-native" : "remote-chat", context_length: native ? 200_000 : 128_000,
    }] });
    if (native) return json(res, { id: "message", type: "message", role: "assistant",
      content: [{ type: "text", text: "native response" }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 2 } });
    return json(res, { id: "chat", choices: [{ message: { role: "assistant", content: "chat response" } }] });
  });
  const app = await setup(t);
  const requestModel = "native-upstream";
  const limits = { contextLength: 256_000, maxOutputTokens: 16_384 };
  const document = { ...provider(origin + "/chat/v1", { authMode: "api-key", authPrefix: "Bearer ", defaultModel: "chat" }), endpoints: {
    "anthropic-messages": { upstreamUrl: origin + "/native", defaultModel: "native",
      models: [{ id: "native", requestModel, ...limits }] },
  } };
  const saved = await app.save("provider", document, { apiKey });
  const { endpoint: chat } = await app.issue(saved);
  const { endpoint: native } = await app.call<{ endpoint: HarnessModelEndpoint }>("gateway.issueEndpoint",
    { gatewayId: saved.id, targetId: "fixture", protocol: "anthropic-messages" }, { callerKind: "plugin", callerId: "vortex.core" });
  assert.deepEqual(native.models, [{ id: "chat" }, { id: "native", ...limits }]);
  const messages = [{ role: "user", content: "Hello" }];
  const response = await fetch(native.baseUrl + "/v1/messages", { method: "POST", headers: { "x-api-key": native.apiKey },
    body: JSON.stringify({ model: "native", messages, max_tokens: 12 }) });
  type NativeReply = { content: Array<{ text: string }> };
  assert.equal((await response.json() as NativeReply).content[0].text, "native response");
  const bridge = await post(chat, { model: "native", messages });
  assert.equal((await bridge.json() as { choices: Array<{ message: { content: string } }> }).choices[0].message.content, "native response");
  assert.deepEqual(requests.splice(0), [
    { url: "/native/v1/messages", model: requestModel, key: apiKey },
    { url: "/native/v1/messages", model: requestModel, key: apiKey },
  ]);

  const team = await app.save("team", group([saved.id], { protocol: "anthropic-messages" }));
  assert.deepEqual((await app.issue(team)).endpoint.models, native.models);
  const { keyId } = await app.call<{ keyId: string }>("gateways.exportKeys.create", { groupId: "team" }, ui);
  const { apiKey: exported } = await app.call<{ apiKey: string }>("gateways.exportKeys.reveal", { groupId: "team", keyId }, ui);
  const root = new URL(chat.baseUrl).origin;
  const models = await fetch(root + "/v1/models", { headers: { authorization: "Bearer " + exported } });
  assert.deepEqual((await models.json() as { data: Array<{ id: string }> }).data.map(({ id }) => id), ["chat", "native"]);
  const groupResponse = await fetch(root + "/v1/messages", { method: "POST", headers: { "x-api-key": exported },
    body: JSON.stringify({ model: "native", messages, max_tokens: 12 }) });
  assert.equal(groupResponse.status, 200);
  assert.equal((await groupResponse.json() as NativeReply).content[0].text, "native response");
  assert.equal(requests.pop()?.url, "/native/v1/messages");

  const virtual = group([], { virtualModels: [{ id: "assistant", routes: [{ gatewayId: saved.id, model: requestModel }] }] });
  const { endpoint: virtualEndpoint } = await app.issue(await app.save("virtual", virtual), undefined, "openai-chat");
  assert.deepEqual(virtualEndpoint.models, [{ id: "assistant", ...limits }]);
  const virtualResponse = await post(virtualEndpoint, { model: "assistant", messages });
  assert.equal(virtualResponse.status, 200);
  assert.deepEqual(requests.pop(), { url: "/native/v1/messages", model: requestModel, key: apiKey });
  // Bull #12: unmapped virtual model route resolves matching secondary endpoint instead of primary.
  const unmapped = group([], { virtualModels: [{ id: "native", routes: [{ gatewayId: saved.id }] }] });
  const { endpoint: unmappedEp } = await app.issue(await app.save("unmapped-v", unmapped), undefined, "openai-chat");
  assert.equal((await post(unmappedEp, { model: "native", messages })).status, 200);
  assert.deepEqual(requests.pop(), { url: "/native/v1/messages", model: requestModel, key: apiKey });
  await app.call("gateways.test", { id: "unmapped-v", document: unmapped, protocol: "openai-chat" }, ui);
  assert.deepEqual(requests.pop(), { url: "/native/v1/messages", model: requestModel, key: apiKey });
  const probed = await app.call<GatewayTestResult>("gateways.test", { id: "virtual", document: virtual, protocol: "openai-chat" }, ui);
  assert.deepEqual(probed.groupResults?.map(({ ok, upstreamProtocol, protocolBridged }) => [ok, upstreamProtocol, protocolBridged]),
    [[true, "anthropic-messages", true]]);
  assert.deepEqual(requests.pop(), { url: "/native/v1/messages", model: requestModel, key: apiKey });

  const tested = await app.call<GatewayTestResult>("gateways.test", { id: saved.id, document }, ui);
  assert.deepEqual(tested.protocolResults?.map(row => [row.protocol, row.ok]), [["openai-chat", true], ["anthropic-messages", true]]);
  const listed = (protocol?: string) => app.call<GatewayModelListResult>("gateways.listModels", { id: saved.id, protocol }, ui);
  assert.deepEqual((await listed()).models.map(row => row.id), ["remote-chat"]);
  const remote = (await listed("anthropic-messages")).models;
  assert.deepEqual(remote, [{ id: "remote-native", contextLength: 200_000 }]);
  assert.deepEqual((await app.get(saved.id)).cachedModels?.models.map(row => row.id), ["remote-chat"]);

  const metadataOnly = { ...document, endpoints: { "anthropic-messages": {
    ...document.endpoints["anthropic-messages"], models: [{ id: "native", requestModel, contextLength: remote[0].contextLength }],
  } } };
  const updated = await app.save(saved.id, metadataOnly);
  const reopened = await app.get(saved.id);
  assert.equal(updated.diskDigest, saved.diskDigest);
  assert.equal(reopened.apiKeyConfigured, true);
  assert.equal(reopened.configConfirmed, true);
  assert.deepEqual(reopened.endpoints?.["anthropic-messages"]?.models, metadataOnly.endpoints["anthropic-messages"].models);

  const modified = { ...document, endpoints: { "anthropic-messages": { ...document.endpoints["anthropic-messages"],
    upstreamUrl: origin + "/other" } } };
  await writeFile(join(app.home, "gateways", saved.id + ".json"), JSON.stringify(modified));
  const blocked = await post(chat, { model: "native", messages });
  assert.equal((await blocked.json() as { error: { code: string } }).error.code, "GATEWAY_KEY_DESTINATION_CHANGED");
});

test("OpenCode Go bridges only the client session header and preserves upstream authentication", async t => {
  const seen: Array<Record<string, string | undefined>> = [];
  const origin = await http(t, (req, res) => {
    const { headers } = req;
    seen.push({ url: req.url, session: String(headers["x-opencode-session"]), authorization: headers.authorization,
      version: String(headers["anthropic-version"]), openAiBeta: headers["openai-beta"] as string | undefined,
      anthropicBeta: headers["anthropic-beta"] as string | undefined });
    req.resume();
    json(res, { id: "message", type: "message", role: "assistant", content: [{ type: "text", text: "bridged" }],
      stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
  });
  const app = await setup(t);
  const document = { ...provider(origin + "/openai/v1", { adapter: "opencode-go", authMode: "api-key", authHeader: "Authorization" }),
    endpoints: { "anthropic-messages": { upstreamUrl: origin + "/anthropic/v1", defaultModel: "native" } } };
  const saved = await app.save("go", { ...document, headers: { "x-opencode-session": "saved-session" } }, { apiKey });
  await writeResource(app.home, "gateway", "legacy-go", { ...document, authMode: "none" });
  const { endpoint: normal } = await app.issue(saved);
  const { endpoint: legacy } = await app.issue({ id: "legacy-go" });

  for (const [endpoint, client, session, authorization] of [
    [normal, "client-session", "client-session", `Bearer ${apiKey}`],
    [legacy, "client-session", "client-session", undefined],
    [normal, " \t ", "saved-session", `Bearer ${apiKey}`],
  ] as const) {
    const response = await fetch(endpoint.baseUrl + "/chat/completions", { method: "POST", headers: {
      authorization: `Bearer ${endpoint.apiKey}`, "x-opencode-session": client, "anthropic-version": "client-version",
      "anthropic-beta": "client-anthropic", "openai-beta": "client-openai",
    }, body: JSON.stringify({ model: "native", messages: [{ role: "user", content: "Hello" }] }) });
    assert.equal(response.status, 200);
    assert.deepEqual(seen.shift(), { url: "/anthropic/v1/messages", session, authorization, version: "2023-06-01",
      openAiBeta: undefined, anthropicBeta: undefined });
    await response.json();
  }
});

test("persisted OpenCode Go catalogs reopen by protocol and prefer the newest catalog only at the same source", async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  let tenantA = "tenant-a-old";
  const origin = await http(t, (req, res) => {
    const id = req.url === "/tenant-a/v1/models" ? tenantA : req.url === "/tenant-b/v1/models" ? "tenant-b" : undefined;
    if (!id) return json(res, {}, 404);
    json(res, { data: [{ id, type: "chat", recommended_api: "messages", reasoningEfforts: ["high"] }] });
  });
  const app = await setup(t);
  const saved = await app.save("go", { ...provider(origin + "/tenant-a/openai/v1", { adapter: "opencode-go" }), endpoints: {
    "openai-responses": { upstreamUrl: origin + "/tenant-b/openai/v1" },
    "anthropic-messages": { upstreamUrl: origin + "/tenant-a/anthropic/v1" },
  } });
  const refresh = async (protocol: GatewayProtocol) => {
    t.mock.timers.tick(1_000);
    const result = await app.call<GatewayModelListResult>("gateways.listModels", { id: saved.id, protocol }, ui);
    assert.equal(result.ok, true, result.error);
    return result;
  };
  const list = () => app.call<{ gateways: GatewayListItem[] }>("gateways.list").then(({ gateways }) => gateways[0]);
  const responses = await refresh("openai-responses");
  await app.restart();
  assert.equal((await list()).cachedModelsMeta?.fetchedAt, responses.fetchedAt);
  const secondaryOnly = await app.get(saved.id);
  assert.equal(secondaryOnly.cachedModels, undefined);
  assert.deepEqual(secondaryOnly.cachedModelsByProtocol?.["openai-responses"]?.models, responses.models);

  await refresh("openai-chat");
  tenantA = "tenant-a-new";
  const messages = await refresh("anthropic-messages");
  const expected = [{ id: tenantA, recommendedProtocol: "anthropic-messages",
    supportedProtocols: ["anthropic-messages"], reasoningEfforts: ["high"] }];
  const assertCatalogs = (item: GatewayListItem) => {
    assert.deepEqual(item.cachedModels?.models, expected);
    assert.deepEqual(item.cachedModelsByProtocol?.["openai-chat"]?.models, expected);
    assert.deepEqual(item.cachedModelsByProtocol?.["anthropic-messages"]?.models, expected);
    assert.deepEqual(item.cachedModelsByProtocol?.["openai-responses"]?.models, responses.models);
  };
  assertCatalogs(await app.save(saved.id, { ...saved.document, name: "Renamed provider" }));
  await app.restart();
  assertCatalogs(await app.get(saved.id));
  assert.equal((await list()).cachedModelsMeta?.fetchedAt, messages.fetchedAt);
});

test("OpenCode Go keeps catalogs with different authentication separate and discards late results after key rotation", async t => {
  let hold: (() => Promise<void>) | undefined;
  const origin = await http(t, async (req, res) => {
    if (req.url !== "/v1/models") return json(res, {}, 404);
    await hold?.();
    json(res, { data: [{ id: req.headers["x-api-key"] ? "messages-model" : "chat-model", type: "chat" }] });
  });
  const app = await setup(t);
  const saved = await app.save("go", { ...provider(origin + "/openai/v1", { adapter: "opencode-go", authMode: "api-key" }), endpoints: {
    "anthropic-messages": { upstreamUrl: origin + "/anthropic/v1" },
  } }, { apiKey });
  const refresh = (protocol: GatewayProtocol) => app.call<GatewayModelListResult>("gateways.listModels", { id: saved.id, protocol }, ui);

  assert.equal((await refresh("anthropic-messages")).ok, true);
  const reopened = await app.get(saved.id);
  assert.equal(reopened.cachedModelsByProtocol?.["openai-chat"], undefined);
  assert.deepEqual(reopened.cachedModelsByProtocol?.["anthropic-messages"]?.models.map(({ id }) => id), ["messages-model"]);

  let begin!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { begin = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  hold = () => { begin(); return blocked; };
  const pending = refresh("openai-chat");
  await started;
  try {
    assert.equal((await app.save(saved.id, saved.document, { apiKey: "fixture-replacement-key" })).cachedModelsByProtocol, undefined);
  } finally { release(); }
  assert.equal((await pending).ok, true);
  assert.equal((await app.get(saved.id)).cachedModelsByProtocol, undefined);
});

test("empty merge preview skips identities and concrete merge still validates their references", async t => {
  const app = await setup(t);
  await app.save("chat", provider("https://provider.example/chat", { defaultModel: "chat" }), { apiKey });
  await app.save("messages", provider("https://provider.example/native", { protocol: "anthropic-messages", defaultModel: "native" }), { apiKey });
  await writeResource(app.home, "identity", "daily", { name: "preview-reference-marker", harness: "fixture", gateway: "messages" });
  let reads = 0;
  const parse = JSON.parse.bind(JSON);
  t.mock.method(JSON, "parse", (input: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
    if (typeof input === "string" && input.includes("preview-reference-marker")) reads++;
    return parse(input, reviver);
  });
  const hint = await app.call<{ candidates: GatewayMergeCandidateGroup[] }>("gateways.merge.preview", {}, ui);
  assert.equal(hint.candidates.length, 1);
  assert.equal(reads, 0);
  const { plan } = await app.call<{ plan: GatewayMergePlan }>("gateways.merge.preview", { targetId: "chat", sourceIds: ["messages"] }, ui);
  assert.equal(reads, 1);
  assert.deepEqual(plan.affectedIdentities, [{ id: "daily", name: "preview-reference-marker" }]);
  t.diagnostic(`identity reads for empty/concrete preview: 0/${reads}`);
});

test("merge previews real destinations and migrates source references before deleting a duplicate credential", async t => {
  let home: string, failIdentitySave = true;
  const app = await setup(t, undefined, { subscriptionAuthorized: () => false, handle: async (_cap, method, params) => {
    assert.equal(method, "identities.save");
    if (failIdentitySave) throw failedPrecondition("Identity write did not complete.");
    const { id, document, expectedDocument } = params as { id: string; document: Document; expectedDocument: Document };
    assert.deepEqual((await readResource(home, "identity", id)).document, expectedDocument);
    await writeResource(home, "identity", id, document);
    return { document: (await readResource(home, "identity", id)).document };
  } });
  home = app.home;
  const target = provider("https://provider.example/chat", { authMode: "api-key", authPrefix: "Bearer ", defaultModel: "chat" });
  const source = provider("https://provider.example/native", { authMode: "api-key", protocol: "anthropic-messages", defaultModel: "native" });
  await app.save("chat", target, { apiKey });
  await app.save("messages", source, { apiKey });
  await app.save("team", group(["messages"], { protocol: "anthropic-messages" }));
  const sourceKey = await app.call<{ keyId: string; name: string }>("gateways.exportKeys.create", { groupId: "messages", name: "msg-key" }, ui);
  const { apiKey: exportedToken } = await app.call<{ apiKey: string }>("gateways.exportKeys.reveal", { groupId: "messages", keyId: sourceKey.keyId }, ui);
  await writeResource(home, "identity", "daily", { harness: "fixture", gateway: "messages" });
  const selection = { targetId: "chat", sourceIds: ["messages"] };
  const preview = (params = {}) =>
    app.call<{ candidates: GatewayMergeCandidateGroup[]; plan: GatewayMergePlan }>("gateways.merge.preview", params, ui);
  const merge = async () => app.call<GatewayMergeResult>("gateways.merge",
    { ...selection, expectedFingerprint: (await preview(selection)).plan.expectedFingerprint }, ui);
  assert.equal((await preview()).candidates[0].targetId, selection.targetId);
  assert.deepEqual((await preview(selection)).plan.affectedIdentities, [{ id: "daily", name: "daily" }]);
  assert.deepEqual((await preview(selection)).plan.affectedExportKeys, [{ keyId: sourceKey.keyId, name: "msg-key", sourceGatewayId: "messages" }]);
  assert.ok(!JSON.stringify(await preview(selection)).includes(apiKey));

  await assert.rejects(merge(), /Identity write did not complete/);
  assert.equal((await app.get("team")).routes?.[0].gatewayId, "messages");
  assert.equal((await app.get("messages")).apiKeyConfigured, true);
  assert.equal((await app.get("chat")).endpoints, undefined);
  assert.equal((await app.call<{ keys: Array<{ keyId: string }> }>("gateways.exportKeys.list", { groupId: "messages" }, ui)).keys.length, 1);
  failIdentitySave = false;
  // Bull #06 / D02: first source delete failure rolls back migrated export key and references.
  app.rejectedSecrets.add("forget:messages");
  await assert.rejects(merge(), /Forget failed/);
  assert.equal((await app.call<{ keys: Array<{ keyId: string }> }>("gateways.exportKeys.list", { groupId: "messages" }, ui)).keys.length, 1);
  assert.equal((await app.call<{ keys: Array<{ keyId: string }> }>("gateways.exportKeys.list", { groupId: "chat" }, ui)).keys.length, 0);
  app.rejectedSecrets.delete("forget:messages");
  const merged = await merge();
  assert.deepEqual(merged.mergedSourceIds, ["messages"]);
  assert.deepEqual(merged.updatedGroupIds, ["team"]);
  assert.deepEqual(merged.updatedIdentityIds, ["daily"]);
  assert.deepEqual(merged.migratedExportKeyIds, [sourceKey.keyId]);
  assert.deepEqual((await app.call<{ keys: Array<{ keyId: string }> }>("gateways.exportKeys.list", { groupId: "chat" }, ui)).keys.map(k => k.keyId), [sourceKey.keyId]);
  const { actualPort } = await app.call<{ actualPort?: number }>("gateway.status");
  const migratedModels = await fetch(`http://127.0.0.1:${actualPort}/v1/models`, { headers: { authorization: "Bearer " + exportedToken } });
  assert.equal(migratedModels.status, 200);
  assert.deepEqual(((await migratedModels.json()) as { data: Array<{ id: string }> }).data.map(m => m.id), ["chat", "native"]);
  assert.deepEqual((await app.get("team")).routes?.map(route => route.gatewayId), ["chat"]);
  const migrated = (await readResource(home, "identity", "daily")).document;
  assert.deepEqual([migrated.gateway, migrated.model], ["chat", "native"]);
  assert.equal(merged.gateway.endpoints?.["anthropic-messages"]?.upstreamUrl, source.upstreamUrl);
  assert.equal(app.secrets.size, 2);
  assert.ok(!(await readFile(join(home, "gateways", "chat.json"), "utf8")).includes(apiKey));
  await assert.rejects(app.get("messages"), { code: "NOT_FOUND" });

  await app.save("other", provider("https://other.example/responses", { protocol: "openai-responses", authMode: "api-key" }));
  const unsafe = (await preview({ targetId: "chat", sourceIds: ["other"] })).plan;
  assert.equal(unsafe.canMerge, false);
  assert.equal(unsafe.conflicts[0].code, "MERGE_ORIGIN_CONFLICT");
  await app.save("other", provider("https://provider.example/responses", {
    protocol: "openai-responses", authMode: "api-key", authHeader: "x-private-auth", authPrefix: "Token ",
  }));
  const incompatible = (await preview({ targetId: "chat", sourceIds: ["other"] })).plan;
  assert.equal(incompatible.canMerge, false);
  assert.equal(incompatible.conflicts[0].code, "MERGE_AUTH_HEADER_CONFLICT");
});

test("merge blocks a derived identity whose inherited model alias would switch endpoints", async t => {
  const app = await setup(t);
  const shared = { defaultModel: "shared", authMode: "api-key" };
  await app.save("chat", provider("https://provider.example/chat", {
    ...shared, models: [{ id: "shared", requestModel: "chat-upstream" }],
  }), { apiKey });
  await app.save("messages", provider("https://provider.example/native", {
    ...shared, protocol: "anthropic-messages", models: [{ id: "shared", requestModel: "native-upstream" }],
  }), { apiKey });
  await writeResource(app.home, "identity", "daily", { name: "日常助手", harness: "fixture", gateway: "messages" });
  const selection = { targetId: "chat", sourceIds: ["messages"] };
  const { plan } = await app.call<{ plan: GatewayMergePlan }>("gateways.merge.preview", selection, ui);
  assert.equal(plan.canMerge, false);
  const [issue] = plan.conflicts;
  assert.equal(issue.code, "MERGE_IDENTITY_MODEL_AMBIGUOUS");
  assert.match(issue.message, /日常助手.*shared/);
  await assert.rejects(app.call("gateways.merge", { ...selection, expectedFingerprint: plan.expectedFingerprint }, ui),
    { details: { code: "MERGE_IDENTITY_MODEL_AMBIGUOUS" } });
  assert.equal((await readResource(app.home, "identity", "daily")).document.gateway, "messages");
});
