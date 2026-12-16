import * as assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { computeSameRouteBackoffMs } from "./attempt.js";
import type { GatewayRuntimeStatus } from "./contract.js";
import { http, json, post, provider, setup } from "./gateway.test.js";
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
