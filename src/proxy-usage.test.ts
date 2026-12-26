import * as assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { GatewayUsageFeed, HarnessModelEndpoint } from "@hikoo-core/ai-law-contracts";
import { parseProxyImport } from "@hikoo-core/ai-tide-core/net";
import type { GatewayQuotaQueryResult, GatewayUsageLedgerResult, GatewayUsageSummary } from "./contract.js";
import { apiKey, http, json, loopback, post, provider, setup, ui } from "./gateway.test.js";
import { proxySecretKey, resolveSubscriptionRedirect, SettingsStore } from "./settings.js";
import { dispatchUpstreamRequest, readBoundedBody } from "./transport.js";

const auth = { proxyUsername: "fixture-proxy-user", proxyPassword: "fixture-proxy-pass" };
const basic = "Basic " + Buffer.from(auth.proxyUsername + ":" + auth.proxyPassword).toString("base64");

test("managed leases keep secretary and record dimensions in gateway buckets and ledger", async t => {
  const origin = await http(t, (_, res) => json(res, { usage: { prompt_tokens: 7, completion_tokens: 3 } }));
  const app = await setup(t);
  await app.save("provider", provider(origin));
  const core = { callerKind: "plugin", callerId: "vortex.core" } as const;
  for (const recordId of ["first-record", "second-record"]) {
    const { endpoint } = await app.call<{ endpoint: HarnessModelEndpoint }>("gateway.issueEndpoint",
      { gatewayId: "provider", targetId: "fixture", secretaryId: "helper", recordId }, core);
    assert.equal((await (await post(endpoint)).json() as { usage: { completion_tokens: number } }).usage.completion_tokens, 3);
  }
  const feed = await app.call<GatewayUsageFeed>("gateway.usage.feed", {}, core);
  assert.deepEqual(feed.buckets.map(row => [row.secretaryId, row.recordId, row.requests]),
    [["helper", "first-record", 1], ["helper", "second-record", 1]]);
  const query = { secretaryId: "helper", recordId: "first-record" };
  const [summary, ledger] = await Promise.all([
    app.call<GatewayUsageSummary>("gateway.usage.summary", query, ui),
    app.call<GatewayUsageLedgerResult>("gateway.usage.ledger", query, ui),
  ]);
  assert.deepEqual([summary.totals.totalTokens, summary.heatmap.reduce((sum, cell) => sum + cell.requests, 0)], [10, 1]);
  assert.deepEqual(ledger.entries.map(row => [row.secretaryId, row.recordId]), [["helper", "first-record"]]);
  await assert.rejects(app.call("gateway.usage.summary", query, { callerKind: "plugin", callerId: "fixture.other" }), { code: "FORBIDDEN" });
});

