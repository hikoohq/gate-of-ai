import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";

let cachedBundlePromise;
function loadUiBundle() {
  if (cachedBundlePromise) return cachedBundlePromise;
  cachedBundlePromise = (async () => {
    const resolveDir = fileURLToPath(new URL("../ui/src", import.meta.url));
    const reactStubPlugin = {
      name: "stateless-react-stub",
      setup(b) {
        b.onResolve({ filter: /^react(?:\/.*)?$/ }, (args) => ({
          path: args.path,
          namespace: "react-stub",
        }));
        b.onLoad({ filter: /.*/, namespace: "react-stub" }, () => ({
          contents: [
            "export const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children });",
            "export const Fragment = Symbol.for('react.fragment');",
            "export const useState = (init) => [typeof init === 'function' ? init() : init, () => {}];",
            "export const useEffect = () => {};",
            "export const useLayoutEffect = () => {};",
            "export const useMemo = (fn) => fn();",
            "export const useCallback = (fn) => fn;",
            "export const useRef = (v) => ({ current: v });",
            "export const useId = () => 'test-id';",
            "export const useContext = () => null;",
            "export const createContext = () => ({ Provider: () => null });",
            "export const useSyncExternalStore = (_sub, snap) => snap();",
            "export const forwardRef = (fn) => fn;",
            "export const memo = (fn) => fn;",
            "export const jsx = (type, props) => ({ type, props: props ?? {}, children: props?.children !== undefined ? [props.children] : [] });",
            "export const jsxs = jsx;",
            "export default { createElement, Fragment, useState, useEffect, useMemo, useCallback, useRef };",
          ].join("\n"),
          loader: "js",
        }));
      },
    };
    const built = await esbuild({
      stdin: {
        contents: [
          'export * from "./gateway-draft.ts";',
          'export { GATE_MESSAGES } from "./i18n.ts";',
          'export { RemoteModelsPanel } from "./components/RemoteModelsPanel.tsx";',
          'export { ProtocolEndpointsCard, buildProtocolDefaultModelOptions } from "./components/ProtocolEndpointsCard.tsx";',
          'export { buildBatchImportCandidates } from "./components/BatchImportModelsDialog.tsx";',
          'export { buildRouteModelOptions, isRouteModelBlockedForTarget } from "./components/ModelGroupForm.tsx";',
        ].join("\n"),
        resolveDir,
        loader: "ts",
      },
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
      jsx: "automatic",
      plugins: [reactStubPlugin],
    });
    return import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
  })();
  return cachedBundlePromise;
}

function walkNodes(node, visitor) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walkNodes(item, visitor);
    return;
  }
  visitor(node);
  if (node.children) walkNodes(node.children, visitor);
  if (node.props?.children) walkNodes(node.props.children, visitor);
}

function collectText(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object") return "";
  if (Array.isArray(node)) return node.map(collectText).join("");
  const parts = [];
  if (node.children) parts.push(collectText(node.children));
  if (node.props?.children) parts.push(collectText(node.props.children));
  if (typeof node.props?.text === "string") parts.push(node.props.text);
  return parts.join("");
}

const OPENCODE_GO_ADAPTER = {
  id: "opencode-go",
  name: "OpenCode Go",
  source: "builtin",
  supportedProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
  defaultEnabledProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
  defaultUpstreamUrl: "https://opencode.ai/inference/go/openai/v1",
  protocolUpstreamUrls: {
    "openai-chat": "https://opencode.ai/inference/go/openai/v1",
    "openai-responses": "https://opencode.ai/inference/go/openai/v1",
    "anthropic-messages": "https://opencode.ai/inference/go/anthropic/v1",
  },
  upstreamProtocolUrls: {
    "openai-chat": "https://opencode.ai/inference/go/openai/v1",
    "openai-responses": "https://opencode.ai/inference/go/openai/v1",
    "anthropic-messages": "https://opencode.ai/inference/go/anthropic/v1",
    "google-gemini": "https://opencode.ai/inference/go/google/v1beta",
  },
  defaultAuthMode: "api-key",
  defaultAuthHeader: "Authorization",
  defaultAuthPrefix: "Bearer ",
  sharedAuthHeader: true,
  defaultHeaders: { "x-opencode-session": "" },
  capabilities: { listModels: true, queryQuota: true, classifyError: true },
};

