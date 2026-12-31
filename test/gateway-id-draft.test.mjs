import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { invalidArgument, isValidHikooId } from "@hikoo-core/ai-law-contracts";
import { i18n, slugifyHikooId, validateHikooIdInput } from "@hikoo-core/ai-weaver-ui";
import { formatVortexError } from "@hikoo-core/ai-weaver-ui/react";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL("../ui/src", import.meta.url)),
    loader: "ts",
    contents: [
      'export * from "./gateway-draft.ts";',
      'export * from "./export-keys-state.ts";',
      'export * from "./external-config-model.ts";',
      'export { buildDocumentFromDraft, deriveDraftFromBuiltin, draftFromDocument, isLocalAdapterDraftDirty, shouldShowRegionProtocolOverrides, toggleLocalAdapterDraftProtocol } from "./components/LocalAdapterLibraryDialog.tsx";',
    ].join("\n"),
  },
  bundle: true,
  format: "esm",
  platform: "node",
  jsx: "automatic",
  write: false,
  plugins: [{
    name: "resolve-hikoo-packages",
    setup(builder) {
      builder.onResolve({ filter: /^(react(?:-dom)?(?:\/|$)|@hikoo-core\/)/ }, ({ path }) => ({
        path: import.meta.resolve(path), external: true,
      }));
    },
  }],
});
const draftModuleUrl = `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`;
const {
  GROUP_SECTIONS,
  PROVIDER_SECTIONS,
  applyExportKeyCreated,
  applyExportKeysListError,
  applyExportKeysListSuccess,
  applySubscriptionTargetToDraft,
  buildDocumentFromDraft,
  buildUniquePresetGatewayId,
  copyGatewaySection,
  createDraftFromGateway,
  createInitialAutoPresetMeta,
  createInitialExportKeysState,
  deriveDraftFromBuiltin,
  draftFromDocument,
  errorText,
  formatProbeFailureSummary,
  formatTestResultSummary,
  gatewayNeedsAttention,
  gatewayTone,
  isGatewaySaveMutationLocked,
  isGatewaySectionDirty,
  isLocalAdapterDraftDirty,
  parseBackendGroupRouteError,
  parseGatewayModelInUseReferences,
  resolveExportKeysViewMode,
  resolveExternalConfigGuard,
  resolveExternalConfigKeySlotState,
  shouldShowRegionProtocolOverrides,
  suggestDerivedGroupId,
  summarizeGroupRoutes,
  toggleLocalAdapterDraftProtocol,
  validateGroupRoutesForSave,
} = await import(draftModuleUrl);

test("preset IDs normalize invalid characters and avoid reserved or occupied names", () => {
  assert.equal(buildUniquePresetGatewayId(" My_Adapter "), "my-adapter");
  assert.equal(buildUniquePresetGatewayId("___"), "provider");
  assert.equal(buildUniquePresetGatewayId("AUX"), "aux-1");
  assert.equal(buildUniquePresetGatewayId("AUX", new Set(["aux-1"])), "aux-2");
  assert.equal(buildUniquePresetGatewayId("relay", new Set(["relay", "relay-2"])), "relay-3");
});

test("preset IDs fit the 64-character limit including collision suffixes", () => {
  const fullId = "a".repeat(64);
  assert.equal(buildUniquePresetGatewayId(`${fullId}extra`), fullId);

  const prefix = "a".repeat(62);
  const id = buildUniquePresetGatewayId(fullId, new Set([fullId, `${prefix}-2`]));
  assert.equal(id, `${prefix}-3`);
  assert.ok(isValidHikooId(id));
});

