import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import { canRunModel } from "../dist/groups.js";

let cachedBundlePromise;
function loadGateUiHelpers() {
  if (cachedBundlePromise) return cachedBundlePromise;
  cachedBundlePromise = (async () => {
    const resolveDir = fileURLToPath(new URL("../ui/src", import.meta.url));
    const reactStubPlugin = {
      name: "react-stub",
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
          'export { ModelGroupForm } from "./components/ModelGroupForm.tsx";',
          'export { buildGroupDefaultModelOptions, buildModelGroupAdvancedSummary, reconcileGroupDefault } from "./components/model-group-routes-model.ts";',
          'export { buildPricingModelSuggestionsIndex, UsagePricingDrawer } from "./components/UsagePricingDrawer.tsx";',
          'export { buildGatewayPayload, createDraftFromGateway } from "./gateway-draft.ts";',
          'export { partitionCascadingModels } from "@hikoo-core/ai-weaver-ui/react";',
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

function findJsxNodes(tree, predicate, out = []) {
  if (!tree || typeof tree !== "object") return out;
  if (Array.isArray(tree)) {
    for (const item of tree) findJsxNodes(item, predicate, out);
    return out;
  }
  if (predicate(tree)) out.push(tree);
  if (tree.props?.children !== undefined) findJsxNodes(tree.props.children, predicate, out);
  if (Array.isArray(tree.children)) findJsxNodes(tree.children, predicate, out);
  return out;
}

test("model group summaries show overrides and the default follows a remaining exposed model", async () => {
  const { buildModelGroupAdvancedSummary, createDraftFromGateway, reconcileGroupDefault } = await loadGateUiHelpers();
  const draft = createDraftFromGateway(undefined, "group");
  assert.deepEqual(buildModelGroupAdvancedSummary(draft), []);
  const overrides = buildModelGroupAdvancedSummary({ ...draft, failoverCooldownMs: "60000", timeoutMs: "1500" });
  assert.deepEqual(overrides.map(({ key }) => key), ["cooldown", "timeout"]);
  assert.match(overrides[0].label, /60s/);
  assert.match(overrides[1].label, /1500ms/);

  const virtualModels = [{ id: "hidden", exposed: false }, { id: "public", exposed: true }];
  assert.equal(reconcileGroupDefault("hidden", virtualModels), "public");
  assert.equal(reconcileGroupDefault("", virtualModels), "");
});

test("B3 / P1-3: ModelGroupForm defaultModel emits public routable catalog IDs (never raw requestModel) and disables custom IDs in virtual mode", async () => {
  const {
    buildGroupDefaultModelOptions,
    buildGatewayPayload,
    createDraftFromGateway,
    ModelGroupForm,
    partitionCascadingModels,
  } = await loadGateUiHelpers();

  const providerA = {
    id: "prov-a",
    name: "Provider Alpha",
    kind: "gateway",
    entryKind: "provider",
    protocol: "openai-chat",
    authMode: "api-key",
    upstreamUrl: "https://alpha.example.com/v1",
    apiKeyConfigured: true,
    models: [{ id: "alias", requestModel: "raw-origin", contextLength: 200_000 }],
    document: { specVersion: "1" },
  };
  const providerB = {
    id: "prov-b",
    name: "Provider Beta",
    kind: "gateway",
    entryKind: "provider",
    protocol: "anthropic-messages",
    authMode: "api-key",
    upstreamUrl: "https://beta.example.com",
    apiKeyConfigured: true,
    models: [{ id: "beta-sonnet", requestModel: "claude-raw-upstream", contextLength: 200_000 }],
    document: { specVersion: "1" },
  };
  const byId = new Map([
    [providerA.id, providerA],
    [providerB.id, providerB],
  ]);

  // 1) Legacy unpinned single route: candidate is public "alias" (routable), NOT upstream "raw-origin"
  const singleLegacyOptions = buildGroupDefaultModelOptions({
    virtualModels: [],
    routes: [{ gatewayId: "prov-a", model: "", enabled: true }],
    defaultModel: "",
    byId,
  });
  assert.deepEqual(singleLegacyOptions.map((o) => o.id), ["alias"]);
  assert.equal(singleLegacyOptions.some((o) => o.id === "raw-origin"), false);

  // Single provider degrades cleanly to single column even with grouping="provider"
  const singlePart = partitionCascadingModels(singleLegacyOptions, "provider");
  assert.equal(singlePart.providerGrouped, false);

  // Confirm backend canRunModel agrees: "alias" is supported, "raw-origin" is unsupported
  const legacyGroupDoc = {
    id: "grp-legacy",
    name: "Legacy Group",
    kind: "gateway",
    entryKind: "group",
    routes: [{ gatewayId: "prov-a", enabled: true }],
    defaultModel: "alias",
  };
  const runtimeById = new Map([
    [providerA.id, providerA],
    [legacyGroupDoc.id, legacyGroupDoc],
  ]);
  assert.equal(canRunModel(runtimeById, { gatewayId: "grp-legacy", modelId: "alias" }).status, "supported");
  assert.equal(canRunModel(runtimeById, { gatewayId: "grp-legacy", modelId: "raw-origin" }).status, "unsupported");

  // 2) Multi-provider legacy group: groups by real route provider display names
  const multiLegacyOptions = buildGroupDefaultModelOptions({
    virtualModels: [],
    routes: [
      { gatewayId: "prov-a", model: "", enabled: true },
      { gatewayId: "prov-b", model: "", enabled: true },
    ],
    defaultModel: "alias",
    byId,
  });
  assert.deepEqual(multiLegacyOptions.map((o) => [o.id, o.group]), [
    ["alias", "Provider Alpha"],
    ["beta-sonnet", "Provider Beta"],
  ]);
  const multiPart = partitionCascadingModels(multiLegacyOptions, "provider");
  assert.equal(multiPart.providerGrouped, true);
  assert.deepEqual(multiPart.groups.map((g) => g.label), ["Provider Alpha", "Provider Beta"]);

  // 3) Virtual model mode: only exposed VMs appear, ModelGroupForm passes allowCustom={false} & grouping="provider",
  //    and payload round-trips without silent rewrite of defaultModel
  const vmGroup = {
    id: "grp-vm",
    name: "VM Group",
    entryKind: "group",
    defaultModel: "public",
    routes: [],
    virtualModels: [
      { id: "public", displayName: "Public Model", exposed: true, routes: [{ gatewayId: "prov-a", enabled: true }] },
      { id: "secret-hidden", displayName: "Hidden Model", exposed: false, routes: [{ gatewayId: "prov-b", enabled: true }] },
    ],
    document: { specVersion: "1" },
  };
  const vmDraft = createDraftFromGateway(vmGroup);
  const vmOptions = buildGroupDefaultModelOptions({
    virtualModels: vmDraft.virtualModels,
    routes: vmDraft.routes,
    defaultModel: vmDraft.defaultModel,
    byId,
  });
  assert.deepEqual(vmOptions.map((o) => o.id), ["public"]);

  const rendered = ModelGroupForm({
    creating: false,
    selected: vmGroup,
    draft: vmDraft,
    allGateways: [providerA, providerB, vmGroup],
    adapters: [],
    quotaRefreshingIds: new Set(),
    onDraftChange: () => {},
    onRefreshProviderQuota: () => {},
    onRefreshPoolProviders: () => {},
    onHealthResetDone: () => {},
    onHealthError: () => {},
  });
  const defModelSelect = findJsxNodes(rendered, (n) => n.props?.name === "defaultModel")[0];
  assert.ok(defModelSelect, "expected defaultModel CascadingModelSelect in ModelGroupForm");
  assert.equal(defModelSelect.props.allowCustom, false, "virtual model mode must forbid custom defaultModel");
  assert.equal(defModelSelect.props.grouping, "provider");
  assert.equal(defModelSelect.props.clearable, true);

  const payload = buildGatewayPayload(vmDraft, vmGroup);
  assert.equal(payload.document.defaultModel, "public");
  const clearedPayload = buildGatewayPayload({ ...vmDraft, defaultModel: "" }, vmGroup);
  assert.equal("defaultModel" in clearedPayload.document, false);
});

test("B9 / P1-3: UsagePricingDrawer suggestions exclude subscriptions & hidden VMs and include enabled secondary protocol models", async () => {
  const { buildPricingModelSuggestionsIndex, partitionCascadingModels } = await loadGateUiHelpers();

  const apiProviderA = {
    id: "api-a",
    name: "MultiProto API",
    entryKind: "provider",
    protocol: "openai-chat",
    authMode: "api-key",
    defaultModel: "primary-default",
    models: [{ id: "primary-model", requestModel: "primary-upstream", contextLength: 128_000 }],
    endpoints: {
      "openai-chat": {
        enabled: true,
        upstreamUrl: "https://api-a.example.com/v1",
        models: [{ id: "primary-model", requestModel: "primary-upstream", contextLength: 128_000 }],
      },
      "anthropic-messages": {
        enabled: true,
        upstreamUrl: "https://api-a.example.com/anthropic",
        models: [{ id: "more", contextLength: 200_000 }],
      },
      "openai-responses": {
        enabled: false,
        upstreamUrl: "https://api-a.example.com/responses",
        models: [{ id: "disabled-ep-model" }],
      },
    },
  };
  const apiProviderB = {
    id: "api-b",
    name: "Second API",
    entryKind: "provider",
    protocol: "openai-chat",
    authMode: "api-key",
    models: [{ id: "second-model" }],
  };
  const subscriptionGw = {
    id: "sub-channel",
    name: "Pro Subscription",
    entryKind: "provider",
    protocol: "openai-chat",
    authMode: "subscription",
    defaultModel: "sub-only-model",
    models: [{ id: "sub-only-model" }],
  };
  const groupGw = {
    id: "grp-1",
    name: "Mixed Group",
    entryKind: "group",
    virtualModels: [
      { id: "exposed-vm", exposed: true, routes: [{ gatewayId: "api-a", enabled: true }] },
      { id: "hidden-vm", exposed: false, routes: [{ gatewayId: "api-a", enabled: true }] },
    ],
  };

  const index = buildPricingModelSuggestionsIndex(
    [apiProviderA, subscriptionGw, groupGw],
    [{ pattern: "gpt-5*", label: "GPT-5", inputPerM: 1, outputPerM: 2, cacheReadPerM: 0, cacheWritePerM: 0 }],
  );

  const allIds = index.all.map((o) => o.id);
  assert.equal(allIds.includes("sub-only-model"), false, "subscription models must not enter All API suggestions");
  assert.equal(allIds.includes("hidden-vm"), false, "hidden virtual models must not enter All API suggestions");
  assert.equal(allIds.includes("disabled-ep-model"), false, "disabled endpoint models must not enter suggestions");
  assert.equal(allIds.includes("exposed-vm"), true, "exposed virtual models remain suggested");
  assert.equal(allIds.includes("more"), true, "enabled secondary protocol model must be included");
  assert.equal(allIds.includes("primary-model"), true);
  assert.equal(allIds.includes("primary-upstream"), true);
  assert.equal(
    index.all.some((o) => o.group === "Pro Subscription"),
    false,
    "subscription channel must never appear as a provider rail bucket",
  );

  // With only 1 API provider (plus 1 excluded subscription), partition degrades cleanly to single column
  const singleApiPart = partitionCascadingModels(index.all, "provider");
  assert.equal(singleApiPart.providerGrouped, false);

  // Scoped to apiProviderA: includes enabled secondary protocol model "more" and excludes disabled endpoint
  const scopedAIds = (index.byGatewayId.get("api-a") ?? []).map((o) => o.id);
  assert.equal(scopedAIds.includes("more"), true);
  assert.equal(scopedAIds.includes("primary-model"), true);
  assert.equal(scopedAIds.includes("primary-upstream"), true);
  assert.equal(scopedAIds.includes("disabled-ep-model"), false);

  // With 2 real API providers + 1 subscription, provider rail shows only the 2 API providers (never subscription)
  const twoApiIndex = buildPricingModelSuggestionsIndex([apiProviderA, apiProviderB, subscriptionGw], []);
  const twoApiPart = partitionCascadingModels(twoApiIndex.all, "provider");
  assert.equal(twoApiPart.providerGrouped, true);
  assert.deepEqual(twoApiPart.groups.map((g) => g.label), ["MultiProto API", "Second API"]);
});
