import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import {
  EXTERNAL_CONFIG_L1_ENGINES,
  EXTERNAL_CONFIG_L3_SPECS,
  EXTERNAL_CONFIG_L4_BOUNDARIES,
  buildExternalConfigL3ScopeKey,
  collectGroupModelIds,
  defaultProtocolForClientAndGroup,
  formatExternalConfigPreviewJson,
  formatLoopbackEndpointForProtocol,
  formatPortConflictNotice,
  formatProbeResultPresentation,
  getExternalConfigClientMeta,
  isExternalConfigTargetSaved,
  redactExportTokenText,
  resolveExternalConfigGuard,
} from "../ui/src/external-config-model.ts";

async function importGatewayDraftModule() {
  const entry = fileURLToPath(new URL("../ui/src/gateway-draft.ts", import.meta.url));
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

const basePreview = {
  path: "/Users/test/.workbuddy/models.json",
  exists: true,
  url: "http://127.0.0.1:18321/v1/chat/completions",
  portReady: true,
  action: "create",
  entry: {
    id: "gpt-5.4",
    name: "万径通 · gpt-5.4",
    vendor: "openai",
    url: "http://127.0.0.1:18321/v1/chat/completions",
    apiKeyPreview: "sk-hikoo-g-…abcdef123456",
    maxInputTokens: 128000,
    maxOutputTokens: 8192,
    supportsToolCall: true,
  },
  managedEntries: [],
};

test("collectGroupModelIds matches backend export-group model visibility rules", () => {
  // 1. When virtualModels are configured, only exposed virtualModels with an enabled provider route are returned (never underlying routes or orphan defaultModel).
  const virtualOnly = collectGroupModelIds(
    {
      protocol: "openai-chat",
      virtualModels: [
        { id: "vm-hidden", exposed: false, routes: [{ gatewayId: "upstream-1", enabled: true }] },
        { id: "vm-disabled", exposed: true, routes: [{ gatewayId: "upstream-1", enabled: false }] },
        { id: "vm-no-provider", exposed: true, routes: [{ gatewayId: "missing", enabled: true }] },
        { id: "vm-main", exposed: true, routes: [{ gatewayId: "upstream-1", enabled: true }] },
        { id: "vm-chat", routes: [{ gatewayId: "upstream-1", enabled: true }] },
      ],
      routes: [
        { gatewayId: "upstream-1", model: "route-only-model", enabled: true },
      ],
    },
    [{ id: "upstream-1", entryKind: "provider", protocol: "openai-chat", models: [{ id: "upstream-only" }] }],
  );
  assert.deepEqual(virtualOnly, ["vm-main", "vm-chat"]);

  // 2. When all virtualModels are hidden, result is empty rather than falling back to routes.
  const allHidden = collectGroupModelIds({
    protocol: "openai-chat",
    virtualModels: [{ id: "vm-hidden", exposed: false }],
    routes: [{ gatewayId: "upstream-1", model: "gpt-5.4", enabled: true }],
  }, [{ id: "upstream-1", entryKind: "provider", protocol: "openai-chat" }]);
  assert.deepEqual(allHidden, []);

  // 3. Without virtualModels, all enabled routes pointing to provider targets are collected across protocols.
  const routeModels = collectGroupModelIds(
    {
      protocol: "openai-chat",
      routes: [
        { gatewayId: "missing", model: "orphan-model", enabled: true },
        { gatewayId: "nested-group", model: "nested-model", enabled: true },
        { gatewayId: "wrong-proto", model: "responses-only", enabled: true },
        { gatewayId: "upstream-1", model: "route-off", enabled: false },
        { gatewayId: "upstream-1", model: "gpt-5.4", enabled: true },
        { gatewayId: "upstream-2", enabled: true },
      ],
    },
    [
      { id: "nested-group", entryKind: "group", protocol: "openai-chat" },
      { id: "wrong-proto", entryKind: "provider", protocol: "openai-responses" },
      { id: "upstream-1", entryKind: "provider", protocol: "openai-chat" },
      { id: "upstream-2", entryKind: "provider", protocol: "openai-chat", models: [{ id: "gpt-5.4" }, { id: "gpt-5.4-mini" }], defaultModel: "gpt-5.4-default" },
    ],
  );
  assert.deepEqual(routeModels, ["responses-only", "gpt-5.4", "gpt-5.4-mini", "gpt-5.4-default"]);
});

test("defaultProtocolForClientAndGroup snaps CodeBuddy to openai-chat and matches WorkBuddy to group protocol", () => {
  assert.equal(defaultProtocolForClientAndGroup("workbuddy", "openai-responses"), "openai-responses");
  assert.equal(defaultProtocolForClientAndGroup("workbuddy-ai", "openai-chat"), "openai-chat");
  assert.equal(defaultProtocolForClientAndGroup("codebuddy", "openai-responses"), "openai-chat");
  assert.equal(defaultProtocolForClientAndGroup("workbuddy", "anthropic-messages"), "openai-chat");
});

test("resolveExternalConfigGuard blocks incompatible protocols, missing keys, port fallback, and user conflicts", () => {
  const anthropic = resolveExternalConfigGuard({
    client: "workbuddy",
    groupProtocol: "anthropic-messages",
    protocol: "openai-chat",
    modelId: "claude-sonnet",
    keyId: "k1",
    preview: basePreview,
    previewLoading: false,
    previewError: "",
  });
  assert.equal(anthropic.canWrite, true);
  assert.equal(anthropic.blockerTone, null);

  const cbResp = resolveExternalConfigGuard({
    client: "codebuddy",
    groupProtocol: "openai-responses",
    protocol: "openai-responses",
    modelId: "gpt-5.4",
    keyId: "k1",
    preview: basePreview,
    previewLoading: false,
    previewError: "",
  });
  assert.equal(cbResp.canWrite, false);
  assert.equal(cbResp.blockerTone, "warn");

  const mismatch = resolveExternalConfigGuard({
    client: "workbuddy",
    groupProtocol: "openai-chat",
    protocol: "openai-responses",
    modelId: "gpt-5.4",
    keyId: "k1",
    preview: basePreview,
    previewLoading: false,
    previewError: "",
  });
  assert.equal(mismatch.canWrite, true);
  assert.equal(mismatch.blockerTone, null);

  const portBlocked = resolveExternalConfigGuard({
    client: "workbuddy",
    groupProtocol: "openai-chat",
    protocol: "openai-chat",
    modelId: "gpt-5.4",
    keyId: "k1",
    preview: { ...basePreview, portReady: false, portWarning: "18321 被占用" },
    previewLoading: false,
    previewError: "",
  });
  assert.equal(portBlocked.canWrite, false);
  assert.equal(portBlocked.needsPortJump, true);

  const conflict = resolveExternalConfigGuard({
    client: "workbuddy",
    groupProtocol: "openai-chat",
    protocol: "openai-chat",
    modelId: "gpt-5.4",
    keyId: "k1",
    preview: { ...basePreview, action: "conflict" },
    previewLoading: false,
    previewError: "",
  });
  assert.equal(conflict.canWrite, false);
  assert.equal(conflict.blockerTone, "error");

  const ready = resolveExternalConfigGuard({
    client: "workbuddy",
    groupProtocol: "openai-chat",
    protocol: "openai-chat",
    modelId: "gpt-5.4",
    keyId: "k1",
    preview: basePreview,
    previewLoading: false,
    previewError: "",
  });
  assert.equal(ready.canWrite, true);
  assert.equal(ready.blockerTone, null);
});

test("formatExternalConfigPreviewJson always redacts full export keys and replaces masked placeholders", () => {
  const fullToken = `sk-hikoo-g-${"a".repeat(24)}-${"b".repeat(52)}0123456789ef`;
  assert.equal(redactExportTokenText(fullToken), "sk-hikoo-g-…0123456789ef");

  const formatted = formatExternalConfigPreviewJson({
    ...basePreview.entry,
    apiKeyPreview: fullToken,
  });
  assert.equal(formatted.includes(fullToken), false, "preview JSON must never leak plaintext export key");
  assert.equal(formatted.includes("sk-hikoo-g-…0123456789ef"), true);

  const withHint = formatExternalConfigPreviewJson(
    { ...basePreview.entry, apiKeyPreview: undefined, apiKey: "••••••••" },
    "sk-hikoo-g-…fedcba987654",
  );
  assert.equal(withHint.includes("sk-hikoo-g-…fedcba987654"), true);
});

test("0.3.12 tiered external config helpers format restart, 18488 conflict, L1/L3/L4 catalog, and 15s probe dual states", () => {
  const wbMeta = getExternalConfigClientMeta("workbuddy");
  const runningNote = wbMeta.formatWrittenNote("/Users/test/.workbuddy/models.json", true);
  assert.match(runningNote, /保存当前对话.*重启/);
  assert.doesNotMatch(runningNote, /无需重启/);

  const conflictNotice = formatPortConflictNotice({ port: 18488, otherClient: "workbuddy-ai" });
  assert.match(conflictNotice.title, /WorkBuddy AI.*18488/);
  assert.match(conflictNotice.text, /127\.0\.0\.1:18488/);

  assert.equal(formatLoopbackEndpointForProtocol("http://127.0.0.1:18321/", "anthropic-messages"), "http://127.0.0.1:18321");
  assert.equal(formatLoopbackEndpointForProtocol("http://127.0.0.1:18321", "openai-chat"), "http://127.0.0.1:18321/v1");

  const connected = formatProbeResultPresentation({
    connected: true,
    keyId: "k1",
    protocol: "openai-chat",
    path: "/v1/chat/completions",
    model: "gpt-5.4",
    status: 200,
  });
  assert.equal(connected.tone, "ok");
  assert.match(connected.badgeText, /已连通.*\/v1\/chat\/completions.*gpt-5\.4.*HTTP 200/);

  const timedOutSaved = formatProbeResultPresentation(
    { connected: false, timedOut: true, keyId: "k1" },
    { configSaved: true },
  );
  assert.equal(timedOutSaved.tone, "waiting");
  assert.match(timedOutSaved.detailText, /配置已保存/);

  const timedOutUnsaved = formatProbeResultPresentation(
    { connected: false, timedOut: true, keyId: "k1" },
    { configSaved: false },
  );
  assert.equal(timedOutUnsaved.tone, "waiting");
  assert.doesNotMatch(timedOutUnsaved.detailText, /配置已保存/);

  const savedEntryA = {
    id: "model-a",
    name: "A",
    protocol: "openai-chat",
    url: "http://127.0.0.1:18321/v1/chat/completions",
    keyId: "aaaaaaaaaaaaaaaaaaaaaaaa",
    keySuffix: "111111111111",
  };
  assert.equal(
    isExternalConfigTargetSaved(
      [savedEntryA],
      { modelId: "model-b", protocol: "openai-chat", url: "http://127.0.0.1:18321/v1/chat/completions", keyId: savedEntryA.keyId, keySuffix: savedEntryA.keySuffix },
    ),
    false,
  );
  assert.equal(
    isExternalConfigTargetSaved(
      [savedEntryA],
      { modelId: "model-a", protocol: "openai-chat", url: "http://127.0.0.1:18321/v1/chat/completions", keyId: savedEntryA.keyId, keySuffix: savedEntryA.keySuffix },
    ),
    true,
  );
  // Switching to Key B for the same model must report unsaved until written and read back.
  assert.equal(
    isExternalConfigTargetSaved(
      [savedEntryA],
      { modelId: "model-a", protocol: "openai-chat", url: "http://127.0.0.1:18321/v1/chat/completions", keyId: "bbbbbbbbbbbbbbbbbbbbbbbb", keySuffix: "222222222222" },
    ),
    false,
  );
  // Rotating Key A (same keyId, new suffix) must report unsaved until rewritten and read back.
  assert.equal(
    isExternalConfigTargetSaved(
      [savedEntryA],
      { modelId: "model-a", protocol: "openai-chat", url: "http://127.0.0.1:18321/v1/chat/completions", keyId: savedEntryA.keyId, keySuffix: "333333333333" },
    ),
    false,
  );
  // Legacy entries lacking persisted key ownership must not falsely report saved for a specific selected key.
  assert.equal(
    isExternalConfigTargetSaved(
      [{ id: "model-a", name: "A", protocol: "openai-chat", url: "http://127.0.0.1:18321/v1/chat/completions" }],
      { modelId: "model-a", protocol: "openai-chat", url: "http://127.0.0.1:18321/v1/chat/completions", keyId: savedEntryA.keyId, keySuffix: savedEntryA.keySuffix },
    ),
    false,
  );
  // Stale or missing on-disk maxInputTokens must not report saved when preview expects an updated context window.
  assert.equal(
    isExternalConfigTargetSaved(
      [{ ...savedEntryA, maxInputTokens: 128_000 }],
      { modelId: "model-a", protocol: "openai-chat", url: savedEntryA.url, keyId: savedEntryA.keyId, keySuffix: savedEntryA.keySuffix, maxInputTokens: 1_000_000 },
    ),
    false,
  );
  assert.equal(
    isExternalConfigTargetSaved(
      [savedEntryA],
      { modelId: "model-a", protocol: "openai-chat", url: savedEntryA.url, keyId: savedEntryA.keyId, keySuffix: savedEntryA.keySuffix, maxInputTokens: 1_000_000 },
    ),
    false,
  );
  assert.equal(
    isExternalConfigTargetSaved(
      [{ ...savedEntryA, maxInputTokens: 1_000_000 }],
      { modelId: "model-a", protocol: "openai-chat", url: savedEntryA.url, keyId: savedEntryA.keyId, keySuffix: savedEntryA.keySuffix, maxInputTokens: 1_000_000 },
    ),
    true,
  );

  // L3 scope key must bind loopback endpoint (including port) as well as target, keyId, keySuffix, model, and protocol.
  const l3Scope18321 = buildExternalConfigL3ScopeKey({
    targetId: "qoder-cn-cli",
    keyId: savedEntryA.keyId,
    keySuffix: savedEntryA.keySuffix,
    modelId: "model-a",
    protocol: "openai-chat",
    loopbackEndpoint: "http://127.0.0.1:18321/v1",
  });
  const l3Scope18322 = buildExternalConfigL3ScopeKey({
    targetId: "qoder-cn-cli",
    keyId: savedEntryA.keyId,
    keySuffix: savedEntryA.keySuffix,
    modelId: "model-a",
    protocol: "openai-chat",
    loopbackEndpoint: "http://127.0.0.1:18322/v1",
  });
  const l3ScopeRotated = buildExternalConfigL3ScopeKey({
    targetId: "qoder-cn-cli",
    keyId: savedEntryA.keyId,
    keySuffix: "333333333333",
    modelId: "model-a",
    protocol: "openai-chat",
    loopbackEndpoint: "http://127.0.0.1:18321/v1",
  });
  assert.notEqual(l3Scope18321, l3Scope18322, "port hot-switch must invalidate prior L3 saved receipt");
  assert.notEqual(l3Scope18321, l3ScopeRotated, "key rotation must invalidate prior L3 saved receipt");

  const pathErr = formatProbeResultPresentation({ connected: false, keyId: "k1", errorKind: "path" });
  assert.equal(pathErr.tone, "error");
  assert.match(pathErr.badgeText, /路径/);

  const rateLimited = formatProbeResultPresentation({ connected: false, keyId: "k1", errorKind: "rate_limited" });
  assert.equal(rateLimited.tone, "waiting");
  assert.match(rateLimited.badgeText, /429/);

  assert.equal(EXTERNAL_CONFIG_L1_ENGINES.length, 10);
  assert.equal(EXTERNAL_CONFIG_L1_ENGINES.includes("智谱 ZCode"), true);
  assert.equal(EXTERNAL_CONFIG_L1_ENGINES.includes("Gemini CLI"), false);
  assert.equal(EXTERNAL_CONFIG_L3_SPECS.length, 2);
  for (const spec of EXTERNAL_CONFIG_L3_SPECS) {
    assert.equal(spec.badge, "L3 · 实验向导");
    assert.equal(spec.steps.length, 7);
    assert.match(spec.safetyNote, /127\.0\.0\.1/);
    for (const step of spec.steps) {
      assert.doesNotMatch(step, /^\d+\.\s/);
      assert.equal(step.includes("`"), false);
    }
  }
  assert.equal(EXTERNAL_CONFIG_L4_BOUNDARIES.length, 3);
  for (const item of EXTERNAL_CONFIG_L4_BOUNDARIES) {
    assert.equal(item.reason.includes("注入"), false);
  }
});

test("0.3.12 smart-reset strategy and OpenRouter official HTTPS managementKey payload guard", async () => {
  const { buildGatewayPayload, createDraftFromGateway, getStrategyOptions, isOpenRouterOfficialUrl } =
    await importGatewayDraftModule();
  assert.ok(getStrategyOptions().some((opt) => opt.value === "smart-reset"));
  assert.equal(isOpenRouterOfficialUrl("openrouter", "api-key", "https://openrouter.ai/api/v1"), true);
  assert.equal(isOpenRouterOfficialUrl("openrouter", "api-key", "https://evil.example/api/v1"), false);
  assert.equal(isOpenRouterOfficialUrl("openrouter", "api-key", "http://openrouter.ai/api/v1"), false);
  assert.equal(isOpenRouterOfficialUrl("openai", "api-key", "https://openrouter.ai/api/v1"), false);

  const officialDraft = {
    ...createDraftFromGateway(),
    id: "or-main",
    adapter: "openrouter",
    authMode: "api-key",
    upstreamUrl: "https://openrouter.ai/api/v1",
    managementKey: "sk-or-mgmt-123",
  };
  const officialPayload = buildGatewayPayload(officialDraft, undefined);
  assert.equal(officialPayload.managementKey, "sk-or-mgmt-123");

  const nonOfficialPayload = buildGatewayPayload(
    { ...officialDraft, upstreamUrl: "https://proxy.example.com/api/v1" },
    undefined,
  );
  assert.equal(nonOfficialPayload.managementKey, undefined);
});

test("0.3.15 multi-protocol draft omits endpoints for single-protocol, serializes multi-protocol, and guards last enabled protocol", async () => {
  const {
    applyAdapterPresetToDraft,
    buildGatewayPayload,
    createDraftFromGateway,
    createInitialAutoPresetMeta,
    getDraftEnabledProtocols,
    resolveProviderRouteProtocol,
    setPrimaryProtocolDraft,
    toggleProtocolEndpointDraft,
  } = await importGatewayDraftModule();

  // Single-protocol canonical serialization omits `endpoints`
  const single = {
    ...createDraftFromGateway(),
    id: "deepseek",
    protocol: "openai-chat",
    upstreamUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
  };
  const singlePayload = buildGatewayPayload(single, undefined);
  assert.equal("endpoints" in singlePayload.document, false);

  // Preset with defaultEnabledProtocols + sharedAuthHeader initializes all protocols and retains shared Bearer auth
  const opencodePreset = {
    id: "opencode-go",
    name: "OpenCode Go",
    supportedProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
    defaultEnabledProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
    defaultUpstreamUrl: "https://opencode.ai/inference/go/openai/v1",
    protocolUpstreamUrls: {
      "openai-chat": "https://opencode.ai/inference/go/openai/v1",
      "openai-responses": "https://opencode.ai/inference/go/openai/v1",
      "anthropic-messages": "https://opencode.ai/inference/go/anthropic/v1",
    },
    defaultAuthMode: "api-key",
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
    sharedAuthHeader: true,
    capabilities: { listModels: true, queryQuota: true, classifyError: true },
  };
  const applied = applyAdapterPresetToDraft(createDraftFromGateway(), opencodePreset, createInitialAutoPresetMeta(), {
    fromPresetWall: true,
  });
  assert.deepEqual(getDraftEnabledProtocols(applied.draft), ["openai-chat", "openai-responses", "anthropic-messages"]);
  const multiPayload = buildGatewayPayload(applied.draft, undefined);
  assert.equal(multiPayload.document.protocol, "openai-chat");
  assert.equal(multiPayload.document.authHeader, "Authorization");
  assert.equal(multiPayload.document.authPrefix, "Bearer ");
  assert.equal(multiPayload.document.endpoints["anthropic-messages"].upstreamUrl, "https://opencode.ai/inference/go/anthropic/v1");

  // Presets without sharedAuthHeader keep protocol-default auth (do not force Bearer onto Anthropic endpoints)
  const nonShared = applyAdapterPresetToDraft(
    createDraftFromGateway(),
    { ...opencodePreset, id: "deepseek", sharedAuthHeader: undefined },
    createInitialAutoPresetMeta(),
    { fromPresetWall: true },
  );
  assert.equal(buildGatewayPayload(nonShared.draft, undefined).document.authHeader, undefined);

  // Virtual/group route protocol resolution matches native endpoint first, then group protocol
  const multiProvider = {
    entryKind: "provider",
    protocol: "openai-chat",
    defaultModel: "gpt-5.4",
    endpoints: {
      "openai-chat": { upstreamUrl: "https://opencode.ai/inference/go/openai/v1", defaultModel: "gpt-5.4" },
      "anthropic-messages": {
        upstreamUrl: "https://opencode.ai/inference/go/anthropic/v1",
        models: [{ id: "claude-native" }],
      },
    },
  };
  assert.equal(resolveProviderRouteProtocol(multiProvider, "anthropic-messages"), "anthropic-messages");
  assert.equal(resolveProviderRouteProtocol(multiProvider, "openai-chat", "claude-native"), "anthropic-messages");
  assert.equal(resolveProviderRouteProtocol(multiProvider, "openai-chat", "gpt-5.4"), "openai-chat");

  // Promote primary and guard disabling the last enabled protocol
  const promoted = setPrimaryProtocolDraft(applied.draft, "anthropic-messages");
  assert.equal(promoted.protocol, "anthropic-messages");
  assert.equal(promoted.upstreamUrl, "https://opencode.ai/inference/go/anthropic/v1");
  const oneLeft = toggleProtocolEndpointDraft(
    toggleProtocolEndpointDraft(promoted, "openai-chat", false),
    "openai-responses",
    false,
  );
  assert.deepEqual(getDraftEnabledProtocols(oneLeft), ["anthropic-messages"]);
  const cannotDisableLast = toggleProtocolEndpointDraft(oneLeft, "anthropic-messages", false);
  assert.deepEqual(getDraftEnabledProtocols(cannotDisableLast), ["anthropic-messages"]);
});

test("gateway-draft preserves and serializes ModelRow.contextLength across primary and extra endpoints", async () => {
  const { createDraftFromGateway, buildGatewayPayload } = await importGatewayDraftModule();
  const saved = {
    id: "or-main",
    name: "OpenRouter",
    entryKind: "provider",
    protocol: "openai-chat",
    upstreamUrl: "https://openrouter.ai/api/v1",
    defaultModel: "claude-sonnet-4-6",
    models: [
      { id: "claude-sonnet-4-6", requestModel: "anthropic/claude-sonnet-4-6", contextLength: 200_000 },
      { id: "custom-no-ctx", requestModel: "custom/model" },
    ],
    endpoints: {
      "anthropic-messages": {
        upstreamUrl: "https://openrouter.ai/api",
        enabled: true,
        models: [{ id: "claude-opus-4-6", contextLength: 1_048_576 }],
      },
    },
  };
  const draft = createDraftFromGateway(saved);
  assert.equal(draft.models[0].contextLength, 200_000);
  assert.equal(draft.models[1].contextLength, undefined);
  assert.equal(draft.endpoints["anthropic-messages"].models[0].contextLength, 1_048_576);

  // Adding a model row with invalid contextLength strips it cleanly while keeping valid positive integers.
  draft.endpoints["openai-chat"].models.push({ id: "bad-ctx", requestModel: "bad", contextLength: -10 });
  draft.models = draft.endpoints["openai-chat"].models;
  const payload = buildGatewayPayload(draft, saved);
  assert.deepEqual(payload.document.models, [
    { id: "claude-sonnet-4-6", requestModel: "anthropic/claude-sonnet-4-6", contextLength: 200_000 },
    { id: "custom-no-ctx", requestModel: "custom/model" },
    { id: "bad-ctx", requestModel: "bad" },
  ]);
  assert.deepEqual(payload.document.endpoints["anthropic-messages"].models, [
    { id: "claude-opus-4-6", contextLength: 1_048_576 },
  ]);
});
