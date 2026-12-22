import * as assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { failedPrecondition, type NetworkRoutingConfig } from "@hikoo-core/ai-law-contracts";
import { validateNetworkRoutingSave } from "@hikoo-core/ai-scroll-spec";
import { setup, ui } from "./gateway.test.js";
import type {
  ProxyImportCommitResult,
  ProxyImportPreviewResult,
  GatewayRuntimeStatus,
  ProxyKernelStatus,
  StandardProxyProtocol,
} from "./contract.js";

const FAKE_UUID = "00000000-0000-4000-8000-000000000001";

const SAMPLE_KERNEL: ProxyKernelStatus = {
  kernel: "xray-core",
  license: "MPL-2.0",
  repositoryUrl: "https://github.com/XTLS/Xray-core",
  pinnedVersion: "v26.11.9",
  installed: true,
  state: "stopped",
  source: "managed",
  version: "26.11.9",
  binaryPath: "/tmp/hikoo-test/kernels/xray/xray",
  managedBinaryPath: "/tmp/hikoo-test/kernels/xray/xray",
  customBinaryPath: null,
  activeNodeIds: [],
  pid: null,
  lastError: null,
};

test("routing save validates and forwards the host egress policy without a listener change", async t => {
  const calls: Record<string, unknown>[] = [];
  const app = await setup(t, undefined, {
    subscriptionAuthorized: () => false,
    handle: (_capability, method, params) => {
      assert.equal(method, "network.routing.save");
      calls.push(params);
      return validateNetworkRoutingSave(params).config;
    },
  });
  const config = { specVersion: "1", nodes: [], rules: [], defaultNodeId: "system",
    defaultEgressMode: "offline", allowedDomains: ["example.org"], blockedDomains: ["blocked.example.org"] };
  await assert.rejects(app.call("gateway.network.routing.save", { ...config, defaultEgressMode: "unknown" }, ui),
    { code: "INVALID_ARGUMENT" });
  assert.equal(calls.length, 0);
  const saved = await app.call<NetworkRoutingConfig>("gateway.network.routing.save", { config }, ui);
  assert.deepEqual(calls, [{ config }]);
  assert.deepEqual([saved.defaultEgressMode, saved.allowedDomains, saved.blockedDomains],
    [config.defaultEgressMode, config.allowedDomains, config.blockedDomains]);
});

test("routing save switches the listener only after the Core save succeeds", async t => {
  const reservation = createServer();
  await once(reservation.listen(0, "127.0.0.1"), "listening");
  const address = reservation.address();
  assert.ok(address && typeof address === "object");
  const listenPort = address.port;
  const config = { specVersion: "1", nodes: [{ id: "node", name: "Proxy", protocol: "http", host: "proxy.example", port: 8080 }],
    rules: [], defaultNodeId: "direct" };
  const nodeAuth = { node: { password: "fixture password" } }, nodeUserTags = { node: [" saved ", "saved"] };
  let rejectSave = true;
  const calls: Record<string, unknown>[] = [];
  const app = await setup(t, undefined, {
    subscriptionAuthorized: () => false,
    handle: (_capability, method, params) => {
      assert.equal(method, "network.routing.save");
      calls.push(params);
      if (rejectSave) throw failedPrecondition("Fixture Core publication failed.");
      const parsed = validateNetworkRoutingSave(params);
      return { ...parsed.config, nodes: parsed.config.nodes.map(node => ({ ...node, hasAuth: parsed.nodeAuth.has(node.id) })),
        ...(parsed.nodeUserTags && { nodeUserTags: Object.fromEntries(parsed.nodeUserTags) }) };
    },
  });
  const status = () => app.call<GatewayRuntimeStatus>("gateway.status");
  const before = await status(), file = join(app.home, "proxy-settings.json");
  const save = () => app.call<NetworkRoutingConfig & { listenPort: number; nodeUserTags: Record<string, string[]> }>(
    "gateway.network.routing.save", { ...config, nodeAuth, nodeUserTags, listenPort }, ui);
  try {
    await assert.rejects(save(), { details: { code: "PORT_IN_USE" } });
    assert.deepEqual(calls, []);
  } finally {
    await new Promise<void>(resolve => reservation.close(() => resolve()));
  }
  await assert.rejects(save(), /Core publication failed/);
  assert.equal((await status()).actualPort, before.actualPort);
  await assert.rejects(readFile(file), { code: "ENOENT" });
  rejectSave = false;
  const saved = await save();
  assert.deepEqual(calls, [{ ...config, nodeAuth, nodeUserTags }, { ...config, nodeAuth, nodeUserTags }]);
  assert.deepEqual([saved.listenPort, saved.nodeUserTags, saved.nodes[0].hasAuth], [listenPort, { node: ["saved"] }, true]);
  assert.equal((await status()).actualPort, listenPort);
  assert.equal(JSON.parse(await readFile(file, "utf8")).listenPort, listenPort);
});

