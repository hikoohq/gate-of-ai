import * as assert from "node:assert/strict";
import { watch } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { GatewayProtocol, HarnessModelEndpoint } from "@hikoo-core/ai-law-contracts";
import { GATEWAY_PROTOCOL_ORDER } from "@hikoo-core/ai-scroll-spec";
import { normalizeThresholdPolicy, PLUGIN_ID, type GatewayPoolEntryEvaluation, type GatewayRuntimeStatus } from "./contract.js";
import { apiKey, expectError, group, http, json, provider, routeFixtureHttps, setup, ui } from "./gateway.test.js";
import { Gateways } from "./gateways.js";
import { SessionAffinityStore, type ResponseLink } from "./session-affinity.js";

const core = { callerKind: "plugin", callerId: "vortex.core" } as const;

async function startGate(t: TestContext, adapter?: Parameters<typeof setup>[1]) {
  const app = await setup(t, adapter);
  const issue = (gatewayId: string, options: Record<string, unknown> = {}) =>
    app.call<{ endpoint: HarnessModelEndpoint; leaseId: string; executionContext: "advisory" | "enforced" }>(
      "gateway.issueEndpoint", { gatewayId, targetId: "fixture", ...options }, core);
  const evaluate = async (gatewayId: string, options: Record<string, unknown> = {}, nowMs?: number) =>
    (await app.call<{ entries: GatewayPoolEntryEvaluation[] }>("gateways.evaluatePoolEntries",
      { entries: [{ entryId: "entry", gatewayId, lockedModelId: "fixture", ...options }], nowMs }, core)).entries[0];
  const update = (updates: { leaseId: string; thresholdPolicy?: unknown }[]) =>
    app.call<{ updated: string[]; ignored: string[] }>("gateway.updateLeasePolicy", { updates }, core);
  return { ...app, issue, evaluate, update };
}

const protocolPaths: Record<GatewayProtocol, string> = {
  "openai-chat": "/chat/completions",
  "openai-responses": "/responses",
  "anthropic-messages": "/v1/messages",
};

function infer(endpoint: HarnessModelEndpoint, body: Record<string, unknown> = {}, headers = {}, signal?: AbortSignal) {
  return fetch(endpoint.baseUrl + protocolPaths[endpoint.protocol ?? "openai-chat"], {
    method: "POST", headers: { authorization: "Bearer " + endpoint.apiKey, ...headers }, body: JSON.stringify(body), signal,
  });
}

const enforced = { mode: "enforced", softThresholdPercent: 20, hardThresholdPercent: 5 };

function windows(res: ServerResponse, remaining: readonly [number, number], resets: readonly [number, number]) {
  for (const [i, slot] of ["primary", "secondary"].entries()) {
    res.setHeader(`x-codex-${slot}-used-percent`, 100 - remaining[i]);
    res.setHeader(`x-codex-${slot}-window-minutes`, i === 0 ? 300 : 10_080);
    res.setHeader(`x-codex-${slot}-reset-after-seconds`, resets[i]);
  }
}

async function hit(endpoint: HarnessModelEndpoint, body?: Record<string, unknown>, headers?: Record<string, string>) {
  const result = await infer(endpoint, body, headers);
  assert.equal(result.status, 200);
  return await result.json() as { route: string; id?: string };
}

function latch() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

const responses = "openai-responses" as const;
const missingContext = "GATEWAY_RESPONSE_CONTEXT_UNAVAILABLE";

test("B01 old Responses IDs stay local after a destination edit, also after restart", async t => {
  const hits: string[] = [];
  const upstream = await http(t, (req, res) => {
    const route = req.url!.split("/")[1];
    hits.push(route);
    json(res, { route, id: "old-" + hits.length });
  });
  const app = await startGate(t);
  await app.save("a", provider(upstream + "/x", { protocol: responses }));
  await app.save("pool", group(["a"], { protocol: responses }));
  const issue = (id: string) => app.issue(id, { protocol: responses, lockedModelId: "fixture", sessionAffinityKey: id + "-session" });
  const groupLease = await issue("pool"), directLease = await issue("a");
  const fromGroup = (await hit(groupLease.endpoint)).id;
  const fromDirect = (await hit(directLease.endpoint)).id;
  await app.save("a", provider(upstream + "/y", { protocol: responses }), { create: false });
  const check = async (ep: HarnessModelEndpoint, id: string | undefined) =>
    expectError(await infer(ep, { input: "next", previous_response_id: id }), 400, missingContext);
  await check(groupLease.endpoint, fromGroup);
  await check(directLease.endpoint, fromDirect);
  await app.restart();
  await check((await issue("pool")).endpoint, fromGroup);
  await check((await issue("a")).endpoint, fromDirect);
  assert.deepEqual(hits, ["x", "x"]);
  assert.equal((await hit((await issue("pool")).endpoint, { input: "full conversation" })).route, "y");
});

test("B01 Responses destination is checked after route authorization", { timeout: 8_000 }, async t => {
  const authorized = latch(), proceed = latch();
  const hits: string[] = [];
  const upstream = await http(t, (req, res) => {
    hits.push(req.url!.split("/")[1]);
    json(res, { id: "old-id" });
  });
  const app = await startGate(t);
  await app.save("a", provider(upstream + "/x", { protocol: responses }));
  await app.save("pool", group(["a"], { protocol: responses }));
  const { endpoint } = await app.issue("pool", { protocol: responses, lockedModelId: "fixture", sessionAffinityKey: "scope" });
  await hit(endpoint);
  const readRoute = Gateways.prototype.authorizedRouteTarget;
  t.mock.method(Gateways.prototype, "authorizedRouteTarget", async function (this: Gateways, ...args: Parameters<typeof readRoute>) {
    authorized.release();
    await proceed.ready;
    return readRoute.apply(this, args);
  });
  const next = infer(endpoint, { previous_response_id: "old-id" });
  try {
    await authorized.ready;
    await app.save("a", provider(upstream + "/y", { protocol: responses }), { create: false });
  } finally {
    proceed.release();
  }
  await expectError(await next, 400, missingContext);
  assert.deepEqual(hits, ["x"]);
});

