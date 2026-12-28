import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";

async function loadModule(relPath) {
  const entry = fileURLToPath(new URL(relPath, import.meta.url));
  const built = await esbuild({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    external: ["react", "react-dom"],
  });
  return import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
}

test("v0.1.5 global egress mode and domain allowlist/blocklist preserve cleanly across save and dirty checks", async () => {
  const net = await loadModule("../ui/src/network-types.ts");
  const dirty = await loadModule("../ui/src/proxy-import-i18n.ts");

  assert.equal(net.resolveEffectiveDefaultEgressMode({ harnessLockdown: true }), "proxy-only");
  assert.equal(net.resolveEffectiveDefaultEgressMode({ harnessLockdown: false }), "proxy-routed");
  assert.equal(
    net.resolveEffectiveDefaultEgressMode({ defaultEgressMode: "offline", harnessLockdown: true }),
    "offline",
  );

  assert.deepEqual(
    net.normalizeDomainPatterns([" *.github.com ", "api.openai.com", "*.GITHUB.com", " "]),
    ["*.github.com", "api.openai.com"],
  );

  const saved = net.buildNetworkRoutingSaveConfig(
    {
      defaultNodeId: "SYSTEM",
      defaultEgressMode: "proxy-only",
      allowedDomains: ["*.github.com", "api.openai.com"],
      blockedDomains: ["bad.example.com"],
      nodes: [],
      rules: [],
    },
    net.EMPTY_NETWORK_ROUTING,
  );
  assert.equal(saved.defaultEgressMode, "proxy-only");
  assert.equal(saved.harnessLockdown, true);
  assert.deepEqual(saved.allowedDomains, ["*.github.com", "api.openai.com"]);
  assert.deepEqual(saved.blockedDomains, ["bad.example.com"]);

  const normalized = net.normalizeSavedNetworkRouting(saved);
  assert.equal(normalized.defaultEgressMode, "proxy-only");
  assert.deepEqual(normalized.allowedDomains, ["*.github.com", "api.openai.com"]);
  assert.deepEqual(normalized.blockedDomains, ["bad.example.com"]);

  assert.equal(
    dirty.sameRoutingEditable(normalized, { ...normalized, blockedDomains: ["other.example.com"] }),
    false,
  );
  assert.equal(
    dirty.sameRoutingEditable(normalized, { ...normalized, defaultEgressMode: "offline" }),
    false,
  );
  assert.equal(dirty.sameRoutingEditable(normalized, { ...normalized }), true);
});

