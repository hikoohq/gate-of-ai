import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build as esbuild } from "esbuild";

let cachedBundlePromise;
function loadGateUiBundle() {
  if (cachedBundlePromise) return cachedBundlePromise;
  cachedBundlePromise = (async () => {
    const resolveDir = fileURLToPath(new URL("../ui/src", import.meta.url));
    const resolveBareExternalPlugin = {
      name: "resolve-react-to-file-url",
      setup(b) {
        b.onResolve({ filter: /^(react|react\/jsx-runtime|react-dom|react-dom\/server)$/ }, (args) => ({
          path: import.meta.resolve(args.path),
          external: true,
        }));
      },
    };
    const built = await esbuild({
      stdin: {
        contents: [
          'export * from "./gateway-draft.ts";',
          'export { gt } from "./i18n.ts";',
          'export { i18n } from "@hikoo-core/ai-weaver-ui";',
          'export { ProviderPresetWall } from "./components/ProviderPresetWall.tsx";',
          'export { GatewayConnectionAuthForm } from "./components/GatewayConnectionAuthForm.tsx";',
        ].join("\n"),
        resolveDir,
        loader: "ts",
      },
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
      jsx: "automatic",
      plugins: [resolveBareExternalPlugin],
    });
    return import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
  })();
  return cachedBundlePromise;
}

const SAMPLE_ADAPTERS = [
  {
    id: "openai",
    name: "OpenAI",
    source: "builtin",
    supportedProtocols: ["openai-responses", "openai-chat"],
    defaultAuthMode: "api-key",
    defaultUpstreamUrl: "https://api.openai.com/v1",
    capabilities: { listModels: true, queryQuota: false },
  },
  {
    id: "ollama",
    name: "Ollama",
    source: "builtin",
    supportedProtocols: ["openai-chat"],
    defaultAuthMode: "none",
    defaultUpstreamUrl: "http://127.0.0.1:11434/v1",
    capabilities: { listModels: true, queryQuota: false },
  },
  {
    id: "generic-openai",
    name: "OpenAI 兼容（通用）",
    source: "builtin",
    supportedProtocols: ["openai-chat", "openai-responses"],
    defaultAuthMode: "api-key",
    capabilities: { listModels: true, queryQuota: false },
  },
  {
    id: "my-local-corp",
    name: "Corp Proxy",
    source: "local",
    supportedProtocols: ["openai-chat"],
    defaultAuthMode: "api-key",
    defaultUpstreamUrl: "https://llm.corp.internal/v1",
    capabilities: { listModels: true, queryQuota: false },
  },
];

const SAMPLE_SUB_TARGETS = [
  {
    targetId: "codex-cli",
    displayName: "Codex Subscription",
    baseUrl: "https://chatgpt.com/backend-api/codex",
    protocols: ["openai-responses"],
  },
];

test("English provider presets preserve custom labels and other brands", async t => {
  const { formatProviderAdapterDisplayName, i18n } = await loadGateUiBundle();
  const previous = i18n.get();
  t.after(() => i18n.set(previous));
  i18n.set("en");
  const presets = [SAMPLE_ADAPTERS[2], { ...SAMPLE_ADAPTERS[1], name: "Ollama（本地）" },
    { id: "lmstudio", name: "LM Studio（本地）", source: "builtin" }, { id: "vllm", name: "vLLM（本地）", source: "builtin" }];
  assert.deepEqual(presets.map(formatProviderAdapterDisplayName),
    ["OpenAI Compatible (Generic)", "Ollama (Local)", "LM Studio (Local)", "vLLM (Local)"]);
  assert.deepEqual([{ id: "ollama", name: "My Ollama", source: "local" }, SAMPLE_ADAPTERS[0]].map(formatProviderAdapterDisplayName),
    ["My Ollama", "OpenAI"]);
});

