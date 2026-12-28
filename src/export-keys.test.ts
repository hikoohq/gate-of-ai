import { strict as assert } from "node:assert";
import { once } from "node:events";
import { mkdir, readFile, rename, rmdir, writeFile } from "node:fs/promises";
import { createServer, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { PLUGIN_ID, type GatewayExportKey, type GatewayRuntimeStatus, type GatewayUsageLedgerResult } from "./contract.js";
import { group, http, json, loopback, post, provider, setup, ui } from "./gateway.test.js";
import { ExportKeys, type ExportKeyProbeResult } from "./export-keys.js";
import type { PluginHostBridge } from "@hikoo-core/ai-law-contracts";

type App = Awaited<ReturnType<typeof setup>>;
const status = (app: App) => app.call<GatewayRuntimeStatus>("gateway.status");
const keys = (app: App) => ({
  create: (groupId = "team", name?: string) => app.call<GatewayExportKey>("gateways.exportKeys.create", { groupId, name }, ui),
  list: async (groupId = "team") => (await app.call<{ keys: GatewayExportKey[] }>("gateways.exportKeys.list", { groupId }, ui)).keys,
  reveal: async (ref: { groupId: string; keyId: string }) =>
    (await app.call<{ apiKey: string }>("gateways.exportKeys.reveal", { groupId: ref.groupId, keyId: ref.keyId }, ui)).apiKey,
});
const auth = (apiKey: string) => ({ authorization: "Bearer " + apiKey });
const address = (port?: number) => `http://${loopback}:${port}`;
const models = (base: string, apiKey: string, path = "/v1/models") => fetch(base + path, { headers: auth(apiKey) });
function gate() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

async function team(t: TestContext, upstream?: string) {
  upstream ??= await http(t, (_, res) => json(res, {}));
  const app = await setup(t);
  await app.save("engine", provider(upstream));
  const saved = await app.save("team", group(["engine"]));
  return { app, saved, ...keys(app), base: async () => address((await status(app)).actualPort) };
}

test("export probe requires a fresh matching model request and observes the actual status", async t => {
  let upstreamStatus = 200, hits = 0;
  const upstream = await http(t, (_req, res) => { hits++; json(res, {}, upstreamStatus); });
  const { app, base, create, reveal } = await team(t, upstream);
  await app.save("engine", provider(upstream, { models: [{ id: "fixture" }, { id: "other" }] }));
  const { groupId, keyId } = await create(), ref = { groupId, keyId };
  const other = await create(), token = await reveal(ref), otherToken = await reveal(other);
  const url = await base();
  const send = (credential: string, model = "fixture") => fetch(url + "/v1/chat/completions", {
    method: "POST", headers: auth(credential), body: JSON.stringify({ model }),
  });
  await (await send(token)).json();
  let armed = gate();
  const probe = ExportKeys.prototype.probe;
  t.mock.method(ExportKeys.prototype, "probe", function (this: ExportKeys, ...args: Parameters<typeof probe>) {
    const result = probe.apply(this, args);
    armed.release();
    return result;
  });
  const watch = (timeoutMs: number, protocol = "openai-chat") => app.call<ExportKeyProbeResult>("gateways.exportKeys.probe",
    { ...ref, modelId: "fixture", protocol, timeoutMs }, ui);
  const idle = watch(100);
  await armed.ready;
  await (await send(otherToken)).json();
  assert.equal((await send(token, "other")).status, 200);
  await (await models(url, token)).json();
  assert.deepEqual(await idle, { connected: false, timedOut: true, keyId });
  assert.equal(hits, 3);
  armed = gate();
  const wrongProtocol = watch(100, "openai-responses");
  await armed.ready;
  await (await send(token)).json();
  assert.equal((await wrongProtocol).timedOut, true);

  for (const status of [200, 429]) {
    upstreamStatus = status;
    armed = gate();
    const watching = watch(1000);
    await armed.ready;
    await (await send(token)).json();
    const observation = await watching;
    assert.deepEqual([observation.connected, observation.keyId, observation.path, observation.protocol, observation.model,
      observation.status, observation.errorKind],
    [status === 200, keyId, "/v1/chat/completions", "openai-chat", "fixture", status, status === 200 ? "none" : "rate_limited"]);
    assert.ok(!JSON.stringify(observation).includes(token));
  }
  await assert.rejects(app.call("gateways.exportKeys.probe", { ...ref }, { callerKind: "ui", callerId: "example.other" }), { code: "FORBIDDEN" });
});

test("sensitive copy writes through the injected pasteboard and returns only acknowledgement", async t => {
  const { app, create, reveal } = await team(t);
  const { groupId, keyId } = await create();
  const credential = await reveal({ groupId, keyId });
  const host = { callCapability: async () => credential } as unknown as PluginHostBridge;
  const pasteboard = t.mock.fn(async (_value: string) => true);
  const keys = new ExportKeys(join(app.home, "export-keys.json"), host, pasteboard);
  await keys.load();
  assert.deepEqual(await keys.copySensitive(groupId, keyId), { ok: true, concealed: true, clearAfterMs: 45_000 });
  assert.equal(pasteboard.mock.calls[0].arguments[0], credential);
  await assert.rejects(keys.copySensitive("other", keyId), { code: "NOT_FOUND" });
  await assert.rejects(app.call("gateways.exportKeys.copySensitive", { groupId, keyId },
    { callerKind: "ui", callerId: "example.other" }), { code: "FORBIDDEN" });
});

test("gateway wizard reads Vault only after a matching real loopback probe", async t => {
  const calls: Record<string, unknown>[] = [];
  let traffic = 0;
  let scenario = "refused";
  const app = await setup(t, undefined, {
    subscriptionAuthorized: () => false,
    async handle(capability, method, input) {
      assert.deepEqual([capability, method], ["hikoo.core", "harnesses.configureGateway"]);
      calls.push(input);
      assert.match(String(input.probeToken), /^hikoo-loopback-probe-[a-f0-9]{24}$/);
      if (input.phase === "probe") {
        assert.ok(!Object.hasOwn(input, "apiKey"));
        if (scenario === "refused") return { ok: false, saved: false, stage: "destination", stages: [], errorCode: "LOOPBACK_ABORT" };
        if (scenario !== "silent") {
          const path = scenario === "wrong-protocol" ? "/responses" : "/chat/completions";
          const response = await fetch(String(input.baseUrl) + path, {
            method: "POST", headers: { "x-api-key": String(input.probeToken) },
            body: JSON.stringify({ model: scenario === "wrong-model" ? "other" : input.modelId }),
          });
          assert.equal(response.status, 401);
          await response.json();
        }
        return { ok: true, saved: false, stage: "destination", stages: [], message: input.probeToken };
      }
      assert.equal(input.phase, "commit");
      assert.equal(input.probeToken, calls.at(-2)?.probeToken);
      return { ok: true, saved: true, stage: "saved", stages: [{ stage: "saved", status: "done", detail: input.apiKey }],
        message: input.probeToken, apiKey: input.apiKey };
    },
  });
  const origin = await http(t, (_, res) => { traffic++; json(res, {}); });
  await app.save("engine", provider(origin));
  await app.save("team", group(["engine"]));
  const { groupId, keyId } = await keys(app).create();
  const input = { groupId, keyId, targetId: "qoder-cli", modelId: "fixture", protocol: "openai-chat" };
  const spare = createServer().listen(0, loopback);
  await once(spare, "listening");
  const { port } = spare.address() as AddressInfo;
  await new Promise<void>(resolve => spare.close(() => resolve()));
  await app.call("gateway.port.set", { port }, ui);
  await assert.rejects(app.call("gateways.externalConfig.runWizard", { ...input, modelId: "foreign" }, ui), { code: "INVALID_ARGUMENT" });
  const reveal = t.mock.method(ExportKeys.prototype, "reveal");
  const run = () => app.call<{ saved: boolean; errorCode?: string }>("gateways.externalConfig.runWizard", input, ui);
  for (const attempt of ["refused", "silent", "wrong-model", "wrong-protocol"]) {
    scenario = attempt;
    const result = await run();
    assert.equal(result.errorCode, "LOOPBACK_ABORT");
    assert.equal(result.saved, false);
    assert.equal(reveal.mock.callCount(), 0);
  }
  scenario = "success";
  const result = await run();
  assert.equal(reveal.mock.callCount(), 1);
  assert.equal(traffic, 0);
  const revealed = await reveal.mock.calls[0].result;
  assert.ok(revealed);
  assert.equal(calls[0].baseUrl, `http://127.0.0.1:${(await status(app)).configuredPort}/v1`);
  assert.equal(calls.at(-1)?.apiKey, revealed.apiKey);
  assert.deepEqual(result, { ok: true, saved: true, stage: "saved", stages: [{ stage: "saved", status: "done", detail: "[REDACTED]" }],
    requiresLogin: undefined, errorCode: undefined, message: "[REDACTED]" });
});

test("disabled export Key survives restarts, rejects without recording use, and resumes with the same credential", async t => {
  const { app, base, create, reveal, list } = await team(t);
  const { groupId, keyId } = await create(), ref = { groupId, keyId }, apiKey = await reveal(ref);
  await (await models(await base(), apiKey)).json();
  const before = (await list())[0].lastUsedAt;
  assert.ok(before);
  const saved = JSON.parse(await readFile(join(app.home, "export-keys.json"), "utf8")) as GatewayExportKey[];
  assert.equal(saved[0].lastUsedAt, undefined);
  const update = (enabled: boolean) => app.call<GatewayExportKey>("gateways.exportKeys.update", { ...ref, enabled }, ui);
  assert.equal((await update(false)).enabled, false);
  for (const restart of [false, true]) {
    if (restart) await app.restart();
    assert.equal((await models(await base(), apiKey)).status, 401);
    assert.deepEqual((await list()).map(row => [row.keyId, row.enabled, row.lastUsedAt]), [[keyId, false, before]]);
    assert.equal(await reveal(ref), apiKey);
  }
  assert.equal((await update(true)).enabled, true);
  assert.equal((await models(await base(), apiKey)).status, 200);
});

test("R5 W4-23 single-key revocation distinguishes durable revocation from a cleanup failure", async t => {
  const { app, base, create, reveal, list } = await team(t);
  const { groupId, keyId } = await create(), ref = { groupId, keyId }, token = await reveal(ref);
  const revoke = () => app.call("gateways.exportKeys.revoke", ref, ui);
  const fault = "delete:" + `plugins/${PLUGIN_ID}/export-key:${keyId}`;
  app.rejectedSecrets.add(fault);
  assert.deepEqual(await revoke(), { revoked: true, cleanupFailed: true });
  for (const restart of [false, true]) {
    if (restart) await app.restart();
    assert.equal((await models(await base(), token)).status, 401);
    assert.deepEqual(await list(), []);
    await assert.rejects(reveal(ref), { code: "NOT_FOUND" });
    await assert.rejects(app.call("gateways.exportKeys.update", { ...ref, enabled: true }, ui), { code: "NOT_FOUND" });
  }
  app.rejectedSecrets.delete(fault);
  assert.deepEqual(await revoke(), { revoked: true });
  assert.equal(app.secrets.size, 0);
  assert.deepEqual(await revoke(), { revoked: true });
});

test("R5 W4-23 failed first persistence cannot report durable revocation", async t => {
  const { app, create } = await team(t);
  const { groupId, keyId } = await create();
  const file = join(app.home, "export-keys.json");
  await rename(file, file + ".saved");
  await mkdir(file);
  try { await assert.rejects(app.call("gateways.exportKeys.revoke", { groupId, keyId }, ui)); }
  finally {
    await rmdir(file);
    await rename(file + ".saved", file);
  }
});

test("revoked or deleted group keys stay rejected after restart, including partial Vault cleanup", async t => {
  const { app, base, create, reveal, list } = await team(t);
  const { keyId, groupId } = await create(), ref = { keyId, groupId }, old = await reveal(ref);
  const revoke = () => app.call("gateways.exportKeys.revoke", ref, ui);
  assert.deepEqual(await revoke(), { revoked: true });
  await app.restart();
  assert.equal((await models(await base(), old)).status, 401);
  assert.deepEqual(await revoke(), { revoked: true });
  await assert.rejects(reveal(ref), { code: "NOT_FOUND" });

  const first = await create("team", "first"), second = await create("team", "second");
  const tokens = await Promise.all([first, second].map(reveal));
  const fault = "delete:" + `plugins/${PLUGIN_ID}/export-key:${second.keyId}`;
  const remove = () => app.call("gateways.delete", { id: "team" }, ui);
  app.rejectedSecrets.add(fault);
  await assert.rejects(remove(), { code: "FAILED_PRECONDITION" });
  await app.restart();
  for (const token of tokens) assert.equal((await models(await base(), token)).status, 401);
  assert.deepEqual(await list(), []);
  await assert.rejects(app.call("gateways.exportKeys.update", { groupId, keyId: second.keyId, enabled: true }, ui), { code: "NOT_FOUND" });
  app.rejectedSecrets.delete(fault);
  await remove();
  await remove();
  await app.save("team", group(["engine"]));
  for (const token of [old, ...tokens]) assert.equal((await models(await base(), token)).status, 401);
  assert.equal(app.secrets.size, 0);
});

test("export keys use group-only routes, scoped model lists, and attributed usage without exposing credentials", async t => {
  const outbound: Array<string | undefined> = [];
  const upstream = await http(t, (req, res) => {
    outbound.push(req.url, req.headers.authorization, req.headers["x-api-key"] as string | undefined);
    if (req.url === "/secret/chat/completions") {
      res.setHeader("x-echo", "sk-secret-provider-key");
      return json(res, { leaked: "sk-secret-provider-key" }, req.headers["x-fail"] ? 400 : 200);
    }
    json(res, { usage: { prompt_tokens: 2, completion_tokens: 1 } });
  });
  const { app, base, create, reveal, list } = await team(t, upstream);
  await app.save("off", provider(upstream, { defaultModel: "disabled-only" }));
  const configured = group([], { defaultModel: "disabled-only", routes: [{ gatewayId: "engine" }, { gatewayId: "off", enabled: false }] });
  await app.save("team", configured);
  const row = await create("team", "local app"), ref = { groupId: row.groupId, keyId: row.keyId };
  const token = await reveal(ref), url = await base();
  const all = async (path?: string) => (await (await models(url, token, path)).json() as { data: { id: string }[] }).data.map(({ id }) => id);
  assert.deepEqual(await all(), ["fixture"]);
  assert.deepEqual(await all("/g/team/v1/models"), ["fixture"]);
  for (const path of ["/g/other/v1/models", "/g/engine/v1/models"]) assert.equal((await models(url, token, path)).status, 403);
  const fetchWith = (headers: Record<string, string>) => fetch(url + "/v1/models", { headers });
  assert.equal((await fetchWith({ ...auth(token), "x-api-key": token })).status, 200);
  assert.equal((await fetchWith({ ...auth(token), "x-api-key": "invalid" })).status, 401);
  assert.equal((await fetchWith({ ...auth("invalid"), "x-api-key": token })).status, 401);
  assert.equal((await fetchWith({ "x-api-key": token })).status, 200);
  const providerKey = await create("engine", "default group key");
  const providerToken = await reveal({ groupId: "engine", keyId: providerKey.keyId });
  assert.deepEqual(await (await (await models(url, providerToken)).json() as { data: { id: string }[] }).data.map(({ id }) => id), ["fixture"]);
  const probeWatch = app.call<ExportKeyProbeResult>("gateways.exportKeys.probe",
    { groupId: "engine", keyId: providerKey.keyId, modelId: "fixture", protocol: "openai-chat", timeoutMs: 1000 }, ui);
  assert.equal((await fetch(url + "/v1/chat/completions", { method: "POST", headers: auth(providerToken), body: "{\"model\":\"fixture\"}" })).status, 200);
  assert.equal((await probeWatch).connected, true);
  await writeFile(join(app.home, "gateways", "ext.json"), JSON.stringify({
    specVersion: "1", entryKind: "external", protocol: "openai-chat", endpoint: "https://example.invalid/v1",
  }));
  await assert.rejects(create("ext"), { code: "FORBIDDEN" });
  // Bull #03: native API-Key response redacts provider secret for Export Key holders (200 & 400).
  await app.save("secret-p", provider(upstream + "/secret", { authMode: "api-key" }), { apiKey: "sk-secret-provider-key" });
  const secretKey = await create("secret-p", "native-key");
  const secretToken = await reveal({ groupId: "secret-p", keyId: secretKey.keyId });
  for (const extra of [{} as Record<string, string>, { "x-fail": "1" }]) {
    const r = await fetch(url + "/v1/chat/completions", { method: "POST", headers: { ...auth(secretToken), ...extra }, body: "{\"model\":\"fixture\"}" });
    assert.ok(!((await r.text()) + (r.headers.get("x-echo") ?? "")).includes("sk-secret-provider-key"));
  }
  // Bull #04: same-ID type change blocked while active Export Key exists.
  await assert.rejects(app.save("team", provider(upstream)), { details: { code: "GATEWAY_EXPORT_KEYS_IN_USE" } });
  // Bull #14 / D03: flat group declaring only defaultModel exposes it on /v1/models and canRunModel.
  await app.save("pass-p", provider(upstream, { defaultModel: undefined }));
  await app.save("def-only", group(["pass-p"], { defaultModel: "public" }));
  const defKey = await create("def-only", "def-key");
  const defToken = await reveal({ groupId: "def-only", keyId: defKey.keyId });
  assert.deepEqual(((await (await models(url, defToken)).json()) as { data: { id: string }[] }).data.map(({ id }) => id), ["public"]);
  assert.equal((await app.call<{ status: string }>("gateways.canRunModel", { gatewayId: "def-only", modelId: "public" },
    { callerKind: "plugin", callerId: "hikoo.market", callerPrivileges: ["market"] })).status, "supported");
  await assert.rejects(app.call("gateways.externalConfig.preview",
    { client: "workbuddy", groupId: "def-only", keyId: defKey.keyId, modelId: "undeclared", protocol: "openai-chat" }, ui), { code: "INVALID_ARGUMENT" });
  outbound.length = 0;
  await assert.rejects(app.call("gateways.exportKeys.reveal", ref, { callerKind: "ui", callerId: "example.other" }), { code: "FORBIDDEN" });
  const response = await fetch(url + "/v1/chat/completions", { method: "POST", headers: auth(token), body: "{\"model\":\"fixture\"}" });
  assert.equal(response.status, 200);
  await response.json();
  assert.deepEqual(outbound, ["/chat/completions", undefined, undefined]);
  const ledger = await app.call<GatewayUsageLedgerResult>("gateway.usage.ledger", { externalKeyId: row.keyId }, ui);
  assert.deepEqual(ledger.entries.map(entry => [entry.gatewayId, entry.groupId, entry.externalKeyId, entry.externalKeyName]),
    [["engine", "team", row.keyId, "local app"]]);
  const routes = [{ gatewayId: "engine" }], hidden = { id: "hidden", exposed: false, routes };
  await app.save("team", group([], { virtualModels: [{ id: "zeta", routes }, hidden, { id: "alpha", routes }] }));
  assert.deepEqual(await all(), ["alpha", "zeta"]);
  await app.save("team", group([], { virtualModels: [hidden] }));
  assert.deepEqual(await all(), []);

  const keyPath = `plugins/${PLUGIN_ID}/export-key:${row.keyId}`;
  const file = join(app.home, "export-keys.json");
  app.rejectedSecrets.add("set:" + keyPath);
  const rotate = () => app.call("gateways.exportKeys.rotate", ref, ui);
  await assert.rejects(rotate(), { code: "FAILED_PRECONDITION" });
  assert.equal(await reveal(ref), token);
  assert.equal((await models(url, token)).status, 200);
  app.rejectedSecrets.clear();
  await rename(file, file + ".saved");
  await mkdir(file);
  await assert.rejects(rotate());
  assert.equal((await models(url, token)).status, 200);
  await rmdir(file);
  await rename(file + ".saved", file);
  await rotate();
  const rotated = await reveal(ref);
  assert.notEqual(token, rotated);
  assert.equal((await models(url, token)).status, 401);
  assert.equal((await models(url, rotated)).status, 200);
  const disk = await readFile(file, "utf8"), groupDisk = await readFile(join(app.home, "gateways", "team.json"), "utf8");
  for (const key of [token, rotated]) assert.ok(!(disk + groupDisk + JSON.stringify(await list())).includes(key));
  app.secrets.delete(keyPath);
  assert.equal((await models(url, rotated)).status, 401);
  app.secrets.set(keyPath, rotated);
  await app.restart();
  assert.equal((await models(await base(), rotated)).status, 200);
  const restored = await app.call<GatewayUsageLedgerResult>("gateway.usage.ledger", { externalKeyName: "local app" }, ui);
  assert.deepEqual(restored.entries.map(entry => entry.externalKeyId), [row.keyId]);
  await app.restart();
  await writeFile(file, "{");
  await app.restart();
  assert.equal((await models(await base(), rotated)).status, 401);
});

test("without a path prefix, exported keys reach Responses and both Messages endpoints", async t => {
  const hits: Array<string | undefined> = [], upstream = await http(t, (req, res) => { hits.push(req.url); json(res, {}); });
  const app = await setup(t), { create, reveal } = keys(app), base = address((await status(app)).actualPort);
  for (const [protocol, paths] of [["openai-responses", ["/v1/responses"]], ["anthropic-messages", ["/v1/messages", "/messages"]]] as const) {
    await app.save("engine-" + protocol, provider(upstream, { protocol }));
    await app.save("team-" + protocol, group(["engine-" + protocol], { protocol }));
    const token = await reveal(await create("team-" + protocol));
    for (const path of paths) {
      const response = await fetch(base + path, { method: "POST", headers: auth(token), body: "{\"model\":\"fixture\"}" });
      assert.equal(response.status, 200);
      await response.text();
    }
  }
  assert.equal(hits.length, 3);
});

test("Windows reserved ports fall back at startup and leave an active listener intact on save", async t => {
  const app = await setup(t);
  const port = Number(new URL(await http(t, (_, res) => json(res, {}))).port);
  const file = join(app.home, "proxy-settings.json");
  await writeFile(file, JSON.stringify({ listenPort: port }));
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...descriptor, value: "win32" });
  t.after(() => Object.defineProperty(process, "platform", descriptor));
  const listen = Server.prototype.listen;
  const attempts: number[] = [];
  t.mock.method(Server.prototype, "listen", function (this: Server, ...args: unknown[]) {
    if (typeof args[0] === "number") attempts.push(args[0]);
    if (args[0] !== port) return Reflect.apply(listen, this, args);
    queueMicrotask(() => this.emit("error", Object.assign(new Error("reserved port"), { code: "EACCES" })));
    return this;
  });
  await app.restart();
  const active = await status(app);
  assert.deepEqual(attempts, [port, 0]);
  assert.equal(active.portFallback, true);
  assert.notEqual(active.actualPort, port);
  await assert.rejects(app.call("gateway.port.set", { port }, ui),
    { code: "FAILED_PRECONDITION", message: /保留/, details: { code: "PORT_IN_USE" } });
  assert.equal((await status(app)).actualPort, active.actualPort);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { listenPort: port });
});