test("B02 duplicate response IDs stay scoped to their sessions and ambiguous parents stay local", async t => {
  const hits: string[] = [];
  const upstream = await http(t, (req, res) => {
    const route = req.url!.split("/")[1];
    hits.push(route);
    windows(res, route === "a" ? [3, 4] : [80, 90], [600, 1_200]);
    json(res, { route, id: "same-id" });
  });
  const app = await startGate(t);
  for (const id of ["a", "b"]) await app.save(id, provider(upstream + "/" + id, { protocol: responses }));
  await app.save("pool", group(["a", "b"], { protocol: responses, strategy: "round-robin" }));
  const issue = (sessionAffinityKey: string) => app.issue("pool", { protocol: responses, lockedModelId: "fixture", sessionAffinityKey });
  const first = await issue("first"), second = await issue("second");
  assert.equal((await hit(first.endpoint, {}, { "x-hikoo-session": "first-explicit" })).route, "a");
  assert.equal((await hit(second.endpoint)).route, "b");
  const follow = { previous_response_id: "same-id" };
  assert.equal((await hit(first.endpoint, follow)).route, "a");
  assert.equal((await hit((await issue("first")).endpoint, follow, { "x-hikoo-session": "first-explicit" })).route, "a");
  await app.update([{ leaseId: first.leaseId, thresholdPolicy: enforced }]);
  const hardLine = await infer(first.endpoint, follow);
  await expectError(hardLine, 409, "GATEWAY_HARD_THRESHOLD_REQUIRES_FULL_CONTEXT");
  assert.ok(Number(hardLine.headers.get("retry-after")) >= 1_199);
  assert.deepEqual(hits, ["a", "b", "a", "a"]);
  await app.save("legacy", group(["a", "b"], { protocol: responses, strategy: "round-robin" }));
  const legacy = (await app.issue("legacy", { protocol: responses })).endpoint;
  assert.equal((await hit(legacy)).route, "a");
  assert.equal((await hit(legacy)).route, "b");
  await expectError(await infer(legacy, follow), 400, missingContext);
  assert.deepEqual(hits, ["a", "b", "a", "a", "a", "b"]);
});

test("B04 mixed exhausted and reserved windows use source max and group min", async t => {
  const upstream = await http(t, (req, res) => {
    const sourceA = req.url!.startsWith("/a/");
    windows(res, sourceA ? [0, 3] : [0, 80], sourceA ? [600, 3_000] : [1_800, 4_000]);
    json(res, { route: sourceA ? "a" : "b" });
  });
  const app = await startGate(t);
  for (const id of ["a", "b"]) {
    await app.save(id, provider(upstream + "/" + id));
    await hit((await app.issue(id)).endpoint);
  }
  await app.save("pool", group(["a", "b"]));
  const sourceA = await app.evaluate("a", { policy: enforced });
  const sourceB = await app.evaluate("b", { policy: enforced });
  const windowsA = sourceA.activeRoute!.snapshot.windows!;
  const early = windowsA.find(window => window.usedPercent === 100)!.resetsAt;
  const late = windowsA.find(window => window.usedPercent === 97)!.resetsAt;
  assert.ok(Date.parse(early!) < Date.parse(sourceB.unblockAt!) && Date.parse(sourceB.unblockAt!) < Date.parse(late!));
  assert.equal(sourceA.unavailableReason, "exhausted");
  assert.equal(sourceA.unblockAt, late);
  assert.equal((await app.evaluate("pool", { policy: enforced })).unblockAt, sourceB.unblockAt);
  assert.equal((await app.evaluate("pool")).unblockAt, early);
});

for (const invalid of ["failed SSE", "empty SSE", "JSON error", "large JSON error"] as const) {
  test("B05 no affinity or share is committed after " + invalid, async t => {
    let bad = true;
    const upstream = await http(t, (req, res) => {
      const route = req.url!.split("/")[1];
      if (!bad) return json(res, { route, id: "successful" });
      if (invalid.endsWith("JSON error")) return json(res, {
        id: "failed-id", ...(invalid === "large JSON error" && { output_text: "x".repeat(300 * 1024) }),
        error: { message: "failed" },
      });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(invalid === "empty SSE" ? "" : 'data: {"type":"response.failed","response":{"id":"failed-id"}}\n\n');
    });
    const app = await startGate(t);
    for (const id of ["a", "b"]) await app.save(id, provider(upstream + "/" + id, { protocol: responses }));
    await app.save("pool", group(["a", "b"], { protocol: responses, strategy: "round-robin" }));
    const issue = async (sessionAffinityKey: string) =>
      (await app.issue("pool", { protocol: responses, sessionAffinityKey, lockedModelId: "fixture" })).endpoint;
    await (await infer(await issue("failed"), { stream: invalid.endsWith("SSE") })).text();
    assert.equal((await app.evaluate("pool")).activeRoute?.providerId, "a");
    await app.restart();
    const contents = await readFile(join(app.home, "session-affinity.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return "{}";
    });
    const state = JSON.parse(contents);
    assert.deepEqual(state.sessions ?? {}, {});
    assert.deepEqual(state.responses ?? {}, {});
    bad = false;
    assert.equal((await hit(await issue("next"))).route, "a");
  });
}

test("B05 a large valid native JSON response still commits its share and response link", async t => {
  const upstream = await http(t, (req, res) => {
    const route = req.url!.split("/")[1];
    json(res, { id: "large-response", route, output_text: "x".repeat(300 * 1024) });
  });
  const app = await startGate(t);
  for (const id of ["a", "b"]) await app.save(id, provider(upstream + "/" + id, { protocol: responses }));
  await app.save("pool", group(["a", "b"], { protocol: responses, strategy: "round-robin" }));
  const { endpoint } = await app.issue("pool", { protocol: responses, sessionAffinityKey: "large", lockedModelId: "fixture" });
  const first = await hit(endpoint);
  assert.equal(first.route, "a");
  assert.equal((await app.evaluate("pool")).activeRoute?.providerId, "b");
  assert.equal((await hit(endpoint, { previous_response_id: first.id })).route, "a");
});

