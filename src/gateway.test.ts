import * as assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener, type ServerResponse } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import { connect, type AddressInfo, type TcpNetConnectOpts } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import {
  failedPrecondition, GATEWAY_PROVIDER_ADAPTER_CAPABILITY, isVortexError, notFound, type GatewayProtocol, type HarnessModelEndpoint,
  type ProviderAdapterInfo, type RpcCallContext, type UserTagsStoreFile,
} from "@hikoo-core/ai-law-contracts";
import { normalizeUserTags, writeResource } from "@hikoo-core/ai-scroll-spec";
import { PLUGIN_ID, type GatewayListItem, type GatewayQuotaQueryResult, type GatewayTestResult, type GatewayUsageLedgerResult } from "./contract.js";
import { createGateOfAiPlugin } from "./plugin.js";
import plugin from "./index.js";

export const ui = { callerKind: "ui", callerId: PLUGIN_ID } as const;
const host = { callerKind: "host", callerId: "host" } as const;
const core = { callerKind: "plugin", callerId: "vortex.core" } as const;
export const apiKey = "fixture-upstream-key";
export const loopback = "127.0.0.1";
export const provider = (upstreamUrl: string, fields = {}) =>
  ({ specVersion: "1", upstreamUrl, protocol: "openai-chat", authMode: "none", defaultModel: "fixture", ...fields });
export const group = (ids: string[], fields = {}) =>
  ({ specVersion: "1", entryKind: "group", protocol: "openai-chat", routes: ids.map((gatewayId) => ({ gatewayId })), ...fields });
const apiKeyPath = (id: string) => `plugins/${PLUGIN_ID}/${id}`;

export function json(res: ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
}
export function post(endpoint: HarnessModelEndpoint, body = {}) {
  const path = endpoint.protocol === "openai-responses" ? "/responses" : "/chat/completions";
  return fetch(endpoint.baseUrl + path, {
    method: "POST", headers: { authorization: "Bearer " + endpoint.apiKey }, body: JSON.stringify(body),
  });
}

export async function expectError(response: Response, status: number, code: string) {
  assert.equal(response.status, status);
  assert.equal((await response.json() as { error: { code: string } }).error.code, code);
}

export async function http(t: TestContext, listener: RequestListener) {
  const server = createServer(listener);
  await once(server.listen(0, loopback), "listening");
  t.after(() => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }));
  return "http://" + loopback + ":" + (server.address() as AddressInfo).port;
}

export function routeFixtureHttps(t: TestContext, origin: string, onConnect?: (options: TcpNetConnectOpts) => void) {
  // Replace the TLS socket only in the fixture and read the real outbound HTTP request on loopback.
  t.mock.method(HttpsAgent.prototype, "createConnection", (options: TcpNetConnectOpts) => {
    onConnect?.(options);
    const socket = connect(Number(new URL(origin).port), loopback);
    socket.once("connect", () => socket.emit("secureConnect"));
    return socket;
  });
}

interface ExternalAdapter {
  id: string;
  protocol?: GatewayProtocol;
  egress?: ProviderAdapterInfo["egress"];
  capabilities: Partial<ProviderAdapterInfo["capabilities"]>;
  methods: Record<string, (p: Record<string, unknown>) => unknown>;
}

interface ExtraCapabilities {
  subscriptionAuthorized(id: string): boolean;
  handle(capability: string, method: string, input: Record<string, unknown>): unknown;
}
export async function setup(t: TestContext, adapter?: ExternalAdapter, extra?: ExtraCapabilities,
  activate = createGateOfAiPlugin({ sameRouteRetryDelayMs: 0 }).activate) {
  const home = await mkdtemp(join(tmpdir(), "gate-of-ai-"));
  const secrets = new Map<string, string>(), rejectedCommits = new Set<string>(), rejectedSecrets = new Set<string>();
  const confirmed = new Map<string, string>();
  const statusLookups: string[] = [], authorizedKeyReads: string[] = [];
  const tags: UserTagsStoreFile = { specVersion: "1", items: {} };
  const events = new EventEmitter();
  const status = (id: string) => ({
    gatewayId: id, confirmedDigest: confirmed.get(id) ?? null, apiKeyConfigured: secrets.has(apiKeyPath(id)),
    subscriptionAuthorized: extra?.subscriptionAuthorized(id) ?? false,
  });
  const noop = () => {};
  const start = () => activate({
    homeDir: home, pluginId: PLUGIN_ID, dataDir: home, configDir: home, cacheDir: join(home, "cache"),
    logger: { debug: noop, info: noop, warn: noop, error: noop },
    host: {
      listCapabilities: () => [],
      listCapabilityProviders: (name) => adapter && name === GATEWAY_PROVIDER_ADAPTER_CAPABILITY ? [{
        pluginId: "fixture.adapter",
        capability: { name, version: 1, methods: ["providerAdapter.info", ...Object.keys(adapter.methods)] },
      }] : [],
      onEvent: (topic, fn) => { events.on(topic, fn); return () => { events.off(topic, fn); }; },
      emitEvent: (topic, payload) => { events.emit(topic, payload); },
      async callCapability<T>(capability: string, method: string, p: Record<string, unknown> = {}): Promise<T> {
        if (adapter && capability === GATEWAY_PROVIDER_ADAPTER_CAPABILITY) {
          return (method === "providerAdapter.info"
            ? { id: adapter.id, name: "Fixture", supportedProtocols: [adapter.protocol ?? "openai-chat"], capabilities: adapter.capabilities,
                egress: adapter.egress }
            : adapter.methods[method](p)) as T;
        }
        const id = String(p.gatewayId), key = String(p.key), savedKey = secrets.get(apiKeyPath(id)), tagKey = String(p.kind) + ":" + String(p.id);
        switch (method) {
          case "gateway.commit":
            if (rejectedCommits.has(id)) throw failedPrecondition("Fixture commit failed.");
            if (p.clearApiKey) secrets.delete(apiKeyPath(id));
            else if (p.apiKey) secrets.set(apiKeyPath(id), String(p.apiKey));
            if (typeof p.digest === "string") confirmed.set(id, p.digest);
            for (const [prefix, value] of [["management-key:", p.managementKey], ["proxy:", p.proxyAuth]] as const) {
              const ref = `plugins/${PLUGIN_ID}/${prefix}${id}`;
              if (value === null) secrets.delete(ref);
              else if (value !== undefined) secrets.set(ref, typeof value === "string" ? value : JSON.stringify(value));
            }
            if (p.userTags !== undefined) tags.items[`gateway:${id}`] = normalizeUserTags(p.userTags);
            return status(id) as T;
          case "gateway.readAuthorized":
            authorizedKeyReads.push(id);
            if (savedKey && p.expectedDigest !== undefined && p.expectedDigest !== confirmed.get(id))
              throw failedPrecondition("Gateway destination changed.", { code: "GATEWAY_KEY_DESTINATION_CHANGED" });
            return { apiKey: savedKey } as T;
          case "gateway.status":
            statusLookups.push(...p.gatewayIds as string[]);
            return (p.gatewayIds as string[]).map(status) as T;
          case "gateway.forget":
            if (rejectedSecrets.has("forget:" + id)) throw failedPrecondition("Forget failed.");
            confirmed.delete(id);
            return secrets.delete(apiKeyPath(id)) as T;
          case "secrets.set":
            if (rejectedSecrets.has("set:" + key)) throw failedPrecondition("Fixture Vault write failed.");
            secrets.set(key, String(p.value)); return true as T;
          case "secrets.delete":
            if (rejectedSecrets.has("delete:" + key)) throw failedPrecondition("Fixture Vault delete failed.");
            return secrets.delete(key) as T;
          case "secrets.readOwn":
            if (!secrets.has(key)) throw failedPrecondition("Unconfigured credential.");
            return secrets.get(key) as T;
          case "secrets.status": return (p.keys as string[]).map((ref) => ({ key: ref, configured: secrets.has(ref) })) as T;
          case "tags.list": return tags as T;
          case "tags.set": return (tags.items[tagKey] = normalizeUserTags(p.tags)) as T;
          case "tags.remove": return (delete tags.items[tagKey]) as T;
          case "network.egress.endpoint": throw notFound("Capability method unavailable in older host fixture.");
          default:
            if (extra) return await extra.handle(capability, method, p) as T;
            assert.fail("Unexpected capability method " + method);
        }
      },
    },
  });
  let instance = await start();
  t.after(async () => { await instance.dispose!(); await rm(home, { recursive: true, force: true }); });
  const restart = async () => { await instance.dispose!(); instance = await start(); };
  const call = async <T>(method: string, input = {}, caller: RpcCallContext = host) =>
    await instance.methods![method](input, caller) as T;
  const save = (id: string, document: unknown, options = {}) => call<GatewayListItem>("gateways.save", { id, document, ...options }, ui);
  const issue = ({ id }: Pick<GatewayListItem, "id">, caller: RpcCallContext = core, protocol?: GatewayProtocol) =>
    call<{ endpoint: HarnessModelEndpoint; leaseId: string }>("gateway.issueEndpoint",
      { gatewayId: id, targetId: "fixture", ...(protocol ? { protocol } : {}) }, caller);
  const get = (id: string) => call<GatewayListItem>("gateways.get", { id });
  return { home, call, save, issue, get, restart, secrets, events, tags, rejectedCommits, rejectedSecrets, statusLookups, authorizedKeyReads };
}