test("port conflicts fall back on startup and hot switching drains only previously issued leases", async t => {
  const open = gate(), finish = gate();
  const upstream = await http(t, async (_, res) => { open.release(); await finish.ready; json(res, { completed: true }); });
  const { app, saved, create, reveal } = await team(t, upstream);
  const occupied = new URL(await http(t, (_, res) => json(res, {})));
  const port = Number(occupied.port), file = join(app.home, "proxy-settings.json");
  assert.equal((await status(app)).configuredPort, 18321);
  await writeFile(file, JSON.stringify({ listenPort: port }));
  await app.restart();
  const before = await status(app);
  assert.equal(before.configuredPort, port);
  assert.equal(before.port, before.actualPort);
  assert.notEqual(before.actualPort, port);
  assert.deepEqual(before.portWarning, { code: "PORT_IN_USE", message: `端口 ${port} 已被占用，当前使用 ${before.actualPort}。` });
  assert.equal(before.portFallback, true);
  const setPort = (port: number) => app.call<GatewayRuntimeStatus>("gateway.port.set", { port }, ui);
  await assert.rejects(setPort(port), { details: { code: "PORT_IN_USE" } });
  await assert.rejects(setPort(0), { code: "INVALID_ARGUMENT" });
  const { endpoint, leaseId } = await app.issue(saved), old = address(before.actualPort);
  const key = await reveal(await create());
  const spare = createServer().listen(0, loopback);
  await once(spare, "listening");
  const nextPort = (spare.address() as AddressInfo).port;
  await new Promise<void>(resolve => spare.close(() => resolve()));

  const pending = post(endpoint);
  try {
    await open.ready;
    await rename(file, file + ".saved");
    await mkdir(file);
    await assert.rejects(setPort(nextPort));
    assert.equal((await status(app)).actualPort, before.actualPort);
    await rmdir(file);
    await rename(file + ".saved", file);
    const after = await setPort(nextPort), next = address(after.actualPort);
    assert.deepEqual([after.actualPort, after.configuredPort, after.portFallback], [nextPort, nextPort, false]);
    assert.equal(JSON.parse(await readFile(file, "utf8")).listenPort, nextPort);
    assert.equal((await models(old, key)).status, 401);
    assert.equal((await models(next, key)).status, 200);
    assert.equal((await models(old, endpoint.apiKey, "/g/team/v1/models")).status, 200);
    assert.equal((await models(next, endpoint.apiKey, "/g/team/v1/models")).status, 401);
    const issued = (await app.issue(saved)).endpoint;
    assert.equal(new URL(issued.baseUrl).origin, next);
    assert.equal((await models(old, issued.apiKey, "/g/team/v1/models")).status, 401);
    await app.call("gateway.revokeEndpoint", { leaseId }, { callerKind: "plugin", callerId: "vortex.core" });
  } finally { finish.release(); }
  assert.deepEqual(await (await pending).json(), { completed: true });
  await assert.rejects(models(old, key));
});

