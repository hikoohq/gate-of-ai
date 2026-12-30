import * as assert from "node:assert/strict";
import { readFile, watch, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { ERROR_REGISTRY, findErrorEntry, nativeHarnessAccountId, registerErrorRefs } from "@hikoo-core/ai-law-contracts";
import { writeResource } from "@hikoo-core/ai-scroll-spec";
import { createThroneLayout } from "@hikoo-core/ai-throne-runtime";
import { PLUGIN_ID } from "../dist/contract.js";
import { CORE_HARD_THRESHOLD_ERROR, PLUGIN_ERROR_REGISTRY } from "../dist/error-registry.js";
import { expectError, group, http, json, post, provider, setup, ui } from "../dist/gateway.test.js";
import { createGateOfAiPlugin } from "../dist/plugin.js";

test("a 429 failover binds immediately, batches renewals and survives a restart in the runtime data directory", { timeout: 8_000 }, async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const upstreamHits = [];
  const upstream = await http(t, (req, res) => {
    const route = req.url.split("/")[1];
    upstreamHits.push(route);
    if (route === "a" && upstreamHits.length === 1) {
      json(res, { error: { message: "temporary rate limit" } }, 429);
    } else {
      json(res, { route });
    }
  });
  const { activate } = createGateOfAiPlugin({ sameRouteRetryDelayMs: 0 });
  let dataDir;
  const app = await setup(t, undefined, undefined, async context => {
    const dirs = await createThroneLayout(join(context.homeDir, "throne")).ensurePluginDirs(PLUGIN_ID);
    dataDir = dirs.dataDir;
    return activate({ ...context, ...dirs });
  });
  for (const id of ["a", "b"]) await app.save(id, provider(upstream + "/" + id));
  await app.save("pool", group(["a", "b"]));
  const issue = async () => (await app.call("gateway.issueEndpoint", {
    gatewayId: "pool", targetId: "fixture", lockedModelId: "fixture", sessionAffinityKey: "durable",
  }, { callerKind: "plugin", callerId: "vortex.core" })).endpoint;
  const assertBoundToB = async endpoint => {
    const result = await post(endpoint);
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { route: "b" });
  };
  const endpoint = await issue();
  const file = join(dataDir, "session-affinity.json");
  const read = async () => JSON.parse(await readFile(file, "utf8"));
  const readBinding = async () => Object.values((await read()).sessions)[0];
  const changes = watch(dataDir, { signal: AbortSignal.timeout(5_000) });
  t.after(async () => { await changes.return?.(); });
  const waitForWrite = async () => {
    for (let event = await changes.next(); !event.done; event = await changes.next()) {
      if (event.value.filename === "session-affinity.json") return;
    }
  };
  const firstWrite = waitForWrite();
  await assertBoundToB(endpoint);
  await firstWrite;
  const initial = await readBinding();
  assert.deepEqual(initial, { gatewayId: "b", lastTurnAtMs: now, cacheTtlMs: 300_000, protocol: "openai-chat" });

  const renewal = waitForWrite();
  now += 100;
  await assertBoundToB(endpoint);
  now += 100;
  await assertBoundToB(endpoint);
  assert.equal((await readBinding()).lastTurnAtMs, initial.lastTurnAtMs);
  await renewal;
  assert.equal((await readBinding()).lastTurnAtMs, now);

  now += 100;
  await assertBoundToB(endpoint);
  await app.restart();
  assert.equal((await readBinding()).lastTurnAtMs, now);
  const restarted = await issue();
  await assertBoundToB(restarted);
  assert.deepEqual(upstreamHits, ["a", "b", "b", "b", "b", "b"]);
  await app.call("gateways.delete", { id: "pool" }, ui);
  const deleted = await read();
  assert.deepEqual(deleted.sessions, {});
  assert.deepEqual(deleted.responses, {});
  await expectError(await post(restarted), 401, "UNAUTHORIZED");
});