const SAMPLE_MODELS = [
  {
    id: "glm-5",
    name: "GLM-5",
    ownedBy: "zhipu",
    contextLength: 204800,
    maxOutputTokens: 16384,
    recommendedProtocol: "openai-chat",
    supportedProtocols: ["openai-chat"],
    reasoningEfforts: ["low", "medium", "high"],
  },
  {
    id: "minimax-m4",
    name: "MiniMax M4",
    ownedBy: "minimax",
    contextLength: 1000000,
    maxOutputTokens: 32768,
    recommendedProtocol: "openai-chat",
    supportedProtocols: ["openai-chat", "anthropic-messages"],
    reasoningEfforts: ["minimal", "medium", "high"],
  },
  {
    id: "gpt-5.3-codex",
    name: "GPT-5.3 Codex",
    ownedBy: "openai",
    contextLength: 400000,
    maxOutputTokens: 128000,
    recommendedProtocol: "openai-responses",
    supportedProtocols: ["openai-responses"],
    reasoningEfforts: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "claude-opus-4-6",
    name: "Claude Opus 4.6",
    ownedBy: "anthropic",
    contextLength: 200000,
    maxOutputTokens: 64000,
    recommendedProtocol: "anthropic-messages",
    supportedProtocols: ["anthropic-messages"],
  },
  {
    id: "gemini-4-argon",
    name: "Gemini 4 Argon",
    ownedBy: "google",
    contextLength: 1048576,
    maxOutputTokens: 65536,
    recommendedProtocol: "google-gemini",
    supportedProtocols: ["google-gemini"],
    reasoningEfforts: ["low", "medium", "high"],
  },
  {
    id: "multi-no-rec",
    name: "Multi Without Recommended",
    supportedProtocols: ["openai-responses", "anthropic-messages"],
  },
  {
    id: "legacy-untagged",
    name: "Legacy Untagged",
  },
];

function makeGoGateway(overrides = {}) {
  return {
    id: "go-test",
    name: "OpenCode Go",
    entryKind: "provider",
    adapter: "opencode-go",
    protocol: "openai-chat",
    authMode: "api-key",
    upstreamUrl: "http://127.0.0.1:4102/inference/go/openai/v1",
    document: { specVersion: "1" },
    ...overrides,
  };
}

test("F03 & core protocol predicates separate executable, dual-protocol, multi-no-rec, gemini-only, and untagged models", async () => {
  const {
    isLegacyOpenCodeGoModelsCache,
    isRemoteModelCompatibleWithProtocol,
    isRemoteModelGeminiOnly,
    resolveRemoteModelExecutableProtocols,
    resolveRemoteModelTargetProtocol,
  } = await loadUiBundle();

  const [glm5, minimax, codex, claude, gemini, multiNoRec, legacy] = SAMPLE_MODELS;

  assert.deepEqual(resolveRemoteModelExecutableProtocols(glm5), ["openai-chat"]);
  assert.deepEqual(resolveRemoteModelExecutableProtocols(minimax), ["openai-chat", "anthropic-messages"]);
  assert.deepEqual(resolveRemoteModelExecutableProtocols(codex), ["openai-responses"]);
  assert.deepEqual(resolveRemoteModelExecutableProtocols(claude), ["anthropic-messages"]);
  assert.deepEqual(resolveRemoteModelExecutableProtocols(gemini), []);
  assert.deepEqual(resolveRemoteModelExecutableProtocols(multiNoRec), ["openai-responses", "anthropic-messages"]);
  assert.equal(resolveRemoteModelExecutableProtocols(legacy), null);

  assert.equal(isRemoteModelGeminiOnly(gemini), true);
  assert.equal(isRemoteModelCompatibleWithProtocol(gemini, "openai-chat"), false);
  assert.equal(resolveRemoteModelTargetProtocol(gemini, "openai-chat"), null);

  // F03: multi-protocol without recommendedProtocol is blocked on incompatible Chat tab, allowed on Responses/Anthropic
  assert.equal(resolveRemoteModelTargetProtocol(multiNoRec, "openai-chat"), null);
  assert.equal(resolveRemoteModelTargetProtocol(multiNoRec, "openai-responses"), "openai-responses");
  assert.equal(resolveRemoteModelTargetProtocol(multiNoRec, "anthropic-messages"), "anthropic-messages");

  // Legacy/untagged model still falls back to active protocol
  assert.equal(resolveRemoteModelTargetProtocol(legacy, "openai-chat"), "openai-chat");
  assert.equal(isLegacyOpenCodeGoModelsCache("opencode-go", [{ id: "old-a" }]), true);
  assert.equal(isLegacyOpenCodeGoModelsCache("opencode-go", SAMPLE_MODELS), false);
});