test("derived groups keep their group suffix and find the next available ID", () => {
  const providerId = "a".repeat(64);
  const base = suggestDerivedGroupId(providerId, new Set());
  const occupied = new Set([base]);
  const derived = suggestDerivedGroupId(providerId, occupied);
  assert.ok(isValidHikooId(base));
  assert.ok(isValidHikooId(derived));
  assert.match(base, /-group$/);
  assert.match(derived, /-group-2$/);
  assert.ok(!occupied.has(derived));

  const consecutive = new Set(["relay-group"]);
  for (let suffix = 2; suffix <= 1000; suffix += 1) consecutive.add(`relay-group-${suffix}`);
  assert.equal(suggestDerivedGroupId("relay", consecutive), "relay-group-1001");
});

test("subscription presets retain their suffix when the target ID is at the length limit", () => {
  const targetId = `${"a".repeat(60)}-cli`;
  const target = {
    targetId,
    displayName: "Subscription",
    baseUrl: "https://fixture.invalid/v1",
    protocols: ["openai-chat"],
  };
  const { draft } = applySubscriptionTargetToDraft(
    createDraftFromGateway(undefined, "provider"),
    target,
    createInitialAutoPresetMeta(),
    { fromPresetWall: true, existingIds: new Set([`${"a".repeat(60)}-sub`]) },
  );
  assert.match(draft.id, /-sub-2$/);
  assert.ok(isValidHikooId(draft.id));
  assert.equal(draft.subscriptionTarget, targetId);
});

test("gateway name and preset suggestions avoid the same occupied IDs", () => {
  const existingIds = new Set(["relay", "relay-2"]);
  assert.equal(validateHikooIdInput("relay", { existingIds }).code, "duplicate");

  const fromName = slugifyHikooId("Relay", { fallbackPrefix: "gateway", existingIds });
  assert.equal(fromName, buildUniquePresetGatewayId("relay", existingIds));
  assert.equal(validateHikooIdInput(fromName, { existingIds }).code, "ok");
});

test("local adapter ID errors explain the ID rules in both locales", (t) => {
  const initialLocale = i18n.get();
  t.after(() => i18n.set(initialLocale));
  const raw = "Invalid local adapter ID.";
  const rpcError = invalidArgument(raw);

  for (const [locale, idRules] of [
    ["zh-CN", /小写字母.*数字.*连字符.*保留名/],
    ["en", /lowercase letters.*digits.*hyphens.*no underscores.*reserved names/i],
  ]) {
    i18n.set(locale);
    const message = formatVortexError(raw);
    assert.match(message, idRules);
    assert.ok(!message.includes(raw));
    assert.equal(errorText(rpcError), message);
  }
});

test("gateway userTags participate in unified section dirty tracking and section copy", () => {
  assert.ok(PROVIDER_SECTIONS.includes("tags"));
  assert.ok(GROUP_SECTIONS.includes("tags"));

  const base = createDraftFromGateway({
    id: "gw-1",
    name: "Gateway",
    entryKind: "provider",
    protocol: "openai-chat",
    upstreamUrl: "https://api.example.com/v1",
    authMode: "api-key",
    apiKeyConfigured: true,
    userTags: ["prod", "primary"],
    document: { specVersion: "1", name: "Gateway", protocol: "openai-chat", upstreamUrl: "https://api.example.com/v1" },
  });
  assert.equal(isGatewaySectionDirty("tags", base, base), false);
  assert.equal(isGatewaySectionDirty("tags", { ...base, draftUserTags: [" prod ", "primary", "prod"] }, base), false);
  assert.equal(isGatewaySectionDirty("tags", { ...base, draftUserTags: ["prod"] }, base), true);
  assert.equal(isGatewaySectionDirty("tags", { ...base, draftUserTags: [] }, base), true);

  const edited = { ...base, draftUserTags: ["staging"] };
  const copied = copyGatewaySection(base, edited, "tags");
  assert.deepEqual(copied.draftUserTags, ["staging"]);
  assert.notEqual(copied.draftUserTags, edited.draftUserTags);
});