test("Vault-bound HTTP proxy authentication is split from proxy URLs and reused after address changes", { timeout: 5000 }, async (t) => {
  let directHits = 0;
  const origin = await http(t, (_, res) => { directHits++; json(res, {}); });
  const hits: Array<[string | undefined, string | undefined]> = [];
  const [proxy, nextProxy] = await Promise.all([false, true].map((moved) => http(t, (req, res) => {
    hits.push([req.url, req.headers["proxy-authorization"]]);
    json(res, req.url?.endsWith("/key") ? { limit_remaining: 20 } : { proxied: true, moved });
  })));
  const pasted = new URL(proxy);
  pasted.username = auth.proxyUsername;
  pasted.password = auth.proxyPassword;
  const app = await setup(t);
  const gateway = provider(origin, { authMode: "api-key", adapter: "openrouter" });
  const doc = { ...gateway, proxy: { mode: "custom", url: proxy } };
  const providerResult = { id: "custom", kind: "proxy" };
  const revealProvider = () => app.call("gateways.secret.reveal", providerResult, ui);
  const absent = { configured: false, username: null, password: null };
  assert.deepEqual(await revealProvider(), { ...providerResult, ...absent });
  const saved = await app.save("custom", { ...doc, proxy: { mode: "custom", url: pasted.href } }, { apiKey });
  const visibleAuth = { configured: true, username: auth.proxyUsername, password: auth.proxyPassword };
  assert.deepEqual(await revealProvider(), { ...providerResult, ...visibleAuth });
  const { endpoint: initial } = await app.issue(saved);
  assert.deepEqual(await (await post(initial)).json(), { proxied: true, moved: false });
  const moved = await app.save("custom", { ...doc, proxy: { mode: "custom", url: nextProxy } }, { apiKey });
  const { endpoint } = await app.issue(moved);
  assert.deepEqual(await (await post(endpoint)).json(), { proxied: true, moved: true });
  assert.deepEqual(hits.splice(0), Array.from({ length: 2 }, () => [origin + "/chat/completions", basic]));
  assert.ok(saved.proxyAuthConfigured);
  const disk = await readFile(join(app.home, "gateways", "custom.json"), "utf8");
  const feed = await app.call<GatewayUsageFeed>("gateway.usage.feed");
  assert.deepEqual(feed.recentLedger.map(row => [row.gatewayId, row.source, row.error]), [
    ["custom", "gateway", false], ["custom", "gateway", false],
  ]);
  const visible = JSON.stringify([await app.call("gateways.list"), await app.get("custom"), feed]) + disk;
  for (const plain of [apiKey, auth.proxyUsername, auth.proxyPassword, basic]) assert.ok(!visible.includes(plain));
  await app.save("local", gateway, { apiKey });
  await app.save("missing", gateway);
  assert.deepEqual(await (await post((await app.issue(await app.get("local"))).endpoint)).json(), {});
  const quotas = (ids: string[], refresh = false) => app.call<GatewayQuotaQueryResult>("gateways.quota.get", { ids, refresh });
  await assert.rejects(app.call("gateways.quota.get", { refresh: true }, { callerKind: "member", callerId: "fixture-member" }), { code: "FORBIDDEN" });
  assert.deepEqual([(await quotas(["custom"])).snapshots[0].state, hits], ["unknown", []]);
  const { snapshots } = await quotas(["custom", "local", "missing"], true);
  assert.deepEqual(snapshots.map(({ state }) => state), ["ok", "unknown", "unknown"]);
  assert.deepEqual({ hits, directHits }, { hits: [[origin + "/key", basic]], directHits: 2 });
  await app.call("gateways.delete", { id: "custom" });
  assert.equal(app.secrets.has(proxySecretKey("custom")), false);
  assert.equal((await post(endpoint)).status, 401);
});