test("F02 & auto-assign inherit shared Bearer auth on legacy Market instances while preserving custom URLs, user auth, and limits", async () => {
  const {
    autoAssignRemoteModelsToDraft,
    buildGatewayPayload,
    createDraftFromGateway,
    draftEndpointDestinationSignature,
    pickRemoteModelMappingToDraft,
    toggleProtocolEndpointDraft,
    updateProtocolEndpointDraft,
    validateProviderEndpointsForSave,
  } = await loadUiBundle();

  // Legacy Market 1.0.0 OpenCode Go instance (no authHeader / authPrefix, only openai-chat enabled)
  const legacyBase = createDraftFromGateway(
    makeGoGateway({
      models: [
        { id: "glm-5", requestModel: "glm-5", contextLength: 123456, maxOutputTokens: 7777 },
        { id: "minimax-m4", requestModel: "minimax-m4", contextLength: 500000 },
      ],
    }),
  );
  assert.equal(legacyBase.authHeader, "");
  assert.equal(legacyBase.authPrefix, "");

  // Auto-assign enables Responses & Anthropic and inherits shared Authorization: Bearer for Anthropic (F02)
  const assigned = autoAssignRemoteModelsToDraft(legacyBase, SAMPLE_MODELS, OPENCODE_GO_ADAPTER);
  assert.equal(assigned.changed, true);
  assert.equal(assigned.draft.authHeader, "Authorization");
  assert.equal(assigned.draft.authPrefix, "Bearer ");
  assert.equal(assigned.draft.authPrefixNone, false);
  assert.equal(assigned.draft.endpoints["openai-chat"].upstreamUrl, "http://127.0.0.1:4102/inference/go/openai/v1");
  assert.equal(assigned.draft.endpoints["anthropic-messages"].enabled, true);
  assert.equal(assigned.draft.endpoints["anthropic-messages"].upstreamUrl, "https://opencode.ai/inference/go/anthropic/v1");

  // Preserves user-edited limits and fills missing maxOutputTokens only
  const glmRow = assigned.draft.endpoints["openai-chat"].models.find((m) => m.id === "glm-5");
  assert.equal(glmRow.contextLength, 123456);
  assert.equal(glmRow.maxOutputTokens, 7777);
  const mmRow = assigned.draft.endpoints["openai-chat"].models.find((m) => m.id === "minimax-m4");
  assert.equal(mmRow.contextLength, 500000);
  assert.equal(mmRow.maxOutputTokens, 32768);

  // Skips gemini-4-argon, multi-no-rec, and legacy-untagged
  assert.equal(assigned.skippedUnsupportedCount, 1);
  assert.equal(assigned.skippedUnassignedCount, 2);
  for (const proto of ["openai-chat", "openai-responses", "anthropic-messages"]) {
    assert.equal(assigned.draft.endpoints[proto].models.some((m) => m.id === "gemini-4-argon"), false);
  }

  // Serialized payload preserves Authorization: Bearer & never leaks reasoningEfforts
  assert.equal(validateProviderEndpointsForSave(assigned.draft), null);
  const payload = buildGatewayPayload(assigned.draft, undefined);
  assert.equal(payload.document.authHeader, "Authorization");
  assert.equal(payload.document.authPrefix, "Bearer ");
  assert.equal("reasoningEfforts" in payload.document.models[0], false);

  // Explicit user auth header/prefix is NEVER overwritten when enabling Anthropic (F02)
  const customAuthDraft = createDraftFromGateway(
    makeGoGateway({ authHeader: "X-Custom-Auth", authPrefix: "Token " }),
  );
  const toggledCustom = toggleProtocolEndpointDraft(customAuthDraft, "anthropic-messages", true, OPENCODE_GO_ADAPTER);
  assert.equal(toggledCustom.authHeader, "X-Custom-Auth");
  assert.equal(toggledCustom.authPrefix, "Token ");

  // Single-row pick of Anthropic model on legacy instance also inherits Authorization: Bearer
  const singlePicked = pickRemoteModelMappingToDraft(legacyBase, SAMPLE_MODELS[3], "openai-chat", OPENCODE_GO_ADAPTER);
  assert.equal(singlePicked.targetProtocol, "anthropic-messages");
  assert.equal(singlePicked.draft.authHeader, "Authorization");
  assert.equal(singlePicked.draft.authPrefix, "Bearer ");

  // Enabling secondary protocols does NOT invalidate active openai-chat destination signature
  const withAuth = { ...legacyBase, authHeader: "Authorization", authPrefix: "Bearer " };
  const assigned2 = autoAssignRemoteModelsToDraft(withAuth, SAMPLE_MODELS, OPENCODE_GO_ADAPTER);
  assert.equal(
    draftEndpointDestinationSignature(assigned2.draft, "openai-chat"),
    draftEndpointDestinationSignature(withAuth, "openai-chat"),
  );
  const editedChatUrl = updateProtocolEndpointDraft(assigned2.draft, "openai-chat", (ep) => ({
    ...ep,
    upstreamUrl: "http://127.0.0.1:4102/other/v1",
  }));
  assert.notEqual(
    draftEndpointDestinationSignature(editedChatUrl, "openai-chat"),
    draftEndpointDestinationSignature(withAuth, "openai-chat"),
  );
});

