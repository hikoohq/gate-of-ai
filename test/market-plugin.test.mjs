import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { json as readJson } from "node:stream/consumers";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { writeResource } from "@hikoo-core/ai-scroll-spec";
import { spawnProcessPlugin } from "@hikoo-core/ai-throne-runtime";
import { apiKey, group, http, json, provider, setup, ui } from "../dist/gateway.test.js";

const baseDir = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(await readFile(join(baseDir, "plugin.json"), "utf8"));
const marketCaller = { callerKind: "plugin", callerId: "hikoo.market", callerPrivileges: ["market"] };
const pathPlugin = { callerKind: "plugin", callerId: "hikoo.path-of-ai", callerPrivileges: ["identity-auth"] };
const otherPlugin = { callerKind: "plugin", callerId: "hikoo.other" };

function openGate(t, extra) {
  return setup(t, undefined, extra, context => spawnProcessPlugin({ manifest, baseDir, context }));
}

test("the packaged gateway admits Market privilege adoption without overwriting gateways", async t => {
  const app = await openGate(t);
  const id = "adopted";
  const input = { id, document: provider("https://example.test/v1", { authMode: "api-key" }), apiKey };
  await assert.rejects(app.call("market.gateways.create", input, otherPlugin), { code: "FORBIDDEN" });
  await assert.rejects(app.call("market.gateways.create", input, pathPlugin), { code: "FORBIDDEN" });
  await assert.rejects(app.call("gateways.save", input, marketCaller), { code: "FORBIDDEN" });
  await app.call("market.gateways.create", input, marketCaller);
  assert.equal((await app.get(id)).configConfirmed, true);
  const secretPath = `plugins/${manifest.id}/${id}`;
  await assert.rejects(app.call("market.gateways.create", input, marketCaller), { code: "ALREADY_EXISTS" });
  assert.equal(app.secrets.get(secretPath), apiKey);
});

test("gateway deletion keeps model group references and cleans receipts only for native requests", async t => {
  const receipts = [];
  const app = await openGate(t, {
    subscriptionAuthorized: () => false,
    handle(capability, method, params) {
      receipts.push({ capability, method, params });
      throw new Error("Market receipt cleanup failed.");
    },
  });
  assert.deepEqual(receipts.splice(0), [{ capability: "hikoo.core", method: "quota.subscription.list", params: { scope: "gateway" } }]);
  const id = "adopted", groupId = "using-adopted";
  const document = provider("https://example.test/v1", { authMode: "none" });
  await app.call("market.gateways.create", { id, document }, marketCaller);
  await app.save(groupId, group([id]));
  await assert.rejects(app.call("market.gateways.delete", { id }, otherPlugin), { code: "FORBIDDEN" });
  await assert.rejects(app.call("market.gateways.delete", { id }, ui), { code: "FORBIDDEN" });
  for (const [method, caller] of [["market.gateways.delete", marketCaller], ["gateways.delete", ui]]) {
    await assert.rejects(app.call(method, { id }, caller), {
      code: "FAILED_PRECONDITION", details: { code: "GATEWAY_IN_USE", referencedBy: [groupId] },
    });
  }
  assert.equal((await app.get(id)).id, id);
  await app.call("market.gateways.delete", { id: groupId }, marketCaller);
  assert.deepEqual(await app.call("market.gateways.delete", { id }, marketCaller), { removed: true });
  await assert.rejects(app.get(id), { code: "NOT_FOUND" });
  assert.deepEqual(receipts, []);

  await app.save(id, document);
  assert.deepEqual(await app.call("gateways.delete", { id }, ui), { removed: true });
  assert.deepEqual(receipts, [{ capability: "market", method: "market.adopted.forget", params: { type: "provider_preset", localId: id } }]);
  await assert.rejects(app.get(id), { code: "NOT_FOUND" });
});

test("Market resolves model compatibility locally and validates secondary protocols", async t => {
  const app = await openGate(t), url = "https://example.invalid", secondary = "openai-responses";
  const pinned = { gatewayId: "declared", model: "fixed" };
  const fixtures = {
    declared: provider(url, { models: [{ id: "chat" }], endpoints: { [secondary]: { upstreamUrl: url, models: [{ id: "responses" }] } } }),
    passthrough: provider(url), subscription: provider(url, { protocol: secondary, authMode: "subscription", subscriptionTarget: "fixture" }),
    virtual: group([], { virtualModels: [{ id: "visible", routes: [pinned] }, { id: "hidden", exposed: false, routes: [pinned] }] }),
    mixed: group(["declared", "passthrough"]), "sub-group": group(["declared", "subscription"], { protocol: secondary }),
    fixed: group([], { routes: [pinned] }), disabled: group([], { routes: [{ ...pinned, enabled: false }] }),
  };
  for (const [id, document] of Object.entries(fixtures)) await writeResource(app.home, "gateway", id, document);
  const cases = {
    supported: [["declared", "chat"], ["declared", "fixture"], ["declared", "responses", secondary], ["declared", "responses", "openai-chat"], ["virtual", "visible"], ["mixed", "chat"], ["fixed", "fixed"]],
    unknown: [["passthrough", "fixture"], ["subscription", "fixture"], ["mixed", "new"], ["sub-group", "new"]],
    unsupported: [["declared", "other"], ["absent", "chat"], ["virtual", "hidden"],
      ["virtual", "other"], ["fixed", "chat"], ["disabled", "fixed"]],
  };
  for (const [status, inputs] of Object.entries(cases))
    for (const [gatewayId, modelId, protocol] of inputs)
      assert.equal((await app.call("gateways.canRunModel", { gatewayId, modelId, protocol }, marketCaller)).status, status, `${gatewayId}/${modelId}`);
  const validate = (...ids) => app.call("market.gateways.validateRoutes",
    { protocol: secondary, routes: ids.map((gatewayId, i) => ({ slotKey: String(i), gatewayId })) }, marketCaller);
  assert.deepEqual(await validate("declared"), { ok: true, issues: [] });
  assert.deepEqual((await validate("declared", "declared", "passthrough", "virtual", "absent", "subscription")).issues.map(issue => issue.code),
    ["ROUTE_DUPLICATE_GATEWAY", "ROUTE_NESTED_GROUP", "ROUTE_TARGET_NOT_FOUND", "GATEWAY_AUTH_REQUIRED"]);
});