test("B06 pool dispatch and evaluation bypass the same known auth failure", async t => {
  const hits: string[] = [];
  const upstream = await http(t, (req, res) => {
    const route = req.url!.split("/")[1];
    hits.push(route);
    if (route === "a" && req.headers.authorization !== "Bearer repaired") {
      json(res, { error: { message: "Invalid API key" } }, 401);
    } else json(res, { route });
  });
  const app = await startGate(t);
  const source = provider(upstream + "/a", { authMode: "api-key" });
  await app.save("a", source, { apiKey });
  await app.save("b", provider(upstream + "/b"));
  await app.save("pool", group(["a", "b"]));
  const issue = async (sessionAffinityKey: string) =>
    (await app.issue("pool", { lockedModelId: "fixture", sessionAffinityKey })).endpoint;
  const endpoint = await issue("first");
  const original = await infer(endpoint);
  assert.equal(original.status, 401);
  assert.deepEqual(await original.json(), { error: { message: "Invalid API key" } });
  assert.equal((await app.evaluate("pool")).activeRoute?.providerId, "b");
  assert.equal((await hit(endpoint)).route, "b");
  await app.save("a", source, { create: false, apiKey: "repaired" });
  assert.equal((await app.evaluate("pool")).activeRoute?.providerId, "a");
  assert.equal((await hit(await issue("after-repair"))).route, "a");
  assert.deepEqual(hits, ["a", "b", "a"]);
});

test("B07 an evicted Responses parent uses the hot lease anchor only for hard-line context recovery", async t => {
  let captured: { store: SessionAffinityStore; link: ResponseLink } | undefined;
  const linkResponse = SessionAffinityStore.prototype.linkResponse;
  t.mock.method(SessionAffinityStore.prototype, "linkResponse", function (this: SessionAffinityStore, ...args: Parameters<typeof linkResponse>) {
    if (args[0] === "pool") captured = { store: this, link: args[2] };
    return linkResponse.apply(this, args);
  });
  const hits: string[] = [];
  const upstream = await http(t, (req, res) => {
    const route = req.url!.split("/")[1];
    hits.push(route);
    windows(res, route === "a" ? [3, 4] : [80, 90], [600, 1_200]);
    json(res, { route, id: "parent" });
  });
  const app = await startGate(t);
  for (const id of ["a", "b"]) await app.save(id, provider(upstream + "/" + id, { protocol: responses }));
  await app.save("pool", group(["a", "b"], { protocol: responses }));
  const lease = await app.issue("pool", { protocol: responses, lockedModelId: "fixture", sessionAffinityKey: "anchor", thresholdPolicy: enforced });
  assert.equal((await hit(lease.endpoint)).route, "a");
  assert.ok(captured);
  for (let i = 0; i < 500; i++) captured.store.linkResponse("other", "response-" + i, captured.link);
  const body = { previous_response_id: "parent" };
  await expectError(await infer(lease.endpoint, body), 409, "GATEWAY_HARD_THRESHOLD_REQUIRES_FULL_CONTEXT");
  await app.update([{ leaseId: lease.leaseId, thresholdPolicy: { ...enforced, enabled: false } }]);
  await expectError(await infer(lease.endpoint, body), 400, missingContext);
  assert.deepEqual(hits, ["a"]);
});

test("B1 unrelated cold turns reach distinct routes before the slow first frame", { timeout: 8_000 }, async t => {
  const started = latch(), proceed = latch();
  const hits: string[] = [];
  const upstream = await http(t, async (req, res) => {
    const route = req.url!.split("/")[1];
    hits.push(route);
    if (route === "a") {
      started.release();
      await proceed.ready;
    }
    json(res, { route });
  });
  const app = await startGate(t);
  for (const id of ["a", "b", "c"]) await app.save(id, provider(upstream + "/" + id));
  await app.save("pool", group(["a", "b", "c"], { strategy: "round-robin" }));
  const issue = async (sessionAffinityKey: string) => (await app.issue("pool", { sessionAffinityKey })).endpoint;
  const endpoints = await Promise.all(["first", "second", "third"].map(issue));
  const pending = [hit(endpoints[0])];
  try {
    await started.ready;
    const timeout = AbortSignal.timeout(2_000);
    const deadline = new Promise<never>((_, reject) => {
      timeout.addEventListener("abort", () => reject(new Error("other sessions waited for A's response")), { once: true });
    });
    pending.push(hit(endpoints[1]));
    assert.equal((await Promise.race([pending[1], deadline])).route, "b");
    pending.push(hit(endpoints[2]));
    assert.equal((await Promise.race([pending[2], deadline])).route, "c");
    assert.deepEqual([...hits].sort(), ["a", "b", "c"]);
  } finally {
    proceed.release();
    await Promise.allSettled(pending);
  }
  assert.deepEqual((await Promise.all(pending)).map(reply => reply.route).sort(), ["a", "b", "c"]);
});

test("B2 a hard line crossed while authorizing the route still returns Retry-After", { timeout: 8_000 }, async t => {
  let remaining: readonly [number, number] = [55, 60];
  const hits: string[] = [];
  const upstream = await http(t, (req, res) => {
    hits.push(req.url!);
    windows(res, remaining, [600, 1_200]);
    json(res, {});
  });
  const app = await startGate(t);
  await app.save("a", provider(upstream));
  await app.save("pool", group(["a"]));
  const direct = (await app.issue("a")).endpoint;
  await hit(direct);
  const lease = await app.issue("pool", { lockedModelId: "fixture", thresholdPolicy: enforced });
  const ready = latch(), resume = latch();
  const readRoute = Gateways.prototype.authorizedRouteTarget;
  t.mock.method(Gateways.prototype, "authorizedRouteTarget", async function (this: Gateways, ...args: Parameters<typeof readRoute>) {
    ready.release();
    await resume.ready;
    return readRoute.apply(this, args);
  });
  const pending = infer(lease.endpoint);
  try {
    await ready.ready;
    remaining = [3, 4];
    await hit(direct);
  } finally {
    resume.release();
  }
  const reply = await pending;
  await expectError(reply, 503, "GATEWAY_GROUP_NO_READY_ROUTE");
  assert.ok(Number(reply.headers.get("retry-after")) >= 1_199);
  assert.equal(hits.length, 2);
  await app.update([{ leaseId: lease.leaseId, thresholdPolicy: { ...enforced, enabled: false } }]);
  await hit(lease.endpoint);
  assert.equal(hits.length, 3);
});

