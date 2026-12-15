import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import { collectGroupModelIds } from "../ui/src/external-config-model.ts";

let cachedUiPromise;
function importUiModules() {
  if (cachedUiPromise) return cachedUiPromise;
  cachedUiPromise = (async () => {
    const resolveDir = fileURLToPath(new URL("../ui/src", import.meta.url));
    // D1-15: Pure in-memory bundle (write: false) with a minimal React createElement stub — never writes temp files into test/.
    const reactStubPlugin = {
      name: "virtual-react-stub",
      setup(b) {
        b.onResolve({ filter: /^react(?:\/.*)?$/ }, (args) => ({
          path: args.path,
          namespace: "react-stub",
        }));
        b.onLoad({ filter: /.*/, namespace: "react-stub" }, () => ({
          contents: [
            "const noop = () => null;",
            "export const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children });",
            "export const Fragment = Symbol.for('react.fragment');",
            "export const useState = (init) => [typeof init === 'function' ? init() : init, noop];",
            "export const useEffect = noop;",
            "export const useLayoutEffect = noop;",
            "export const useMemo = (fn) => fn();",
            "export const useCallback = (fn) => fn;",
            "export const useRef = (v) => ({ current: v });",
            "export const useId = () => 'test-id';",
            "export const useContext = () => null;",
            "export const createContext = () => ({ Provider: noop });",
            "export const useSyncExternalStore = (_sub, snap) => snap();",
            "export const forwardRef = (fn) => fn;",
            "export const memo = (fn) => fn;",
            "export const jsx = createElement;",
            "export const jsxs = createElement;",
            "export default { createElement, Fragment, useState, useEffect, useMemo, useCallback, useRef };",
          ].join("\n"),
          loader: "js",
        }));
      },
    };
    const built = await esbuild({
      stdin: {
        contents:
          'export { i18n } from "@hikoo-core/ai-weaver-ui";\n' +
          'export * from "./gateway-cards.ts";\n' +
          'export * from "./gateway-summary.ts";\n' +
          'export { GATE_MESSAGES, gt } from "./i18n.ts";\n',
        resolveDir,
        loader: "ts",
      },
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
      plugins: [reactStubPlugin],
    });
    const code = built.outputFiles[0].text;
    return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  })();
  return cachedUiPromise;
}

function extractCssRulesByPrefix(css, prefixes) {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const matched = [];
  const collect = (src) => {
    let pos = 0;
    while (pos < src.length) {
      const open = src.indexOf("{", pos);
      if (open < 0) break;
      const prelude = src.slice(pos, open).trim();
      let depth = 1;
      let j = open + 1;
      while (j < src.length && depth > 0) {
        if (src[j] === "{") depth += 1;
        else if (src[j] === "}") depth -= 1;
        j += 1;
      }
      const body = src.slice(open + 1, j - 1);
      if (prelude.startsWith("@")) {
        collect(body);
      } else if (prefixes.some((p) => prelude.includes(p))) {
        matched.push(`${prelude} { ${body} }`);
      }
      pos = j;
    }
  };
  collect(stripped);
  return matched.join("\n");
}

const sampleExternalWithKey = {
  id: "litellm-local",
  name: "LiteLLM Local",
  entryKind: "external",
  protocol: "openai-chat",
  endpoint: "http://127.0.0.1:4000/v1",
  authMode: "api-key",
  apiKeySecretRef: "gateway/litellm-local/apiKey",
  defaultModel: "gpt-5",
  models: [{ id: "gpt-5", contextLength: 128000 }],
  tags: ["local"],
  userTags: [],
  document: {
    specVersion: "1",
    entryKind: "external",
    protocol: "openai-chat",
    endpoint: "http://127.0.0.1:4000/v1",
    apiKey: { $secret: "gateway/litellm-local/apiKey" },
  },
  diskDigest: "digest-1",
  confirmedDigest: null,
  configConfirmed: true,
  apiKeyConfigured: false,
  subscriptionAuthorized: false,
  proxyAuthConfigured: false,
  health: { status: "healthy" },
};

const sampleExternalNoKey = {
  ...sampleExternalWithKey,
  id: "magpie-open",
  name: "Magpie Open",
  protocol: "anthropic-messages",
  endpoint: "http://127.0.0.1:3425",
  authMode: "none",
  apiKeySecretRef: undefined,
  models: [],
  defaultModel: undefined,
  document: {
    specVersion: "1",
    entryKind: "external",
    protocol: "anthropic-messages",
    endpoint: "http://127.0.0.1:3425",
  },
};