test("a failed provider commit preserves the document, legacy tags and previous credentials", async t => {
  const app = await setup(t);
  const id = "provider-batch", file = join(app.home, "gateways", `${id}.json`);
  const document = provider("https://openrouter.ai/api/v1", {
    name: "Original", adapter: "openrouter", authMode: "api-key", proxy: { mode: "custom", url: "http://proxy.example:8080" },
  });
  await app.save(id, document, { apiKey, managementKey: "old-management", proxyUsername: "old-proxy", userTags: ["old"] });
  const oldTags = ["legacy label ".repeat(4)];
  app.tags.items[`gateway:${id}`] = oldTags;
  const before = await readFile(file, "utf8"), secrets = new Map(app.secrets);
  const save = () => app.save(id, { ...document, name: "Edited" },
    { apiKey: "new-key", clearManagementKey: true, proxyUsername: "new-proxy", userTags: [" saved ", "saved"] });
  app.rejectedCommits.add(id);
  await assert.rejects(save(), { code: "FAILED_PRECONDITION" });
  assert.equal(await readFile(file, "utf8"), before);
  assert.deepEqual(app.secrets, secrets);
  assert.deepEqual(app.tags.items[`gateway:${id}`], oldTags);
  app.rejectedCommits.delete(id);
  const saved = await save();
  assert.deepEqual([saved.name, saved.userTags, saved.apiKeyConfigured, saved.managementKeyConfigured, saved.proxyAuthConfigured],
    ["Edited", ["saved"], true, false, true]);
  assert.deepEqual((await app.get(id)).userTags, ["saved"]);
});