test("B3 a bridged JSON response commits before publishing its link", { timeout: 8_000 }, async t => {
  const operations: string[] = [];
  const bind = SessionAffinityStore.prototype.bind, link = SessionAffinityStore.prototype.linkResponse;
  t.mock.method(SessionAffinityStore.prototype, "bind", function (this: SessionAffinityStore, ...args: Parameters<typeof bind>) {
    operations.push("bind");
    return bind.apply(this, args);
  });
  t.mock.method(SessionAffinityStore.prototype, "linkResponse", function (this: SessionAffinityStore, ...args: Parameters<typeof link>) {
    operations.push("link");
    return link.apply(this, args);
  });
  const upstream = await http(t, (_req, res) => json(res, {
    id: "chatcmpl-test", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  }));
  const app = await startGate(t);
  await app.save("chat", provider(upstream));
  await app.save("pool", group(["chat"], { protocol: responses }));
  const { endpoint } = await app.issue("pool", { protocol: responses, lockedModelId: "fixture", sessionAffinityKey: "bridge" });
  const file = join(app.home, "session-affinity.json");
  const firstWrite = latch();
  const watcher = watch(app.home, (_event, filename) => {
    if (filename === "session-affinity.json") firstWrite.release();
  });
  t.after(() => watcher.close());
  await hit(endpoint, { input: "hello" });
  assert.deepEqual(operations, ["bind", "link"]);
  await firstWrite.ready;
  const first = await stat(file);
  const state = JSON.parse(await readFile(file, "utf8"));
  assert.equal(Object.keys(state.sessions).length, 1);
  assert.equal(Object.keys(state.responses).length, 1);
  await app.restart();
  assert.equal((await stat(file)).ino, first.ino);
});

test("a new lease exposes and accepts only its locked public model", async t => {
  const hits: unknown[] = [];
  const upstream = await http(t, async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    hits.push(JSON.parse(Buffer.concat(chunks).toString()));
    json(res, {});
  });
  const app = await startGate(t);
  await app.save("a", provider(upstream, { models: [{ id: "upstream-a", contextLength: 32_768 }, { id: "upstream-b" }] }));
  const virtualModels = [
    { id: "model-A", routes: [{ gatewayId: "a", model: "upstream-a" }] },
    { id: "model-B", routes: [{ gatewayId: "a", model: "upstream-b" }] },
  ];
  const document = group([], { virtualModels });
  await app.save("pool", document);
  const { endpoint, executionContext } = await app.issue("pool", { lockedModelId: "model-A" });
  assert.deepEqual(endpoint.models, [{ id: "model-A", contextLength: 32_768 }]);
  assert.equal(endpoint.defaultModelId, "model-A");
  assert.equal(executionContext, "advisory");
  const list = async () => {
    const result = await fetch(endpoint.baseUrl + "/models", { headers: { authorization: "Bearer " + endpoint.apiKey } });
    assert.equal(result.status, 200);
    return (await result.json() as { data: { id: string }[] }).data.map(({ id }) => id);
  };
  assert.deepEqual(await list(), ["model-A"]);
  await expectError(await infer(endpoint, { model: "model-B" }), 400, "GATEWAY_LEASE_MODEL_LOCKED");
  assert.deepEqual(hits, []);
  for (const body of [{}, { model: "  " }, { model: " model-A " }]) {
    const result = await infer(endpoint, body);
    assert.equal(result.status, 200);
    await result.json();
  }
  assert.deepEqual(hits, [{ model: "upstream-a" }, { model: "upstream-a" }, { model: "upstream-a" }]);
  for (const lockedModelId of ["", "*", "missing"]) {
    await assert.rejects(app.issue("pool", { lockedModelId }), { code: "INVALID_ARGUMENT" });
  }
  await app.save("pool", group([], { virtualModels: [virtualModels[1]] }), { create: false });
  assert.deepEqual(await list(), []);
});

test("simultaneous cold requests share one round-robin seat", async t => {
  const upstream = await http(t, (req, res) => json(res, { route: req.url?.split("/")[1] }));
  const app = await startGate(t);
  for (const id of ["a", "b"]) await app.save(id, provider(upstream + "/" + id));
  await app.save("pool", group(["a", "b"], { strategy: "round-robin" }));
  const { endpoint } = await app.issue("pool", { sessionAffinityKey: "first" });
  assert.deepEqual(await Promise.all([hit(endpoint), hit(endpoint)]), [{ route: "a" }, { route: "a" }]);
  for (let i = 0; i < 3; i++) assert.equal((await app.evaluate("pool")).activeRoute?.providerId, "b");
  const { endpoint: other } = await app.issue("pool", { sessionAffinityKey: "second" });
  assert.deepEqual(await hit(other), { route: "b" });
  assert.deepEqual(await hit(endpoint), { route: "a" });
  assert.deepEqual(await hit((await app.issue("pool", { sessionAffinityKey: "third" })).endpoint), { route: "a" });
});

