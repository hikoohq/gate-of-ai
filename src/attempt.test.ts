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

test("M-24 a model group fails over after three same-route retries for a pre-header disconnect", { timeout: 5_000 }, async t => {
  const hits: string[] = [];
  const origin = await http(t, (req, res) => {
    const route = req.url!.split("/")[1];
    req.resume();
    req.on("end", () => {
      hits.push(route);
      if (route === "primary") req.socket.destroy();
      else json(res, { route });
    });
  });
  const app = await setup(t);
  await app.save("primary", provider(origin + "/primary"));
  await app.save("backup", provider(origin + "/backup"));
  const { endpoint } = await app.issue(await app.save("failover", group(["primary", "backup"])));
  const response = await post(endpoint, { messages: [{ role: "user", content: "sent body" }] });
  const body = await response.json();
  t.diagnostic(JSON.stringify({ status: response.status, hits }));
  assert.deepEqual([response.status, body, hits], [200, { route: "backup" }, ["primary", "primary", "primary", "primary", "backup"]]);
});

test("M-24 client cancellation and a partial stream never dispatch to the backup", { timeout: 5_000 }, async t => {
  const hits: string[] = [];
  let bodyReceived!: () => void;
  const awaitingHeaders = new Promise<void>(resolve => { bodyReceived = resolve; });
  let dropStream!: () => void;
  const origin = await http(t, (req, res) => {
    const route = req.url!.split("/")[1];
    req.resume();
    req.on("end", () => {
      hits.push(route);
      if (route === "cancel") bodyReceived();
      else if (route === "stream") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
        dropStream = () => res.destroy();
      } else json(res, { route });
    });
  });
  const app = await setup(t);
  for (const id of ["cancel", "stream", "backup"]) await app.save(id, provider(origin + "/" + id));
  const { endpoint: cancel } = await app.issue(await app.save("cancel-group", group(["cancel", "backup"])));
  const controller = new AbortController();
  const response = fetch(cancel.baseUrl + "/chat/completions", {
    method: "POST", headers: { authorization: "Bearer " + cancel.apiKey }, body: "{}", signal: controller.signal,
  });
  const aborted = assert.rejects(response, { name: "AbortError" });
  await awaitingHeaders;
  controller.abort();
  await aborted;
  const inFlight = async () => (await app.call<GatewayRuntimeStatus>("gateway.status")).inFlight;
  for (let i = 0; i < 50 && await inFlight(); i++) await delay(10);
  assert.equal(await inFlight(), 0);
  assert.equal((await app.get("cancel")).health.consecutiveFailures, 0);

  const { endpoint: stream } = await app.issue(await app.save("stream-group", group(["stream", "backup"])));
  const streamed = await post(stream, { stream: true });
  assert.equal(streamed.status, 200);
  const reader = streamed.body!.getReader();
  assert.match(Buffer.from((await reader.read()).value!).toString(), /partial/);
  dropStream();
  await assert.rejects(reader.read());
  assert.deepEqual(hits, ["cancel", "stream"]);
});

test("M-24 a non-virtual headers timeout and previous_response_id affinity remain terminal", { timeout: 10_000 }, async t => {
  const hits: string[] = [];
  let drop = false;
  const origin = await http(t, (req, res) => {
    const route = req.url!.split("/")[1];
    req.resume();
    req.on("end", () => {
      hits.push(route);
      if (route === "timeout") return;
      if (route === "pinned" && drop) req.socket.destroy();
      else json(res, { id: route === "pinned" ? "resp_pinned" : "resp_backup" });
    });
  });
  const app = await setup(t);
  const protocol = "openai-responses";
  await app.save("timeout", provider(origin + "/timeout", { protocol, timeoutMs: 5_000 }));
  await app.save("pinned", provider(origin + "/pinned", { protocol }));
  await app.save("backup", provider(origin + "/backup", { protocol }));
  const { endpoint: timed } = await app.issue(await app.save("timeout-group", group(["timeout", "backup"], { protocol })));
  const { endpoint: pinned } = await app.issue(await app.save("pinned-group", group(["pinned", "backup"], { protocol })));
  await expectError(await post(timed, { input: "sent body" }), 504, "GATEWAY_UPSTREAM_TIMEOUT");
  assert.deepEqual(await (await post(pinned, { input: "start" })).json(), { id: "resp_pinned" });
  drop = true;
  await expectError(await post(pinned, { input: "continue", previous_response_id: "resp_pinned" }), 502, "GATEWAY_UPSTREAM_UNAVAILABLE");
  assert.deepEqual(hits, ["timeout", "pinned", "pinned", "pinned", "pinned", "pinned"]);
});