test("SOCKS5h authenticates and uses the proxy to resolve the outbound hostname", { timeout: 5000 }, async (t) => {
  let downstream: Socket | undefined, completed: Promise<void> | undefined;
  const handshake = async (client: Socket) => {
    const read = async (length: number) => {
      let bytes: Buffer | null;
      while ((bytes = client.read(length)) === null) {
        assert.ok(!client.readableEnded, "Incomplete SOCKS5 request");
        await once(client, "readable");
      }
      return bytes;
    };
    const [version, methods] = await read(2);
    assert.ok(version === 5 && (await read(methods)).includes(2));
    client.write(Buffer.from([5, 2]));
    const [authVersion, userLength] = await read(2);
    const username = (await read(userLength)).toString();
    const password = (await read((await read(1))[0])).toString();
    assert.deepEqual([authVersion, username, password], [1, auth.proxyUsername, auth.proxyPassword]);
    client.write(Buffer.from([1, 0]));
    assert.deepEqual(Array.from(await read(4)), [5, 1, 0, 3]);
    assert.equal((await read((await read(1))[0])).toString(), "proxy-dns.invalid");
    assert.equal((await read(2)).readUInt16BE(), 8080);
    client.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
    await read(1);
    client.end("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\n\r\n{\"proxied\":true}");
  };
  const proxy = createServer((socket) => {
    downstream = socket;
    completed = handshake(socket);
    void completed.catch(() => socket.destroy());
  });
  await once(proxy.listen(0, loopback), "listening");
  t.after(() => new Promise<void>((done) => { downstream?.destroy(); proxy.close(() => done()); }));
  const url = "socks5h://" + loopback + ":" + (proxy.address() as AddressInfo).port;
  const response = await dispatchUpstreamRequest({
    url: "http://proxy-dns.invalid:8080",
    headers: new Headers(), timeoutMs: 2000, proxy: { mode: "custom", url, auth: {
      username: auth.proxyUsername, password: auth.proxyPassword,
    } },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse((await readBoundedBody(response, 1024)).text), { proxied: true });
  await completed;
});

test("Subscription redirects enforce destination checks and release each response before following", async () => {
  const start = "https://subscription.example.test/list/0";
  assert.equal(resolveSubscriptionRedirect(start, "../next").href, "https://subscription.example.test/next");
  for (const location of ["http://example.test", "https://u:p@example.test", "//localhost.", "//node.localhost",
    "//0.0.0.0", "//10.0.0.1", "//100.64.0.1", "//127.0.0.1", "//169.254.1.2", "//172.31.0.1", "//192.168.0.1",
    "//[::]", "//[::1]", "//[fdab::1]", "//[fe80::1]", "//[::ffff:127.0.0.1]", "//[::ffff:7f00:1]"])
    assert.throws(() => resolveSubscriptionRedirect(start, location), { code: "UNAVAILABLE" });
  let requested = 0, destroyed = 0;
  const settings = new SettingsStore({
    async callCapability<T>() { assert.equal(requested, destroyed); return { mode: "direct" } as T; },
    listCapabilities: () => [], listCapabilityProviders: () => [], emitEvent() {}, onEvent: () => () => undefined,
  }, async ({ url }) => {
    assert.equal(url, start.slice(0, -1) + requested++);
    return { status: 308, ok: false, headers: new Headers({ location: String(requested) }), decompressed: false,
      body: Readable.from([]), destroy() { destroyed++; } };
  });
  await assert.rejects(settings.importNetworkNodes({ url: start }), { code: "UNAVAILABLE", message: /Too many/ });
  assert.deepEqual([requested, destroyed], [6, 6]);
});

test("W2-30 Base64 JSON and YAML subscriptions reach the parser even when only TLS SOCKS5 is present", async t => {
  const settings = new SettingsStore({
    async callCapability<T>(_capability: string, method: string, input?: Record<string, unknown>) {
      assert.equal(method, "network.nodes.importParse");
      const { nodes, skippedUnsupported } = parseProxyImport(String(input?.raw));
      return { nodes: nodes.map(({ node }) => node), skippedUnsupported } as T;
    },
    listCapabilities: () => [], listCapabilityProviders: () => [], emitEvent() {}, onEvent: () => () => undefined,
  });
  const password = "fixture-node-secret";
  for (const key of ["proxies", "nodes", "listeners"]) {
    const node = { type: key === "listeners" ? "socks" : "socks5", server: "proxy.example.test", port: 1080, username: "fixture", password };
    const item = JSON.stringify({ ...node, tls: true });
    for (const doc of [JSON.stringify({ [key]: [{ ...node, tls: true }] }), key + ":\n  - " + item, "{" + key + ": [" + item + "]}"]) {
      const actual = await settings.importNetworkNodes({ raw: Buffer.from(doc).toString("base64") });
      t.diagnostic(`${key} skipped ${JSON.stringify(actual.skippedUnsupported)}`);
      assert.deepEqual(actual.nodes, []);
      assert.deepEqual(actual.skippedUnsupported.map(row => row.reasonCode), ["KERNEL_PROTOCOL_UNSUPPORTED"]);
      assert.doesNotMatch(JSON.stringify(actual), new RegExp(password));
    }
    const plain = await settings.importNetworkNodes({ raw: Buffer.from(JSON.stringify({ [key]: [{ ...node, tls: false }] })).toString("base64") });
    assert.equal(plain.nodes.length, 1);
    assert.deepEqual(plain.skippedUnsupported, []);
  }
});