test("F04, F05 & F10 block legacy dirty Gemini mappings, unmapped mis-routable models, and custom-value bypass across all candidate entries", async () => {
  const {
    buildBatchImportCandidates,
    buildProtocolDefaultModelOptions,
    buildRouteModelOptions,
    isModelIdBlockedByCatalogForProtocol,
    isRouteModelBlockedForTarget,
  } = await loadUiBundle();

  // F04: Legacy dirty Chat mappings containing gemini-4-argon directly AND via local alias
  const dirtyRows = [
    { id: "glm-5", requestModel: "glm-5" },
    { id: "gemini-4-argon", requestModel: "gemini-4-argon" },
    { id: "my-gemini-alias", requestModel: "gemini-4-argon" },
    { id: "my-glm-alias", requestModel: "glm-5" },
  ];
  const defChat = buildProtocolDefaultModelOptions(dirtyRows, "glm-5", SAMPLE_MODELS, "openai-chat");
  const defIds = defChat.map((o) => o.id);
  assert.equal(defIds.includes("gemini-4-argon"), false);
  assert.equal(defIds.includes("my-gemini-alias"), false);
  assert.equal(defIds.includes("my-glm-alias"), true);
  assert.equal(defIds.includes("glm-5"), true);

  // F04 + F05 in BatchImportModelsDialog & ModelGroupForm:
  // Provider has Chat enabled with dirty gemini-4-argon mapping + Anthropic NOT mapped for claude-opus-4-6
  const unmappedProvider = makeGoGateway({
    models: dirtyRows,
    cachedModels: {
      count: SAMPLE_MODELS.length,
      fetchedAt: "2026-12-17T05:00:00.000Z",
      adapterId: "opencode-go",
      models: SAMPLE_MODELS,
    },
  });
  const batchUnmapped = buildBatchImportCandidates(unmappedProvider, SAMPLE_MODELS, new Set());
  const batchUnmappedIds = batchUnmapped.candidates.map((c) => c.id);
  assert.equal(batchUnmappedIds.includes("gemini-4-argon"), false);
  assert.equal(batchUnmappedIds.includes("my-gemini-alias"), false);
  assert.equal(batchUnmappedIds.includes("claude-opus-4-6"), false, "F05: unmapped Anthropic-only model must not be importable on Chat-only provider");
  assert.equal(batchUnmappedIds.includes("glm-5"), true);
  assert.equal(batchUnmapped.skippedNonExecutableCount, 1);
  assert.ok(batchUnmapped.skippedUnmappedCount >= 2);

  const routeUnmappedChat = buildRouteModelOptions(unmappedProvider, SAMPLE_MODELS, "openai-chat").map((o) => o.id);
  assert.equal(routeUnmappedChat.includes("gemini-4-argon"), false);
  assert.equal(routeUnmappedChat.includes("my-gemini-alias"), false);
  assert.equal(routeUnmappedChat.includes("claude-opus-4-6"), false, "F05: unmapped Anthropic-only model excluded from Chat group route dropdown");
  assert.equal(routeUnmappedChat.includes("glm-5"), true);

  // Once claude-opus-4-6 IS mapped on enabled Anthropic endpoint, it becomes cleanly selectable in both BatchImport & ModelGroupForm
  const mappedProvider = makeGoGateway({
    models: [{ id: "glm-5", requestModel: "glm-5" }],
    endpoints: {
      "openai-chat": { upstreamUrl: "http://127.0.0.1:4102/inference/go/openai/v1", models: [{ id: "glm-5", requestModel: "glm-5" }] },
      "anthropic-messages": { enabled: true, upstreamUrl: "http://127.0.0.1:4102/inference/go/anthropic/v1", models: [{ id: "claude-opus-4-6", requestModel: "claude-opus-4-6" }] },
    },
    cachedModels: {
      count: SAMPLE_MODELS.length,
      fetchedAt: "2026-12-17T05:00:00.000Z",
      adapterId: "opencode-go",
      models: SAMPLE_MODELS,
    },
  });
  const batchMapped = buildBatchImportCandidates(mappedProvider, SAMPLE_MODELS, new Set());
  assert.equal(batchMapped.candidates.some((c) => c.id === "claude-opus-4-6"), true);
  assert.equal(batchMapped.candidates.some((c) => c.id === "gemini-4-argon"), false);
  assert.equal(buildRouteModelOptions(mappedProvider, SAMPLE_MODELS, "openai-chat").some((o) => o.id === "claude-opus-4-6"), true);

  // F10: Custom-value submission guards block known-incompatible IDs while permitting unknown custom IDs & valid local aliases
  assert.equal(isModelIdBlockedByCatalogForProtocol("gemini-4-argon", "openai-chat", SAMPLE_MODELS), true);
  assert.equal(isModelIdBlockedByCatalogForProtocol("claude-opus-4-6", "openai-chat", SAMPLE_MODELS), true);
  assert.equal(isModelIdBlockedByCatalogForProtocol("claude-opus-4-6", "anthropic-messages", SAMPLE_MODELS), false);
  assert.equal(isModelIdBlockedByCatalogForProtocol("custom-unknown-ft-v1", "openai-chat", SAMPLE_MODELS), false);

  assert.equal(isRouteModelBlockedForTarget("gemini-4-argon", unmappedProvider, SAMPLE_MODELS, "openai-chat"), "non-executable");
  assert.equal(isRouteModelBlockedForTarget("my-gemini-alias", unmappedProvider, SAMPLE_MODELS, "openai-chat"), "non-executable");
  assert.equal(isRouteModelBlockedForTarget("claude-opus-4-6", unmappedProvider, SAMPLE_MODELS, "openai-chat"), "unmapped");
  assert.equal(isRouteModelBlockedForTarget("claude-opus-4-6", mappedProvider, SAMPLE_MODELS, "openai-chat"), null);
  assert.equal(isRouteModelBlockedForTarget("custom-unknown-ft-v1", unmappedProvider, SAMPLE_MODELS, "openai-chat"), null);
  assert.equal(isRouteModelBlockedForTarget("my-glm-alias", unmappedProvider, SAMPLE_MODELS, "openai-chat"), null);
});