test("Wave C1 B: validateGroupRoutesForSave produces field-level validation issues for empty routes and virtual models", () => {
  i18n.set("zh-CN");
  const emptyIssues = validateGroupRoutesForSave({
    entryKind: "group",
    routes: [],
    virtualModels: [],
  });
  assert.deepEqual(emptyIssues.map((i) => i.fieldId), ["gate-group-routes-card"]);

  const legacyEmptyProvider = validateGroupRoutesForSave({
    entryKind: "group",
    routes: [{ gatewayId: "", model: "" }],
    virtualModels: [],
  });
  assert.deepEqual(legacyEmptyProvider.map((i) => i.fieldId), ["gate-group-legacy-route-0-provider"]);

  const vmIssues = validateGroupRoutesForSave({
    entryKind: "group",
    routes: [],
    virtualModels: [
      { id: "", routes: [] },
      { id: "coding-fast", routes: [{ gatewayId: "", model: "gpt-5" }] },
    ],
  });
  assert.deepEqual(
    vmIssues.map((i) => i.fieldId),
    [
      "gate-group-vm-id-0",
      "gate-group-vm-routes-0",
      "gate-group-vm-1-route-0-provider",
    ],
  );

  const okIssues = validateGroupRoutesForSave({
    entryKind: "group",
    routes: [{ gatewayId: "openrouter", model: "claude-4" }],
    virtualModels: [{ id: "coding-fast", routes: [{ gatewayId: "openrouter", model: "claude-4" }] }],
  });
  assert.deepEqual(okIssues, []);

  // R-13: backend structured errors (deleted provider / all disabled routes) map cleanly onto form field IDs
  const deletedProviderErr = parseBackendGroupRouteError(
    {
      message: "未找到目标供应商「gone-gw」，请重新选择。",
      details: { code: "GATEWAY_GROUP_INVALID", field: "gatewayId", virtualModelIndex: 0, routeIndex: 1 },
    },
    { entryKind: "group", virtualModels: [{ id: "coding-fast", routes: [] }] },
  );
  assert.equal(deletedProviderErr?.fieldId, "gate-group-vm-0-route-1-provider");
  assert.equal(deletedProviderErr?.virtualModelIndex, 0);
  assert.equal(deletedProviderErr?.routeIndex, 1);

  const allDisabledErr = parseBackendGroupRouteError(
    {
      message: "请至少启用一条供应商路线。",
      details: { code: "GATEWAY_GROUP_INVALID", field: "routes" },
    },
    { entryKind: "group", virtualModels: [] },
  );
  assert.equal(allDisabledErr?.fieldId, "gate-group-routes-card");
});

test("structured timeout rejections locate the advanced field in each gateway form", () => {
  const error = invalidArgument("timeoutMs must be an integer between 5000 and 600000", { field: "timeoutMs" });
  assert.equal(parseBackendGroupRouteError(error, { entryKind: "provider", virtualModels: [] })?.fieldId, "gate-provider-timeout");
  assert.equal(parseBackendGroupRouteError(error, { entryKind: "group", virtualModels: [] })?.fieldId, "gate-group-timeout");
});