const virtualRoutes = [
  { id: "disabled", routes: [{ gatewayId: "engine", enabled: false }] },
  { id: "hidden", exposed: false, routes: [{ gatewayId: "engine" }] },
  { id: "usable", routes: [{ gatewayId: "engine", model: "fixture" }] },
];

test("W4-21 only exposed virtual models with an enabled provider may be used externally", async t => {
  const { app, create } = await team(t);
  // 因 b14 契约变更，夹具写入方式调整，断言未改
  await writeFile(join(app.home, "gateways", "team.json"), JSON.stringify(group([], { virtualModels: virtualRoutes })));
  const { groupId, keyId } = await create();
  const supported = async (modelId: string) => (await app.call<{ status: string }>("gateways.canRunModel",
    { gatewayId: groupId, modelId }, { callerKind: "plugin", callerId: "hikoo.market", callerPrivileges: ["market"] })).status;
  const preview = (modelId: string) => app.call("gateways.externalConfig.preview",
    { client: "workbuddy", groupId, keyId, modelId, protocol: "openai-chat" }, ui);
  assert.equal(await supported("usable"), "supported");
  for (const id of ["disabled", "hidden", "missing"]) {
    assert.equal(await supported(id), "unsupported");
    await assert.rejects(preview(id), { code: "INVALID_ARGUMENT" });
  }
  assert.deepEqual(Object.keys(await app.call<object>("gateways.exportKeys.list", { groupId }, ui)), ["keys"]);
});