test("a streaming first turn releases the round-robin assignment when its response starts", { timeout: 8_000 }, async t => {
  let release!: () => void;
  const finish = new Promise<void>(resolve => { release = resolve; });
  const upstream = await http(t, async (req, res) => {
    const route = req.url!.split("/")[1];
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { stream } = JSON.parse(Buffer.concat(chunks).toString());
    if (route !== "a" || stream !== true) {
      json(res, { route });
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"index":0,"delta":{"content":"first"}}]}\n\n');
    await finish;
    res.end("data: [DONE]\n\n");
  });
  const app = await startGate(t);
  for (const id of ["a", "b"]) await app.save(id, provider(upstream + "/" + id));
  await app.save("pool", group(["a", "b"], { strategy: "round-robin" }));
  const same = (await app.issue("pool", { sessionAffinityKey: "same" })).endpoint;
  const next = (await app.issue("pool", { sessionAffinityKey: "new" })).endpoint;
  try {
    const streaming = await infer(same, { stream: true });
    assert.equal(streaming.status, 200);
    assert.equal((await hit(same)).route, "a");
    assert.equal((await hit(next)).route, "b");
    release();
    assert.match(await streaming.text(), /\[DONE\]/);
  } finally {
    release();
  }
});

test("empty thresholds normalize to disabled and invalid policies are rejected", () => {
  for (const empty of [undefined, null, "", 0, {}, { soft: 0, hard: 0 }, { enabled: true, softThresholdPercent: "", hardThresholdPercent: null }]) {
    assert.deepEqual(normalizeThresholdPolicy(empty), {
      enabled: false, mode: "advisory", softThresholdPercent: 0, hardThresholdPercent: 0,
    });
  }
  assert.deepEqual(normalizeThresholdPolicy({ ...enforced, enabled: false }), {
    enabled: false, mode: "enforced", softThresholdPercent: 0, hardThresholdPercent: 0,
  });
  assert.deepEqual(normalizeThresholdPolicy({ mode: "enforced", soft: 12, hard: 0 }), {
    enabled: true, mode: "enforced", softThresholdPercent: 12, hardThresholdPercent: 0,
  });
  for (const raw of [true, [], "20", { enabled: 0 }, { mode: "unknown" }, ...[NaN, Infinity, -Infinity, -1, 101, "5"].map(soft => ({ soft })),
    { soft: 0, hard: 1 }, { soft: 4, hard: 5 }, { soft: 90, hard: -1 }]) {
    assert.throws(() => normalizeThresholdPolicy(raw), { code: "INVALID_ARGUMENT" });
  }
});

test("disabled leases at 3% stay on their source and report above-soft without an advisory", async t => {
  const upstream = await http(t, (req, res) => {
    const route = req.url!.split("/")[1];
    windows(res, route === "a" ? [3, 4] : [75, 60], [600, 1200]);
    json(res, { route });
  });
  const app = await startGate(t);
  for (const id of ["a", "b"]) await app.save(id, provider(upstream + "/" + id));
  await app.save("pool", group(["a", "b"]));
  for (const [index, thresholdPolicy] of [undefined, { soft: 0, hard: 0 }, { mode: "enforced", soft: 0, hard: 0 }].entries()) {
    const mark = "disabled-" + index;
    const { endpoint, executionContext } = await app.issue("pool", {
      lockedModelId: "fixture", sessionAffinityKey: mark, ...(thresholdPolicy !== undefined && { thresholdPolicy }),
    });
    assert.equal(executionContext, index === 2 ? "enforced" : "advisory");
    assert.equal((await hit(endpoint)).route, "a");
    assert.equal((await hit(endpoint)).route, "a");
    const models = await fetch(endpoint.baseUrl + "/models", { headers: { authorization: "Bearer " + endpoint.apiKey } });
    assert.equal(models.status, 200);
    assert.deepEqual(await models.json(), { object: "list", data: [{ id: "fixture" }] });
    const entry = await app.evaluate("pool", { sessionAffinityKey: mark, policy: thresholdPolicy });
    assert.equal(entry.activeRoute?.providerId, "a");
    assert.deepEqual([entry.available, entry.band, entry.unblockAt, Object.hasOwn(entry, "advisory")], [true, "above-soft", undefined, false]);
  }
  await assert.rejects(app.call("gateways.evaluatePoolEntries", { entries: [] }, ui), { code: "FORBIDDEN" });
  await assert.rejects(app.call("gateway.updateLeasePolicy", { updates: [] }, ui), { code: "FORBIDDEN" });
});

test("enabled hard thresholds switch a hot member only where the group can serve and aggregate recovery", async t => {
  let bRemaining: [number, number] = [70, 75];
  const hits: string[] = [];
  const upstream = await http(t, (req, res) => {
    const route = req.url!.split("/")[1];
    hits.push(route);
    windows(res, route === "a" ? [3, 4] : bRemaining, route === "a" ? [600, 3000] : [100, 1200]);
    json(res, { route });
  });
  const app = await startGate(t);
  for (const id of ["a", "b"]) await app.save(id, provider(upstream + "/" + id));
  await app.save("pool", group(["a", "b"]));
  const member = await app.issue("pool", { lockedModelId: "fixture", sessionAffinityKey: "member", thresholdPolicy: enforced });
  const human = await app.issue("pool", {
    lockedModelId: "fixture", sessionAffinityKey: "human", thresholdPolicy: { ...enforced, mode: "advisory" },
  });
  assert.equal((await hit(member.endpoint)).route, "a");
  const active = await app.evaluate("pool", { sessionAffinityKey: "member", policy: enforced });
  assert.deepEqual([active.activeRoute?.providerId, active.band, active.available, active.hasAlternativeInGroup],
    ["a", "below-hard", true, true]);
  assert.equal((await hit(member.endpoint)).route, "b");
  assert.equal((await app.evaluate("pool", { sessionAffinityKey: "member", policy: enforced })).activeRoute?.providerId, "b");
  assert.equal((await hit(human.endpoint)).route, "a");
  assert.equal((await hit(human.endpoint)).route, "a");
  bRemaining = [3, 3];
  await hit((await app.issue("b")).endpoint);
  const rejected = await infer(member.endpoint);
  assert.equal(rejected.status, 503);
  assert.deepEqual((await rejected.json() as { error: unknown }).error, {
    code: "GATEWAY_GROUP_NO_READY_ROUTE", message: "当前模型没有超过额度保留线的可用供应商路线。", reason: "all_below_hard",
  });
  assert.deepEqual(hits, ["a", "b", "a", "a", "b"]);
  const [a, b, pooled] = await Promise.all([
    app.evaluate("a", { policy: enforced }), app.evaluate("b", { policy: enforced }),
    app.evaluate("pool", { sessionAffinityKey: "member", policy: enforced }),
  ]);
  const lastReset = (entry: GatewayPoolEntryEvaluation) =>
    entry.activeRoute?.snapshot.windows?.map(window => window.resetsAt!).sort().at(-1);
  assert.equal(a.unblockAt, lastReset(a));
  assert.equal(b.unblockAt, lastReset(b));
  assert.ok(a.unblockAt && b.unblockAt && a.unblockAt > b.unblockAt);
  assert.deepEqual([pooled.available, pooled.band, pooled.unblockAt, pooled.unavailableReason], [false, "below-hard", b.unblockAt, "all_below_hard"]);
  assert.equal((await app.evaluate("pool", { policy: enforced }, Date.parse(b.unblockAt) + 1)).available, true);
  assert.equal((await app.evaluate("pool", { policy: enforced })).available, false);
  await assert.rejects(app.update([
    { leaseId: member.leaseId, thresholdPolicy: 0 }, { leaseId: human.leaseId, thresholdPolicy: { hard: 5 } },
  ]), { code: "INVALID_ARGUMENT" });
  assert.equal((await infer(member.endpoint)).status, 503);
  assert.deepEqual(await app.update([
    { leaseId: member.leaseId, thresholdPolicy: { enabled: false, mode: "enforced" } }, { leaseId: "unknown-lease" },
  ]), { updated: [member.leaseId], ignored: ["unknown-lease"] });
  assert.equal((await hit(member.endpoint)).route, "b");
});

