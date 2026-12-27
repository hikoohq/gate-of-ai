import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { invalidArgument, isValidHikooId } from "@hikoo-core/ai-law-contracts";
import { i18n, slugifyHikooId, validateHikooIdInput } from "@hikoo-core/ai-weaver-ui";
import { formatVortexError } from "@hikoo-core/ai-weaver-ui/react";
import { build } from "esbuild";

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../ui/src/gateway-draft.ts", import.meta.url))],
  bundle: true,
  format: "esm",
  platform: "node",
  write: false,
  plugins: [{
    name: "resolve-hikoo-packages",
    setup(builder) {
      builder.onResolve({ filter: /^@hikoo-core\// }, ({ path }) => ({
        path: import.meta.resolve(path), external: true,
      }));
    },
  }],
});
const draftModuleUrl = `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`;
const {
  GROUP_SECTIONS,
  PROVIDER_SECTIONS,
  applySubscriptionTargetToDraft,
  buildUniquePresetGatewayId,
  copyGatewaySection,
  createDraftFromGateway,
  createInitialAutoPresetMeta,
  errorText,
  formatProbeFailureSummary,
  formatTestResultSummary,
  gatewayNeedsAttention,
  gatewayTone,
  isGatewaySectionDirty,
  parseBackendGroupRouteError,
  parseGatewayModelInUseReferences,
  suggestDerivedGroupId,
  summarizeGroupRoutes,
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