test("TODO #10 classifyProviderAuthProfile separates subscription, official-cloud, local-no-key, and generic-custom", async () => {
  const mod = await loadGateUiBundle();
  assert.equal(
    mod.classifyProviderAuthProfile({ authMode: "subscription", adapter: "" }, undefined),
    "subscription",
  );
  assert.equal(
    mod.classifyProviderAuthProfile({ authMode: "api-key", adapter: "openai" }, SAMPLE_ADAPTERS[0]),
    "official-cloud",
  );
  assert.equal(
    mod.classifyProviderAuthProfile({ authMode: "none", adapter: "ollama" }, SAMPLE_ADAPTERS[1]),
    "local-no-key",
  );
  assert.equal(
    mod.classifyProviderAuthProfile({ authMode: "api-key", adapter: "generic-openai" }, SAMPLE_ADAPTERS[2]),
    "generic-custom",
  );
  assert.equal(
    mod.classifyProviderAuthProfile({ authMode: "api-key", adapter: "my-local-corp" }, SAMPLE_ADAPTERS[3]),
    "generic-custom",
  );
  assert.equal(
    mod.classifyProviderAuthProfile({ authMode: "api-key", adapter: "" }, undefined),
    "generic-custom",
  );
});

test("TODO #10 applySubscriptionTargetToDraft preserves user-edited id/name and fills clean defaults when untouched", async () => {
  const mod = await loadGateUiBundle();
  const base = mod.createDraftFromGateway(undefined, "provider");
  const meta = mod.createInitialAutoPresetMeta();

  const first = mod.applySubscriptionTargetToDraft(base, SAMPLE_SUB_TARGETS[0], meta, {
    fromPresetWall: true,
    existingIds: new Set(),
  });
  assert.equal(first.draft.authMode, "subscription");
  assert.equal(first.draft.subscriptionTarget, "codex-cli");
  assert.equal(first.draft.adapter, "");
  assert.equal(first.draft.id, "codex-sub");
  assert.equal(first.draft.name, "Codex Subscription");
  assert.equal(first.draft.upstreamUrl, "https://chatgpt.com/backend-api/codex");

  const customDraft = { ...base, id: "my-custom-id", name: "My Custom Name" };
  const second = mod.applySubscriptionTargetToDraft(customDraft, SAMPLE_SUB_TARGETS[0], meta, {
    fromPresetWall: true,
    existingIds: new Set(),
  });
  assert.equal(second.draft.id, "my-custom-id");
  assert.equal(second.draft.name, "My Custom Name");

  // Switching to subscription or none MUST NEVER implicitly set clearApiKey: true (T2-1a)
  const subPayload = mod.buildGatewayPayload({
    ...first.draft,
    id: "openai-coexist",
    name: "OpenAI",
    authMode: "subscription",
    subscriptionTarget: "codex-cli",
    clearApiKey: false,
  });
  assert.equal(subPayload.clearApiKey, undefined);

  const nonePayload = mod.buildGatewayPayload({
    ...base,
    id: "ollama-coexist",
    name: "Ollama",
    adapter: "ollama",
    upstreamUrl: "http://127.0.0.1:11434/v1",
    authMode: "none",
    clearApiKey: false,
  });
  assert.equal(nonePayload.clearApiKey, undefined);

  const explicitClearPayload = mod.buildGatewayPayload({
    ...base,
    id: "openai-clear",
    name: "OpenAI",
    adapter: "openai",
    upstreamUrl: "https://api.openai.com/v1",
    authMode: "api-key",
    clearApiKey: true,
  });
  assert.equal(explicitClearPayload.clearApiKey, true);
});