test("soft-only policy favors above-soft on cold allocation and keeps a hot route above zero", async t => {
  let aRemaining: [number, number] = [50, 60];
  const upstream = await http(t, (req, res) => {
    const route = req.url!.split("/")[1];
    windows(res, route === "a" ? aRemaining : [70, 75], [600, 1200]);
    json(res, { route });
  });
  const app = await startGate(t);
  for (const id of ["a", "b"]) await app.save(id, provider(upstream + "/" + id));
  await app.save("pool", group(["a", "b"]));
  const policy = { mode: "enforced", soft: 20, hard: 0 };
  const { endpoint } = await app.issue("pool", { sessionAffinityKey: "hot", thresholdPolicy: policy });
  assert.equal((await hit(endpoint)).route, "a");
  aRemaining = [3, 3];
  await hit((await app.issue("a")).endpoint);
  assert.equal((await hit(endpoint)).route, "a");
  const cold = await app.issue("pool", { sessionAffinityKey: "cold", thresholdPolicy: policy });
  assert.equal((await hit(cold.endpoint)).route, "b");
});

test("only enforced hard thresholds interrupt a Responses chain and closing the policy resumes it", async t => {
  const hits: string[] = [];
  const protocol = "openai-responses";
  const upstream = await http(t, (req, res) => {
    const route = req.url!.split("/")[1];
    hits.push(route);
    windows(res, route === "a" ? [3, 4] : [70, 60], [600, 1200]);
    json(res, { route, id: `resp-${route}-${hits.length}` });
  });
  const app = await startGate(t);
  for (const id of ["a", "b"]) await app.save(id, provider(upstream + "/" + id, { protocol }));
  await app.save("pool", group(["a", "b"], { protocol }));
  const member = await app.issue("pool", { lockedModelId: "fixture", protocol, sessionAffinityKey: "chain", thresholdPolicy: enforced });
  const first = await hit(member.endpoint, { input: "first" });
  const body = { input: "continue", previous_response_id: first.id };
  await expectError(await infer(member.endpoint, body), 409, "GATEWAY_HARD_THRESHOLD_REQUIRES_FULL_CONTEXT");
  assert.deepEqual(hits, ["a"]);
  await app.update([{ leaseId: member.leaseId, thresholdPolicy: { ...enforced, mode: "advisory" } }]);
  const advisory = await hit(member.endpoint, body);
  assert.equal(advisory.route, "a");
  await app.update([{ leaseId: member.leaseId, thresholdPolicy: { enabled: false, mode: "enforced" } }]);
  const resumed = await hit(member.endpoint, { input: "again", previous_response_id: advisory.id });
  assert.equal(resumed.route, "a");
  await app.restart();
  const restarted = await app.issue("pool", { protocol, sessionAffinityKey: "chain" });
  assert.equal((await hit(restarted.endpoint, { input: "restart", previous_response_id: resumed.id })).route, "a");
  assert.deepEqual(hits, ["a", "a", "a", "a"]);
});

test("cancelled and revoked waiters spend no upstream turn or round-robin seat", { timeout: 8_000 }, async t => {
  let arrived!: () => void, release!: () => void;
  const seen = new Promise<void>(resolve => { arrived = resolve; });
  const response = new Promise<void>(resolve => { release = resolve; });
  const hits: string[] = [];
  const upstream = await http(t, async (req, res) => {
    const route = req.url!.split("/")[1];
    hits.push(route);
    if (hits.length === 1) {
      arrived();
      await response;
    }
    json(res, { route });
  });
  const app = await startGate(t);
  for (const id of ["a", "b"]) await app.save(id, provider(upstream + "/" + id));
  await app.save("pool", group(["a", "b"], { strategy: "round-robin" }));
  const owner = await app.issue("pool", { sessionAffinityKey: "shared" });
  const revoked = await app.issue("pool", { sessionAffinityKey: "shared" });
  const first = hit(owner.endpoint);
  const controller = new AbortController();
  try {
    await seen;
    const second = infer(revoked.endpoint);
    const third = assert.rejects(infer(owner.endpoint, {}, {}, controller.signal), { name: "AbortError" });
    for (let i = 0; i < 100 && (await app.call<GatewayRuntimeStatus>("gateway.status")).inFlight < 3; i++) await setImmediate();
    assert.equal((await app.call<GatewayRuntimeStatus>("gateway.status")).inFlight, 3);
    assert.deepEqual(hits, ["a"]);
    await app.call("gateway.revokeEndpoint", { leaseId: revoked.leaseId }, core);
    controller.abort();
    await third;
    release();
    assert.equal((await first).route, "a");
    await expectError(await second, 401, "UNAUTHORIZED");
    assert.deepEqual(hits, ["a"]);
  } finally {
    release();
  }
  const next = await app.issue("pool", { sessionAffinityKey: "other" });
  assert.equal((await hit(next.endpoint)).route, "b");
  assert.equal((await hit(owner.endpoint)).route, "a");
});