test("B03 confirmed round robin survives restart and legacy affinity files start at zero", async t => {
  const upstream = await http(t, (req, res) => json(res, { route: req.url.split("/")[1] }));
  const { activate } = createGateOfAiPlugin({ sameRouteRetryDelayMs: 0 });
  let file, loadLegacy = false;
  const app = await setup(t, undefined, undefined, async context => {
    const dirs = await createThroneLayout(join(context.homeDir, "throne")).ensurePluginDirs(PLUGIN_ID);
    file = join(dirs.dataDir, "session-affinity.json");
    if (loadLegacy) {
      const state = JSON.parse(await readFile(file, "utf8"));
      delete state.rrCursors;
      await writeFile(file, JSON.stringify(state));
    }
    return activate({ ...context, ...dirs });
  });
  for (const id of ["a", "b"]) await app.save(id, provider(upstream + "/" + id));
  await app.save("pool", group(["a", "b"], { strategy: "round-robin" }));
  const core = { callerKind: "plugin", callerId: "vortex.core" };
  const infer = async sessionAffinityKey => {
    const { endpoint } = await app.call("gateway.issueEndpoint", {
      gatewayId: "pool", targetId: "fixture", lockedModelId: "fixture", sessionAffinityKey,
    }, core);
    const reply = await post(endpoint);
    assert.equal(reply.status, 200);
    return (await reply.json()).route;
  };
  const preview = async () => {
    const { entries } = await app.call("gateways.evaluatePoolEntries", {
      entries: [{ entryId: "pool", gatewayId: "pool", lockedModelId: "fixture" }],
    }, core);
    return entries[0].activeRoute.providerId;
  };
  assert.equal(await infer("hot"), "a");
  await app.restart();
  assert.equal(await infer("hot"), "a");
  assert.equal(await preview(), "b");
  assert.equal(await infer("cold"), "b");
  assert.equal(await infer("third"), "a");
  loadLegacy = true;
  await app.restart();
  assert.equal(await preview(), "a");
  assert.equal(await infer("from-legacy"), "a");
  await app.call("gateways.delete", { id: "pool" }, ui);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")).rrCursors, {});
});

const hardThresholdCode = "GATEWAY_HARD_THRESHOLD_REQUIRES_FULL_CONTEXT";
const modelLockedCode = "GATEWAY_LEASE_MODEL_LOCKED";
const coreCaller = { callerKind: "plugin", callerId: "vortex.core" };

test("linked Core and Gate register the same hard-threshold error", () => {
  const registered = ERROR_REGISTRY.find(entry => entry.code === hardThresholdCode);
  assert.deepEqual(registered, { code: hardThresholdCode, ref: "GW-1212", categories: ["FAILED_PRECONDITION"], retryable: true });
  assert.deepEqual(CORE_HARD_THRESHOLD_ERROR, registered);
  assert.equal(ERROR_REGISTRY.some(entry => entry.code === modelLockedCode), false);
  assert.doesNotThrow(() => registerErrorRefs([...PLUGIN_ERROR_REGISTRY, CORE_HARD_THRESHOLD_ERROR]));
  assert.deepEqual(findErrorEntry(hardThresholdCode), registered);
  assert.deepEqual(findErrorEntry(modelLockedCode), {
    code: modelLockedCode, ref: "GT-1290", categories: ["INVALID_ARGUMENT"], retryable: false,
  });
});