test("F07 & F08 share tagged cache only for same adapter/base and read back fresher secondary-protocol caches", async () => {
  const { collectProviderCachedModels, resolveProtocolCachedModels } = await loadUiBundle();

  // Same OpenCode Go base URL + shared auth across Chat & Anthropic: fresher Anthropic cache wins across tabs (F08)
  const sameOriginGo = makeGoGateway({
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    endpoints: {
      "openai-chat": { upstreamUrl: "http://127.0.0.1:4102/inference/go/openai/v1" },
      "anthropic-messages": { enabled: true, upstreamUrl: "http://127.0.0.1:4102/inference/go/anthropic/v1" },
    },
    cachedModels: {
      count: 1,
      fetchedAt: "2026-12-01T00:00:00.000Z",
      adapterId: "opencode-go",
      models: [{ id: "old-untagged" }],
    },
    cachedModelsByProtocol: {
      "anthropic-messages": {
        count: 2,
        fetchedAt: "2026-12-17T06:00:00.000Z",
        adapterId: "opencode-go",
        models: [SAMPLE_MODELS[0], SAMPLE_MODELS[3]],
      },
    },
  });
  const resolvedChat = resolveProtocolCachedModels(sameOriginGo, "openai-chat");
  assert.equal(resolvedChat?.fetchedAt, "2026-12-17T06:00:00.000Z");
  assert.equal(collectProviderCachedModels(sameOriginGo)?.length, 2);

  // Mismatched effective auth (Chat=Bearer vs Anthropic=x-api-key) MUST NOT cross-share caches (F07)
  const mismatchedAuthGo = makeGoGateway({
    endpoints: {
      "openai-chat": { upstreamUrl: "http://127.0.0.1:4102/inference/go/openai/v1" },
      "anthropic-messages": { enabled: true, upstreamUrl: "http://127.0.0.1:4102/inference/go/anthropic/v1" },
    },
    cachedModelsByProtocol: {
      "anthropic-messages": {
        count: 2,
        fetchedAt: "2026-12-17T06:00:00.000Z",
        adapterId: "opencode-go",
        models: [SAMPLE_MODELS[0], SAMPLE_MODELS[3]],
      },
    },
  });
  assert.equal(resolveProtocolCachedModels(mismatchedAuthGo, "openai-chat"), undefined);

  // F07: Distinct tenant custom URLs MUST NOT share tagged caches across tabs
  const splitTenant = makeGoGateway({
    upstreamUrl: "https://a.example/tenant-a/openai/v1",
    endpoints: {
      "openai-chat": { upstreamUrl: "https://a.example/tenant-a/openai/v1" },
      "anthropic-messages": { enabled: true, upstreamUrl: "https://b.example/tenant-b/anthropic/v1" },
    },
    cachedModels: {
      count: 1,
      fetchedAt: "2026-12-17T06:00:00.000Z",
      adapterId: "opencode-go",
      models: [SAMPLE_MODELS[0]],
    },
  });
  assert.equal(resolveProtocolCachedModels(splitTenant, "openai-chat")?.models.length, 1);
  assert.equal(resolveProtocolCachedModels(splitTenant, "anthropic-messages"), undefined);
});