test("M13/M14/M16: disabled nodes excluded from options, probeability tracks saved params+auth, and egress preview matches shared router", async () => {
  const net = await loadModule("../ui/src/network-types.ts");
  const summary = await loadModule("../ui/src/gateway-summary.ts");

  const activeNode = { id: "n1", name: "Active", protocol: "http", host: "1.2.3.4", port: 8080, enabled: true, hasAuth: true };
  const disabledNode = { id: "legacy", name: "Legacy Off", protocol: "http", host: "5.6.7.8", port: 8080, enabled: false, hasAuth: false };

  // M13: disabled node omitted from selectable options unless currently selected (then disabled:true); error formatted.
  const opts = net.buildEgressNodeSelectOptions([activeNode, disabledNode]);
  assert.equal(opts.some((o) => o.value === "legacy"), false);
  assert.equal(opts.some((o) => o.value === "n1" && !o.disabled), true);
  const boundOpts = net.buildEgressNodeSelectOptions([activeNode, disabledNode], "legacy");
  assert.equal(boundOpts.find((o) => o.value === "legacy")?.disabled, true);
  const saveErr = net.formatDisabledNodeSaveError(
    { details: { nodeId: "legacy" } },
    [activeNode, disabledNode],
  );
  assert.ok(saveErr && saveErr.includes("Legacy Off"));
  assert.equal(net.formatDisabledNodeSaveError({ message: "disabled proxy node" }, [activeNode, disabledNode]), null);
  assert.equal(net.formatDisabledNodeSaveError({ details: { nodeId: "n1" } }, [activeNode, disabledNode]), null);

  // M14: probeable only when connection params match saved node AND no pending auth update/clear; batch summary filters invalidated/skipped.
  assert.equal(net.isProxyNodeProbeable(activeNode, [activeNode], {}), true);
  assert.equal(net.isProxyNodeProbeable({ ...activeNode, name: "Renamed" }, [activeNode], {}), true);
  assert.equal(net.isProxyNodeProbeable({ ...activeNode, host: "9.9.9.9" }, [activeNode], {}), false);
  assert.equal(net.isProxyNodeProbeable(activeNode, [activeNode], { n1: { username: "u", password: "p" } }), false);
  assert.equal(net.isProxyNodeProbeable(activeNode, [activeNode], { n1: null }), false);
  assert.notEqual(
    net.proxyNodeConnectionSignature(activeNode),
    net.proxyNodeConnectionSignature({ ...activeNode, host: "9.9.9.9" }),
  );
  assert.deepEqual(
    net.filterValidProbeBatchOutcomes([
      { outcome: "ok", invalidated: true },
      { outcome: "skipped", invalidated: false },
      { outcome: "ok", invalidated: false },
    ]),
    ["ok"],
  );
  assert.deepEqual(
    net.filterValidProbeBatchOutcomes([{ outcome: "ok", invalidated: true }]),
    [],
  );

  // M16: shared resolveEgressRoute parity (root vs subdomain wildcard, IPv4 CIDR, loopback) + shared rule text + unknown upstream stays unknown.
  const routing = {
    specVersion: "1",
    defaultNodeId: "direct",
    nodes: [activeNode],
    rules: [
      { id: "r-wild", kind: "custom", label: "Wild", domains: ["*.example.org"], nodeId: "n1", enabled: true },
      { id: "r-cidr", kind: "custom", label: "Corp CIDR", domains: ["10.0.0.0/8"], nodeId: "n1", enabled: true },
    ],
  };
  const rootMatch = net.resolveEgressPreview("https://example.org/v1", routing);
  assert.equal(rootMatch.reason, "default");
  assert.equal(net.egressPreviewRuleText(rootMatch), undefined);
  const subMatch = net.resolveEgressPreview("https://api.example.org/v1", routing);
  assert.deepEqual(subMatch, {
    status: "matched",
    nodeId: "n1",
    reason: "rule",
    ruleId: "r-wild",
    ruleLabel: "Wild",
  });
  assert.equal(net.egressPreviewRuleText(subMatch), "Wild");
  assert.equal(net.resolveEgressPreview("https://10.2.3.4:8443/v1", routing).ruleId, "r-cidr");
  const loopMatch = net.resolveEgressPreview("http://[::1]:11434/v1", routing);
  assert.equal(loopMatch.reason, "loopback");
  assert.ok(net.egressPreviewRuleText(loopMatch));
  assert.deepEqual(net.resolveEgressPreview("", routing), { status: "unknown" });
  assert.deepEqual(net.resolveEgressPreview("not-a-url", routing), { status: "unknown" });
  assert.equal(
    summary.providerEgressLabel({ upstreamUrl: "", proxy: { mode: "default" } }, routing),
    summary.providerEgressLabel({ upstreamUrl: "bad", proxy: { mode: "default" } }, routing),
  );
});

test("W17-D5-03: inline egress change syncs open custom-rule editor only for the edited rule", async () => {
  const net = await loadModule("../ui/src/network-types.ts");
  assert.equal(
    net.syncCustomRuleEditorNodeId({
      customRuleOpen: true,
      editingRuleId: "custom-1",
      currentEditorNodeId: "node-x",
      changedRuleId: "custom-1",
      nextNodeId: "node-y",
    }),
    "node-y",
  );
  assert.equal(
    net.syncCustomRuleEditorNodeId({
      customRuleOpen: true,
      editingRuleId: "custom-1",
      currentEditorNodeId: "node-x",
      changedRuleId: "custom-2",
      nextNodeId: "node-y",
    }),
    "node-x",
  );
  assert.equal(
    net.syncCustomRuleEditorNodeId({
      customRuleOpen: false,
      editingRuleId: "custom-1",
      currentEditorNodeId: "node-x",
      changedRuleId: "custom-1",
      nextNodeId: "node-y",
    }),
    "node-x",
  );
});
