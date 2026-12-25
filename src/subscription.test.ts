import * as assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { json as requestJson } from "node:stream/consumers";
import { test } from "node:test";
import { isVortexError } from "@hikoo-core/ai-law-contracts";
import { PLUGIN_ID, type GatewayAuthStatus, type GatewayListItem, type GatewayModelListResult, type GatewayQuotaQueryResult, type GatewayTestResult,
  type GatewayUsageSummary, type SubscriptionTargetInfo } from "./contract.js";
import { apiKey, expectError, group, http, json, post, provider, ui } from "./gateway.test.js";
import { initialToken, oauth, protocol, refreshedToken } from "./test/subscription-fixture.js";
const subscription = (url: string, fields = {}) => provider(url, { authMode: "subscription", subscriptionTarget: "first", protocol, ...fields });
const errorCode = (code: string) => (error: unknown) => isVortexError(error) && error.details?.code === code;
const event = (type: string, response?: unknown) => "data: " + JSON.stringify({ type, response }) + "\n\n";
const sse = (res: ServerResponse) => res.writeHead(200, { "content-type": "text/event-stream" });

test("subscription destinations and OAuth lifecycle use the authorized target", { timeout: 5000 }, async (t) => {
  const origin = "https://subscription.example.test/v1", alternate = "https://other.example.test/v1";
  const app = await oauth(t, origin, alternate);
  const { subscriptionTargets } = await app.call<{ subscriptionTargets: SubscriptionTargetInfo[] }>("gateways.adapters");
  assert.deepEqual(subscriptionTargets.map(({ baseUrl }) => baseUrl), [origin, alternate]);
  await assert.rejects(app.save("sub", subscription(alternate)), errorCode("SUBSCRIPTION_DESTINATION_MISMATCH"));
  await assert.rejects(app.save("sub", subscription(origin, { protocol: "openai-chat" })), errorCode("SUBSCRIPTION_DESTINATION_MISMATCH"));
  await assert.rejects(app.save("sub", subscription(origin, { subscriptionTarget: "missing" })), errorCode("SUBSCRIPTION_UNSUPPORTED"));
  await assert.rejects(app.auth("start"), { code: "NOT_FOUND" });
  await assert.rejects(app.call("gateways.subscription.status", { id: "sub" }, { ...ui, callerId: "other-ui" }), { code: "FORBIDDEN" });
  const original = await app.save("sub", provider(origin, { protocol, authMode: "api-key" }), { apiKey });
  const proxy = { mode: "custom", url: "http://proxy.example.test:3128" };
  const auth = { username: "fixture-user", password: "fixture-password" };
  const saved = await app.save("sub", subscription(origin, { proxy }), { proxyUsername: auth.username, proxyPassword: auth.password });
  assert.deepEqual([saved.apiKeyConfigured, saved.subscriptionAuthorized, saved.subscriptionTarget], [true, false, "first"]);
  assert.equal(saved.confirmedDigest, original.confirmedDigest);
  await assert.rejects(app.issue(saved), errorCode("LOGIN_REQUIRED"));
  assert.deepEqual(await app.auth("start"), { flowId: "login-fixture" });
  assert.equal((await app.auth<GatewayAuthStatus>("status")).state, "logged-in");
  assert.deepEqual(await app.auth("cancel"), { cancelled: false });
  await app.issue(saved);
  assert.equal((await app.get("sub")).subscriptionAuthorized, true);
  assert.deepEqual(await app.auth("logout"), { loggedOut: true });
  for (const method of ["gateway.auth.start", "gateway.authorizeSubscription", "gateway.auth.logout"])
    assert.deepEqual(app.calls.filter(call => call.method === method).at(-1)?.params.proxy, { ...proxy, auth });
  await app.auth("start");
  const switched = await app.save("sub", subscription(alternate, { subscriptionTarget: "second" }));
  assert.equal(switched.subscriptionAuthorized, false);
  assert.equal((await app.get("sub")).subscriptionAuthorized, false);
  assert.equal(app.grants.get("sub"), "first");
  await assert.rejects(app.issue(switched), errorCode("LOGIN_REQUIRED"));
  assert.equal((await app.save("sub", subscription(origin))).subscriptionAuthorized, true);
  assert.equal(app.calls.filter(({ method }) => method === "gateway.auth.logout").length, 1);
});