test("external gateway cards keep single compact head badge (D1-7) and block model group routes (D1-9)", async () => {
  const {
    i18n,
    buildGatewayCardProps,
    errorText,
    filterAndSortGateways,
    findExternalRouteGateways,
    gatewayNeedsAttention,
    gatewayTone,
    gt,
    summarizeGroupRoutes,
  } = await importUiModules();

  const prevLocale = i18n.get();
  i18n.set("zh-CN");
  try {
    assert.equal(gatewayNeedsAttention(sampleExternalWithKey, [sampleExternalWithKey]), false);
    assert.equal(gatewayTone(sampleExternalWithKey, [sampleExternalWithKey]), "info");

    // D1-7: Single compact head badge (no second head status pill squeezing title to 0px); key status in body tags.
    const cardWithKey = buildGatewayCardProps(sampleExternalWithKey, [sampleExternalWithKey]);
    assert.equal(cardWithKey.badge, "外部网关");
    assert.equal(cardWithKey.status, undefined);
    assert.deepEqual(cardWithKey.tags, ["Chat", "桌面壳管理密钥"]);
    assert.equal(cardWithKey.meta, "Chat · 127.0.0.1:4000");

    const cardNoKey = buildGatewayCardProps(sampleExternalNoKey, [sampleExternalNoKey]);
    assert.equal(cardNoKey.badge, "外部网关");
    assert.equal(cardNoKey.status, undefined);
    assert.deepEqual(cardNoKey.tags, ["Anthropic", "无需密钥"]);

    const searched = filterAndSortGateways(
      [sampleExternalWithKey, sampleExternalNoKey],
      { query: "3425", values: { kind: ["external"] }, sort: "name" },
      [sampleExternalWithKey, sampleExternalNoKey],
    );
    assert.deepEqual(searched.map((g) => g.id), ["magpie-open"]);

    const groupSummary = summarizeGroupRoutes(
      {
        ...sampleExternalWithKey,
        id: "grp-1",
        entryKind: "group",
        routes: [{ gatewayId: "litellm-local", enabled: true }],
      },
      [sampleExternalWithKey],
    );
    assert.equal(groupSummary.readyCount, 0);
    assert.equal(groupSummary.unreadyCount, 1);

    // D1-9: Detect external routes across both flat routes and virtualModels + format GATEWAY_GROUP_INVALID explicitly.
    const foundRefs = findExternalRouteGateways(
      {
        routes: [{ gatewayId: "litellm-local" }],
        virtualModels: [{ routes: [{ gatewayId: "magpie-open" }] }],
      },
      [sampleExternalWithKey, sampleExternalNoKey],
    );
    assert.deepEqual(foundRefs.map((g) => g.id), ["litellm-local", "magpie-open"]);

    const groupInvalidErr = {
      code: "INVALID_ARGUMENT",
      message: "Group routes contain unsupported targets.",
      details: { code: "GATEWAY_GROUP_INVALID", reasons: ["ROUTE_EXTERNAL_UNSUPPORTED:litellm-local"] },
    };
    const zhErr = errorText(groupInvalidErr);
    assert.equal(zhErr.includes("litellm-local"), true);
    assert.equal(zhErr.includes("外部网关"), true);

    assert.deepEqual(
      collectGroupModelIds(
        { protocol: "openai-chat", routes: [{ gatewayId: "litellm-local", enabled: true }] },
        [sampleExternalWithKey],
      ),
      [],
    );

    // D1-7 + D1-9 + D1-12 in English locale: short "External" head badge, explicit EN group error, EN clipboardFailed.
    i18n.set("en");
    const enCard = buildGatewayCardProps(sampleExternalWithKey, [sampleExternalWithKey]);
    assert.equal(enCard.badge, "External");
    assert.equal(enCard.status, undefined);
    assert.deepEqual(enCard.tags, ["Chat", "Key in Settings"]);
    const enErr = errorText(groupInvalidErr);
    assert.equal(enErr.includes("litellm-local"), true);
    assert.equal(/external/i.test(enErr), true);
    assert.doesNotMatch(enErr, /[\u4e00-\u9fff]/);
    const enClip = gt("gate.common.clipboardFailed");
    assert.doesNotMatch(enClip, /[\u4e00-\u9fff]/);
    assert.equal(/clipboard/i.test(enClip), true);
  } finally {
    i18n.set(prevLocale);
  }
});

test("ExternalGatewayReadonlyDetail i18n and selector-scoped CSS meet ui-polish-kit constraints (D1-15)", async () => {
  const { GATE_MESSAGES } = await importUiModules();
  const detailSrc = await readFile(
    fileURLToPath(new URL("../ui/src/components/ExternalGatewayReadonlyDetail.tsx", import.meta.url)),
    "utf8",
  );
  for (const match of detailSrc.matchAll(/gt\(\s*"([^"]+)"/g)) {
    const key = match[1];
    const entry = GATE_MESSAGES[key];
    assert.ok(entry && typeof entry["zh-CN"] === "string" && entry["zh-CN"].trim(), `missing zh-CN for ${key}`);
    assert.ok(entry && typeof entry.en === "string" && entry.en.trim(), `missing en for ${key}`);
    assert.doesNotMatch(entry.en, /[\u4e00-\u9fff]/, `CJK character leaked in en copy for ${key}`);
  }

  // D1-15: Extract .gate-ext-* rules via CSS rule parsing rather than comment-anchor slicing.
  const css = await readFile(fileURLToPath(new URL("../ui/src/styles.css", import.meta.url)), "utf8");
  const targetRules = extractCssRulesByPrefix(css, [".gate-ext-"]);
  assert.ok(targetRules.includes(".gate-ext-"), "expected .gate-ext-* rules in styles.css");
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(targetRules), false, "External gateway CSS must contain zero hardcoded hex");
  assert.equal(/transition\s*:\s*all\b/i.test(targetRules), false, "External gateway CSS must contain zero transition: all");

  // Guard against false-negatives and comment/order fragility.
  const withUnrelatedTail = `${css}\n.unrelated-tail-demo { color: #ff00aa; }`;
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(extractCssRulesByPrefix(withUnrelatedTail, [".gate-ext-"])), false);
  const withInjectedHex = `${css}\n.gate-ext-injected { color: #ff00aa; }`;
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(extractCssRulesByPrefix(withInjectedHex, [".gate-ext-"])), true);
});