test("concurrent credential adoption preserves local edits across the plugin process boundary", async t => {
  const app = await openGate(t);
  const id = "adopted";
  const original = await app.save(id, provider("https://example.test/v1", { authMode: "api-key" }));
  const ensure = (expectedDocument, key, caller = ui) =>
    app.call("gateways.ensureApiKey", { id, expectedDocument, apiKey: key }, caller);
  await assert.rejects(ensure(original.document, apiKey, marketCaller), { code: "FORBIDDEN" });
  const edited = await app.save(id, { ...original.document, description: "Local edits", timeoutMs: 23000 });
  const file = join(app.home, "gateways", id + ".json");
  const bytes = await readFile(file);
  await assert.rejects(ensure(original.document, apiKey), { code: "CONFLICT" });
  assert.equal((await app.get(id)).apiKeyConfigured, false);
  const keys = ["fixture-first", "fixture-second"];
  const results = await Promise.allSettled(keys.map(key => ensure(edited.document, key)));
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(results.find(result => result.status === "rejected").reason.code, "CONFLICT");
  const winner = keys[results.findIndex(result => result.status === "fulfilled")];
  assert.equal(app.secrets.get(`plugins/${manifest.id}/${id}`), winner);
  await ensure(edited.document, winner);
  assert.deepEqual(await readFile(file), bytes);
  assert.equal((await app.get(id)).apiKeyConfigured, true);
});

test("Market verifies an actual Chat Completion from each pinned route before adoption", async t => {
  const app = await openGate(t);
  const requests = [];
  let backupReady = false;
  const origin = await http(t, async (req, res) => {
    const { model, stream } = await readJson(req);
    requests.push({ path: req.url, model, stream });
    json(res, req.url.startsWith("/backup/") && !backupReady
      ? { status: "ok" } : { choices: [{ message: { role: "assistant", content: "OK" } }] });
  });
  const routes = [];
  for (const id of ["first", "backup"]) {
    await app.save(id, provider(origin + "/" + id));
    routes.push({ gatewayId: id, model: "requested-" + id });
  }
  const document = group([], { defaultModel: "group-default", routes });
  const input = { id: "adopted-group", document, requireChatCompletion: true };
  assert.equal((await app.call("gateways.test", { document }, ui)).ok, true);
  requests.length = 0;
  await assert.rejects(app.call("market.gateways.verifyRoutes", input, ui), { code: "FORBIDDEN" });
  const failed = await app.call("market.gateways.verifyRoutes", input, marketCaller);
  assert.equal(failed.ok, false);
  assert.equal(failed.errorCode, "GATEWAY_GROUP_PARTIAL_FAILURE");
  assert.deepEqual(failed.groupResults.map(row => [row.gatewayId, row.modelUsed, row.ok, row.httpStatus, row.errorCode]), [
    ["first", "requested-first", true, 200, undefined],
    ["backup", "requested-backup", false, 200, "GATEWAY_INVALID_RESPONSE"],
  ]);
  assert.deepEqual(requests.sort((a, b) => a.model.localeCompare(b.model)), [
    { path: "/backup/chat/completions", model: "requested-backup", stream: false },
    { path: "/first/chat/completions", model: "requested-first", stream: false },
  ]);
  backupReady = true;
  assert.equal((await app.call("market.gateways.verifyRoutes", input, marketCaller)).ok, true);
});

test("strict verification rejects unpinned route models and non-Chat Completions protocols", async t => {
  const app = await openGate(t);
  const routes = [{ gatewayId: "target", model: "requested" }];
  for (const document of [provider("https://example.invalid"), group(["target"])]) {
    await assert.rejects(app.call("gateways.test", { document, requireChatCompletion: true }, ui), {
      code: "INVALID_ARGUMENT",
      message: "Chat Completions verification requires a model group with explicit route models.",
    });
  }
  await app.save("target", provider("https://example.invalid", { protocol: "openai-responses" }));
  for (const document of [
    group([], { routes }),
    group([], { virtualModels: [{ id: "assistant", routes }] }),
  ]) {
    const result = await app.call("gateways.test", { document, requireChatCompletion: true }, ui);
    assert.equal(result.ok, false);
    assert.equal(result.groupResults[0].errorCode, "PROTOCOL_MISMATCH");
  }
  // Bull #13: requireChatCompletion rejects route model living only on non-Chat endpoint without probing it.
  await app.save("multi", provider("https://example.invalid/chat", {
    models: [{ id: "chat-only" }],
    endpoints: { "anthropic-messages": { upstreamUrl: "https://example.invalid/anth", models: [{ id: "anth-only" }] } },
  }));
  const mixed = await app.call("gateways.test", { document: group([], { routes: [{ gatewayId: "multi", model: "anth-only" }] }), requireChatCompletion: true }, ui);
  assert.deepEqual([mixed.ok, mixed.groupResults[0].errorCode], [false, "PROTOCOL_MISMATCH"]);
});