test("switching credential modes preserves both Vault records and authorizes only the selected credential", { timeout: 5000 }, async t => {
  const requests: Array<string | undefined> = [];
  const origin = await http(t, (req, res) => {
    req.resume();
    requests.push(req.headers.authorization);
    json(res, { id: "response-fixture", usage: { input_tokens: 1, output_tokens: 1 } });
  });
  const app = await oauth(t, origin);
  const id = "sub", noAuth = provider(origin, { protocol }), keyAuth = { ...noAuth, authMode: "api-key" };
  const saved = await app.save(id, keyAuth, { apiKey });
  let selected = await app.save(id, subscription(origin));
  await app.auth("start");
  const send = async (gateway: GatewayListItem, authorization: string | undefined) => {
    const { endpoint } = await app.issue(gateway);
    const response = await post(endpoint, { input: "fixture", stream: false });
    assert.equal(response.status, 200);
    await response.json();
    assert.deepEqual(requests.splice(0), [authorization]);
  };
  const reads = app.authorizedKeyReads.length;
  await send(selected, "Bearer " + initialToken);
  selected = await app.save(id, noAuth);
  await send(selected, undefined);
  assert.equal(app.authorizedKeyReads.length, reads);
  const { gateways } = await app.call<{ gateways: GatewayListItem[] }>("gateways.list");
  for (const item of [selected, await app.get(id), gateways.find(row => row.id === id)!]) {
    assert.deepEqual([item.apiKeyConfigured, item.subscriptionAuthorized, item.configConfirmed, item.confirmedDigest],
      [true, true, true, saved.confirmedDigest]);
  }

  const otherUrl = origin + "/other";
  await app.save(id, { ...noAuth, upstreamUrl: otherUrl });
  await assert.rejects(app.save(id, { ...keyAuth, upstreamUrl: otherUrl }), errorCode("GATEWAY_KEY_DESTINATION_CHANGED"));
  const restored = await app.save(id, keyAuth);
  assert.equal(restored.confirmedDigest, saved.confirmedDigest);
  await send(restored, "Bearer " + apiKey);
  assert.equal(app.calls.some(({ method }) => method === "gateway.auth.logout"), false);

  const optionalKey = "fixture-optional-key";
  await send(await app.save(id, noAuth, { apiKey: optionalKey }), undefined);
  await send(await app.save(id, keyAuth), "Bearer " + optionalKey);
  const cleared = await app.save(id, noAuth, { clearApiKey: true });
  assert.deepEqual([cleared.apiKeyConfigured, cleared.subscriptionAuthorized], [false, true]);
  await send(await app.save(id, subscription(origin)), "Bearer " + initialToken);
  await app.auth("logout");
  assert.equal((await app.get(id)).subscriptionAuthorized, false);
});