test("RemoteModelsPanel & ProtocolEndpointsCard render gemini readonly, F03 switch-tab guard, UX-F-01 creating copy, and declared Gemini strip", async () => {
  const { ProtocolEndpointsCard, RemoteModelsPanel, createDraftFromGateway } = await loadUiBundle();

  // RemoteModelsPanel with populated cache on Chat tab
  const panelTree = RemoteModelsPanel({
    gatewayKey: "go-test:openai-chat",
    protocol: "openai-chat",
    adapterIdHint: "opencode-go",
    draftSignature: "sig-1",
    canPersistCache: true,
    initialCache: {
      count: SAMPLE_MODELS.length,
      fetchedAt: "2026-12-17T05:00:00.000Z",
      adapterId: "opencode-go",
      models: SAMPLE_MODELS,
    },
    collectDraft: () => ({ document: {} }),
    onModelsFetched: () => {},
    onPickDefault: () => {},
    onPickMapping: () => {},
    onAutoAssignModels: () => {},
    onStatus: () => {},
  });

  let geminiDefDisabled = false;
  let geminiMapDisabled = false;
  let multiNoRecDefDisabled = false;
  let multiNoRecHint = "";
  let hasAutoAssign = false;
  walkNodes(panelTree, (node) => {
    if (node.props?.["data-action"] === "auto-assign-models") hasAutoAssign = true;
    if (node.props?.["data-pick-default"] === "gemini-4-argon") geminiDefDisabled = Boolean(node.props.disabled);
    if (node.props?.["data-pick-mapping"] === "gemini-4-argon") geminiMapDisabled = Boolean(node.props.disabled);
    if (node.props?.["data-pick-default"] === "multi-no-rec") multiNoRecDefDisabled = Boolean(node.props.disabled);
    if (node.props?.["data-incompatible-proto-hint"] === "multi-no-rec") multiNoRecHint = collectText(node);
  });
  assert.equal(hasAutoAssign, true);
  assert.equal(geminiDefDisabled, true);
  assert.equal(geminiMapDisabled, true);
  assert.equal(multiNoRecDefDisabled, true, "F03: multi-no-rec must be disabled on incompatible Chat tab");
  assert.ok(multiNoRecHint.includes("Responses") && multiNoRecHint.includes("Anthropic"));

  // UX-F-01: creating-draft empty state distinguishes unfetched protocol tab from changed params
  const creatingEmpty = RemoteModelsPanel({
    gatewayKey: "__creating__:openai-responses",
    protocol: "openai-responses",
    creating: true,
    draftSignature: "sig-new",
    canPersistCache: false,
    collectDraft: () => ({ document: {} }),
    onModelsFetched: () => {},
    onPickDefault: () => {},
    onPickMapping: () => {},
    onStatus: () => {},
  });
  const creatingMetaText = collectText(creatingEmpty);
  assert.ok(creatingMetaText.includes("Responses") && creatingMetaText.includes("尚未拉取"));

  // ProtocolEndpointsCard renders declared google-gemini readonly strip & F04 conflict warning
  const draftWithDirtyGemini = createDraftFromGateway(
    makeGoGateway({
      models: [{ id: "gemini-4-argon", requestModel: "gemini-4-argon" }],
    }),
  );
  const selectedSaved = makeGoGateway({
    models: [{ id: "gemini-4-argon", requestModel: "gemini-4-argon" }],
    cachedModels: {
      count: SAMPLE_MODELS.length,
      fetchedAt: "2026-12-17T05:00:00.000Z",
      adapterId: "opencode-go",
      models: SAMPLE_MODELS,
    },
  });
  const cardTree = ProtocolEndpointsCard({
    creating: false,
    dirty: false,
    selected: selectedSaved,
    draft: draftWithDirtyGemini,
    adapters: [OPENCODE_GO_ADAPTER],
    testingProtocol: null,
    testingAll: false,
    apiKeyEditSeq: 0,
    proxyCredEditSeq: 0,
    onDraftChange: () => {},
    onTestProtocol: () => {},
    collectRemoteDraft: () => ({ document: {} }),
    onModelsFetched: () => {},
    onPickDefault: () => {},
    onPickMapping: () => {},
    onAutoAssignModels: () => {},
    onStatus: () => {},
  });
  let declaredGeminiText = "";
  let conflictWarningText = "";
  walkNodes(cardTree, (node) => {
    if (node.props?.["data-declared-upstream-proto"] === "google-gemini") declaredGeminiText = collectText(node);
    if (node.props?.["data-legacy-mapping-conflict"] === "openai-chat") conflictWarningText = collectText(node);
  });
  assert.ok(declaredGeminiText.includes("https://opencode.ai/inference/go/google/v1beta"));
  assert.ok(conflictWarningText.includes("gemini-4-argon"));
});

