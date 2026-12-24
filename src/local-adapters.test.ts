import * as assert from "node:assert/strict";
import { promises as dns, type LookupAddress } from "node:dns";
import { chmod, link, mkdir, mkdtemp, open, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { validateGateway, type ProviderGateway } from "@hikoo-core/ai-scroll-spec";
import type { EgressPreset, GatewayModelListResult, GatewayQuotaQueryResult, GatewayTestResult,
  LocalAdapterIssue, LocalAdapterRecord, ProviderAdapterInfo } from "./contract.js";
import { apiKey, group, http, json, post, provider, routeFixtureHttps, setup, ui } from "./gateway.test.js";
import { LocalAdapterStore } from "./local-adapters.js";

const doc = { specVersion: "1", name: "Local fixture", supportedProtocols: ["openai-chat"] };
const query = { endpoint: "/balance", remainingPath: "account.remaining", unit: "usd" };

async function tempHome(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "gate-adapter-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

test("the adapter store writes privately and atomically, and isolates unsafe or malformed files", async t => {
  const home = await tempHome(t);
  const dir = join(home, "provider-adapters"), path = join(dir, "local.json");
  const store = new LocalAdapterStore(home);
  await store.load();
  const first = store.save("local", doc, true);
  const duplicate = assert.rejects(store.save("local", doc, true), { code: "ALREADY_EXISTS" });
  await Promise.all([first, duplicate]);
  // Windows stat does not report POSIX owner-only permissions.
  if (process.platform !== "win32") assert.equal((await stat(dir)).mode & 0o777, 0o700);

  // Windows NTFS refuses atomic rename over a target file with an open handle.
  if (process.platform === "win32") {
    await store.save("local", { ...doc, name: "Edited" }, false);
  } else {
    const old = await open(path);
    try {
      await store.save("local", { ...doc, name: "Edited" }, false);
      assert.equal(JSON.parse(await old.readFile("utf8")).name, doc.name);
      assert.equal((await stat(path)).mode & 0o777, 0o600);
    } finally { await old.close(); }
  }

  const ignored = join(dir, ".pending.tmp");
  await Promise.all([
    writeFile(ignored, "ignored"), mkdir(join(dir, "directory.json")),
    writeFile(join(dir, "bad.json"), "fixture private text"),
    writeFile(join(dir, "UPPER.json"), JSON.stringify({ ...doc, id: "upper" })),
    writeFile(join(dir, "mismatch.json"), JSON.stringify({ ...doc, id: "other" })),
    writeFile(join(dir, "channel-telegram.json"), JSON.stringify({ ...doc, id: "channel-telegram" })),
    writeFile(join(dir, "size.json"), Buffer.alloc(64 * 1024 + 1)),
    symlink(path, join(dir, "symbolic.json")), link(path, join(dir, "hardlink.json")),
    store.save("another", doc, true),
  ]);
  const restarted = new LocalAdapterStore(home);
  await restarted.load();
  assert.deepEqual(restarted.list().map(({ info }) => info.id), ["another"]);
  const issues = restarted.listIssues();
  assert.deepEqual(Object.fromEntries(issues.map(({ file, code }) => [file, code])), {
    "UPPER.json": "INVALID_SCHEMA", "bad.json": "INVALID_JSON", "channel-telegram.json": "BUILTIN_CONFLICT", "directory.json": "UNSAFE_FILE",
    "hardlink.json": "UNSAFE_FILE", "local.json": "UNSAFE_FILE", "mismatch.json": "ID_MISMATCH", "size.json": "UNSAFE_FILE", "symbolic.json": "UNSAFE_FILE",
  });
  assert.equal(issues.find(issue => issue.file === "UPPER.json")?.id, "");
  assert.doesNotMatch(JSON.stringify(issues), /fixture private text/);
  await assert.rejects(restarted.save("symbolic", doc), { code: "FAILED_PRECONDITION" });
  await assert.rejects(restarted.delete("symbolic"), { code: "FAILED_PRECONDITION" });
  assert.equal(JSON.parse(await readFile(path, "utf8")).name, "Edited");
  await rm(join(dir, "hardlink.json"));
  await restarted.reload();
  assert.deepEqual(restarted.list().map(({ info }) => info.id), ["another", "local"]);
  assert.equal(restarted.get("local")?.document.name, "Edited");
  await restarted.delete("local");
  await assert.rejects(restarted.delete("local"), { code: "NOT_FOUND" });
  await assert.rejects(restarted.save("local", doc, false), { code: "NOT_FOUND" });

  const unsafeHome = join(home, "unsafe-home");
  await mkdir(unsafeHome);
  await symlink(dir, join(unsafeHome, "provider-adapters"));
  const unsafeStore = new LocalAdapterStore(unsafeHome);
  await unsafeStore.load();
  assert.equal(unsafeStore.listIssues()[0]?.code, "UNSAFE_FILE");
  await assert.rejects(unsafeStore.save("local", doc), { code: "FAILED_PRECONDITION" });
  await assert.rejects(unsafeStore.delete("another"), { code: "FAILED_PRECONDITION" });
});

test("an unsafe adapter directory is reported while the plugin and built-in adapters stay available", async t => {
  const app = await setup(t);
  const path = join(app.home, "provider-adapters"), outside = await tempHome(t);
  const marker = join(outside, "outside.json");
  await writeFile(marker, JSON.stringify({ ...doc, id: "outside" }));
  const assertFallback = async (code: LocalAdapterIssue["code"]) => {
    await app.restart();
    const result = await app.call<{ adapters: ProviderAdapterInfo[]; localIssues: LocalAdapterIssue[] }>("gateways.adapters", {}, ui);
    assert.ok(result.adapters.some(adapter => adapter.source === "builtin"));
    assert.equal(result.adapters.some(adapter => adapter.id === "outside"), false);
    assert.equal(result.localIssues[0]?.file, "provider-adapters");
    assert.equal(result.localIssues[0]?.code, code);
    await assert.rejects(app.call("gateways.adapters.save", { id: "outside", document: doc }, ui));
    await assert.rejects(app.call("gateways.adapters.delete", { id: "outside" }, ui));
  };
  await writeFile(path, "ordinary file");
  await assertFallback("UNSAFE_FILE");
  await rm(path);
  await symlink(outside, path);
  await assertFallback("UNSAFE_FILE");
  assert.equal(JSON.parse(await readFile(marker, "utf8")).id, "outside");
  // Windows has neither getuid() nor the POSIX mode bits used to deny directory reads.
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    await rm(path);
    await mkdir(path, { mode: 0o300 });
    try { await assertFallback("READ_FAILED"); }
    finally { await chmod(path, 0o700); }
  }
});

test("the declaration rejects secrets, transport headers, unsafe paths and reserved IDs", async t => {
  const store = new LocalAdapterStore(await tempHome(t));
  for (const [name, fields] of Object.entries({
    secret: { apiKey: "private" },
    nestedSecret: { regionalEndpoints: [{ management_key: "private" }] },
    authorization: { defaultHeaders: { Authorization: "private" } },
    cookie: { defaultHeaders: { cooKie: "private" } },
    customAuth: { defaultAuthHeader: "x-gateway-key", defaultHeaders: { "X-Gateway-Key": "private" } },
    transport: { defaultAuthHeader: "Host" },
    duplicateHeader: { defaultHeaders: { "X-Test": "one", "x-test": "two" } },
    unsupported: { protocolUpstreamUrls: { "openai-responses": "https://provider.example/v1" } },
    unrecognizedProtocol: { protocolUpstreamUrls: { "openai": "https://provider.example/v1" } },
    credentialUrl: { defaultUpstreamUrl: "https://fixture:password@provider.example/v1" },
    queryUrl: { defaultUpstreamUrl: "https://provider.example/v1?" },
    modelPath: { models: { enabled: true, path: "/models/%2e%2E/private" } },
    quotaMode: { quotaMode: "manual-only", quotaQuery: query },
    privateQuota: { quotaMode: "balance-api", quotaQuery: { ...query, endpoint: "https://127.0.0.1/balance" } },
    externalRelative: { quotaMode: "balance-api", quotaQuery: { ...query, endpoint: "/\\provider.example/balance" } },
    objectPath: { quotaMode: "balance-api", quotaQuery: { ...query, remainingPath: "account.constructor.remaining" } },
    wildcard: { egressDomains: ["*.com"] },
    unknown: { script: "invalid" },
  })) {
    await assert.rejects(store.save("custom", { ...doc, ...fields }), { code: "INVALID_ARGUMENT" }, name);
  }
  await assert.rejects(store.save("custom", { ...doc, defaultHeaders: JSON.parse('{"__proto__":"fixture"}') }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(store.save("custom", { ...doc, id: "other" }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(store.save("../escape", doc), { code: "INVALID_ARGUMENT" });
  for (const id of ["openai", "channel-telegram"]) await assert.rejects(store.save(id, doc), { code: "ALREADY_EXISTS" });
});

test("declarative model plans respect the gateway protocol and quota paths read only object properties", async t => {
  const store = new LocalAdapterStore(await tempHome(t));
  const adapter = await store.save("local", { ...doc, supportedProtocols: ["anthropic-messages"], quotaMode: "balance-api",
    quotaQuery: { ...query, endpoint: "https://billing.provider.example/check", method: "POST", remainingPath: "account.0.remaining", unit: "percent" } });
  const gateway = validateGateway("provider", provider("https://provider.example/api", { protocol: "anthropic-messages" })) as ProviderGateway;
  assert.deepEqual(await adapter.planListModels(gateway, "page+2"), {
    method: "GET", url: "https://provider.example/api/v1/models?after_id=page%2B2", includeAuth: true,
  });
  assert.deepEqual(await adapter.parseModels(gateway, { status: 200, headers: {}, body: '{"data":[{"id":"fixture"}],"has_more":true,"last_id":"next"}' }),
    { models: [{ id: "fixture" }], nextCursor: "next" });
  assert.deepEqual(await adapter.planQuotaQuery!(gateway), { method: "POST", url: "https://billing.provider.example/check", includeAuth: false });
  assert.equal((await adapter.planQuotaQuery!({ ...gateway, upstreamUrl: "https://billing.provider.example/api" }))?.includeAuth, true);
  const balance = (account: unknown) => adapter.parseQuota!(gateway, { status: 200, headers: {}, body: JSON.stringify({ account }) });
  assert.deepEqual(await balance({ 0: { remaining: 15 } }), { state: "low", remaining: 15, unit: "percent" });
  assert.deepEqual(await balance([{ remaining: 15 }]), { state: "unknown", errorKind: "parse" });
});

test("absolute quota queries validate every address, pin the direct lookup and omit cross-origin credentials", async t => {
  const seen: IncomingHttpHeaders[] = [];
  const origin = await http(t, (req, res) => {
    seen.push(req.headers);
    json(res, { account: { remaining: 8 } });
  });
  let pinned: string[] = [];
  routeFixtureHttps(t, origin, ({ lookup }) => {
    assert.ok(lookup);
    lookup("billing.provider.example", { all: true }, (error, addresses) => {
      assert.ifError(error);
      pinned = (addresses as LookupAddress[]).map(({ address }) => address);
    });
  });
  const publicAddresses = [{ address: "8.8.8.8", family: 4 }, { address: "2606:4700::1111", family: 6 }];
  let answers = publicAddresses;
  const resolved: string[] = [];
  t.mock.method(dns, "lookup", async (host: string, options?: unknown) => {
    assert.deepEqual(options, { all: true });
    resolved.push(host);
    return answers;
  });
  const app = await setup(t);
  await app.call("gateways.adapters.save", { id: "custom", document: { ...doc, quotaMode: "balance-api",
    quotaQuery: { ...query, endpoint: "https://billing.provider.example/balance" } } }, ui);
  const gateway = provider("https://provider.example/v1", { adapter: "custom", authMode: "api-key", headers: { "X-Private": "private" } });
  const quota = async () => (await app.call<GatewayQuotaQueryResult>("gateways.quota.get", { ids: ["fixture"], refresh: true })).snapshots[0];
  for (const proxy of [{ mode: "direct" }, { mode: "custom", url: origin }]) {
    answers = [...publicAddresses, proxy.mode === "direct" ? { address: "fd00::1", family: 6 } : { address: "192.168.0.1", family: 4 }];
    await app.save("fixture", { ...gateway, proxy }, { apiKey });
    assert.match((await quota()).message ?? "", /only to public addresses/);
  }
  assert.equal(seen.length, 0);
  await app.save("fixture", { ...gateway, proxy: { mode: "direct" } }, { apiKey });
  answers = publicAddresses;
  assert.equal((await quota()).remaining, 8);
  assert.deepEqual(pinned, [publicAddresses[0].address]);
  assert.equal(seen[0]?.host, "billing.provider.example");
  assert.equal(seen[0]?.authorization, undefined);
  assert.equal(seen[0]?.["x-private"], undefined);
  assert.deepEqual(resolved, Array(3).fill("billing.provider.example"));
});

test("saving or deleting an adapter lets a previously exhausted provider route again", async t => {
  let reject = true;
  const origin = await http(t, (_req, res) => {
    if (reject) return json(res, { error: { code: "insufficient_quota" } }, 429);
    json(res, {});
  });
  const app = await setup(t);
  const save = () => app.call("gateways.adapters.save", { id: "local", document: doc }, ui);
  await save();
  await app.save("provider", provider(origin, { adapter: "local" }));
  const { endpoint } = await app.issue(await app.save("group", group(["provider"])));
  for (const edit of [save, () => app.call("gateways.adapters.delete", { id: "local" }, ui)]) {
    reject = true;
    await post(endpoint);
    assert.equal((await app.get("provider")).health.status, "exhausted");
    assert.equal((await post(endpoint)).status, 429);
    await edit();
    assert.equal((await app.get("provider")).health.status, "healthy");
    reject = false;
    assert.equal((await post(endpoint)).status, 200);
  }
});

test("quota checks accept a hostname through Clash Fake-IP and reject Fake-IP literals and private DNS answers", async t => {
  let addresses: LookupAddress[] = [{ address: "198.18.0.45", family: 4 }];
  t.mock.method(dns, "lookup", async () => addresses);
  const store = new LocalAdapterStore(await tempHome(t));
  const url = "https://billing.provider.example/check";
  const adapter = await store.save("local", { ...doc, quotaMode: "balance-api", quotaQuery: { ...query, endpoint: url } });
  await assert.rejects(adapter.resolveQuotaLookup!("https://198.18.0.45/check"), { code: "INVALID_ARGUMENT" });
  const lookup = await adapter.resolveQuotaLookup!(url);
  lookup("billing.provider.example", { all: true }, (error, found) => {
    assert.ifError(error);
    assert.deepEqual(found, addresses);
  });
  for (const address of ["10.0.0.1", "127.0.0.1", "192.168.0.1", "169.254.0.1", "100.64.0.1"]) {
    addresses = [{ address: "198.18.0.45", family: 4 }, { address, family: 4 }];
    await assert.rejects(adapter.resolveQuotaLookup!(url), { code: "INVALID_ARGUMENT" });
  }
});

test("local adapter RPCs manage references, model tests, quotas and fallback after deletion", { timeout: 5000 }, async t => {
  const paths: string[] = [];
  const origin = await http(t, (req, res) => {
    paths.push(`${req.method} ${req.url}`);
    if (req.headers["x-provider-key"] !== apiKey) return json(res, {}, 401);
    if (req.url?.startsWith("/balance")) return json(res, { account: { remaining: "0.75", limit: 8 } });
    return json(res, { data: [{ id: "fixture" }] });
  });
  const app = await setup(t, {
    id: "collision", capabilities: {}, methods: {}, egress: { categoryId: "channel-telegram", label: "Collision", domains: ["plugin.example"] },
  });
  const list = () => app.call<{ adapters: ProviderAdapterInfo[]; egressPresets: EgressPreset[]; localIssues: LocalAdapterIssue[] }>("gateways.adapters", {}, ui);
  const save = (id: string, document: unknown, create?: boolean) => app.call<{ adapter: LocalAdapterRecord }>("gateways.adapters.save", { id, document, create }, ui);
  const initial = await list();
  assert.equal(initial.adapters.find(({ id }) => id === "openai")?.source, "builtin");
  assert.equal(initial.adapters.find(({ id }) => id === "collision")?.source, "plugin");
  assert.deepEqual(initial.egressPresets.find(({ categoryId }) => categoryId === "channel-telegram")?.domains, ["api.telegram.org"]);
  await save("collision", doc, true);

  const id = "custom", gatewayId = "uses-custom", gatewayName = "Fixture Gateway";
  const declaration = { ...doc, description: "Local settings", models: { enabled: true, path: "/catalog" },
    consoleUrl: "https://provider.example/console", quotaMode: "balance-api", quotaQuery: { ...query, limitPath: "account.limit" },
    egressDomains: ["API.Provider.Example", "api.provider.example", "*.provider.example", "[::1]"] };
  const { adapter } = await save(id, declaration, true);
  assert.deepEqual(adapter.referencedBy, []);
  assert.equal(adapter.document.id, id);
  assert.deepEqual(adapter.info.egress?.domains, ["api.provider.example", "*.provider.example", "::1"]);
  const dir = join(app.home, "provider-adapters");
  await writeFile(join(dir, `${id}.json`), JSON.stringify({ ...adapter.document, name: "Revised on disk" }));
  await writeFile(join(dir, "damaged.json"), "invalid JSON");
  const updated = await list();
  assert.deepEqual(updated.adapters.filter(row => row.id === "collision").map(row => row.source), ["local"]);
  assert.equal(updated.adapters.find(row => row.id === id)?.description, declaration.description);
  assert.equal(updated.egressPresets.find(row => row.categoryId === id)?.label, "Revised on disk");
  assert.equal(updated.localIssues.find(issue => issue.id === "damaged")?.code, "INVALID_JSON");

  const gateway = await app.save(gatewayId, provider(origin + "/api", {
    adapter: id, authMode: "api-key", authHeader: "X-Provider-Key", name: gatewayName, defaultModel: undefined,
  }), { apiKey });
  const referencedBy = [{ id: gatewayId, name: gatewayName }];
  await assert.rejects(app.call("gateways.adapters.listLocal", {}, { callerKind: "plugin", callerId: "fixture.other" }), { code: "FORBIDDEN" });
  const local = await app.call<{ adapters: LocalAdapterRecord[]; issues: LocalAdapterIssue[] }>("gateways.adapters.listLocal", {}, ui);
  assert.deepEqual(local.adapters.find(row => row.document.id === id)?.referencedBy, referencedBy);
  assert.deepEqual(local.issues, updated.localIssues);
  const probe = () => app.call<GatewayTestResult>("gateways.test", { document: gateway.document, id: gatewayId }, ui);
  const models = () => app.call<GatewayModelListResult>("gateways.listModels", { id: gatewayId }, ui);
  const quota = async (refresh = false) => (await app.call<GatewayQuotaQueryResult>("gateways.quota.get", { ids: [gatewayId], refresh })).snapshots[0];

  const checked = await probe();
  assert.deepEqual([checked.ok, checked.authVerified, checked.verificationMode], [true, true, "models-auth"]);
  assert.equal((await models()).models[0]?.id, "fixture");
  const balance = await quota(true);
  assert.deepEqual([balance.state, balance.remaining, balance.limit], ["low", 0.75, 8]);
  assert.deepEqual(paths, ["GET /api/catalog", "GET /api/catalog", "GET /api/catalog", "GET /balance"]);

  const { adapter: edited } = await save(id, { ...declaration, models: { enabled: false }, quotaMode: "manual-only", quotaQuery: undefined }, false);
  assert.deepEqual(edited.referencedBy, referencedBy);
  const manual = await quota();
  assert.deepEqual([manual.state, manual.consoleUrl], ["unsupported", declaration.consoleUrl]);
  assert.equal((await probe()).errorCode, "MODEL_REQUIRED");

  assert.deepEqual(await app.call("gateways.adapters.delete", { id }, ui), { removed: true, id, referencedBy });
  assert.equal((await models()).errorCode, "ADAPTER_NOT_FOUND");
  assert.equal((await quota(true)).state, "unknown");
  assert.equal((await probe()).testedUrl, origin + "/api/models");
  const { endpoint } = await app.issue(gateway);
  assert.equal((await post(endpoint, { model: "fixture" })).status, 200);
});