test("subscriptions forward SSE and aggregate exactly once for non-streaming clients", { timeout: 5000 }, async (t) => {
  const body = { id: "response-fixture", usage: { input_tokens: 5, output_tokens: 3 } };
  const requests: unknown[] = [];
  let quotaPublishes = 0;
  const stages: Record<string, string> = { broken: "response.created", failed: "response.failed", incomplete: "response.incomplete" };
  const origin = await http(t, async (req, res) => {
    const { input, store, stream } = await requestJson(req) as { input: string; store: boolean; stream: boolean };
    if (req.url === "/plain/chat/completions") return json(res, { usage: { prompt_tokens: 5, completion_tokens: 3 } });
    const auth = req.headers.authorization;
    requests.push([req.url, auth, store, stream]);
    res.setHeader("x-ratelimit-remaining-requests", "0").setHeader("x-ratelimit-remaining-tokens", String(requests.length));
    res.setHeader("x-codex-primary-window-minutes", "300").setHeader("x-codex-primary-used-percent", "18");
    res.setHeader("x-codex-secondary-window-minutes", "10080").setHeader("x-codex-secondary-used-percent", "53");
    if (input === "ping") {
      if (auth === "Bearer " + refreshedToken) sse(res).write(event("response.created"));
      else json(res, { error: "expired" }, 401);
    } else if (input === "json") json(res, body);
    else if (input === "huge") sse(res).end(event("response.completed", { ...body, output: [{ type: "message", content: [{ type: "output_text", text: "x".repeat(262_200) }] }] }));
    else sse(res).end(event(stages[input] ?? "response.completed", input === "broken" ? undefined : body));
  });
  const app = await oauth(t, origin);
  app.events.on(PLUGIN_ID + ".quota.changed", ({ gatewayId, snapshot }) =>
    quotaPublishes += Number(gatewayId === "sub" && snapshot.source === "response-header"));
  const document = subscription(origin);
  const saved = await app.save("sub", document);
  const grouped = await app.save("group", group(["sub"], { protocol }));
  await assert.rejects(app.issue(grouped), errorCode("GATEWAY_GROUP_NO_READY_ROUTE"));
  await app.auth("start");
  const { endpoint } = await app.issue(saved);
  const { endpoint: groupEndpoint } = await app.issue(grouped);
  const draft = (document: unknown) => app.call<GatewayTestResult>("gateways.test", { id: "sub", document }, ui);
  await assert.rejects(draft(subscription(origin + "/changed")), errorCode("SUBSCRIPTION_DESTINATION_MISMATCH"));
  assert.equal((await draft({ ...document, defaultModel: undefined })).errorCode, "MODEL_REQUIRED");
  assert.equal((await draft(document)).ok, true);
  assert.equal((await app.call<GatewayModelListResult>("gateways.listModels", { id: "sub" }, ui)).errorCode, "SUBSCRIPTION_MODELS_UNSUPPORTED");
  for (const [target, input] of [[endpoint, "incomplete"], [groupEndpoint, "complete"], [endpoint, "json"]] as const) {
    const response = await post(target, { input, stream: false, store: true });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type")!, /^application\/json/);
    assert.deepEqual(await response.json(), body);
    const seenBeforeRefresh = requests.length;
    const { snapshots: [quota] } = await app.call<GatewayQuotaQueryResult>("gateways.quota.get", { ids: ["sub"], refresh: true });
    assert.equal(requests.length, seenBeforeRefresh);
    assert.deepEqual(quota.windows?.filter(window => window.unit === "percent").map(window => [window.key, window.usedPercent]),
      [["5h", 18], ["7d", 53]]);
    assert.deepEqual([quota.scope, quota.scopeId, quota.state, quota.source, quota.windows?.at(-1)?.remaining, (await app.get("sub")).health.status, quotaPublishes],
      ["gateway", "sub", "exhausted", "response-header", requests.length, "healthy", 1]);
  }
  assert.match(await (await post(endpoint, { stream: true })).text(), /response.completed/);
  // Bull #09: >256KB single-line response.completed SSE does not falsely fail or cool down.
  const huge = await post(endpoint, { input: "huge", stream: true });
  assert.equal(huge.status, 200);
  assert.match(await huge.text(), /response\.completed/);
  assert.deepEqual([(await app.get("sub")).health.status, (await app.get("sub")).health.consecutiveFailures], ["healthy", 0]);
  for (const input of ["broken", "failed"]) await expectError(await post(endpoint, { input }), 502, "GATEWAY_UPSTREAM_STREAM_FAILED");
  const tokens = [initialToken, refreshedToken, ...Array(7).fill(initialToken)];
  assert.deepEqual(requests, tokens.map(token => ["/responses", "Bearer " + token, false, true]));
  assert.equal(app.calls.filter(({ params }) => params.forceRefresh === true).length, 1);
  const usage = (gatewayId?: string) => app.call<GatewayUsageSummary>("gateway.usage.summary", { gatewayId });
  const { totals } = await usage();
  assert.deepEqual([totals.requests, totals.totalTokens], [7, 40]);
  const { rows: [row], totals: groupTotals } = await usage("group");
  assert.deepEqual([row.gatewayId, row.groupId, groupTotals.totalTokens], ["sub", "group", 8]);
  const { endpoint: plain } = await app.issue(await app.save("plain", provider(origin + "/plain")));
  assert.deepEqual(await (await post(plain)).json(), { usage: { prompt_tokens: 5, completion_tokens: 3 } });
  assert.equal((await usage("plain")).totals.totalTokens, 8);
  await app.call("gateway.usage.reset", { gatewayId: "sub" });
  assert.deepEqual([(await usage("group")).totals.requests, (await usage()).totals.requests], [0, 1]);
  const savedUsage = JSON.parse(await readFile(join(app.home, "usage.json"), "utf8"));
  assert.deepEqual(savedUsage.buckets.map((row: { gatewayId: string }) => row.gatewayId), ["plain"]);
});

