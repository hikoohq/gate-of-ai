import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";

async function loadNetworkTypes() {
  const entry = fileURLToPath(new URL("../ui/src/network-types.ts", import.meta.url));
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

test("four-part parser, encrypted badge formatter, and detail code extractor handle edge cases", async () => {
  const mod = await loadNetworkTypes();
  const ipv4 = mod.parseFourPartProxyLine("198.51.100.10:6011:demo_user:pass:with:colon", "socks5");
  assert.deepEqual(ipv4, {
    protocol: "socks5",
    host: "198.51.100.10",
    port: 6011,
    username: "demo_user",
    password: "pass:with:colon",
    cleanUrl: "socks5://198.51.100.10:6011",
  });
  const ipv6 = mod.splitProxyUrlCredentials("[2001:db8::1]:6011:demo_user:demo-pass-placeholder", "http");
  assert.equal(ipv6?.cleanUrl, "http://[2001:db8::1]:6011");
  assert.equal(ipv6?.fourPart, true);

  assert.equal(
    mod.formatProxyProtocolBadge({
      protocol: "vless",
      xray: { security: "reality", realityPublicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
    }),
    "VLESS · Reality",
  );
  assert.equal(
    mod.formatProxyXraySummary({
      protocol: "vless",
      xray: { network: "tcp", security: "reality", flow: "xtls-rprx-vision", sni: "proxy.example.com" },
    }),
    "tcp · xtls-rprx-vision · SNI proxy.example.com",
  );
  assert.equal(
    mod.getErrorDetailCode({ code: "UNAVAILABLE", details: { code: "PROXY_KERNEL_MISSING" } }),
    "PROXY_KERNEL_MISSING",
  );
  assert.equal(mod.localizeEgressPresetLabel("constructor", "My Adapter"), "My Adapter");
  assert.equal(mod.localizeEgressPresetLabel("toString", "Custom Label"), "Custom Label");

  // Four-part SOCKS5 option maps to remote-DNS socks5h; legacy socks5 stays editable as SOCKS5.
  assert.equal(mod.fourPartProtocolValue("http"), "http");
  assert.equal(mod.fourPartProtocolValue("socks5"), "socks5h");
  assert.equal(mod.fourPartProtocolOption("socks5"), "socks5");
  assert.equal(mod.fourPartProtocolOption("socks5h"), "socks5");
  assert.equal(mod.fourPartProtocolOption("http"), "http");
  assert.equal(mod.fourPartProtocolOption("vless"), "http");
});