test("Core consumes Gate pool decisions and the locked Responses lease follows policy changes", async t => {
  const runtime = import.meta.resolve("@hikoo-core/ai-throne-runtime");
  const [{ CatalogCache }, { SupplyPools }] = await Promise.all([
    import(new URL("./catalog-cache.js", runtime)),
    import(new URL("./supply-pools.js", runtime)),
  ]);

  const protocol = "openai-responses", targetId = "fixture", lockedModelId = "model-a", gatewayId = "pool";
  const now = Math.floor(Date.now() / 1_000) * 1_000;
  const retryAfter = 600, resetsAt = new Date(now + retryAfter * 1_000).toISOString();
  t.mock.method(Date, "now", () => now);
  let remaining = 3;
  const upstreamBodies = [];
  const upstream = await http(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    upstreamBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    res.setHeader("x-codex-primary-used-percent", 100 - remaining);
    res.setHeader("x-codex-primary-window-minutes", 300);
    res.setHeader("x-codex-primary-reset-at", now / 1_000 + retryAfter);
    json(res, { object: "response", id: "response-" + upstreamBodies.length });
  });
  const app = await setup(t);
  const models = [lockedModelId, "model-b"];
  await app.save("provider", provider(upstream, { protocol, defaultModel: lockedModelId, models: models.map(id => ({ id })) }));
  await app.save(gatewayId, group([], { protocol, virtualModels: models.map(id =>
    ({ id, routes: [{ gatewayId: "provider", model: id }] })) }));
  await writeResource(app.home, "harness", targetId, { specVersion: "1", id: targetId, targetId, entryPath: join(app.home, "fixture") });

  const cache = new CatalogCache(app.home);
  const { resources } = await cache.read(["harness", "gateway"]);
  const harness = resources.find(row => row.kind === "harness" && row.id === targetId);
  assert.ok(harness);
  const gateLease = { call: app.call, release() {} };
  const pools = new SupplyPools({
    home: app.home, privateRoot: app.home, cache, accounts: async () => [],
    capabilities: () => ({ modelOverride: true, supportedModelProtocols: [protocol] }),
    quota: () => assert.fail("The gateway entry should be evaluated through the Gate RPC."),
    gatewayProvider: () => PLUGIN_ID,
    leasePlugin: async id => { assert.equal(id, PLUGIN_ID); return gateLease; },
    changed() {},
  });
  const entry = { kind: "gateway", id: "gw:pool:model-a", gatewayId, lockedModelId, enabled: true };
  const native = nativeHarnessAccountId(targetId);
  const save = thresholds => pools.save(targetId, [entry, { kind: "account", id: "acct:" + native, accountId: native, enabled: false }],
    thresholds && { strategy: "priority", ...thresholds });
  const decide = mode => pools.resolve(harness, undefined, resources, { mode });

  await save();
  const thresholdPolicy = await pools.policyFor(targetId, undefined, entry, "enforced");
  assert.deepEqual(thresholdPolicy, { enabled: false, mode: "enforced", softThresholdPercent: 0, hardThresholdPercent: 0 });
  const { endpoint, leaseId, executionContext } = await gateLease.call("gateway.issueEndpoint", {
    gatewayId, targetId, lockedModelId, protocol, sessionAffinityKey: "core-gate", thresholdPolicy,
  }, coreCaller);
  const tracking = pools.trackLease(targetId, undefined, entry, thresholdPolicy, gateLease, leaseId);
  t.after(() => tracking.release());
  assert.equal(executionContext, "enforced");
  const listed = await fetch(endpoint.baseUrl + "/models", { headers: { authorization: "Bearer " + endpoint.apiKey } });
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json()).data.map(model => model.id), [lockedModelId]);
  await expectError(await post(endpoint, { model: "model-b" }), 400, modelLockedCode);
  await expectError(await post(endpoint, { previous_response_id: "unknown" }), 400, "GATEWAY_RESPONSE_CONTEXT_UNAVAILABLE");
  assert.deepEqual(upstreamBodies, []);

  const first = await post(endpoint, { input: "begin" });
  assert.equal(first.status, 200);
  const firstId = (await first.json()).id;
  for (const mode of ["enforced", "advisory"]) {
    const closed = await decide(mode);
    assert.equal(closed.selectedEntry?.id, entry.id);
    assert.equal(closed.poolBlocked, undefined);
    assert.equal(closed.advisory, undefined);
    const [{ available, band, unavailableReason, unblockAt }] = closed.candidates;
    assert.deepEqual([available, band, unavailableReason, unblockAt], [true, "above-soft", undefined, undefined]);
  }

  await save({ softThresholdPercent: 20, hardThresholdPercent: 0 });
  const soft = await decide("enforced");
  assert.equal(soft.candidates[0].band, "below-soft");
  assert.equal(soft.selectedEntry?.id, entry.id);
  const continued = await post(endpoint, { previous_response_id: firstId });
  assert.equal(continued.status, 200);
  const previousResponseId = (await continued.json()).id;

  const enabled = { softThresholdPercent: 20, hardThresholdPercent: 5 };
  await save(enabled);
  const hard = await decide("enforced");
  assert.deepEqual(hard.poolBlocked, { reason: "all_below_hard", unblockAt: resetsAt });
  assert.deepEqual(hard.candidates.map(({ available, band, unavailableReason, unblockAt }) =>
    [available, band, unavailableReason, unblockAt]), [[false, "below-hard", "all_below_hard", resetsAt]]);
  const refused = await post(endpoint, { previous_response_id: previousResponseId });
  assert.equal(refused.headers.get("retry-after"), String(retryAfter));
  await expectError(refused, 409, hardThresholdCode);
  assert.equal(upstreamBodies.length, 2);

  await save();
  remaining = 0;
  const resumed = await post(endpoint, { previous_response_id: previousResponseId });
  assert.equal(resumed.status, 200);
  await resumed.json();
  assert.deepEqual(upstreamBodies.map(({ model, previous_response_id }) => [model, previous_response_id]),
    [[lockedModelId, undefined], [lockedModelId, firstId], [lockedModelId, previousResponseId]]);
  assert.deepEqual((await decide("enforced")).poolBlocked, { reason: "no_available_supply", unblockAt: resetsAt });

  await save(enabled);
  const exhausted = await decide("enforced");
  assert.deepEqual(exhausted.poolBlocked, { reason: "no_available_supply", unblockAt: resetsAt });
  assert.deepEqual(exhausted.candidates.map(({ available, band, unavailableReason }) =>
    [available, band, unavailableReason]), [[false, "unavailable", "exhausted"]]);
});