test("subscription 401 retries once, redacts both tokens and fails over on exhaustion", { timeout: 5000 }, async (t) => {
  let exhausted = false;
  let retry503Once = false;
  const attempts: Array<string | undefined> = [], classified: string[] = [];
  const origin = await http(t, (req, res) => {
    req.resume();
    if (req.url === "/backup/responses") return json(res, { id: "backup" });
    attempts.push(req.headers.authorization);
    if (retry503Once && req.headers.authorization === "Bearer " + refreshedToken) {
      retry503Once = false;
      return json(res, { error: { message: "transient" } }, 503);
    }
    if (exhausted === false && req.headers.authorization === "Bearer " + refreshedToken && attempts.length >= 3 && classified.length >= 3) {
      return json(res, { id: "recovered" }, 200);
    }
    const quota = exhausted && req.headers.authorization === "Bearer " + refreshedToken;
    const message = initialToken + " " + refreshedToken;
    res.setHeader("x-auth-echo", message);
    json(res, { error: { message, code: quota ? "insufficient_quota" : "unauthorized" } }, quota ? 429 : 401);
  });
  const app = await oauth(t, origin, undefined, {
    id: "fixture-errors", protocol, capabilities: { classifyError: true },
    methods: { "providerAdapter.classifyError"(params) {
      classified.push(JSON.stringify(params));
      return params.status === 503
        ? { kind: "upstream_error", retryable: true, message: String(params.bodySnippet) }
        : { kind: params.status === 429 ? "quota_exhausted" : "auth_error", retryable: params.status === 429, message: String(params.bodySnippet) };
    } },
  });
  const saved = await app.save("sub", subscription(origin, { adapter: "fixture-errors" }));
  const quota = async () => (await app.call<GatewayQuotaQueryResult>("gateways.quota.get", { ids: ["sub"], refresh: true })).snapshots[0];
  assert.equal((await quota()).state, "unknown");
  assert.deepEqual(attempts, []);
  await app.auth("start");
  const { endpoint } = await app.issue(saved);
  const rejected = await post(endpoint, { model: refreshedToken });
  assert.equal(rejected.status, 401);
  const visible = (await rejected.text()) + rejected.headers.get("x-auth-echo");
  const both = [initialToken, refreshedToken].map(token => "Bearer " + token);
  assert.deepEqual(attempts.splice(0), both);
  await app.save("backup", provider(origin + "/backup", { protocol }));
  const { endpoint: grouped } = await app.issue(await app.save("group", group(["sub", "backup"], { protocol })));
  for (const phase of ["unauthorized", "expired", "exhausted"]) {
    app.expire(phase === "expired");
    exhausted = phase === "exhausted";
    assert.deepEqual(await (await post(grouped)).json(), { id: "backup" });
    assert.deepEqual(attempts.splice(0), phase === "expired" ? both.slice(0, 1) : both);
  }
  assert.equal(app.calls.filter(({ params }) => params.forceRefresh === true).length, 4);
  assert.equal((await quota()).state, "exhausted");
  assert.equal((await app.get("sub")).health.status, "exhausted");
  assert.equal(classified.length, 3);
  const diagnostics = JSON.stringify([await app.call("gateway.status"), await app.call("gateway.usage.summary")]);
  for (const token of [initialToken, refreshedToken]) assert.ok(!(classified.join("") + visible + diagnostics).includes(token));
  // Bull #15: 401 -> refresh -> 503 -> same-route retry reuses refreshed token with single forceRefresh.
  await app.call("gateways.resetHealth", { id: "sub" });
  exhausted = false;
  retry503Once = true;
  attempts.length = 0;
  const refreshesBefore = app.calls.filter(({ params }) => params.forceRefresh === true).length;
  assert.deepEqual(await (await post(endpoint, { input: "retry", stream: false })).json(), { id: "recovered" });
  assert.deepEqual(attempts, [initialToken, refreshedToken, refreshedToken].map(t => "Bearer " + t));
  assert.equal(app.calls.filter(({ params }) => params.forceRefresh === true).length, refreshesBefore + 1);
});