test("external gateways are read-only and never use the official credential namespace", async t => {
  const app = await setup(t);
  const id = "external", endpoint = "https://external.example/v1", apiKeySecretRef = `gateway/${id}/apiKey`;
  const document = { specVersion: "1", entryKind: "external", protocol: "openai-chat", endpoint: endpoint + "/",
    defaultModel: "external-model", models: [{ id: "external-model" }], apiKey: { $secret: apiKeySecretRef } };
  const file = join(app.home, "gateways", `${id}.json`);
  await mkdir(join(app.home, "gateways"), { recursive: true });
  await writeFile(file, JSON.stringify(document));
  app.secrets.set(apiKeyPath(id), "existing-official-key");
  const { gateways } = await app.call<{ gateways: GatewayListItem[] }>("gateways.list");
  const item = await app.get(id);
  for (const { entryKind, endpoint: base, apiKeySecretRef: ref, apiKeyConfigured, authMode, models } of [gateways[0], item]) {
    assert.deepEqual({ entryKind, base, ref, apiKeyConfigured, authMode, models },
      { entryKind: "external", base: endpoint, ref: apiKeySecretRef, apiKeyConfigured: false, authMode: "api-key", models: document.models });
  }
  assert.deepEqual(app.statusLookups, []);
  for (const method of ["gateways.save", "gateways.test", "gateways.listModels"]) {
    await assert.rejects(app.call(method, { id, document: provider(endpoint) }, ui), { code: "FAILED_PRECONDITION" });
  }
  await assert.rejects(app.call("gateways.delete", { id }, ui), { code: "FAILED_PRECONDITION" });
  await assert.rejects(app.call("gateways.secret.reveal", { id, kind: "apiKey" }, ui), { code: "FAILED_PRECONDITION" });
  await assert.rejects(app.issue(item), { code: "FAILED_PRECONDITION" });
  const official = await app.save("official", provider("http://127.0.0.1:8000/v1"));
  const virtualModels = [{ id: "public", routes: [{ gatewayId: official.id }] }];
  for (const modelGroup of [group([id]), group([id], { virtualModels })]) {
    await assert.rejects(app.save("group", modelGroup), (error: unknown) => isVortexError(error) &&
      error.details?.code === "GATEWAY_GROUP_INVALID" && (error.details.reasons as string[]).includes(`ROUTE_EXTERNAL_UNSUPPORTED:${id}`));
  }
  assert.deepEqual(await app.call("gateways.quota.get", { ids: [id], refresh: true }), { snapshots: [] });
  assert.equal(app.secrets.get(apiKeyPath(id)), "existing-official-key");
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), document);

  for (const invalid of [{ ...document, timeoutMs: 100 }, { ...document, specVersion: "2" }]) {
    const original = Buffer.from(JSON.stringify(invalid, null, 2) + "\n");
    await writeFile(file, original);
    await assert.rejects(app.call("gateways.delete", { id }, ui), { code: "FAILED_PRECONDITION" });
    await assert.rejects(app.save(id, provider(endpoint), { create: false }), { code: "FAILED_PRECONDITION" });
    await assert.rejects(app.save(id, provider(endpoint)), { code: "FAILED_PRECONDITION" });
    assert.deepEqual(await readFile(file), original);
    assert.equal(app.secrets.get(apiKeyPath(id)), "existing-official-key");
  }
  await app.save(official.id, provider("http://127.0.0.1:8000/v1", { name: "Updated" }), { create: false });
  await app.call("gateways.delete", { id: official.id }, ui);
  await assert.rejects(app.get(official.id), { code: "NOT_FOUND" });
});
// The other test entrypoints reuse the fixture without registering this file's tests again.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  test("saving a gateway exposes the field rejected by the advanced policy validator", async t => {
    const app = await setup(t);
    const upstream = provider("https://provider.example/v1");
    const cases = [
      ["timeoutMs", { ...upstream, timeoutMs: 100 }],
      ["timeoutMs", group(["provider"], { timeoutMs: 100 })],
      ["failover.cooldownMs", group(["provider"], { failover: { cooldownMs: 100 } })],
      ["failover.maxAttempts", group(["provider"], { failover: { maxAttempts: 0 } })],
      ["failover.retryableStatuses", group(["provider"], { failover: { retryableStatuses: [200] } })],
    ] as const;
    for (const [field, document] of cases) {
      await assert.rejects(app.save("gateway", document), { code: "INVALID_ARGUMENT", details: { field } });
    }
  });

  test("editing a gateway description keeps the API key binding and a deleted gateway cannot be updated", async t => {
    const app = await setup(t);
    const id = "gateway-revision";
    const document = provider("https://provider.example/v1", { authMode: "api-key", description: "Original" });
    const initial = await app.save(id, document, { create: true, apiKey });
    const { gateways } = await app.call<{ gateways: GatewayListItem[] }>("gateways.list");
    assert.equal(gateways[0].docDigest, (await app.get(id)).docDigest);
    assert.notEqual(initial.docDigest, initial.diskDigest);

    const save = (description: string) => app.save(id, { ...document, description }, { create: false });
    const updated = await save("Updated");
    assert.notEqual(updated.docDigest, initial.docDigest);
    assert.equal(updated.diskDigest, initial.diskDigest);
    assert.equal(updated.confirmedDigest, initial.confirmedDigest);
    assert.equal(app.secrets.get(apiKeyPath(id)), apiKey);

    assert.equal((await app.get(id)).description, "Updated");
    await app.call("gateways.delete", { id }, ui);
    await assert.rejects(save("Deleted"), { code: "NOT_FOUND" });
  });

  test("only an explicit gateway save can reuse the configured API key after destination changes", async t => {
    const app = await setup(t);
    const id = "key-reuse", managementKey = "fixture-management-key";
    const before = { ...provider("https://openrouter.ai/api/v1"),
      adapter: "openrouter", authMode: "api-key", headers: { "X-Private": "old-header-value" },
      endpoints: { "openai-responses": { upstreamUrl: "https://openrouter.ai/responses/v1" } },
    };
    const next = { ...provider("https://provider.example/api/v1"),
      adapter: "generic-openai", protocol: "openai-responses", authMode: "api-key", authHeader: "X-Provider-Key",
      authPrefix: "fixture-private-prefix ", headers: { "X-Private": "new-header-value" },
      proxy: { mode: "custom", url: "http://fixture-user:fixture-password@proxy.example:8080" },
      endpoints: {
        "openai-chat": { upstreamUrl: "https://provider.example/chat/v1" },
        "anthropic-messages": { upstreamUrl: "https://provider.example/disabled/v1", enabled: false },
      },
    };
    const saved = await app.save(id, before, { apiKey, managementKey, create: true });
    const code = "GATEWAY_KEY_DESTINATION_CHANGED";
    await assert.rejects(app.save(id, next), {
      code: "FAILED_PRECONDITION",
      details: {
        code, changedFields: ["adapter", "protocol", "upstreamUrl", "endpoints", "authHeader", "authPrefix", "headers", "proxy"],
        previous: { adapter: "openrouter", protocol: "openai-chat", upstreamUrl: before.upstreamUrl, authHeader: "Authorization",
          endpoints: { "openai-chat": before.upstreamUrl, "openai-responses": before.endpoints["openai-responses"].upstreamUrl } },
        next: { adapter: "generic-openai", protocol: "openai-responses", upstreamUrl: next.upstreamUrl, authHeader: "X-Provider-Key",
          endpoints: { "openai-responses": next.upstreamUrl, "openai-chat": next.endpoints["openai-chat"].upstreamUrl } },
        willClearManagementKey: true,
      },
    });
    for (const method of ["test", "listModels"]) {
      await assert.rejects(app.call("gateways." + method, { id, document: next, confirmReuseApiKey: true }, ui), { details: { code } });
    }
    assert.equal((await app.get(id)).confirmedDigest, saved.confirmedDigest);

    const reused = await app.save(id, next, { confirmReuseApiKey: true });
    assert.notEqual(reused.diskDigest, saved.diskDigest);
    assert.equal(reused.confirmedDigest, reused.diskDigest);
    assert.equal(app.secrets.get(apiKeyPath(id)), apiKey);
    assert.equal(app.secrets.has(`plugins/${PLUGIN_ID}/management-key:${id}`), false);

    await app.save(id, { ...next, authHeader: "X-New-Key" }, { confirmReuseApiKey: true, apiKey: "replacement-key" });
    assert.equal(app.secrets.get(apiKeyPath(id)), "replacement-key");
    const cleared = await app.save(id, { ...next, upstreamUrl: "https://provider.example/other/v1" }, { confirmReuseApiKey: true, clearApiKey: true });
    assert.equal(cleared.apiKeyConfigured, false);
    assert.equal(app.secrets.has(apiKeyPath(id)), false);
  });

  test("an orphaned or invalid prior gateway cannot confirm key reuse", async t => {
    const app = await setup(t);
    const id = "orphan", file = join(app.home, "gateways", `${id}.json`);
    const management = `plugins/${PLUGIN_ID}/management-key:${id}`;
    const doc = provider("https://provider.example/api", { authMode: "api-key" });
    await app.save(id, provider("https://openrouter.ai/api/v1", { adapter: "openrouter", authMode: "api-key" }),
      { apiKey, managementKey: "orphaned-management" });
    await writeFile(file, "invalid JSON");
    const noPrevious = (error: unknown) => isVortexError(error) && error.code === "FAILED_PRECONDITION"
      && error.details?.code === "GATEWAY_KEY_DESTINATION_CHANGED" && error.details.previous === null
      && error.details.willClearManagementKey === true;
    await assert.rejects(app.save(id, doc, { confirmReuseApiKey: true }), noPrevious);
    await rm(file);
    await assert.rejects(app.save(id, doc, { create: true, confirmReuseApiKey: true }), noPrevious);
    assert.equal(app.secrets.get(apiKeyPath(id)), apiKey);
    assert.equal(app.secrets.get(management), "orphaned-management");
    await app.save(id, doc, { create: true, apiKey: "replacement-key" });
    assert.equal(app.secrets.has(management), false);
  });

  test("repairing an invalid OpenRouter document clears the old management key after a successful commit", async t => {
    const app = await setup(t);
    const id = "openrouter-repair", file = join(app.home, "gateways", `${id}.json`);
    const official = provider("https://openrouter.ai/api/v1", { adapter: "openrouter", authMode: "api-key", proxy: { mode: "direct" } });
    const paths: string[] = [];
    routeFixtureHttps(t, await http(t, (req, res) => {
      paths.push(req.url!);
      json(res, { data: { limit_remaining: 8 } });
    }));
    await app.save(id, official, { apiKey, managementKey: "stale-management" });
    await writeFile(file, "invalid JSON");
    app.rejectedCommits.add(id);
    await assert.rejects(app.save(id, official, { apiKey: "fresh-key" }), { code: "FAILED_PRECONDITION" });
    assert.equal(app.secrets.get(`plugins/${PLUGIN_ID}/management-key:${id}`), "stale-management");
    assert.equal(await readFile(file, "utf8"), "invalid JSON");
    app.rejectedCommits.delete(id);
    const repaired = await app.save(id, official, { apiKey: "fresh-key" });
    assert.equal(repaired.managementKeyConfigured, false);
    const { snapshots } = await app.call<GatewayQuotaQueryResult>("gateways.quota.get", { ids: [id], refresh: true });
    assert.equal(snapshots[0]?.remaining, 8);
    assert.deepEqual(paths, ["/api/v1/key"]);
  });

  test("Market returns the same gateway document from the save and the next disk read", async t => {
    const app = await setup(t);
    const caller = { callerKind: "plugin", callerId: "hikoo.market", callerPrivileges: ["market"] } as const;
    const id = "adopted", document = provider("https://provider.example/v1");
    const created = await app.call<{ document: unknown }>("market.gateways.create", { id, document }, caller);
    assert.deepEqual(created.document, (await app.get(id)).document);
  });

  test("proxy leases enforce caller and token, follow saved edits and preserve preset headers", { timeout: 5000 }, async (t) => {
    const paths: string[] = [], goRequests: unknown[][] = [];
    const origin = await http(t, (req, res) => {
      if (req.url?.startsWith("/inference/go/")) {
        goRequests.push([req.url, req.headers.authorization, req.headers["x-opencode-session"]]);
        return json(res, { data: [{ id: "fixture" }] });
      }
      paths.push(req.url!);
      if (req.url?.startsWith("/redirect")) res.writeHead(302, { location: "/unexpected" }).end();
      else json(res, { auth: req.headers.authorization === "Bearer " + apiKey });
    });
    const app = await setup(t);
    const doc = provider(origin, { authMode: "api-key", categories: ["模型网关"], tags: ["旧标签"], "x-hikoo-market": true });
    const saved = await app.save("guarded", { ...doc, userTags: ["private-draft"] }, { apiKey, userTags: [" 新标签 "] });
    assert.deepEqual([saved.marketCategories, saved.userTags, saved.fromMarket], [["模型网关"], ["新标签"], true]);
    await assert.rejects(app.issue(saved, { callerKind: "plugin", callerId: "fixture.other" }), { code: "FORBIDDEN" });
    const { endpoint, leaseId } = await app.issue(saved);
    assert.equal((await fetch(endpoint.baseUrl + "/models")).status, 401);
    const models = await fetch(endpoint.baseUrl + "/models", { headers: { authorization: "Bearer " + endpoint.apiKey } });
    assert.deepEqual((await models.json() as { data: { id: string }[] }).data.map(({ id }) => id), ["fixture"]);
    assert.deepEqual(await (await post(endpoint)).json(), { auth: true });

    const file = join(app.home, "gateways", "guarded.json");
    assert.doesNotMatch(await readFile(file, "utf8"), /"userTags"|"tags"/);
    const document = { ...doc, upstreamUrl: origin + "/different" };
    for (const draft of [document, { ...doc, adapter: "openai" }])
      for (const method of ["test", "listModels", "save"])
        await assert.rejects(app.call("gateways." + method, { id: "guarded", document: draft }, ui),
          (error: unknown) => isVortexError(error) && error.details?.code === "GATEWAY_KEY_DESTINATION_CHANGED");
    await writeFile(file, JSON.stringify(document));
    const changed = (error: unknown) => isVortexError(error) && error.details?.code === "GATEWAY_KEY_DESTINATION_CHANGED";
    const unconfirmed = await app.get("guarded");
    assert.equal(unconfirmed.configConfirmed, false);
    await expectError(await post(endpoint), 403, "GATEWAY_KEY_DESTINATION_CHANGED");
    await assert.rejects(app.issue(unconfirmed), changed);
    await assert.rejects(app.save("guarded", document), changed);
    app.secrets.set(apiKeyPath("unsigned"), apiKey);
    await writeFile(join(app.home, "gateways", "unsigned.json"), JSON.stringify(doc));
    const unsigned = await app.get("unsigned");
    assert.equal(unsigned.confirmedDigest, null);
    assert.equal(unsigned.configConfirmed, false);
    await assert.rejects(app.issue(unsigned), changed);
    await app.save("guarded", document, { apiKey });
    assert.deepEqual(await (await post(endpoint)).json(), { auth: true });
    const reveal = (id: string) => app.call("gateways.secret.reveal", { id, kind: "apiKey" }, ui);
    assert.deepEqual(await reveal("guarded"), { id: "guarded", kind: "apiKey", configured: true, value: apiKey });
    for (const callerKind of ["ui", "plugin", "member", "cli"] as const) {
      const caller = { callerKind, callerId: "fixture-other" };
      await assert.rejects(app.call("gateways.secret.reveal", { id: "guarded", kind: "apiKey" }, caller), { code: "FORBIDDEN" });
    }
    await rm(file);
    await expectError(await post(endpoint), 404, "NOT_FOUND");
    await app.call("gateway.revokeEndpoint", { leaseId });
    assert.equal((await post(endpoint)).status, 401);

    const { endpoint: redirect } = await app.issue(await app.save("redirect", provider(origin + "/redirect")));
    await expectError(await post(redirect), 502, "GATEWAY_UPSTREAM_REDIRECT");
    assert.deepEqual(await reveal("redirect"), { id: "redirect", kind: "apiKey", configured: false, value: null });
    assert.deepEqual(paths, ["/chat/completions", "/different/chat/completions", "/redirect/chat/completions"]);
    const { adapters } = await app.call<{ adapters: ProviderAdapterInfo[] }>("gateways.adapters", {}, ui);
    const presets = ["dashscope", "bigmodel", "volcengine-ark", "minimax", "opencode-go"].map(id => adapters.find(row => row.id === id)!);
    assert.deepEqual(presets.map(p => [p.supportedProtocols, p.defaultAuthHeader, p.defaultAuthPrefix, p.capabilities.listModels]), [
      [["openai-chat", "openai-responses", "anthropic-messages"], "Authorization", "Bearer ", true],
      [["openai-chat", "anthropic-messages"], "Authorization", "Bearer ", true],
      [["openai-chat", "openai-responses", "anthropic-messages"], "Authorization", "Bearer ", true],
      [["openai-chat", "anthropic-messages"], "Authorization", "Bearer ", true],
      [["openai-chat", "openai-responses", "anthropic-messages"], "Authorization", "Bearer ", true],
    ]);
    const go = presets.at(-1)!;
    assert.equal(go.sharedAuthHeader, true);
    const goDoc = provider(origin + new URL(go.defaultUpstreamUrl!).pathname, { adapter: go.id, authMode: "api-key" });
    const session = (await app.save("go", goDoc, { apiKey })).headers?.["x-opencode-session"];
    assert.ok(session && /^[\da-f-]{36}$/i.test(session));
    const renamed = await app.save("go", { ...goDoc, name: "Renamed" });
    assert.deepEqual([go.defaultHeaders, renamed.headers?.["x-opencode-session"]], [{ "x-opencode-session": "" }, session]);
    await app.call("gateways.listModels", { id: "go" }, ui);
    await (await post((await app.issue(renamed)).endpoint)).json();
    assert.deepEqual(goRequests, ["/inference/go/v1/models", "/inference/go/openai/v1/chat/completions"].map(path => [path, "Bearer " + apiKey, session]));
  });

  test("W18-D2-01 a flat group honors an explicit route model and preserves default routing", async t => {
    const origin = await http(t, async (req, res) => {
      let body = "";
      for await (const part of req) body += part;
      json(res, { model: JSON.parse(body).model });
    });
    const app = await setup(t);
    await app.save("both", provider(origin));
    const routes = ["one", "two"].map(model => ({ gatewayId: "both", model }));
    const { endpoint } = await app.issue(await app.save("flat", group([], { routes, defaultModel: "alias" })));
    assert.deepEqual(endpoint.models?.map(m => m.id).sort(), ["alias", "one", "two"]);
    for (const model of ["two", "alias", undefined]) {
      assert.deepEqual(await (await post(endpoint, { model })).json(), { model: model === "two" ? "two" : "one" });
    }
  });

  test("W19-F7 an omitted flat-group model routes and bills like the declared default", async t => {
    const hits: string[][] = [];
    const origin = await http(t, async (req, res) => {
      let body = "";
      for await (const part of req) body += part;
      hits.push([req.url!.split("/")[1], JSON.parse(body).model]);
      json(res, { choices: [] });
    });
    const app = await setup(t);
    const routes = [{ gatewayId: "a", model: "pro" }, { gatewayId: "b", model: "lite" }];
    for (const { gatewayId } of routes) await app.save(gatewayId, provider(origin + "/" + gatewayId));
    const { endpoint } = await app.issue(await app.save("flat", group([], { routes, defaultModel: "lite" })));
    for (const body of [{}, { model: "lite" }]) await (await post(endpoint, body)).json();
    const { entries } = await app.call<GatewayUsageLedgerResult>("gateway.usage.ledger", {}, ui);
    assert.deepEqual(hits, [["b", "lite"], ["b", "lite"]]);
    assert.deepEqual(entries.map(e => [e.gatewayId, e.model, e.upstreamModel]), Array(2).fill(["b", "lite", "lite"]));
  });

  test("groups rotate routes, pin Responses turns and classify errors before failover", { timeout: 5000 }, async (t) => {
    let status = 503;
    let failOnce = false;
    let code = "invalid_request_error";
    const hits: string[] = [];
    const origin = await http(t, (req, res) => {
      const [, route, path] = req.url!.split("/");
      hits.push(route);
      if (route === "a" && failOnce) { failOnce = false; return json(res, { error: { message: "transient" } }, 503); }
      if (route === "a" && status === 402) return json(res, { error: { message: "out of credits" } }, 402);
      if (route === "a" && status === 400) return json(res, { error: { code } }, 400);
      json(res, path === "responses" ? { id: "resp_" + route } : { route }, route === "a" ? status : 200);
    });
    const app = await setup(t);
    for (const id of ["a", "b"]) await app.save(id, provider(origin + "/" + id));
    const { endpoint: directA } = await app.issue(await app.get("a"));
    failOnce = true;
    status = 200;
    assert.deepEqual(await (await post(directA)).json(), { route: "a" });
    assert.deepEqual([hits.splice(0), (await app.get("a")).health.status], [["a", "a"], "healthy"]);
    status = 503;
    const { endpoint: priority } = await app.issue(await app.save("priority", group(["a", "b"], { failover: { retryableStatuses: [401, 503] } })));
    for (const failures of [1, 2, 3]) {
      assert.deepEqual(await (await post(priority)).json(), { route: "b" });
      const { health } = await app.get("a");
      assert.equal(health.consecutiveFailures, failures);
      assert.equal(health.status, failures === 3 ? "cooldown" : "healthy");
      assert.deepEqual(hits.splice(0), ["a", "a", "a", "a", "b"]);
    }
    assert.deepEqual(await (await post(priority)).json(), { route: "b" });
    assert.deepEqual(hits.splice(0), ["b"]);
    // P0 #01: cooling primary with unready backup still probes primary instead of local 503.
    await app.save("unready", provider(origin + "/unready", { authMode: "api-key" }));
    const { endpoint: unreadyBackup } = await app.issue(await app.save("unready-backup", group(["a", "unready"])));
    status = 200;
    assert.deepEqual(await (await post(unreadyBackup)).json(), { route: "a" });
    assert.deepEqual([hits.splice(0), (await app.get("a")).health.status], [["a"], "healthy"]);
    // Bull #07: classification hard-blocks client_error (451) even if in retryableStatuses, while 429 still switches.
    const { endpoint: gated } = await app.issue(await app.save("gated", group(["a", "b"], { failover: { retryableStatuses: [451, 503] } })));
    status = 451;
    assert.equal((await post(gated)).status, 451);
    assert.deepEqual(hits.splice(0), ["a"]);
    status = 429;
    assert.deepEqual(await (await post(gated)).json(), { route: "b" });
    assert.deepEqual(hits.splice(0), ["a", "b"]);
    assert.equal((await app.get("a")).health.status, "cooldown");
    await app.call("gateways.resetHealth", { id: "priority" });
    status = 401;
    assert.equal((await post(priority)).status, 401);
    assert.equal((await app.get("a")).health.consecutiveFailures, 0);
    assert.deepEqual(hits.splice(0), ["a"]);
    status = 200;
    const strategy = "round-robin";
    const { endpoint: rotated } = await app.issue(await app.save("rotated", group(["a", "b"], { strategy })));
    for (const route of ["a", "b"]) assert.deepEqual(await (await post(rotated)).json(), { route });
    const protocol = "openai-responses";
    for (const id of ["a", "b"]) await app.save("responses-" + id, provider(origin + "/" + id, { protocol }));
    const { endpoint } = await app.issue(await app.save("affinity", group(["responses-a", "responses-b"], { protocol, strategy })));
    for (const body of [{ input: "first" }, { input: "next", previous_response_id: "resp_a" }])
      assert.deepEqual(await (await post(endpoint, body)).json(), { id: "resp_a" });
    status = 402;
    const follow = { input: "continue", previous_response_id: "resp_a" };
    assert.equal((await post(endpoint, follow)).status, 402);
    assert.equal((await post(endpoint, follow)).status, 402);
    status = 200;
    assert.deepEqual(await (await post(endpoint, follow)).json(), { id: "resp_a" });
    assert.equal((await app.get("responses-a")).health.status, "healthy");
    assert.deepEqual(hits.splice(0), ["a", "b", "a", "a", "a", "a", "a"]);

    const { endpoint: layered } = await app.issue(await app.save("layered", group(["responses-a", "a", "b"], { strategy })), undefined, "openai-chat");
    for (const route of ["a", "b"]) assert.deepEqual(await (await post(layered)).json(), { route });
    const { endpoint: smartLayered } = await app.issue(await app.save("smart-layered", group(["responses-a", "a"], { strategy: "smart-reset" })), undefined, "openai-chat");
    assert.deepEqual(await (await post(smartLayered)).json(), { route: "a" });
    assert.deepEqual(hits.splice(0), ["a", "b", "a"]);

    // Bull #10 & #17: bridged previous_response_id rejected 400 on mixed flat group (0 hits), and bridge 400 records diagnostic.
    const { endpoint: mixed } = await app.issue(await app.save("mixed", group(["a", "responses-b"])), undefined, "openai-responses");
    const firstMixed = await (await post(mixed, { input: "hi" })).json() as { id: string };
    assert.deepEqual(hits.splice(0), ["a"]);
    assert.equal((await post(mixed, { input: "next", previous_response_id: firstMixed.id })).status, 400);
    assert.deepEqual(hits.splice(0), []);
    const beforeDiags = (await app.call<{ diagnostics: unknown[] }>("gateway.status")).diagnostics.length;
    assert.equal((await post(mixed, { input: "hi", tools: [{ type: "web_search" }] })).status, 400);
    assert.equal((await app.call<{ diagnostics: unknown[] }>("gateway.status")).diagnostics.length, beforeDiags + 1);
    assert.deepEqual(hits.splice(0), []);

    status = 400;
    const routes = [{ gatewayId: "a" }, { gatewayId: "b" }];
    const catalog = group([], { virtualModels: [{ id: "assistant", routes }] });
    const { endpoint: virtual } = await app.issue(await app.save("catalog", catalog));
    await expectError(await post(virtual), 400, code);
    assert.deepEqual(hits.splice(0), ["a"]);
    code = "insufficient_quota";
    const response = await post(virtual);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { route: "b" });
    assert.deepEqual(hits, ["a", "b"]);
    assert.equal((await app.get("a")).health.status, "exhausted");
  });

  test("virtual models fail over before first output and bridge tool streams", { timeout: 12000 }, async (t) => {
    let dropFirstJson = false;
    const hits: string[] = [];
    const upstream = await http(t, async (req, res) => {
      hits.push(req.url!);
      if (req.url?.startsWith("/drop")) {
        if (dropFirstJson) { dropFirstJson = false; res.writeHead(200, { "content-type": "application/json" }); res.flushHeaders(); req.socket.destroy(); return; }
        return json(res, { id: "chatcmpl_1", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
      }
      if (req.url?.startsWith("/busy")) return json(res, { error: { message: "Rate limit" } }, 429);
      if (req.url?.startsWith("/slow")) return res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (!body.stream) return json(res, { type: "message", content: [{ type: "text", text: "好" }], model: body.model, stop_reason: "end_turn" });
      const frames = [
        { type: "message_start", message: { id: "msg_fixture", usage: { input_tokens: 2, cache_read_input_tokens: 3 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "好" } },
        { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "call_1", name: "lookup", input: {} } },
        { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"city":' } },
        { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"东京"}' } },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 4 } }, { type: "message_stop" },
      ];
      assert.equal(req.headers["x-api-key"], apiKey);
      assert.equal(body.model, "real-model");
      res.writeHead(200, { "content-type": "text/event-stream" }).end(frames.map((frame) => "data: " + JSON.stringify(frame) + "\n\n").join(""));
    });
    const app = await setup(t);
    await app.save("busy", provider(upstream + "/busy"));
    await app.save("slow", provider(upstream + "/slow", { timeoutMs: 5000 }));
    await app.save("ready", provider(upstream + "/ready", { protocol: "anthropic-messages", authMode: "api-key" }), { apiKey });
    const routes = [{ gatewayId: "busy" }, { gatewayId: "slow" }, { gatewayId: "ready", model: "real-model" }];
    const catalog = group([], { virtualModels: [{ id: "assistant", routes }, { id: "hidden", exposed: false, routes: routes.slice(-1) }] });
    const { endpoint } = await app.issue(await app.save("catalog", catalog));
    assert.deepEqual(endpoint.models, [{ id: "assistant" }]);
    await expectError(await post(endpoint, { model: "hidden" }), 404, "GATEWAY_MODEL_NOT_SUPPORTED");
    const answer = await post(endpoint, { stream: true, messages: [{ role: "user", content: "你好" }] });
    const wire = await answer.text();
    assert.equal(answer.status, 200);
    assert.deepEqual(hits, ["/busy/chat/completions", "/slow/chat/completions", "/ready/v1/messages"]);
    const frames = wire.split("\n\n").filter((frame) => frame.startsWith("data: {")).map((frame) => JSON.parse(frame.slice(6)));
    const choices = frames.flatMap((frame) => frame.choices), calls = choices.flatMap(({ delta }) => delta.tool_calls ?? []);
    assert.deepEqual([frames[0].model, choices.map(({ delta }) => delta.content ?? "").join("")], ["assistant", "好"]);
    assert.deepEqual([calls[0].function.name, JSON.parse(calls.map(({ function: fn }) => fn.arguments).join(""))], ["lookup", { city: "东京" }]);
    assert.equal(frames.at(-1).usage.prompt_tokens, 5);
    assert.equal(choices.at(-1).finish_reason, "tool_calls");
    assert.ok(wire.endsWith("data: [DONE]\n\n"));
    const document = group([], { virtualModels: [{ id: "assistant", routes: routes.slice(-1) }] });
    const checked = await app.call<GatewayTestResult>("gateways.test", { document, id: "catalog", protocol: "openai-chat" }, ui);
    assert.deepEqual(checked.groupResults?.map(({ upstreamProtocol, protocolBridged, modelUsed }) =>
      [upstreamProtocol, protocolBridged, modelUsed]), [["anthropic-messages", true, "real-model"]]);
    // Bull #08: bridged JSON pre-first-byte drop retries same route and recovers.
    await app.save("drop", provider(upstream + "/drop"));
    const { endpoint: dropEp } = await app.issue(await app.save("drop-g", group([], { virtualModels: [{ id: "v", routes: [{ gatewayId: "drop" }] }] })), undefined, "openai-responses");
    hits.length = 0;
    dropFirstJson = true;
    assert.equal((await post(dropEp, { model: "v", input: "hi", stream: false })).status, 200);
    assert.deepEqual(hits, ["/drop/chat/completions", "/drop/chat/completions"]);
  });

  test("W10-28 only official OpenAI Chat probes use max_completion_tokens", async t => {
    const bodies: Record<string, unknown>[] = [];
    routeFixtureHttps(t, await http(t, async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      bodies.push(JSON.parse(body));
      json(res, { id: "probe", choices: [{ message: { content: "OK" } }] });
    }));
    const app = await setup(t);
    for (const [host, protocol] of [["api.openai.com", "openai-chat"], ["compat.test", "openai-chat"], ["api.openai.com", "openai-responses"]]) {
      const document = provider("https://" + host + "/v1", { adapter: "openai", protocol, defaultModel: "o3", authMode: "api-key", proxy: { mode: "direct" } });
      await app.call("gateways.test", { document, apiKey }, ui);
    }
    assert.deepEqual(bodies.map(b => [b.max_tokens, b.max_completion_tokens, b.max_output_tokens]),
      [[undefined, 1, undefined], [1, undefined, undefined], [undefined, undefined, 16]]);
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  for (const protocol of ["openai-responses", "anthropic-messages"] as const) for (const stream of [false, true]) {
    test("W5-20/21 Chat tool history round trip to " + protocol + (stream ? " SSE" : " JSON"), async t => {
      const signature = "opaque+/==", reasoning = " thought\n continued ";
      const extra = { google: { thought_signature: signature } };
      const calls = ["a", "b"].map((id, n) => ({ id, type: "function", function: { name: "lookup", arguments: JSON.stringify({ n }) },
        ...(n === 0 && { extra_content: extra }) }));
      const message = { role: "assistant", content: "visible", reasoning_content: reasoning, tool_calls: calls };
      const attempts: unknown[] = [];
      const origin = await http(t, async (req, res) => {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw);
        if (body.messages.length > 1) {
          const assistant = body.messages[1];
          attempts.push(body.messages.slice(1));
          const ok = assistant.tool_calls[0].extra_content?.google?.thought_signature === signature &&
            assistant.reasoning_content === reasoning;
          return ok ? json(res, { choices: [{ message: { content: "accepted" }, finish_reason: "stop" }] })
            : json(res, { error: { message: "Missing tool context" } }, 400);
        }
        if (!stream) return json(res, { choices: [{ message, finish_reason: "tool_calls" }] });
        const delta = (value: unknown) => "data: " + JSON.stringify({ choices: [{ delta: value }] }) + "\n\n";
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(delta({ reasoning_content: " thought\n" }) + delta({ reasoning_content: " continued ", content: "visible" }));
        res.write(delta({ tool_calls: [{ index: 0, function: { name: "lookup", arguments: '{"n":' } }] }));
        res.write(delta({ tool_calls: [{ index: 0, id: "a", function: { arguments: "0}" } }, { ...calls[1], index: 1 }] }));
        res.end(delta({ tool_calls: [{ index: 0, extra_content: extra }] }) + "data: [DONE]\n\n");
      });
      const app = await setup(t), route = await app.save("tools", provider(origin));
      const { endpoint } = await app.issue(route, undefined, protocol);
      const responses = protocol === "openai-responses";
      const user = { role: "user", content: "question" };
      const send = async (ep: HarnessModelEndpoint, history: unknown[], session = "one", model = "fixture") => {
        const reply = await fetch(ep.baseUrl + (responses ? "/responses" : "/v1/messages"), {
          method: "POST", headers: { authorization: "Bearer " + ep.apiKey, "x-opencode-session": session },
          body: JSON.stringify({ model, stream: !history.length && stream, [responses ? "input" : "messages"]: [user, ...history] }),
        });
        const text = await reply.text();
        assert.ok(!text.includes(signature) && !text.includes("thought") && !text.includes("continued"));
        return { status: reply.status, text };
      };
      const first = await send(endpoint, []);
      assert.equal(first.status, 200);
      const frames = stream ? [...first.text.matchAll(/^data: (.+)$/gm)].map(m => JSON.parse(m[1])) : [];
      const result = stream ? frames.at(-1).response : JSON.parse(first.text);
      const blocks = responses ? result.output : !stream ? result.content :
        frames.filter(f => f.content_block).map(f => {
          const values = frames.filter(x => x.index === f.index && x.delta).map(x => x.delta.text ?? x.delta.partial_json).join("");
          return f.content_block.type === "text" ? { type: "text", text: values } : { ...f.content_block, input: JSON.parse(values) };
        });
      const ids = blocks.filter((b: { type: string }) => b.type === (responses ? "function_call" : "tool_use"))
        .map((b: { call_id?: string; id?: string }) => b.call_id ?? b.id);
      if (stream) assert.match(ids[0], /^call_/);
      else assert.equal(ids[0], "a");
      assert.deepEqual(ids.slice(1), ["b"]);
      const history = responses ? [...blocks, ...ids.map((call_id: string) => ({ type: "function_call_output", call_id, output: "ok" }))]
        : [{ role: "assistant", content: blocks },
          { role: "user", content: ids.map((tool_use_id: string) => ({ type: "tool_result", tool_use_id, content: "ok" })) }];
      const other = (await app.issue(route, undefined, protocol)).endpoint;
      assert.equal((await send(other, history)).status, 400);
      assert.equal((await send(endpoint, history, "two")).status, 400);
      assert.equal((await send(endpoint, history, "one", "other")).status, 400);
      assert.equal((await send(endpoint, history)).status, 200);
      assert.deepEqual(attempts.at(-1), [{ ...message, tool_calls: calls.map((call, i) => ({ ...call, id: ids[i] })) },
        ...ids.map((tool_call_id: string) => ({ role: "tool", tool_call_id, content: "ok" }))]);
      const audit = JSON.stringify(await app.call("gateway.status")) + await readFile(join(app.home, "usage-ledger.jsonl"), "utf8");
      for (const value of [signature, "continued", endpoint.apiKey]) assert.ok(!audit.includes(value));
    });
  }

  test("W5-20/21 failed tool streams never enter history and the 501st call evicts only the oldest", async t => {
    const call = (id: string) => ({ id, type: "function", function: { name: "f", arguments: "{}" },
      extra_content: { google: { thought_signature: "secret-" + id } } });
    const requests: string[] = [];
    const origin = await http(t, async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push(body);
      if (requests.length === 1) {
        const delta = { reasoning_content: "uncommitted", tool_calls: [call("failed")] };
        res.writeHead(200, { "content-type": "text/event-stream" });
        return res.end("data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\ndata: " +
          JSON.stringify({ error: { message: "interrupted" } }) + "\n\n");
      }
      const message = requests.length === 3 ? { tool_calls: Array.from({ length: 501 }, (_, i) => call("c" + i)) }
        : { content: "ok" };
      json(res, { choices: [{ message, finish_reason: message.tool_calls ? "tool_calls" : "stop" }] });
    });
    const app = await setup(t);
    const { endpoint } = await app.issue(await app.save("limited", provider(origin)), undefined, "openai-responses");
    const replay = (id: string) => ({ type: "function_call", call_id: id, name: "f", arguments: "{}" });
    assert.match(await (await post(endpoint, { input: "go", stream: true })).text(), /response.failed/);
    await (await post(endpoint, { input: [replay("failed")] })).text();
    assert.doesNotMatch(requests[1], /uncommitted|secret-failed/);
    await (await post(endpoint, { input: "batch" })).text();
    await (await post(endpoint, { input: ["c0", "c1", "c500"].map(replay) })).text();
    const assistant = JSON.parse(requests[3]).messages[0];
    assert.equal(assistant.reasoning_content, undefined);
    assert.deepEqual(assistant.tool_calls, [{ id: "c0", type: "function", function: call("c0").function }, call("c1"), call("c500")]);
  });

  for (const stream of [false, true]) {
    test("W5-20/21 generated IDs restore private fields and reused IDs cannot overwrite an earlier round, stream=" + stream, async t => {
      const requests: string[] = [];
      const origin = await http(t, async (req, res) => {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        requests.push(raw);
        const index = requests.length;
        const message = { reasoning_content: "private-" + index, tool_calls: [{
          ...(index > 2 && { id: "same" }), function: { name: "lookup", arguments: "{}" },
          extra_content: { google: { thought_signature: "signature-" + index } },
        }] };
        if (!stream) return json(res, { choices: [{ message, finish_reason: "tool_calls" }] });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end("data: " + JSON.stringify({ choices: [{ delta: message, finish_reason: "tool_calls" }] }) + "\n\ndata: [DONE]\n\n");
      });
      const app = await setup(t);
      const { endpoint } = await app.issue(await app.save("rounds", provider(origin)), undefined, "openai-responses");
      const send = async (input: unknown) => {
        const response = await post(endpoint, { input, stream });
        assert.equal(response.status, 200);
        const body = await response.text();
        assert.doesNotMatch(body, /private-|signature-/);
        return stream ? JSON.parse([...body.matchAll(/^data: (.+)$/gm)].at(-1)![1]).response.output[0] : JSON.parse(body).output[0];
      };
      const generated = await send("start");
      assert.match(generated.call_id, /^call_/);
      await send([generated]);
      await t.test("the generated ID is the lookup key", () => {
        assert.match(requests[1], /signature-1/);
        assert.match(requests[1], /private-1/);
      });
      const old = await send("old");
      const next = await send([old]);
      assert.match(requests[3], /signature-3/);
      await send([old, { type: "function_call_output", call_id: "same", output: "ok" }, next]);
      assert.doesNotMatch(requests[4], /signature-4|private-4/);
      await send([old]);
      assert.doesNotMatch(requests[5], /signature-5|private-5/);
    });
  }

  test("W5-20/21 an in-place gateway destination change isolates private Chat context", async t => {
    const requests: { path: string; raw: string }[] = [];
    const origin = await http(t, async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      requests.push({ path: req.url!, raw });
      const message = requests.length === 1 ? { reasoning_content: "old-thought", tool_calls: [
        { id: "dest", function: { name: "f", arguments: "{}" }, extra_content: { google: { thought_signature: "old-signature" } } },
      ] } : { content: "ok" };
      json(res, { choices: [{ message, finish_reason: message.tool_calls ? "tool_calls" : "stop" }] });
    });
    const app = await setup(t);
    const { endpoint } = await app.issue(await app.save("move", provider(origin + "/first")), undefined, "openai-responses");
    const input = (await (await post(endpoint, { input: "start" })).json() as { output: unknown[] }).output;
    await (await post(endpoint, { input })).text();
    assert.match(requests[1].raw, /old-signature/);
    assert.match(requests[1].raw, /old-thought/);
    await app.save("move", provider(origin + "/second"), { create: false });
    const reply = await post(endpoint, { input });
    assert.equal(reply.status, 200);
    await reply.text();
    assert.match(requests[1].path, /^\/first/);
    assert.match(requests[2].path, /^\/second/);
    assert.doesNotMatch(requests[2].raw, /old-signature|old-thought/);
  });
}

