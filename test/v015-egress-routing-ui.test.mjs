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