test("W4-21 export model list omits disabled routes even when no valid models remain", async t => {
  const { app, create, base, reveal } = await team(t);
  const token = await reveal(await create()), url = await base();
  const ids = async () => (await (await models(url, token)).json() as { data: { id: string }[] }).data.map(row => row.id);
  // 因 b14 契约变更，夹具写入方式调整，断言未改
  await writeFile(join(app.home, "gateways", "team.json"), JSON.stringify(group([], { virtualModels: virtualRoutes })));
  assert.deepEqual(await ids(), ["usable"]);
  // 因 b14 契约变更，夹具写入方式调整，断言未改
  await writeFile(join(app.home, "gateways", "team.json"), JSON.stringify(group([], { virtualModels: virtualRoutes.slice(0, 2) })));
  assert.deepEqual(await ids(), []);
});

const finishedTopic = PLUGIN_ID + ".exportKeys.probeFinished";

test("W4-25 waiting probe ids are independent and timeouts publish no completion", async t => {
  const { app, create } = await team(t);
  const { groupId, keyId } = await create();
  const finished = t.mock.fn();
  app.events.on(finishedTopic, finished);
  const watch = (probeId: string) => app.call("gateways.exportKeys.probe", { groupId, keyId, probeId, timeoutMs: 50 }, ui);
  const timeout = { connected: false, timedOut: true, keyId };
  assert.deepEqual(await Promise.all([watch("a"), watch("b")]), [timeout, timeout]);
  assert.equal(finished.mock.callCount(), 0);
});