test("a failed cold attempt leaves the next round-robin assignment intact", async t => {
  let reject = true;
  const hits: string[] = [];
  const upstream = await http(t, (req, res) => {
    const route = req.url!.split("/")[1];
    hits.push(route);
    if (reject) json(res, { error: { message: "bad request" } }, 400);
    else json(res, { route });
  });
  const app = await startGate(t);
  for (const id of ["a", "b"]) await app.save(id, provider(upstream + "/" + id));
  await app.save("pool", group(["a", "b"], { strategy: "round-robin" }));
  assert.equal((await infer((await app.issue("pool", { sessionAffinityKey: "broken" })).endpoint)).status, 400);
  reject = false;
  assert.equal((await hit((await app.issue("pool", { sessionAffinityKey: "new" })).endpoint)).route, "a");
  assert.deepEqual(hits, ["a", "a"]);
});

test("Gemini compatibility and aggregated Gemini models use five-minute affinity on the chat ingress", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const hits: Array<[string, string, unknown]> = [];
  const aggregatorModel = "google/gemini-2.5-flash";
  const upstream = await http(t, async (req, res) => {
    const route = String(req.headers["x-fixture-route"]);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    hits.push([route, req.url!, JSON.parse(Buffer.concat(chunks).toString()).model]);
    json(res, { route });
  });
  routeFixtureHttps(t, upstream);
  const app = await startGate(t);
  await app.save("a", provider("https://generativelanguage.googleapis.com/v1beta/openai", {
    adapter: "google-gemini", authMode: "api-key", headers: { "x-fixture-route": "a" }, defaultModel: "gemini-2.5-flash",
    models: [{ id: aggregatorModel, requestModel: "gemini-2.5-flash" }],
  }), { apiKey });
  await app.save("b", provider("https://aggregator.example/v1", {
    adapter: "generic-openai", headers: { "x-fixture-route": "b" }, defaultModel: aggregatorModel,
  }));
  await app.save("pool", group(["a", "b"], { strategy: "round-robin", defaultModel: aggregatorModel }));
  const { endpoint } = await app.issue("pool", { protocol: "openai-chat", lockedModelId: aggregatorModel, sessionAffinityKey: "gemini" });
  assert.equal((await hit(endpoint)).route, "a");
  assert.equal((await hit(endpoint)).route, "a");
  now += 300_001;
  assert.equal((await hit(endpoint)).route, "b");
  now += 300_001;
  assert.equal((await hit(endpoint)).route, "a");
  assert.deepEqual(hits, [
    ["a", "/v1beta/openai/chat/completions", "gemini-2.5-flash"], ["a", "/v1beta/openai/chat/completions", "gemini-2.5-flash"],
    ["b", "/v1/chat/completions", aggregatorModel], ["a", "/v1beta/openai/chat/completions", "gemini-2.5-flash"],
  ]);
  assert.deepEqual(GATEWAY_PROTOCOL_ORDER, ["openai-chat", "openai-responses", "anthropic-messages"]);
  const native = await fetch(endpoint.baseUrl!.replace(/\/v1$/, "") + "/v1beta/models/gemini-2.5-flash:generateContent", {
    method: "POST", headers: { authorization: "Bearer " + endpoint.apiKey }, body: "{}",
  });
  await expectError(native, 404, "NOT_FOUND");
});

test("Anthropic explicit session identifiers outrank the lease anchor and honor the one-hour cache marker", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const protocol = "anthropic-messages";
  const upstream = await http(t, (req, res) => json(res, { route: req.url?.split("/")[1] }));
  const app = await startGate(t);
  for (const id of ["a", "b"]) await app.save(id, provider(upstream + "/" + id, { protocol }));
  await app.save("pool", group(["a", "b"], { protocol, strategy: "round-robin" }));
  const { endpoint } = await app.issue("pool", { protocol, lockedModelId: "fixture", sessionAffinityKey: "anchor" });
  const body = { system: [{ type: "text", text: "hi", cache_control: { type: "ephemeral", ttl: "1h" } }] };
  assert.equal((await hit(endpoint, { ...body, metadata: { user_id: "user_x_account__session_first" } })).route, "a");
  assert.equal((await hit(endpoint, body, { "x-claude-code-session-id": "second" })).route, "b");
  now += 310_000;
  assert.equal((await hit(endpoint, { ...body, metadata: { user_id: '{"session_id":"second"}' } })).route, "b");
  assert.equal((await hit(endpoint, { ...body, prompt_cache_key: "first" }, { "x-opencode-session": "second", "x-hikoo-session": "first" })).route, "b");
  const entry = await app.evaluate("pool", { sessionAffinityKey: "anchor" });
  assert.equal(entry.activeRoute?.providerId, "b");
  now += 3_600_001;
  assert.equal((await hit(endpoint, { ...body, prompt_cache_key: "second" })).route, "a");
});