test("TODO #10 R4 Ollama (none) -> Subscription -> API restores authMode=none and auto-preset meta, while preserving custom ID/name", async () => {
  const mod = await loadGateUiBundle();
  const base = mod.createDraftFromGateway(undefined, "provider");
  const existingIds = new Set();

  // 1) Pick Ollama preset (defaultAuthMode: "none")
  const ollamaApplied = mod.applyAdapterPresetToDraft(base, SAMPLE_ADAPTERS[1], mod.createInitialAutoPresetMeta(), {
    existingIds,
    fromPresetWall: true,
  });
  assert.equal(ollamaApplied.draft.adapter, "ollama");
  assert.equal(ollamaApplied.draft.authMode, "none");
  assert.equal(ollamaApplied.draft.id, "ollama");
  assert.equal(ollamaApplied.draft.name, "Ollama");

  // 2) Switch to Subscription OAuth
  const prevPresetMetaBeforeEnter = {
    ...ollamaApplied.meta,
    generatedHeaderValues: { ...ollamaApplied.meta.generatedHeaderValues },
  };
  const subApplied = mod.applySubscriptionTargetToDraft(ollamaApplied.draft, SAMPLE_SUB_TARGETS[0], ollamaApplied.meta, {
    existingIds,
    fromPresetWall: true,
  });
  const entered = mod.resolveSubscriptionLinkTransition({
    subLink: "enter",
    gatewayId: "__create__",
    prev: ollamaApplied.draft,
    rawNext: subApplied.draft,
    prevPresetMeta: prevPresetMetaBeforeEnter,
    currentPresetMeta: { ...subApplied.meta, authTouchedByUser: true },
    snapshot: null,
  });
  assert.equal(entered.draft.authMode, "subscription");
  assert.equal(entered.draft.id, "codex-sub");
  assert.equal(entered.draft.name, "Codex Subscription");

  // 3) Switch back to API source -> MUST restore Ollama authMode="none", adapter="ollama", id/name, and auto-preset meta
  const left = mod.resolveSubscriptionLinkTransition({
    subLink: "leave",
    gatewayId: "__create__",
    prev: entered.draft,
    rawNext: { ...entered.draft, authMode: "api-key", subscriptionTarget: "" },
    prevPresetMeta: entered.presetMeta,
    currentPresetMeta: { ...entered.presetMeta, authTouchedByUser: true },
    snapshot: entered.snapshot,
  });
  assert.equal(left.draft.adapter, "ollama");
  assert.equal(left.draft.authMode, "none");
  assert.equal(left.draft.id, "ollama");
  assert.equal(left.draft.name, "Ollama");
  assert.equal(left.presetMeta.lastAutoPresetId, "ollama");
  assert.equal(left.presetMeta.lastAutoPresetName, "Ollama");
  assert.equal(left.presetMeta.authTouchedByUser, false);
  assert.equal(left.snapshot, null);

  // 4) Next pick OpenAI preset -> untouched auto-generated id/name updates cleanly to openai/OpenAI
  const openaiApplied = mod.applyAdapterPresetToDraft(left.draft, SAMPLE_ADAPTERS[0], left.presetMeta, {
    existingIds,
    fromPresetWall: true,
  });
  assert.equal(openaiApplied.draft.id, "openai");
  assert.equal(openaiApplied.draft.name, "OpenAI");
  assert.equal(openaiApplied.draft.authMode, "api-key");

  // 5) Custom user-edited ID/name survives Ollama -> Subscription -> API -> OpenAI
  const customDraft = { ...ollamaApplied.draft, id: "my-local-gw", name: "My Local GW" };
  const customSub = mod.applySubscriptionTargetToDraft(customDraft, SAMPLE_SUB_TARGETS[0], ollamaApplied.meta, {
    existingIds,
    fromPresetWall: true,
  });
  const customEntered = mod.resolveSubscriptionLinkTransition({
    subLink: "enter",
    gatewayId: "__create__",
    prev: customDraft,
    rawNext: customSub.draft,
    prevPresetMeta: ollamaApplied.meta,
    currentPresetMeta: { ...customSub.meta, authTouchedByUser: true },
    snapshot: null,
  });
  const customLeft = mod.resolveSubscriptionLinkTransition({
    subLink: "leave",
    gatewayId: "__create__",
    prev: customEntered.draft,
    rawNext: { ...customEntered.draft, authMode: "api-key", subscriptionTarget: "" },
    prevPresetMeta: customEntered.presetMeta,
    currentPresetMeta: { ...customEntered.presetMeta, authTouchedByUser: true },
    snapshot: customEntered.snapshot,
  });
  const customNext = mod.applyAdapterPresetToDraft(customLeft.draft, SAMPLE_ADAPTERS[0], customLeft.presetMeta, {
    existingIds,
    fromPresetWall: true,
  });
  assert.equal(customNext.draft.id, "my-local-gw");
  assert.equal(customNext.draft.name, "My Local GW");
});