test("gateway.network.kernel.* and importParse/importCommit/setAuth bridge RPCs enforce access and forward payloads", async (t) => {
  const calls: Array<{ method: string; input: Record<string, unknown> }> = [];
  const app = await setup(t, undefined, {
    subscriptionAuthorized: () => false,
    handle: (_cap, method, input) => {
      calls.push({ method, input });
      if (method === "network.kernel.status" || method === "network.kernel.install") return SAMPLE_KERNEL;
      if (method === "network.kernel.uninstall") {
        return { ...SAMPLE_KERNEL, installed: false, state: "missing", source: "none", version: null, binaryPath: null };
      }
      if (method === "network.nodes.importParse") {
        const protocol: StandardProxyProtocol = input.defaultFourPartProtocol === "socks5" ? "socks5h" : "http";
        return {
          importToken: "tok-demo-1",
          nodes: [{
            candidateId: "cand-1",
            node: {
              id: "proxy-demo1",
              name: "198.51.100.10:6011",
              protocol,
              host: "198.51.100.10",
              port: 6011,
              hasAuth: true,
              enabled: true,
            },
            hasSecret: true,
            fourPart: true,
          }],
          skippedUnsupported: [],
        } satisfies ProxyImportPreviewResult;
      }
      if (method === "network.nodes.importCommit") {
        return {
          config: { specVersion: "1", nodes: [], rules: [], defaultNodeId: "system" },
          importedIds: ["proxy-demo1"],
        } satisfies ProxyImportCommitResult;
      }
      if (method === "network.nodes.setAuth") return { nodeId: input.nodeId, hasAuth: true };
      if (method === "network.nodes.revealSecret") {
        return { nodeId: input.nodeId, hasAuth: true, username: null, password: null, uuid: FAKE_UUID };
      }
      throw new Error("Unexpected method: " + method);
    },
  });

  const status = await app.call<ProxyKernelStatus>("gateway.network.kernel.status", {}, ui);
  assert.equal(status.version, "26.11.9");
  await app.call("gateway.network.kernel.install", { mode: "local", binaryPath: "/opt/homebrew/bin/xray" }, ui);
  await app.call("gateway.network.kernel.uninstall", {}, ui);

  const preview = await app.call<ProxyImportPreviewResult>(
    "gateway.network.nodes.importParse",
    { raw: "198.51.100.10:6011:demo_user:demo-pass-placeholder", defaultFourPartProtocol: "socks5" },
    ui,
  );
  assert.equal(preview.importToken, "tok-demo-1");
  assert.equal(preview.nodes[0].node.protocol, "socks5h");

  const committed = await app.call<ProxyImportCommitResult>(
    "gateway.network.nodes.importCommit",
    { importToken: preview.importToken, items: [{ candidateId: "cand-1", protocol: "http" }] },
    ui,
  );
  assert.deepEqual(committed.importedIds, ["proxy-demo1"]);

  await app.call("gateway.network.nodes.setAuth", { nodeId: "vless-demo", uuid: FAKE_UUID }, ui);
  const revealed = await app.call<{ configured: boolean; uuid: string | null }>(
    "gateway.network.nodes.revealSecret",
    { nodeId: "vless-demo" },
    ui,
  );
  assert.deepEqual([revealed.configured, revealed.uuid], [true, FAKE_UUID]);

  await assert.rejects(
    app.call("gateway.network.kernel.install", { mode: "download" }, { callerKind: "plugin", callerId: "third.party" }),
    { code: "FORBIDDEN" },
  );
  assert.equal(calls.find((c) => c.method === "network.kernel.install")?.input.mode, "local");
});