for (const [protocol, partial, terminals] of [
  ["openai-chat", '{"choices":[{"delta":{"content":"partial"}}]}', ["[DONE]", '{"choices":[{"finish_reason":"stop"}]}']],
  ["openai-responses", '{"type":"response.output_text.delta","delta":"partial"}',
    ['{"type":"response.completed"}', '{"type":"response.incomplete"}']],
  ["anthropic-messages", '{"type":"content_block_delta","delta":{"text":"partial"}}',
    ['{"type":"message_stop"}', '{"type":"message_delta","delta":{"stop_reason":"end_turn"}}']],
] as const) {
  test("W5-22 same-protocol API streams require a semantic end in " + protocol, async t => {
    let hits = 0, wire = "";
    const origin = await http(t, (_req, res) => {
      hits++;
      res.writeHead(200, { "content-type": "text/event-stream" }).end(wire);
    });
    const app = await setup(t);
    const route = await app.save("native", provider(origin, { protocol, authMode: "api-key" }), { apiKey });
    const { endpoint } = await app.issue(route);
    const send = async (tail: string) => {
      wire = ": ping\n\ndata: " + partial + "\n\n" + tail;
      const reply = protocol === "anthropic-messages"
        ? await fetch(endpoint.baseUrl + "/v1/messages", { method: "POST", headers: { "x-api-key": endpoint.apiKey },
            body: JSON.stringify({ messages: [], stream: true }) })
        : await post(endpoint, { stream: true });
      assert.equal(reply.status, 200);
      assert.equal(await reply.text(), wire);
      return (await app.get("native")).health;
    };
    for (const n of [1, 2]) {
      const health = await send("");
      assert.deepEqual([health.consecutiveFailures, health.lastErrorCode], [n, "GATEWAY_UPSTREAM_STREAM_FAILED"]);
    }
    for (const end of terminals) assert.equal((await send("data: " + end + "\n\n")).consecutiveFailures, 0);
    assert.equal(hits, 4);
    const status = await app.call<GatewayRuntimeStatus>("gateway.status");
    assert.equal(status.diagnostics.filter(d => d.errorCode === "GATEWAY_UPSTREAM_STREAM_FAILED").length, 2);
  });
}