test("TODO #10 R11 / UX-1 generic no-key description truthfully reflects credential coexistence in zh-CN and en", async () => {
  const mod = await loadGateUiBundle();
  const prevLocale = mod.i18n.get();
  try {
    mod.i18n.set("zh-CN");
    const zhDesc = mod.gt("gate.conn.authMode.none.desc");
    assert.equal(zhDesc.includes("保存后清空"), false, `contradictory zh-CN copy: ${zhDesc}`);
    assert.equal(zhDesc.includes("保留"), true, `expected retention copy in zh-CN: ${zhDesc}`);

    mod.i18n.set("en");
    const enDesc = mod.gt("gate.conn.authMode.none.desc");
    assert.equal(/clears? any saved/i.test(enDesc), false, `contradictory en copy: ${enDesc}`);
    assert.equal(/remains? saved|until explicitly cleared/i.test(enDesc), true, `expected retention copy in en: ${enDesc}`);
  } finally {
    mod.i18n.set(prevLocale);
  }
});

test("TODO #10 ProviderPresetWall elevates Subscription OAuth to top-level source switch", async () => {
  const mod = await loadGateUiBundle();
  const apiHtml = renderToStaticMarkup(
    createElement(mod.ProviderPresetWall, {
      adapters: SAMPLE_ADAPTERS,
      selectedAdapterId: "openai",
      sourceMode: "api",
      subscriptionTargets: SAMPLE_SUB_TARGETS,
      selectedSubscriptionTarget: "",
      onSelectSourceMode: () => {},
      onSelectSubscriptionTarget: () => {},
      onSelectPreset: () => {},
    }),
  );
  assert.equal(apiHtml.includes('data-source-wall-mode="api"'), true);
  assert.equal(apiHtml.includes('data-source-panel="api"'), true);
  assert.equal(apiHtml.includes("订阅 OAuth 登录"), true);

  const subHtml = renderToStaticMarkup(
    createElement(mod.ProviderPresetWall, {
      adapters: SAMPLE_ADAPTERS,
      selectedAdapterId: "",
      sourceMode: "subscription",
      subscriptionTargets: SAMPLE_SUB_TARGETS,
      selectedSubscriptionTarget: "codex-cli",
      onSelectSourceMode: () => {},
      onSelectSubscriptionTarget: () => {},
      onSelectPreset: () => {},
    }),
  );
  assert.equal(subHtml.includes('data-source-wall-mode="subscription"'), true);
  assert.equal(subHtml.includes('data-subscription-preset-id="codex-cli"'), true);
});