test("ui-polish-kit guardrails: bilingual parity (0 CJK in EN), 0 native select/datalist, 0 hex and 0 transition:all in touched UI", async () => {
  const { GATE_MESSAGES } = await loadUiBundle();
  assert.equal("gate.remote.geminiReadonlyToast" in GATE_MESSAGES, false, "BEAR-08/10: dead toast key removed");
  for (const [key, entry] of Object.entries(GATE_MESSAGES)) {
    assert.ok(entry["zh-CN"] && entry["zh-CN"].trim().length > 0, `Missing zh-CN for ${key}`);
    assert.ok(entry.en && entry.en.trim().length > 0, `Missing en for ${key}`);
    assert.equal(/[\u4e00-\u9fff]/.test(entry.en), false, `CJK leak in en for ${key}: ${entry.en}`);
  }

  for (const rel of [
    "../ui/src/components/RemoteModelsPanel.tsx",
    "../ui/src/components/ProtocolEndpointsCard.tsx",
    "../ui/src/components/BatchImportModelsDialog.tsx",
    "../ui/src/components/ModelGroupForm.tsx",
    "../ui/src/components/GatewayDetail.tsx",
    "../ui/src/components/GatewayCatalogTab.tsx",
  ]) {
    const src = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
    assert.equal(/<(?:select|datalist)\b/.test(src), false, `Native select/datalist forbidden in ${rel}`);
  }

  const css = readFileSync(fileURLToPath(new URL("../ui/src/styles.css", import.meta.url)), "utf8");
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(stripped), false, "Hardcoded hex colors forbidden in styles.css");
  assert.equal(/transition\s*:\s*all\b/i.test(stripped), false, "transition: all forbidden in styles.css");
});