test("Wave C1 R-5: formatTestResultSummary classifies 401/403/404/429/500/invalid/public/verified/no-auth honestly", () => {
  i18n.set("zh-CN");
  const base = { latencyMs: 42, testedUrl: "https://api.example.com/v1/chat/completions", endpointReachable: true };

  // 1. Explicit credential rejection (401/403 with authRejected: true)
  const r401 = formatTestResultSummary({ ...base, ok: false, httpStatus: 401, authVerified: false, authRejected: true, errorCode: "UPSTREAM_AUTH_ERROR" }, "zh-CN");
  assert.equal(r401.tone, "error");
  assert.match(r401.title, /密钥无效或被拒绝/);

  const r403 = formatTestResultSummary({ ...base, ok: false, httpStatus: 403, authVerified: false, authRejected: true, errorCode: "UPSTREAM_AUTH_ERROR" }, "zh-CN");
  assert.equal(r403.tone, "error");
  assert.match(r403.title, /密钥无效或被拒绝/);

  // 2. Non-auth failures must NEVER claim invalid key
  for (const [label, payload] of [
    ["404", { ...base, ok: false, httpStatus: 404, authVerified: false, errorCode: "UPSTREAM_HTTP_ERROR" }],
    ["429", { ...base, ok: false, httpStatus: 429, authVerified: false, errorCode: "GATEWAY_RATE_LIMITED" }],
    ["500", { ...base, ok: false, httpStatus: 500, authVerified: false, errorCode: "UPSTREAM_HTTP_ERROR" }],
    ["invalid-json-200", { ...base, ok: false, httpStatus: 200, authVerified: false, errorCode: "GATEWAY_INVALID_RESPONSE" }],
    ["no-key-401", { ...base, ok: false, httpStatus: 401, authVerified: false, authRejected: false, errorCode: "UPSTREAM_HTTP_ERROR" }],
  ]) {
    const out = formatTestResultSummary(payload, "zh-CN");
    assert.equal(out.tone, "error", label);
    assert.doesNotMatch(out.title, /密钥无效|被拒绝/, `${label} must not blame API key`);
  }
  assert.match(formatProbeFailureSummary({ httpStatus: 401, authRejected: false }).badge, /需要鉴权/);

  // 3. Public /models without verified key -> warn
  const rPublic = formatTestResultSummary({ ...base, testedUrl: "https://api.example.com/v1/models", ok: true, httpStatus: 200, authVerified: false, verificationMode: "models-public" }, "zh-CN");
  assert.equal(rPublic.tone, "warn");
  assert.match(rPublic.title, /密钥尚未验证/);

  // 4. Verified key inference -> ok + key valid
  const rVerified = formatTestResultSummary({ ...base, ok: true, httpStatus: 200, authVerified: true, verificationMode: "inference" }, "zh-CN");
  assert.equal(rVerified.tone, "ok");
  assert.match(rVerified.title, /密钥有效/);

  // 5. Auth-not-required (authMode="none") -> ok, never claims key valid, never warns unverified
  const rNoAuth = formatTestResultSummary({ ...base, ok: true, httpStatus: 200, authVerified: false, verificationMode: "auth-not-required" }, "zh-CN");
  assert.equal(rNoAuth.tone, "ok");
  assert.match(rNoAuth.title, /免鉴权/);
  assert.doesNotMatch(rNoAuth.title, /密钥有效|尚未验证/);
});

test("W7-06: export keys state and external config guard block create while loading or failed and recover on retry", () => {
  const initial = createInitialExportKeysState();
  assert.equal(resolveExportKeysViewMode(initial, true), "loading");
  assert.equal(resolveExternalConfigKeySlotState({ keysViewMode: "loading", enabledKeyCount: 0 }), "loading");
  const loadingGuard = resolveExternalConfigGuard({
    client: "workbuddy", protocol: "openai-chat", modelId: "gpt-5", keyId: "", keysViewMode: "loading",
    preview: null, previewLoading: false, previewError: "",
  });
  assert.equal(loadingGuard.canWrite, false);
  assert.doesNotMatch(loadingGuard.blockerText ?? "", /一键生成|Create Default Key/);

  const initErr = applyExportKeysListError(initial, "vault unavailable");
  assert.equal(resolveExportKeysViewMode(initErr, false), "load-error");
  assert.equal(resolveExternalConfigKeySlotState({ keysViewMode: "load-error", enabledKeyCount: 0 }), "load-error");
  const errGuard = resolveExternalConfigGuard({
    client: "workbuddy", protocol: "openai-chat", modelId: "gpt-5", keyId: "", keysViewMode: "load-error",
    preview: null, previewLoading: false, previewError: "",
  });
  assert.equal(errGuard.blockerTone, "error");
  assert.doesNotMatch(errGuard.blockerText ?? "", /一键生成|Create Default Key/);

  const key1 = { keyId: "ek-1", name: "Default", enabled: true, createdAt: "2026-12-27T00:00:00Z" };
  const afterCreate = applyExportKeyCreated(initErr, key1);
  assert.equal(resolveExportKeysViewMode(afterCreate, false), "ready");
  assert.equal(resolveExportKeysViewMode(applyExportKeysListError(afterCreate, "timeout"), false), "ready");

  const retryReady = applyExportKeysListSuccess([key1]);
  assert.equal(resolveExportKeysViewMode(retryReady, false), "ready");
  assert.equal(resolveExternalConfigKeySlotState({ keysViewMode: "ready", enabledKeyCount: 1 }), "ready");
  assert.equal(resolveExportKeysViewMode(applyExportKeysListSuccess([]), false), "empty");
});