test("TODO #10 GatewayConnectionAuthForm converges auth UI per preset without 3-way radio clutter", async () => {
  const mod = await loadGateUiBundle();
  const baseProps = {
    active: true,
    secretResetTick: 0,
    creating: true,
    dirty: false,
    adapters: SAMPLE_ADAPTERS,
    subscriptionTargets: SAMPLE_SUB_TARGETS,
    subscriptionStatus: null,
    subscriptionLoading: false,
    subscriptionBusy: null,
    onSubscriptionStart: () => {},
    onSubscriptionCancel: () => {},
    onSubscriptionLogout: () => {},
    onDraftChange: () => {},
    onAdapterChange: () => {},
  };

  // 1) Official cloud preset: NO 3-way radio, direct API key, collapsible advanced headers collapsed by default
  const cloudDraft = { ...mod.createDraftFromGateway(undefined, "provider"), adapter: "openai", authMode: "api-key" };
  const cloudHtml = renderToStaticMarkup(
    createElement(mod.GatewayConnectionAuthForm, { ...baseProps, draft: cloudDraft }),
  );
  assert.equal(cloudHtml.includes('data-auth-profile="official-cloud"'), true);
  assert.equal(cloudHtml.includes('role="radiogroup"'), false);
  assert.equal(cloudHtml.includes('name="apiKey"'), true);
  assert.equal(cloudHtml.includes('data-auth-advanced-headers="collapsible"'), true);
  assert.equal(cloudHtml.includes('data-open="false"'), true);

  // 1b) Official cloud preset with existing custom authHeader: auto-expands collapsible disclosure
  const cloudCustomHdrHtml = renderToStaticMarkup(
    createElement(mod.GatewayConnectionAuthForm, {
      ...baseProps,
      draft: { ...cloudDraft, authHeader: "X-Custom-Key" },
    }),
  );
  assert.equal(cloudCustomHdrHtml.includes('data-open="true"'), true);

  // 1c) Official cloud preset with legacy authMode="none": honest recoverable fallback
  const cloudLegacyNoKeyHtml = renderToStaticMarkup(
    createElement(mod.GatewayConnectionAuthForm, {
      ...baseProps,
      draft: { ...cloudDraft, authMode: "none" },
    }),
  );
  assert.equal(cloudLegacyNoKeyHtml.includes('data-auth-legacy-nokey="true"'), true);

  // 2) Local no-key preset (Ollama): NO 3-way radio, lightweight opt-in key checkbox, keyless by default
  const localDraft = { ...mod.createDraftFromGateway(undefined, "provider"), adapter: "ollama", authMode: "none" };
  const localHtml = renderToStaticMarkup(
    createElement(mod.GatewayConnectionAuthForm, { ...baseProps, draft: localDraft }),
  );
  assert.equal(localHtml.includes('data-auth-profile="local-no-key"'), true);
  assert.equal(localHtml.includes('role="radiogroup"'), false);
  assert.equal(localHtml.includes('name="enableLocalApiKey"'), true);
  assert.equal(localHtml.includes('name="apiKey"'), false);

  // 2b) Local preset with opt-in API key enabled
  const localWithKeyHtml = renderToStaticMarkup(
    createElement(mod.GatewayConnectionAuthForm, {
      ...baseProps,
      draft: { ...localDraft, authMode: "api-key" },
    }),
  );
  assert.equal(localWithKeyHtml.includes('name="apiKey"'), true);

  // 3) Generic / custom adapter: 2-way API/No-Key radio (NO subscription buried in Card 2) + visible custom headers
  const genericDraft = { ...mod.createDraftFromGateway(undefined, "provider"), adapter: "generic-openai", authMode: "api-key" };
  const genericHtml = renderToStaticMarkup(
    createElement(mod.GatewayConnectionAuthForm, { ...baseProps, draft: genericDraft }),
  );
  assert.equal(genericHtml.includes('data-auth-profile="generic-custom"'), true);
  assert.equal(genericHtml.includes('role="radiogroup"'), true);
  assert.equal(genericHtml.includes('value="subscription"'), false);
  assert.equal(genericHtml.includes('data-auth-advanced-headers="collapsible"'), false);
  assert.equal(genericHtml.includes('name="authHeader"'), true);
});

test("TODO #10 R8 GatewayConnectionAuthForm delegates subscription preset selection cleanly without duplicate local applySubscriptionTarget", () => {
  const formSrc = readFileSync(
    fileURLToPath(new URL("../ui/src/components/GatewayConnectionAuthForm.tsx", import.meta.url)),
    "utf8",
  );
  assert.equal(formSrc.includes("applySubscriptionTarget"), false);
  assert.equal(formSrc.includes("onSelectSubscriptionPreset"), true);
  assert.equal(formSrc.includes("onSelectTarget={(targetId) => onSelectSubscriptionPreset?.(targetId)}"), true);
});

test("TODO #10 R14 gate-ux17.css has zero hardcoded hex colors, zero transition: all, and defines converged auth controls", () => {
  const css = readFileSync(fileURLToPath(new URL("../ui/src/styles/gate-ux17.css", import.meta.url)), "utf8");
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.equal(stripped.includes(".gate-source-switch-row"), true);
  assert.equal(stripped.includes(".gate-local-auth-toggle"), true);
  assert.equal(stripped.includes(".gate-auth-adv-trigger"), true);
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(stripped), false, "zero hardcoded hex colors");
  assert.equal(/\btransition\s*:\s*all\b/i.test(stripped), false, "zero transition: all");
});