test("R5 W4-25 a hidden default selects the exposed fallback for the probe and the actual request", async t => {
  const { app, base, create, reveal } = await team(t);
  const saved = await app.save("team", group([], { virtualModels: virtualRoutes.slice(1), defaultModel: "hidden" }));
  assert.equal(saved.defaultModel, "hidden");
  const { groupId, keyId } = await create(), token = await reveal({ groupId, keyId });
  const url = await base();
  const results: ExportKeyProbeResult[] = [];
  app.events.on(finishedTopic, (row: ExportKeyProbeResult) => results.push(row));
  for (const [modelId, body, status] of [["usable", {}, 200], ["hidden", { model: "hidden" }, 404]] as const) {
    const [arrival, response] = await Promise.all([
      app.call<ExportKeyProbeResult>("gateways.exportKeys.probe",
        { groupId, keyId, modelId, probeId: modelId, protocol: "openai-chat", timeoutMs: 1500 }, ui),
      fetch(url + "/v1/chat/completions", { method: "POST", headers: auth(token), body: JSON.stringify(body) }),
    ]);
    assert.equal(response.status, status);
    await response.json();
    assert.deepEqual([arrival.probeId, arrival.model, arrival.phase], [modelId, modelId, "responding"]);
    assert.deepEqual(results.splice(0).map(row => [row.probeId, row.model, row.phase, row.status, row.connected]),
      [[modelId, modelId, "completed", status, status === 200]]);
  }
});