test("W7-19: gateway save lock blocks mutations on active saving scope without locking switched gateways", () => {
  const editScope = { creating: false, createSeq: 1, editorGen: 4, gatewayId: "gw-1" };
  assert.equal(isGatewaySaveMutationLocked(editScope, editScope), true);
  assert.equal(isGatewaySaveMutationLocked(editScope, { ...editScope, editorGen: 5, gatewayId: "gw-2" }), false);
  assert.equal(isGatewaySaveMutationLocked(null, editScope), false);

  const createScope = { creating: true, createSeq: 2, editorGen: 6, gatewayId: undefined };
  assert.equal(isGatewaySaveMutationLocked(createScope, createScope), true);
  assert.equal(isGatewaySaveMutationLocked(createScope, { ...createScope, createSeq: 3 }), false);
  assert.equal(isGatewaySaveMutationLocked(createScope, { creating: false, createSeq: 2, editorGen: 6, gatewayId: "gw-1" }), false);
});

test("W8-25 R-4/R-6: preserves regional protocolUpstreamUrls across draft toggle undo, clips on save, and hides empty region override entry", () => {
  const moonshot = {
    id: "moonshot", name: "Moonshot", source: "builtin",
    supportedProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
    defaultUpstreamUrl: "https://api.moonshot.cn/v1",
    protocolUpstreamUrls: { "openai-chat": "https://api.moonshot.cn/v1", "openai-responses": "https://api.moonshot.cn/v1", "anthropic-messages": "https://api.moonshot.cn/anthropic" },
    regionalEndpoints: [
      { id: "cn", label: "CN", upstreamUrl: "https://api.moonshot.cn/v1", protocolUpstreamUrls: { "openai-chat": "https://api.moonshot.cn/v1", "openai-responses": "https://api.moonshot.cn/v1", "anthropic-messages": "https://api.moonshot.cn/anthropic" } },
      { id: "global", label: "Global", upstreamUrl: "https://api.moonshot.ai/v1", protocolUpstreamUrls: { "openai-chat": "https://api.moonshot.ai/v1", "openai-responses": "https://api.moonshot.ai/v1", "anthropic-messages": "https://api.moonshot.ai/anthropic" } },
    ],
    capabilities: { listModels: true, queryQuota: true, classifyError: true },
  };

  // Core capture: clone -> serialize -> reload -> unrelated edit keeps both regions' protocolUpstreamUrls
  const cloned = buildDocumentFromDraft(deriveDraftFromBuiltin(moonshot, new Set()).draft);
  const reloadedDraft = { ...draftFromDocument(cloned), description: "mirror" };
  assert.deepEqual(buildDocumentFromDraft(reloadedDraft).regionalEndpoints, moonshot.regionalEndpoints);

  // R-4: unchecking then re-checking a protocol in the same unsaved draft restores top-level and regional URLs; saving while unchecked clips them
  const unchecked = toggleLocalAdapterDraftProtocol(reloadedDraft, "anthropic-messages");
  const restored = buildDocumentFromDraft(toggleLocalAdapterDraftProtocol(unchecked, "anthropic-messages"));
  assert.equal(restored.protocolUpstreamUrls["anthropic-messages"], "https://api.moonshot.cn/anthropic");
  assert.deepEqual(restored.regionalEndpoints, moonshot.regionalEndpoints);
  const clipped = buildDocumentFromDraft(unchecked);
  assert.deepEqual(clipped.supportedProtocols, ["openai-chat", "openai-responses"]);
  assert.equal("anthropic-messages" in (clipped.protocolUpstreamUrls ?? {}), false);
  assert.ok(clipped.regionalEndpoints.every((r) => !("anthropic-messages" in (r.protocolUpstreamUrls ?? {}))));

  // R-6 & legacy boundary: region without protocol overrides stays omitted on save and hides override entry
  const legacyDraft = draftFromDocument({
    specVersion: "1", id: "legacy-r", name: "Legacy", supportedProtocols: ["openai-chat", "anthropic-messages"],
    regionalEndpoints: [{ id: "cn", label: "CN", upstreamUrl: "https://cn.example/v1" }],
  });
  assert.deepEqual(buildDocumentFromDraft(legacyDraft).regionalEndpoints, [{ id: "cn", label: "CN", upstreamUrl: "https://cn.example/v1" }]);
  assert.equal(shouldShowRegionProtocolOverrides(legacyDraft.regionalEndpoints[0], legacyDraft.supportedProtocols), false);
  assert.equal(shouldShowRegionProtocolOverrides(reloadedDraft.regionalEndpoints[0], reloadedDraft.supportedProtocols), true);
});

