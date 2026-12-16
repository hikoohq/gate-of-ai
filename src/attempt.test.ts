import * as assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AdapterRegistry } from "./adapters.js";
import { computeSameRouteBackoffMs } from "./attempt.js";
import type { GatewayRuntimeStatus, GatewayUsageLedgerResult } from "./contract.js";
import { apiKey, expectError, group, http, json, post, provider, setup } from "./gateway.test.js";
import { createGateOfAiPlugin } from "./plugin.js";

test("same-route backoff scales each step and keeps jitter within bounds", () => {
  assert.deepEqual([0, 1, 2].map(i => computeSameRouteBackoffMs(i, 300, () => 0.5)), [300, 1_000, 2_500]);
  assert.equal(computeSameRouteBackoffMs(2, 300, () => 0), 2_000);
  assert.equal(computeSameRouteBackoffMs(2, 300, () => 1), 3_000);
  assert.equal(computeSameRouteBackoffMs(1, 30, () => 0.5), 100);
  assert.equal(computeSameRouteBackoffMs(2, 0), 0);
});

test("temporary HTTP errors and resets before headers recover on the same route", { timeout: 5000 }, async t => {
  let hits = 0;
  const origin = await http(t, (req, res) => {
    const hit = ++hits;
    if (hit <= 3) return json(res, { error: { message: "Try again" } }, 503);
    if (hit === 5) return req.socket.destroy();
    json(res, { ok: true });
  });
  const app = await setup(t);
  const { endpoint } = await app.issue(await app.save("upstream", provider(origin)));
  for (const expectedHits of [4, 6]) {
    assert.deepEqual(await (await post(endpoint)).json(), { ok: true });
    const { health } = await app.get("upstream");
    assert.deepEqual([hits, health.status, health.consecutiveFailures], [expectedHits, "healthy", 0]);
  }
});

test("client disconnect cancels same-route backoff before another request", { timeout: 5000 }, async t => {
  let hits = 0;
  const origin = await http(t, (_req, res) => {
    hits++;
    json(res, { error: { message: "Try again" } }, 503);
  });
  const app = await setup(t, undefined, undefined, createGateOfAiPlugin({ sameRouteRetryDelayMs: 30_000 }).activate);
  const { endpoint } = await app.issue(await app.save("upstream", provider(origin)));
  const backoffStarted = new Promise<void>(resolve => {
    t.mock.method(Math, "random", () => { resolve(); return 0.5; });
  });
  const controller = new AbortController();
  const response = fetch(endpoint.baseUrl + "/chat/completions", {
    method: "POST", headers: { authorization: "Bearer " + endpoint.apiKey }, body: "{}", signal: controller.signal,
  });
  const aborted = assert.rejects(response, { name: "AbortError" });
  await backoffStarted;
  controller.abort();
  await aborted;
  const inFlight = async () => (await app.call<GatewayRuntimeStatus>("gateway.status")).inFlight;
  for (let i = 0; i < 50 && await inFlight(); i++) await delay(10);
  assert.equal(await inFlight(), 0);
  assert.equal(hits, 1);
  assert.equal((await app.get("upstream")).health.consecutiveFailures, 0);
});

test("Anthropic 429 overload switches providers without a same-route retry", { timeout: 5000 }, async t => {
  const hits: string[] = [];
  const origin = await http(t, (req, res) => {
    const route = req.url!.split("/")[1];
    hits.push(route);
    if (route !== "backup") return json(res, { error: { type: "overloaded_error", message: "Busy" } }, 429);
    json(res, { type: "message", content: [{ type: "text", text: "backup" }] });
  });
  const app = await setup(t);
  const protocol = "anthropic-messages";
  const save = (id: string) => app.save(id, provider(origin + "/" + id, { protocol, authMode: "api-key", adapter: "anthropic" }), { apiKey });
  await save("backup");
  for (const id of ["default", "custom", "misclassified"]) {
    if (id === "misclassified") t.mock.method(AdapterRegistry.prototype, "classifyError", async () => ({
      kind: "upstream_error", retryable: true, message: "Busy",
    }));
    await save(id);
    const failover = id === "default" ? {} : { failover: { retryableStatuses: [429, 503] } };
    const { endpoint } = await app.issue(await app.save(id + "-group", group([id, "backup"], { protocol, ...failover })));
    const response = await fetch(endpoint.baseUrl + "/messages", {
      method: "POST", headers: { "x-api-key": endpoint.apiKey },
      body: JSON.stringify({ max_tokens: 10, messages: [{ role: "user", content: "fixture" }] }),
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /backup/);
    assert.deepEqual(hits.splice(0), [id, "backup"]);
    const { health } = await app.get(id);
    assert.deepEqual([health.status, health.lastErrorCode], ["cooldown", "GATEWAY_RATE_LIMITED"]);
  }
});

test("a timeout awaiting headers after sending the body is terminal on the route", { timeout: 12_000 }, async t => {
  const hits = new Map<string, number>();
  const origin = await http(t, (req, res) => {
    const route = req.url!.split("/")[1];
    req.resume();
    req.on("end", () => {
      const count = (hits.get(route) ?? 0) + 1;
      hits.set(route, count);
      if (route === "mixed" && count === 1) json(res, { error: { message: "Try again" } }, 503);
    });
  });
  const app = await setup(t);
  const endpoints = await Promise.all(["plain", "mixed"].map(id =>
    app.save(id, provider(origin + "/" + id, { timeoutMs: 5000 })).then(item => app.issue(item))));
  await Promise.all(endpoints.map(async ({ endpoint }) => expectError(await post(endpoint, { model: "fixture" }), 504, "GATEWAY_UPSTREAM_TIMEOUT")));
  assert.deepEqual(Object.fromEntries(hits), { plain: 1, mixed: 2 });
  const { entries } = await app.call<GatewayUsageLedgerResult>("gateway.usage.ledger");
  const mixed = entries.find(entry => entry.gatewayId === "mixed");
  assert.ok(mixed);
  assert.equal(mixed.httpStatus, undefined);
  assert.equal(mixed.errorCode, "GATEWAY_UPSTREAM_TIMEOUT");
});
