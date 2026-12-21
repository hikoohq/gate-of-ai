import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

function makeProviderGateway(overrides = {}) {
  return {
    id: "openai-main",
    name: "OpenAI Main",
    entryKind: "provider",
    protocol: "openai-chat",
    authMode: "api-key",
    upstreamUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o",
    headers: { "X-Title": "Hikoo" },
    proxy: { mode: "system" },
    document: {
      name: "OpenAI Main",
      protocol: "openai-chat",
      authMode: "api-key",
      upstreamUrl: "https://api.openai.com/v1",
      defaultModel: "gpt-4o",
      headers: { "X-Title": "Hikoo" },
      proxy: { mode: "system" },
    },
    docDigest: "digest-v1",
    diskDigest: "disk-v1",
    confirmedDigest: "disk-v1",
    configConfirmed: true,
    apiKeyConfigured: true,
    proxyAuthConfigured: false,
    managementKeyConfigured: false,
    userTags: ["primary"],
    health: { status: "healthy", consecutiveFailures: 0 },
    quota: { providerId: "openai-main", updatedAt: "2026-01-01T00:00:00Z", metrics: [] },
    ...overrides,
  };
}

describe("gate-of-ai Track 2 UI modules", () => {
  it("#105/#108 three-way merge, conflict choice resolution, destination guard, and save-as-new exclusion", async () => {
    const draftMod = await loadTsModule("ui/src/gateway-draft.ts");
    const conc = await loadTsModule("ui/src/gateway-concurrency.ts");

    const baseGw = makeProviderGateway();
    const baselineDraft = draftMod.createDraftFromGateway(baseGw, "provider");

    // Local edits tags only; external edits headers only -> clean 3-way auto-merge
    const localTagsDraft = { ...baselineDraft, draftUserTags: ["primary", "mine"] };
    const incomingHeadersGw = makeProviderGateway({
      docDigest: "digest-v2",
      headers: { "X-Title": "Hikoo", "HTTP-Referer": "https://hikoo.ai" },
      document: {
        ...baseGw.document,
        headers: { "X-Title": "Hikoo", "HTTP-Referer": "https://hikoo.ai" },
      },
    });
    const merged = conc.reconcileExternalGatewayUpdate({
      baselineDraft,
      localDraft: localTagsDraft,
      incomingGateway: incomingHeadersGw,
    });
    assert.deepEqual(merged.conflictedSections, []);
    assert.deepEqual(merged.autoMergedSections, ["headers"]);
    assert.deepEqual(merged.mergedDraft.draftUserTags, ["primary", "mine"]);
    assert.ok(merged.mergedDraft.headers.some((row) => row.key === "HTTP-Referer"));

    // Overlapping connBasic conflict + disjoint local tags + disjoint external headers
    const localOverlapDraft = {
      ...baselineDraft,
      name: "Local Rename",
      draftUserTags: ["primary", "local-tag"],
    };
    const incomingOverlapGw = makeProviderGateway({
      name: "Remote Rename",
      docDigest: "digest-v3",
      headers: { "X-Title": "Hikoo", "X-External": "kept" },
      document: {
        ...baseGw.document,
        name: "Remote Rename",
        headers: { "X-Title": "Hikoo", "X-External": "kept" },
      },
    });
    const conflicted = conc.reconcileExternalGatewayUpdate({
      baselineDraft,
      localDraft: localOverlapDraft,
      incomingGateway: incomingOverlapGw,
    });
    assert.deepEqual(conflicted.conflictedSections, ["connBasic"]);

    // R2-G2: choosing "local" keeps local connBasic AND preserves external non-conflicting headers + local tags
    const keepLocal = conc.resolveExternalGatewayConflict({
      baselineDraft,
      localDraft: localOverlapDraft,
      latestGateway: incomingOverlapGw,
      choice: "local",
    });
    assert.equal(keepLocal.resolvedDraft.name, "Local Rename");
    assert.deepEqual(keepLocal.resolvedDraft.draftUserTags, ["primary", "local-tag"]);
    assert.ok(keepLocal.resolvedDraft.headers.some((row) => row.key === "X-External"));
    assert.equal(keepLocal.remainingDirty, true);

    // R2-G2: choosing "external" adopts external connBasic AND preserves local non-conflicting tags + external headers
    const adoptExternal = conc.resolveExternalGatewayConflict({
      baselineDraft,
      localDraft: localOverlapDraft,
      latestGateway: incomingOverlapGw,
      choice: "external",
    });
    assert.equal(adoptExternal.resolvedDraft.name, "Remote Rename");
    assert.deepEqual(adoptExternal.resolvedDraft.draftUserTags, ["primary", "local-tag"]);
    assert.ok(adoptExternal.resolvedDraft.headers.some((row) => row.key === "X-External"));
    assert.equal(adoptExternal.remainingDirty, true);

    // R2-G3: external merge changing upstream destination clears uncommitted draft apiKey
    const draftWithKey = {
      ...baselineDraft,
      apiKey: "sk-local-secret",
      apiKeyDestination: "https://api.openai.com/v1",
    };
    const movedUpstreamGw = makeProviderGateway({
      docDigest: "digest-v4",
      upstreamUrl: "https://proxy.example.com/v1",
      document: { ...baseGw.document, upstreamUrl: "https://proxy.example.com/v1" },
    });
    const movedMerge = conc.reconcileExternalGatewayUpdate({
      baselineDraft,
      localDraft: draftWithKey,
      incomingGateway: movedUpstreamGw,
    });
    const reconciledKey = draftMod.reconcileDraftApiKeyDestination(draftWithKey, movedMerge.mergedDraft);
    assert.equal(reconciledKey.clearedApiKey, true);
    assert.equal(reconciledKey.draft.apiKey, "");

    // Parse conflict error & deleted-on-disk sentinel
    assert.deepEqual(
      conc.parseGatewayConflictError({ details: { code: "GATEWAY_CONFLICT", currentDocDigest: null } }),
      { isConflict: true, deletedOnDisk: true, currentDocDigest: null },
    );
    assert.deepEqual(
      conc.parseGatewayConflictError({ details: { code: "GATEWAY_CONFLICT", currentDocDigest: "digest-v4" } }),
      { isConflict: true, deletedOnDisk: false, currentDocDigest: "digest-v4" },
    );

    // #108 external deletion & R2-G4 save-as-new ID exclusion (including already -copy suffixed deleted ID)
    assert.deepEqual(
      conc.reconcileExternalGatewayDeletion({ activeId: "openai-main", gateways: [], dirty: true }),
      { deletedExternally: true, clearSelection: false },
    );
    assert.deepEqual(
      conc.reconcileExternalGatewayDeletion({ activeId: "openai-main", gateways: [], dirty: false }),
      { deletedExternally: false, clearSelection: true },
    );
    const stripped = conc.stripStaleHealthForDeletedGateway({
      ...baseGw,
      health: { status: "cooldown", consecutiveFailures: 3, cooldownUntil: Date.now() + 60_000 },
    });
    assert.deepEqual(stripped.health, { status: "healthy", consecutiveFailures: 0 });
    assert.equal(stripped.quota, undefined);

    const savedAsNew = conc.buildSaveAsNewDraft({ ...localOverlapDraft, id: "openai-copy" }, new Set(), "openai-copy");
    assert.equal(savedAsNew.id, "openai-copy-2");
    assert.equal(savedAsNew.name, "Local Rename");
  });

  it("#119 validateGatewayHeadersForSave aligns with payload serialization and validateDuplicateVirtualModels catches duplicates", async () => {
    const draftMod = await loadTsModule("ui/src/gateway-draft.ts");
    const val = await loadTsModule("ui/src/gateway-validation.ts");

    const providerDraft = draftMod.createDraftFromGateway(makeProviderGateway(), "provider");
    const withBadHeaders = {
      ...providerDraft,
      authMode: "api-key",
      authHeader: "Host",
      headers: [
        { key: "Authorization", value: "Bearer bad" },
        { key: "X-Custom", value: "1" },
        { key: "x-custom", value: "2" },
      ],
      endpoints: {
        ...providerDraft.endpoints,
        "openai-chat": {
          ...providerDraft.endpoints["openai-chat"],
          enabled: true,
          headers: [{ key: "x-api-key", value: "secret" }],
        },
        "anthropic-messages": {
          ...providerDraft.endpoints["anthropic-messages"],
          enabled: false,
          upstreamUrl: "https://api.anthropic.com",
          headers: [{ key: "Host", value: "bad" }],
        },
      },
    };
    const headerIssues = val.validateGatewayHeadersForSave(withBadHeaders);
    assert.ok(headerIssues.some((i) => i.scope === "authHeader" && i.reason === "forbidden"));
    assert.ok(headerIssues.some((i) => i.scope === "shared" && i.header === "Authorization" && i.reason === "forbidden"));
    assert.ok(headerIssues.some((i) => i.scope === "shared" && i.header === "x-custom" && i.reason === "duplicate"));
    assert.ok(headerIssues.some((i) => i.scope === "endpoint" && i.protocol === "openai-chat" && i.header === "x-api-key"));
    assert.ok(headerIssues.some((i) => i.scope === "endpoint" && i.protocol === "anthropic-messages" && i.header === "Host"));

    // R2-G6: authMode="none" ignores hidden authHeader; authMode="subscription" skips endpoints
    const noKeyDraft = { ...providerDraft, authMode: "none", authHeader: "Host", headers: [] };
    assert.deepEqual(val.validateGatewayHeadersForSave(noKeyDraft), []);

    const subDraft = {
      ...providerDraft,
      authMode: "subscription",
      authHeader: "Host",
      headers: [],
      endpoints: {
        ...providerDraft.endpoints,
        "openai-chat": { ...providerDraft.endpoints["openai-chat"], enabled: true, headers: [{ key: "Host", value: "x" }] },
      },
    };
    assert.deepEqual(val.validateGatewayHeadersForSave(subDraft), []);

    const dupVmIssues = val.validateDuplicateVirtualModels({
      entryKind: "group",
      virtualModels: [
        { id: "smart", displayName: "", exposed: true, strategy: "", routes: [] },
        { id: "fast", displayName: "", exposed: true, strategy: "", routes: [] },
        { id: "smart", displayName: "", exposed: true, strategy: "", routes: [] },
      ],
    });
    assert.equal(dupVmIssues.length, 1);
    assert.equal(dupVmIssues[0].fieldId, "gate-group-vm-id-2");
  });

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

  it("#132 & #139 static guards: page title and short proxy URL label", () => {
    const html = readFileSync(resolve(REPO_ROOT, "ui/index.html"), "utf8");
    assert.match(html, /<title>网关 · Gateway<\/title>/);

    const i18nSrc = readFileSync(resolve(REPO_ROOT, "ui/src/i18n.ts"), "utf8");
    assert.match(i18nSrc, /"gate\.proxyTab\.nodeUrlLabel":\s*\{\s*"zh-CN":\s*"代理地址",\s*en:\s*"Proxy URL"/);
  });
});