test("W14-D4-4: exposed virtual model without enabled route is flagged individually even when another model is healthy", () => {
  i18n.set("zh-CN");
  const issues = validateGroupRoutesForSave({
    entryKind: "group",
    routes: [],
    virtualModels: [
      { id: "healthy-model", exposed: true, routes: [{ gatewayId: "p1", model: "m1", enabled: true }] },
      { id: "broken-model", exposed: true, routes: [{ gatewayId: "p1", model: "m2", enabled: false }] },
      { id: "hidden-model", exposed: false, routes: [{ gatewayId: "p1", model: "m3", enabled: false }] },
    ],
  });
  assert.deepEqual(issues.map((i) => i.fieldId), ["gate-group-vm-routes-1"]);
  assert.equal(issues[0].virtualModelIndex, 1);
  assert.match(issues[0].message, /broken-model/);

  const provider = { id: "p1", name: "P1", entryKind: "provider", authMode: "none", apiKeyConfigured: true, subscriptionAuthorized: false };
  const group = {
    id: "g1",
    name: "G1",
    entryKind: "group",
    virtualModels: [
      { id: "healthy-model", exposed: true, routes: [{ gatewayId: "p1", enabled: true }] },
      { id: "broken-model", exposed: true, routes: [{ gatewayId: "p1", enabled: false }] },
    ],
  };
  const summary = summarizeGroupRoutes(group, [provider, group]);
  assert.equal(summary.exposedWithoutRouteCount, 1);
  assert.equal(gatewayNeedsAttention(group, [provider, group]), true);
  assert.equal(gatewayTone(group, [provider, group]), "waiting");

  const saveErr = errorText({
    code: "INVALID_ARGUMENT",
    message: "请为公开模型「broken-model」至少启用一条供应商路线，或下架该模型。",
    details: { code: "GATEWAY_GROUP_INVALID", field: "routes", virtualModelIndex: 1, modelId: "broken-model", reasons: ["NO_ENABLED_ROUTES"] },
  });
  assert.match(saveErr, /broken-model.*对外展示/);
  const otherRouteErr = errorText({
    code: "INVALID_ARGUMENT",
    message: "未找到目标供应商「gone-gw」，请重新选择。",
    details: { code: "GATEWAY_GROUP_INVALID", field: "gatewayId", virtualModelIndex: 0, routeIndex: 1, reasons: ["ROUTE_TARGET_NOT_FOUND:gone-gw"] },
  });
  assert.match(otherRouteErr, /未找到目标供应商「gone-gw」/);
  assert.doesNotMatch(otherRouteErr, /公开虚拟模型/);
});

