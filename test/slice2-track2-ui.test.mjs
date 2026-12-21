import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { build as esbuild, stop as stopEsbuild } from "esbuild";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function loadTsModule(relPath) {
  const entry = resolve(REPO_ROOT, relPath);
  const built = await esbuild({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    external: ["react", "react-dom"],
  });
  const code = built.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
}

after(() => stopEsbuild());

describe("gate-of-ai Track 2 UI modules", () => {
  it("#119 formatProxyImportSkipReason localizes all 8 reason codes without leaking raw English", async () => {
    const i18nMod = await loadTsModule("ui/src/proxy-import-i18n.ts");
    const codes = [
      "DOCUMENT_TOO_LARGE",
      "INVALID_DOCUMENT",
      "NODE_LIMIT_EXCEEDED",
      "KERNEL_PROTOCOL_UNSUPPORTED",
      "PROTOCOL_UNSUPPORTED",
      "SHADOWSOCKS_PLUGIN_UNSUPPORTED",
      "INVALID_NODE_OPTIONS",
      "INVALID_ENDPOINT_OR_CREDENTIALS",
    ];
    for (const reasonCode of codes) {
      const text = i18nMod.formatProxyImportSkipReason({
        reasonCode,
        reason: "raw english fallback text",
      });
      assert.ok(text.length > 0 && !text.includes("raw english fallback text"), `expected localized copy for ${reasonCode}`);
    }
  });
});