test("an exported key fingerprints the system and first user turn while the conversation grows", async t => {
  const upstream = await http(t, (req, res) => json(res, { route: req.url?.split("/")[1] }));
  const app = await startGate(t);
  for (const id of ["a", "b"]) await app.save(id, provider(upstream + "/" + id));
  await app.save("pool", group(["a", "b"], { strategy: "round-robin" }));
  const { keyId } = await app.call<{ keyId: string }>("gateways.exportKeys.create", { groupId: "pool" }, ui);
  const { apiKey: key } = await app.call<{ apiKey: string }>("gateways.exportKeys.reveal", { groupId: "pool", keyId }, ui);
  const { actualPort } = await app.call<GatewayRuntimeStatus>("gateway.status");
  const exported: HarnessModelEndpoint = {
    providerId: PLUGIN_ID, baseUrl: `http://127.0.0.1:${actualPort}/v1`, apiKey: key, protocol: "openai-chat",
  };
  const system = { role: "system", content: "private-system-fixture" };
  const user = { role: "user", content: "private-first-turn" };
  assert.equal((await hit(exported, { messages: [system, user] })).route, "a");
  assert.equal((await hit(exported, { messages: [system, user, { role: "assistant", content: "reply" }, { role: "user", content: "next" }] })).route, "a");
  assert.equal((await hit(exported, { messages: [system, { ...user, content: "other-first-turn" }] })).route, "b");
  const { keyId: secondKeyId } = await app.call<{ keyId: string }>("gateways.exportKeys.create", { groupId: "pool" }, ui);
  const { apiKey: secondKey } = await app.call<{ apiKey: string }>("gateways.exportKeys.reveal", { groupId: "pool", keyId: secondKeyId }, ui);
  assert.equal((await hit({ ...exported, apiKey: secondKey }, { messages: [system, { ...user, content: "other-first-turn" }] })).route, "a");
  const persisted = await readFile(join(app.home, "session-affinity.json"), "utf8");
  for (const hidden of [system.content, user.content, key, secondKey]) assert.equal(persisted.includes(hidden), false);
});

test("evaluation distinguishes paid credits, unknown and unmetered quota and leaves hard exhaustion undated", async t => {
  const reset = new Date(Date.now() + 120_000).toISOString();
  const upstream = await http(t, (req, res) => {
    if (req.url?.startsWith("/spent/")) json(res, { error: { message: "Account quota exhausted" } }, 402);
    else json(res, { route: req.url?.split("/")[1] });
  });
  const app = await startGate(t, {
    id: "fixture-credit", capabilities: { queryQuota: true },
    methods: {
      "providerAdapter.planQuotaQuery": () => ({ url: upstream + "/paid/usage", method: "GET" }),
      "providerAdapter.parseQuota": () => ({
        state: "exhausted", remaining: 10, unit: "credits", paidCreditsAvailable: true,
        windows: [{ key: "5h", unit: "percent", usedPercent: 100, windowMinutes: 300, resetsAt: reset }],
      }),
    },
  });
  await app.save("paid", provider(upstream + "/paid", { adapter: "fixture-credit" }));
  await app.save("api", provider(upstream + "/api", { adapter: "generic-openai", authMode: "api-key" }), { apiKey });
  await app.save("spent", provider(upstream + "/spent"));
  assert.equal((await app.evaluate("paid")).quotaClass, "unknown-observation");
  const unmetered = await app.evaluate("api", { policy: enforced });
  assert.deepEqual([unmetered.quotaClass, unmetered.band, unmetered.available], ["unmetered-api-key", "above-soft", true]);
  await app.call("gateways.quota.get", { ids: ["paid"], refresh: true });
  for (const [policy, band] of [
    [undefined, "above-soft"],
    [{ ...enforced, mode: "advisory", hardThresholdPercent: 0 }, "below-soft"],
    [{ ...enforced, mode: "advisory" }, "below-hard"],
  ] as const) {
    const evaluation = await app.evaluate("paid", { policy });
    assert.deepEqual([evaluation.quotaClass, evaluation.available, evaluation.band, evaluation.unblockAt],
      ["free-exhausted-paid-credits", true, band, undefined]);
  }
  for (const policy of [enforced, { ...enforced, hardThresholdPercent: 0 }]) {
    const evaluation = await app.evaluate("paid", { policy });
    assert.deepEqual([evaluation.quotaClass, evaluation.available, evaluation.band, evaluation.unblockAt],
      ["free-exhausted-paid-credits", false, "below-hard", reset]);
  }
  const { endpoint } = await app.issue("paid", { lockedModelId: "fixture", thresholdPolicy: enforced });
  assert.equal((await infer(endpoint)).status, 503);
  assert.equal((await hit((await app.issue("paid", { lockedModelId: "fixture" })).endpoint)).route, "paid");
  assert.equal((await infer((await app.issue("spent")).endpoint)).status, 402);
  const spent = await app.evaluate("spent");
  assert.deepEqual([spent.available, spent.band, spent.unblockAt], [false, "unavailable", undefined]);
  await app.restart();
  assert.equal((await app.evaluate("paid")).quotaClass, "free-exhausted-paid-credits");
});

test("the pool RPC separates real cooldown, invalid credentials and missing routes", async t => {
  const upstream = await http(t, (_req, res) => {
    res.setHeader("retry-after", "120");
    json(res, { error: { message: "temporary rate limit" } }, 429);
  });
  const app = await startGate(t);
  await app.save("cooling", provider(upstream));
  const keyProvider = provider(upstream, { authMode: "api-key" });
  await app.save("auth", keyProvider, { apiKey });
  await app.save("auth", keyProvider, { clearApiKey: true, create: false });
  assert.equal((await infer((await app.issue("cooling")).endpoint)).status, 429);
  const [cooling, auth, missing] = await Promise.all([
    app.evaluate("cooling", { policy: enforced }), app.evaluate("auth"), app.evaluate("missing"),
  ]);
  assert.deepEqual([cooling.available, cooling.band, cooling.unavailableReason], [false, "unavailable", "cooldown"]);
  assert.ok(cooling.unblockAt && Date.parse(cooling.unblockAt) > Date.now());
  assert.deepEqual([auth.available, auth.band, auth.unavailableReason, auth.unblockAt], [false, "unavailable", "auth_unavailable", undefined]);
  assert.deepEqual([missing.available, missing.band, missing.unavailableReason, missing.activeRoute], [false, "unavailable", "route_unavailable", undefined]);
});