test("W10-27: DashScope HK requires valid workspace ID before auto-configuring, validates protocol paths, and preserves legacy/other regions", async () => {
  const mod = await loadGateUiBundle();
  const dashscope = {
    id: "dashscope",
    name: "阿里云百炼 · DashScope",
    source: "builtin",
    supportedProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
    defaultAuthMode: "api-key",
    defaultUpstreamUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    protocolUpstreamUrls: {
      "openai-chat": "https://dashscope.aliyuncs.com/compatible-mode/v1",
      "openai-responses": "https://dashscope.aliyuncs.com/compatible-mode/v1",
      "anthropic-messages": "https://dashscope.aliyuncs.com/apps/anthropic",
    },
    regionalEndpoints: [
      { id: "cn-beijing", label: "国内北京", upstreamUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1" },
      {
        id: "hk",
        label: "中国香港",
        upstreamUrl: "https://cn-hongkong.maas.aliyuncs.com/compatible-mode/v1",
        protocolUpstreamUrls: {
          "openai-chat": "https://cn-hongkong.maas.aliyuncs.com/compatible-mode/v1",
          "openai-responses": "https://cn-hongkong.maas.aliyuncs.com/compatible-mode/v1",
          "anthropic-messages": "https://cn-hongkong.maas.aliyuncs.com/apps/anthropic",
        },
      },
    ],
    capabilities: { listModels: true, queryQuota: false },
  };

  // Positive: valid workspace ID builds protocol-specific HK URLs and stays recognized on protocol toggle.
  const base = { ...mod.createDraftFromGateway(undefined, "provider"), adapter: "dashscope" };
  const beijing = mod.applyRegionToDraft(base, dashscope, "cn-beijing");
  const hkReady = mod.applyRegionToDraft(beijing, dashscope, "hk", { workspaceId: "ws-demo123" });
  assert.equal(hkReady.upstreamUrl, "https://ws-demo123.cn-hongkong.maas.aliyuncs.com/compatible-mode/v1");
  assert.equal(mod.matchAdapterRegion(dashscope, hkReady.upstreamUrl)?.id, "hk");
  const withAnthropic = mod.toggleProtocolEndpointDraft(hkReady, "anthropic-messages", true, dashscope);
  assert.equal(withAnthropic.endpoints["anthropic-messages"].upstreamUrl, "https://ws-demo123.cn-hongkong.maas.aliyuncs.com/apps/anthropic");
  assert.equal(mod.validateProviderEndpointsForSave(withAnthropic), null);

  // Boundary 1: missing workspace ID does not auto-enable/overwrite; bare host & mismatched paths are rejected.
  assert.equal(mod.resolveAdapterEndpointUrl(dashscope, "openai-chat", "hk"), undefined);
  const hkNoWs = mod.applyRegionToDraft(beijing, dashscope, "hk");
  assert.equal(hkNoWs.upstreamUrl, "https://dashscope.aliyuncs.com/compatible-mode/v1");
  const bareDraft = mod.updateProtocolEndpointDraft(base, "openai-chat", (ep) => ({
    ...ep,
    enabled: true,
    upstreamUrl: "https://cn-hongkong.maas.aliyuncs.com/compatible-mode/v1",
  }));
  assert.equal(mod.ensureProtocolEndpointEnabledForModel(bareDraft, "anthropic-messages", dashscope).newlyEnabled, false);
  assert.equal(mod.validateProviderEndpointsForSave(bareDraft)?.code, "dashscope_hk_workspace_required");
  const badAnthropic = mod.updateProtocolEndpointDraft(hkReady, "anthropic-messages", (ep) => ({
    ...ep,
    enabled: true,
    upstreamUrl: "https://ws-demo123.cn-hongkong.maas.aliyuncs.com/compatible-mode/v1",
  }));
  assert.equal(mod.validateProviderEndpointsForSave(badAnthropic)?.code, "dashscope_hk_protocol_mismatch");
  const badLegacy = mod.updateProtocolEndpointDraft(
    mod.setPrimaryProtocolDraft(base, "anthropic-messages"),
    "anthropic-messages",
    (ep) => ({ ...ep, enabled: true, upstreamUrl: "https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1" }),
  );
  assert.equal(mod.validateProviderEndpointsForSave(badLegacy)?.code, "dashscope_hk_protocol_mismatch");

  // Boundary 2: legacy valid Chat domain, custom proxy, and non-HK regions remain valid.
  const legacyChat = mod.updateProtocolEndpointDraft(base, "openai-chat", (ep) => ({
    ...ep,
    enabled: true,
    upstreamUrl: "https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1",
  }));
  const proxyChat = mod.updateProtocolEndpointDraft(base, "openai-chat", (ep) => ({
    ...ep,
    enabled: true,
    upstreamUrl: "https://proxy.corp.example/v1",
  }));
  assert.equal(mod.validateProviderEndpointsForSave(legacyChat), null);
  assert.equal(mod.validateProviderEndpointsForSave(proxyChat), null);
  assert.equal(mod.validateProviderEndpointsForSave(beijing), null);

  // F-1 (BULL-1 + UX-S1): pending HK blocks test/save until valid ID applied, and clears cleanly on apply or revert.
  assert.equal(hkNoWs.pendingRegionId, "hk");
  assert.equal(mod.validateProviderEndpointsForSave(hkNoWs)?.code, "dashscope_hk_workspace_required");
  const hkBadWs = mod.applyRegionToDraft(beijing, dashscope, "hk", { workspaceId: "bad workspace!" });
  assert.equal(hkBadWs.pendingRegionId, "hk");
  assert.equal(mod.validateProviderEndpointsForSave(hkBadWs)?.code, "dashscope_hk_workspace_required");
  const hkApplied = mod.applyRegionToDraft(hkNoWs, dashscope, "hk", { workspaceId: "ws-demo123" });
  assert.equal(hkApplied.pendingRegionId, undefined);
  assert.equal(hkApplied.upstreamUrl, "https://ws-demo123.cn-hongkong.maas.aliyuncs.com/compatible-mode/v1");
  assert.equal(mod.validateProviderEndpointsForSave(hkApplied), null);
  const reverted = mod.applyRegionToDraft(hkNoWs, dashscope, "cn-beijing");
  assert.equal(reverted.pendingRegionId, undefined);
  assert.equal(reverted.upstreamUrl, "https://dashscope.aliyuncs.com/compatible-mode/v1");
  assert.equal(mod.validateProviderEndpointsForSave(reverted), null);

  // F-2 (BULL-2): disable -> switch workspace B -> re-enable syncs official URL to B while preserving custom proxy URL.
  const wsA = mod.toggleProtocolEndpointDraft(
    mod.applyRegionToDraft(beijing, dashscope, "hk", { workspaceId: "ws-a" }),
    "anthropic-messages",
    true,
    dashscope,
  );
  const disabledAnthropic = mod.toggleProtocolEndpointDraft(wsA, "anthropic-messages", false, dashscope);
  const switchedToB = mod.applyRegionToDraft(disabledAnthropic, dashscope, "hk", { workspaceId: "ws-b" });
  const reenabledB = mod.toggleProtocolEndpointDraft(switchedToB, "anthropic-messages", true, dashscope);
  assert.equal(reenabledB.endpoints["anthropic-messages"].upstreamUrl, "https://ws-b.cn-hongkong.maas.aliyuncs.com/apps/anthropic");
  const customProxyDisabled = mod.updateProtocolEndpointDraft(disabledAnthropic, "anthropic-messages", (ep) => ({
    ...ep,
    upstreamUrl: "https://proxy.corp.example/anthropic",
  }));
  const proxySwitchedToB = mod.applyRegionToDraft(customProxyDisabled, dashscope, "hk", { workspaceId: "ws-b" });
  const proxyReenabled = mod.toggleProtocolEndpointDraft(proxySwitchedToB, "anthropic-messages", true, dashscope);
  assert.equal(proxyReenabled.endpoints["anthropic-messages"].upstreamUrl, "https://proxy.corp.example/anthropic");
});