test("W14-D4-7: GATEWAY_IN_USE model references parse and format disappearing model IDs and bound identities", () => {
  const err = {
    code: "FAILED_PRECONDITION",
    details: {
      code: "GATEWAY_IN_USE",
      ref: "GT-1082",
      gatewayId: "g1",
      references: [{ modelId: "old-alias", identityId: "id-coder", name: "代码龙女" }],
    },
  };
  assert.deepEqual(parseGatewayModelInUseReferences(err), [
    { modelId: "old-alias", identityId: "id-coder", name: "代码龙女" },
  ]);
  i18n.set("zh-CN");
  const zh = errorText(err);
  assert.match(zh, /old-alias.*代码龙女/);
  assert.doesNotMatch(zh, /GT-1082/);
  i18n.set("en");
  const en = errorText(err);
  assert.match(en, /public model "old-alias" is still directly bound by identity 代码龙女/);
  assert.doesNotMatch(en, /GT-1082|identit\(ies\)/);
  i18n.set("zh-CN");
});

test("W18-D5-06: isLocalAdapterDraftDirty tracks unsaved edits and returns clean when restored", () => {
  const base = draftFromDocument({
    specVersion: "1",
    id: "corp-gw",
    name: "Corp GW",
    supportedProtocols: ["openai-chat"],
    defaultAuthMode: "api-key",
    quotaMode: "manual-only",
  });
  assert.equal(isLocalAdapterDraftDirty(base, base), false);
  const edited = { ...base, name: "Corp GW Edited" };
  assert.equal(isLocalAdapterDraftDirty(edited, base), true);
  assert.equal(isLocalAdapterDraftDirty({ ...edited, name: "Corp GW" }, base), false);
});

test("D4-03: HTTP 200 rejected-key error reports auth failure in zh/en without blaming unreachable or valid key", () => {
  const prevLocale = i18n.get();
  const payload = {
    latencyMs: 38,
    testedUrl: "https://api.example.com/v1/chat/completions",
    endpointReachable: true,
    ok: false,
    httpStatus: 200,
    authVerified: false,
    authRejected: true,
    errorCode: "GATEWAY_AUTH_ERROR",
    error: "接口端点可达，但供应商拒绝了当前 API Key，请核对密钥。",
  };
  try {
    i18n.set("zh-CN");
    const zhSummary = formatTestResultSummary(payload, "zh-CN");
    assert.equal(zhSummary.tone, "error");
    assert.match(zhSummary.title, /密钥无效或被拒绝/);
    assert.doesNotMatch(zhSummary.title, /密钥有效/);
    assert.equal(formatProbeFailureSummary(payload).badge, "密钥被拒");

    i18n.set("en");
    const enSummary = formatTestResultSummary(payload, "en");
    assert.equal(enSummary.tone, "error");
    assert.match(enSummary.title, /API Key Rejected/);
    assert.match(enSummary.text, /rejected the current API key/i);
    assert.equal(formatProbeFailureSummary(payload).badge, "Auth Rejected");

    // Boundary: GATEWAY_AUTH_ERROR without explicit authRejected still classifies as auth failure;
    // non-auth HTTP 200 business error does not blame API key.
    i18n.set("zh-CN");
    assert.match(
      formatTestResultSummary({ ...payload, authRejected: undefined }, "zh-CN").title,
      /密钥无效或被拒绝/,
    );
    const bizErr = formatTestResultSummary(
      { ...payload, authRejected: undefined, errorCode: "GATEWAY_INVALID_RESPONSE", error: "测试未通过，供应商返回了业务错误。请核对网关配置和模型。" },
      "zh-CN",
    );
    assert.equal(bizErr.tone, "error");
    assert.doesNotMatch(bizErr.title, /密钥无效|被拒绝|密钥有效/);
  } finally {
    i18n.set(prevLocale);
  }
});