test("W4-25 concurrent probes match the logical default independently and never expose query data", async t => {
  const { app, base, create, reveal } = await team(t);
  // 因 b14 契约变更，夹具写入方式调整，断言未改
  await writeFile(join(app.home, "gateways", "team.json"), JSON.stringify(group([], { virtualModels: virtualRoutes, defaultModel: "usable" })));
  const { groupId, keyId } = await create(), token = await reveal({ groupId, keyId });
  const url = await base();
  const watch = (probeId: string) => app.call<ExportKeyProbeResult>("gateways.exportKeys.probe",
    { groupId, keyId, modelId: "usable", protocol: "openai-chat", timeoutMs: 2000, probeId }, ui);
  const results: ExportKeyProbeResult[] = [];
  app.events.on(finishedTopic, (row: ExportKeyProbeResult) => results.push(row));
  const [a, b, response] = await Promise.all([watch("a"), watch("b"), fetch(url + "/v1/chat/completions?x=private", {
    method: "POST", headers: auth(token), body: "{}",
  })]);
  assert.equal(response.status, 200);
  await response.json();
  assert.deepEqual([a.probeId, b.probeId, a.phase, b.phase], ["a", "b", "responding", "responding"]);
  assert.deepEqual(results.map(row => [row.probeId, row.model, row.phase, row.connected]),
    [["a", "usable", "completed", true], ["b", "usable", "completed", true]]);
  assert.ok(results.every(row => row.keyId === keyId && row.protocol === "openai-chat" && row.path === "/v1/chat/completions"));
  assert.ok(!JSON.stringify(results).includes(token));
  assert.doesNotMatch(JSON.stringify(results), /private/);
  await assert.rejects(watch(token), { code: "INVALID_ARGUMENT" });
});