test("W5-25 Messages omits unsupported effort and diagnoses the source field and destination", async t => {
  const sent: string[] = [];
  const origin = await http(t, async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    sent.push(raw);
    json(res, { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" });
  });
  const app = await setup(t);
  const route = await app.save("messages", provider(origin, { protocol: "anthropic-messages" }));
  for (const from of ["openai-chat", "openai-responses"] as const) {
    const { endpoint } = await app.issue(route, undefined, from);
    for (const effort of ["high", null]) {
      const reply = await post(endpoint, from === "openai-chat" ? { reasoning_effort: effort } : { reasoning: { effort } });
      assert.equal(reply.status, 200);
      assert.match(await reply.text(), /ok/);
      assert.doesNotMatch(sent.at(-1)!, /reasoning|effort/);
    }
  }
  const { diagnostics } = await app.call<GatewayRuntimeStatus>("gateway.status");
  assert.deepEqual(diagnostics.map(d => [d.omittedField, d.upstreamProtocol]), [
    ["reasoning_effort", "anthropic-messages"], [undefined, "anthropic-messages"],
    ["reasoning.effort", "anthropic-messages"], [undefined, "anthropic-messages"],
  ]);
  assert.equal(sent.length, 4);
  assert.equal((await app.call<GatewayUsageLedgerResult>("gateway.usage.ledger")).totalMatched, 4);
});

for (const protocol of ["openai-chat", "anthropic-messages"] as const) {
  test("W5-22/23 valid large SSE events retain 5/3 usage, health and response bytes for " + protocol, async t => {
    let wire = "";
    const origin = await http(t, (_req, res) => res.writeHead(200, { "content-type": "text/event-stream" }).end(wire));
    const app = await setup(t);
    const route = await app.save("large", provider(origin, { protocol, authMode: "api-key" }), { apiKey });
    const { endpoint } = await app.issue(route);
    const chat = protocol === "openai-chat";
    for (const multi of [false, true]) {
      const delta = multi ? { reasoning_content: "思".repeat(11250), content: "文".repeat(11250) } : { content: "文".repeat(22500) };
      const event = chat
        ? { choices: [{ index: 0, delta, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 3 } }
        : { type: "message_delta", delta: { ...delta, stop_reason: "end_turn" }, usage: { input_tokens: 5, output_tokens: 3 } };
      let frame = "data: " + JSON.stringify(event) + "\n\n";
      if (multi) frame = frame.replace(',"content"', ',\ndata: "content"').replace(',"usage"', ',\ndata: "usage"');
      if (chat) assert.equal(Buffer.byteLength(frame), multi ? 67666 : 67629);
      for (const tail of ["", chat ? "data: [DONE]\n\n" : 'data: {"type":"message_stop"}\n\n']) {
        wire = frame + tail;
        const reply = chat ? await post(endpoint, { stream: true }) : await fetch(endpoint.baseUrl + "/v1/messages", {
          method: "POST", headers: { "x-api-key": endpoint.apiKey }, body: JSON.stringify({ messages: [], stream: true }),
        });
        assert.equal(reply.status, 200);
        assert.equal(await reply.text(), wire);
        const { health } = await app.get("large");
        assert.deepEqual([health.status, health.consecutiveFailures, health.lastErrorCode], ["healthy", 0, undefined]);
      }
    }
    const { entries } = await app.call<GatewayUsageLedgerResult>("gateway.usage.ledger");
    assert.equal(entries.length, 4);
    for (const entry of entries) assert.deepEqual([entry.freshInputTokens, entry.visibleOutputTokens, entry.error], [5, 3, false]);
  });
}

test("W5-22 Chat requires each requested candidate to finish unless DONE is present", async t => {
  let wire = "";
  const origin = await http(t, (_req, res) => res.writeHead(200, { "content-type": "text/event-stream" }).end(wire));
  const app = await setup(t);
  const { endpoint } = await app.issue(await app.save("variants", provider(origin)));
  const done = (index: number) => ({ index, finish_reason: "stop" });
  const frame = (...choices: unknown[]) => "data: " + JSON.stringify({ choices }) + "\n\n";
  const first = frame(done(0), { index: 1, delta: { content: "still writing" }, finish_reason: null });
  for (const [frames, failures] of [[first, 1], [frame(done(0)) + frame(done(0)), 2],
    [first + frame(done(1)), 0], [first + "data: [DONE]\n\n", 0]] as const) {
    wire = frames;
    const reply = await post(endpoint, { stream: true, n: 2 });
    assert.equal(reply.status, 200);
    assert.equal(await reply.text(), wire);
    const { health } = await app.get("variants");
    assert.equal(health.consecutiveFailures, failures);
    if (failures) assert.equal(health.lastErrorCode, "GATEWAY_UPSTREAM_STREAM_FAILED");
  }
  const { diagnostics } = await app.call<GatewayRuntimeStatus>("gateway.status");
  assert.equal(diagnostics.filter(d => d.errorCode === "GATEWAY_UPSTREAM_STREAM_FAILED").length, 2);
  const { entries } = await app.call<GatewayUsageLedgerResult>("gateway.usage.ledger");
  assert.equal(entries.length, 4);
  assert.equal(entries.filter(e => e.error && e.errorCode === "GATEWAY_UPSTREAM_STREAM_FAILED").length, 2);
});

test("W5-22 candidate accounting follows the translated request and retains the cross-protocol Chat limit", async t => {
  const seen: string[] = [];
  const origin = await http(t, async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    seen.push(raw);
    const delta = { content: "文".repeat(22500) };
    const event = { choices: [{ index: 0, delta, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 3 } };
    res.writeHead(200, { "content-type": "text/event-stream" }).end("data: " + JSON.stringify(event) + "\n\n");
  });
  const app = await setup(t);
  const chat = await app.save("mapped", provider(origin));
  const { endpoint } = await app.issue(chat, undefined, "openai-responses");
  const reply = await post(endpoint, { input: "text", n: 2, stream: true });
  assert.equal(reply.status, 200);
  assert.match(await reply.text(), /response.completed/);
  assert.equal(JSON.parse(seen[0]).n, undefined);
  assert.equal((await app.get("mapped")).health.consecutiveFailures, 0);
  const { entries: [entry] } = await app.call<GatewayUsageLedgerResult>("gateway.usage.ledger");
  assert.deepEqual([entry.error, entry.freshInputTokens, entry.visibleOutputTokens], [false, 5, 3]);
  const responses = await app.save("other", provider(origin, { protocol: "openai-responses" }));
  const reverse = await app.issue(responses, undefined, "openai-chat");
  await expectError(await post(reverse.endpoint, { n: 2, stream: true }), 400, "INVALID_ARGUMENT");
  assert.equal(seen.length, 1);
});