test("public virtual model cannot lose its last enabled route beside a healthy model", async t => {
  const app = await setup(t);
  await app.save("p", provider("https://provider.example/v1"));
  const good = { id: "good", routes: [{ gatewayId: "p" }] };
  const off = { id: "off", routes: [{ gatewayId: "p", enabled: false }] };
  const invalid = group([], { virtualModels: [good, off] });
  await assert.rejects(app.save("team", invalid), (e) => isVortexError(e) &&
    e.details?.code === "GATEWAY_GROUP_INVALID" && e.details.virtualModelIndex === 1 && e.details.modelId === off.id);
  await writeFile(join(app.home, "gateways", "team.json"), JSON.stringify(invalid));
  await assert.rejects(app.issue({ id: "team" }), (e) => isVortexError(e) &&
    e.details?.code === "GATEWAY_GROUP_NO_READY_ROUTE" && e.details.virtualModelIndex === 1 && e.details.modelId === off.id);
  const saved = await app.save("team", group([], { virtualModels: [good, { ...off, exposed: false }] }));
  assert.deepEqual((await app.issue(saved)).endpoint.models, [{ id: "good" }]);
});

test("renaming a public virtual model requires rebinding direct identities first", async t => {
  const app = await setup(t);
  await app.save("p", provider("https://provider.example/v1"));
  const save = (id: string) => app.save("team", group([], { virtualModels: [{ id, routes: [{ gatewayId: "p" }] }] }));
  await save("old");
  await writeResource(app.home, "identity", "worker", { name: "Worker", gateway: "team", model: "old" });
  await assert.rejects(save("new"), { code: "FAILED_PRECONDITION", details: {
    code: "GATEWAY_IN_USE", gatewayId: "team", references: [{ modelId: "old", identityId: "worker", name: "Worker" }],
  } });
  assert.equal((await app.get("team")).virtualModels?.[0].id, "old");
  await writeResource(app.home, "identity", "worker", { gateway: "other" });
  assert.equal((await save("new")).virtualModels?.[0].id, "new");
});