test("W4-25 an upstream stream error after 200 headers is a failed completion", async t => {
  const upstream = await http(t, (_req, res) => res.writeHead(200, { "content-type": "text/event-stream" })
    .end('data: {"error":{"message":"private detail"}}\n\n'));
  const { app, base, create, reveal } = await team(t, upstream);
  const { groupId, keyId } = await create(), token = await reveal({ groupId, keyId });
  const url = await base();
  const finished = once(app.events, finishedTopic, { signal: AbortSignal.timeout(5000) });
  const [arrival, response, [event]] = await Promise.all([
    app.call<ExportKeyProbeResult>("gateways.exportKeys.probe", { groupId, keyId, probeId: "broken", timeoutMs: 2000 }, ui),
    fetch(url + "/v1/chat/completions", { method: "POST", headers: auth(token), body: '{"model":"fixture","stream":true}' }),
    finished,
  ]);
  assert.equal(arrival.phase, "responding");
  assert.equal(response.status, 200);
  assert.deepEqual([event.phase, event.probeId, event.connected, event.status, event.errorKind],
    ["completed", "broken", false, 200, "upstream"]);
  assert.doesNotMatch(JSON.stringify(event), /private detail/);
});

async function probeStream(t: TestContext) {
  const finish = gate();
  let requests = 0;
  const upstream = await http(t, async (_req, res) => {
    if (++requests > 1) return json(res, { error: "private-upstream-body" }, 429);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"' + "stream".repeat(300) + '"}}]}\n\n');
    await finish.ready;
    res.end("data: [DONE]\n\n");
  });
  const { app, base, create, reveal } = await team(t, upstream);
  t.after(finish.release);
  const { groupId, keyId } = await create(), ref = { groupId, keyId };
  const token = await reveal(ref), url = await base();
  const results: ExportKeyProbeResult[] = [];
  app.events.on(finishedTopic, (event: ExportKeyProbeResult) => results.push(event));
  const watch = (probeId?: string, timeoutMs?: number) => app.call<ExportKeyProbeResult>("gateways.exportKeys.probe",
    { ...ref, ...(probeId && { probeId }), modelId: "fixture", protocol: "openai-chat", timeoutMs }, ui);
  const send = (signal?: AbortSignal) => fetch(url + "/v1/chat/completions", {
    method: "POST", headers: auth(token), signal, body: JSON.stringify({ model: "fixture", stream: true, prompt: "private-input" }),
  });
  const next = () => once(app.events, finishedTopic, { signal: t.signal }).then(([event]) => event as ExportKeyProbeResult);
  return { app, token, ref, results, finish, watch, send, next };
}

test("W4-25 a legacy probe waits for the final response after a timely first request", { timeout: 10_000 }, async t => {
  const f = await probeStream(t);
  const started = performance.now();
  let settled = false;
  const watching = f.watch(undefined, 1000).then(result => { settled = true; return result; });
  const stream = await f.send();
  assert.equal(stream.status, 200);
  const chunk = await stream.clone().body!.getReader().read();
  assert.match(new TextDecoder().decode(chunk.value), /data:/);
  const elapsed = performance.now() - started;
  t.diagnostic(`HTTP 200 first SSE chunk after ${Math.round(elapsed)} ms (1000 ms deadline)`);
  assert.ok(elapsed < 1000);
  await new Promise(resolve => setTimeout(resolve, 1100));
  const settledDuringStream = settled;
  t.diagnostic(`Probe settled before stream end: ${settledDuringStream}`);
  f.finish.release();
  assert.match(await stream.text(), /\[DONE\]/);
  const observed = await watching;
  assert.deepEqual([observed.connected, observed.status, observed.errorKind, observed.phase, observed.timedOut],
    [true, 200, "none", undefined, undefined]);
  assert.equal(settledDuringStream, false);
  assert.deepEqual(f.results, []);
});

test("W4-25 a real stream can outlive the first-request deadline and does not settle a retry", { timeout: 35_000 }, async t => {
  const f = await probeStream(t);
  const [arrival, stream] = await Promise.all([f.watch("initial"), f.send()]);
  assert.deepEqual([arrival.probeId, arrival.phase, arrival.connected, arrival.keyId, arrival.model, arrival.path, arrival.protocol],
    ["initial", "responding", false, f.ref.keyId, "fixture", "/v1/chat/completions", "openai-chat"]);
  assert.ok(arrival.observedAt);
  assert.equal(stream.status, 200);
  await new Promise(resolve => setTimeout(resolve, 15_100));
  assert.deepEqual(f.results, []);
  const retry = f.watch("retry"), completed = f.next();
  f.finish.release();
  assert.match(await stream.text(), /\[DONE\]/);
  const first = await completed;
  assert.deepEqual([first.probeId, first.phase, first.connected, first.status, first.errorKind], ["initial", "completed", true, 200, "none"]);
  const limited = f.next();
  assert.equal((await f.send()).status, 429);
  assert.equal((await retry).phase, "responding");
  const second = await limited;
  assert.deepEqual([second.probeId, second.phase, second.connected, second.status, second.errorKind],
    ["retry", "completed", false, 429, "rate_limited"]);
  assert.equal(f.results.length, 2);
  const detail = JSON.stringify([arrival, ...f.results]);
  assert.ok(!detail.includes(f.token));
  assert.doesNotMatch(detail, /private-input|private-upstream-body|streamstream/);
});

for (const action of ["abort", "revoke"]) test("W4-25 a 200 stream cannot report success after " + action, { timeout: 10_000 }, async t => {
  const f = await probeStream(t), client = new AbortController();
  const [arrival, stream] = await Promise.all([f.watch(action, 3000), f.send(client.signal)]);
  assert.equal(arrival.phase, "responding");
  assert.equal(stream.status, 200);
  const completed = f.next();
  if (action === "abort") client.abort();
  else {
    await f.app.call("gateways.exportKeys.revoke", f.ref, ui);
    f.finish.release();
  }
  const final = await completed;
  assert.deepEqual([final.phase, final.probeId, final.connected, final.timedOut], ["completed", action, false, undefined]);
  assert.notEqual(final.errorKind, "none");
  assert.equal(f.results.length, 1);
  assert.ok(!JSON.stringify(final).includes(f.token));
});

test("W5-20/21 exported keys isolate Chat tool context by key, provider and round without session headers", async t => {
  let response: object = {};
  const requests: Record<string, unknown>[][] = [];
  const origin = await http(t, async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw).messages);
    json(res, { choices: [{ message: response, finish_reason: "tool_calls" }] });
  });
  const { app, base, create, reveal } = await team(t, origin);
  const row = await create(), token = await reveal(row), other = await reveal(await create());
  const url = await base() + "/v1/responses";
  const send = async (input: object[], key = token, status = 200) => {
    const result = await fetch(url, { method: "POST", headers: auth(key), body: JSON.stringify({ model: "fixture", input }) });
    assert.equal(result.status, status);
    const text = await result.text();
    assert.ok(!text.includes("hidden") && !text.includes("signature"));
    return JSON.parse(text).output;
  };
  const call = (id: string) => ({ id, type: "function", function: { name: "tool", arguments: "{}" },
    extra_content: { google: { thought_signature: "signature-" + id } } });
  const history: object[] = [{ role: "user", content: "start" }];
  for (const [id, reasoning] of [["first", "hidden"], ["second", ""], ["third", undefined]]) {
    response = { role: "assistant", tool_calls: [call(id!)], reasoning_content: reasoning };
    history.push(...await send(history), { type: "function_call_output", call_id: id, output: "ok" });
  }
  response = { content: "done" };
  const context = () => requests.at(-1)!.filter(m => m.role === "assistant").map(m => m.reasoning_content);
  await send(history);
  assert.deepEqual(context(), ["hidden", "", undefined]);
  assert.ok(JSON.stringify(requests.at(-1)).includes("signature-first"));
  await send(history, other);
  assert.deepEqual(context(), [undefined, undefined, undefined]);
  assert.ok(!JSON.stringify(requests.at(-1)).includes("signature"));
  await app.save("backup", provider(origin));
  await app.save("team", group(["backup"]));
  await send(history);
  assert.deepEqual(context(), [undefined, undefined, undefined]);
  const ledger = await app.call<GatewayUsageLedgerResult>("gateway.usage.ledger", { externalKeyId: row.keyId }, ui);
  assert.ok(ledger.entries.length && ledger.entries.every(e => e.externalKeyId === row.keyId));
  await app.call("gateways.exportKeys.revoke", { groupId: row.groupId, keyId: row.keyId }, ui);
  await send(history, token, 401);
});
