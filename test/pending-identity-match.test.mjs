import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";

let cachedBundlePromise;
function loadGateMatchBundle() {
  if (cachedBundlePromise) return cachedBundlePromise;
  cachedBundlePromise = (async () => {
    const resolveDir = fileURLToPath(new URL("../ui/src", import.meta.url));
    const built = await esbuild({
      stdin: {
        contents: [
          'export * from "./pending-identity-match.ts";',
          'export { GATE_MESSAGES, gt } from "./i18n.ts";',
        ].join("\n"),
        resolveDir,
        loader: "ts",
      },
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
    });
    return import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
  })();
  return cachedBundlePromise;
}

describe("Gate of AI pending-identity match helper & toast behavioral contract", () => {
  it("evaluates gateway readiness for provider, subscription, no-auth, external, and group gateways", async () => {
    const { isGatewayReadyForPendingIdentityHint } = await loadGateMatchBundle();

    const readyProvider = {
      id: "opencode-go",
      name: "OpenCode Go",
      entryKind: "provider",
      configConfirmed: true,
      apiKeyConfigured: true,
      authMode: "api-key",
      models: [{ id: "glm-5" }],
    };
    const unconfirmed = { ...readyProvider, id: "unconfirmed", configConfirmed: false };
    const missingKey = { ...readyProvider, id: "missing-key", apiKeyConfigured: false };
    const localNoAuth = {
      id: "local-ollama",
      name: "Local Ollama",
      entryKind: "provider",
      configConfirmed: true,
      apiKeyConfigured: false,
      authMode: "none",
      defaultModel: "qwen3",
    };
    const subUnready = {
      id: "sub-gw",
      name: "Sub GW",
      entryKind: "provider",
      configConfirmed: true,
      subscriptionAuthorized: false,
      authMode: "subscription",
      defaultModel: "gpt-5.4",
    };
    const subReady = { ...subUnready, id: "sub-gw-ok", subscriptionAuthorized: true };
    const readyGroup = {
      id: "pool-1",
      name: "Pool 1",
      entryKind: "group",
      virtualModels: [
        {
          id: "glm-5",
          exposed: true,
          routes: [{ gatewayId: "opencode-go", model: "glm-5", enabled: true }],
        },
      ],
    };
    const emptyGroup = {
      id: "pool-empty",
      name: "Empty Pool",
      entryKind: "group",
      virtualModels: [{ id: "hidden", exposed: false, routes: [] }],
    };
    const allGateways = [readyProvider, unconfirmed, missingKey, localNoAuth, subUnready, subReady, readyGroup, emptyGroup];

    assert.equal(isGatewayReadyForPendingIdentityHint(readyProvider, allGateways), true);
    assert.equal(isGatewayReadyForPendingIdentityHint(unconfirmed, allGateways), false);
    assert.equal(isGatewayReadyForPendingIdentityHint(missingKey, allGateways), false);
    assert.equal(isGatewayReadyForPendingIdentityHint(localNoAuth, allGateways), true);
    assert.equal(isGatewayReadyForPendingIdentityHint(subUnready, allGateways), false);
    assert.equal(isGatewayReadyForPendingIdentityHint(subReady, allGateways), true);
    assert.equal(isGatewayReadyForPendingIdentityHint(readyGroup, allGateways), true);
    assert.equal(isGatewayReadyForPendingIdentityHint(emptyGroup, allGateways), false);
  });

  it("excludes hidden defaultModel on virtual-model group gateways (U9) and avoids noisy rename-only triggers", async () => {
    const { collectGatewayExposedModelIds, shouldCheckPendingIdentitiesAfterSave } = await loadGateMatchBundle();

    const readyProvider = {
      id: "opencode-go",
      name: "OpenCode Go",
      entryKind: "provider",
      configConfirmed: true,
      apiKeyConfigured: true,
      authMode: "api-key",
      defaultModel: "glm-5",
      models: [{ id: "glm-5" }],
    };
    const groupWithHiddenDefault = {
      id: "pool-hidden-default",
      name: "Group With Hidden Default",
      entryKind: "group",
      defaultModel: "hidden-vm",
      virtualModels: [
        {
          id: "visible-vm",
          exposed: true,
          routes: [{ gatewayId: "opencode-go", model: "glm-5", enabled: true }],
        },
        {
          id: "hidden-vm",
          exposed: false,
          routes: [{ gatewayId: "opencode-go", model: "glm-5", enabled: true }],
        },
      ],
    };
    assert.deepEqual(
      collectGatewayExposedModelIds(groupWithHiddenDefault, [readyProvider, groupWithHiddenDefault]),
      ["visible-vm"],
    );

    const renamedOnly = { ...readyProvider, name: "OpenCode Go Renamed" };
    const addedModel = { ...readyProvider, models: [{ id: "glm-5" }, { id: "kimi-k2.5" }] };
    const wasUnready = { ...readyProvider, apiKeyConfigured: false };

    assert.deepEqual(collectGatewayExposedModelIds(addedModel, [addedModel]), ["glm-5", "kimi-k2.5"]);
    assert.equal(shouldCheckPendingIdentitiesAfterSave(readyProvider, undefined, [readyProvider]), true);
    assert.equal(shouldCheckPendingIdentitiesAfterSave(readyProvider, wasUnready, [readyProvider]), true);
    assert.equal(shouldCheckPendingIdentitiesAfterSave(addedModel, readyProvider, [addedModel]), true);
    assert.equal(shouldCheckPendingIdentitiesAfterSave(renamedOnly, readyProvider, [renamedOnly]), false);
    assert.equal(shouldCheckPendingIdentitiesAfterSave(wasUnready, undefined, [wasUnready]), false);
  });

  it("matches pendingSetup identities via Contract B and drives mock bridge -> deduplicated toast -> jump action without mutating identities (U10)", async () => {
    const { checkAndNotifyMatchingPendingIdentities, GATE_MESSAGES, gt } = await loadGateMatchBundle();

    const gateway = {
      id: "opencode-go",
      name: "OpenCode Go",
      entryKind: "provider",
      configConfirmed: true,
      apiKeyConfigured: true,
      authMode: "api-key",
      models: [{ id: "glm-5" }, { id: "openai/gpt-5.4" }],
    };
    const prevUnready = { ...gateway, apiKeyConfigured: false };
    const catalogResponse = {
      identities: [
        {
          id: "pending-glm",
          ref: { identity: "pending-glm" },
          name: "智谱猫猫",
          pendingSetup: true,
          marketRecommendations: { model: "zhipu/glm-5", gateway: "author-zhipu" },
        },
        {
          id: "pending-gpt",
          ref: { identity: "pending-gpt" },
          name: "GPT 专家",
          pendingSetup: true,
          marketRecommendations: { model: "gpt-5.4" },
        },
        {
          id: "ready-glm",
          ref: { identity: "ready-glm" },
          name: "已就绪智谱",
          pendingSetup: false,
          harnessId: "claude-code",
          marketRecommendations: { model: "glm-5" },
        },
        {
          id: "default-harness",
          name: "Default",
          default: true,
          pendingSetup: true,
          marketRecommendations: { model: "glm-5" },
        },
      ],
    };

    const rpcCalls = [];
    const toasts = [];
    const openedIds = [];
    const mockBridge = {
      async invoke(method, params) {
        rpcCalls.push({ method, params });
        if (method === "core.identities.catalog") return catalogResponse;
        throw new Error(`Unexpected RPC call: ${method}`);
      },
    };

    // Unready -> ready transition invokes core.identities.catalog({ includeDocument: true }) once,
    // emits 1 deduplicated info toast, never writes identities, and jumps to first matched identity on click.
    const matched = await checkAndNotifyMatchingPendingIdentities({
      bridge: mockBridge,
      saved: gateway,
      prevSelected: prevUnready,
      allGateways: [gateway],
      isMounted: () => true,
      onOpenIdentity: (id) => openedIds.push(id),
      pushToast: (t) => toasts.push(t),
      translate: gt,
    });

    assert.deepEqual(rpcCalls, [{ method: "core.identities.catalog", params: { includeDocument: true } }]);
    assert.equal(matched.length, 2);
    assert.equal(matched[0].identityId, "pending-glm");
    assert.equal(matched[1].identityId, "pending-gpt");
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0].id, "gate-pending-match:opencode-go");
    assert.equal(toasts[0].tone, "info");
    assert.ok(toasts[0].action);
    toasts[0].action.onClick();
    assert.deepEqual(openedIds, ["pending-glm"]);

    // Rename-only save makes ZERO RPC calls and emits ZERO additional toasts.
    const renamed = { ...gateway, name: "OpenCode Go Renamed" };
    await checkAndNotifyMatchingPendingIdentities({
      bridge: mockBridge,
      saved: renamed,
      prevSelected: gateway,
      allGateways: [renamed],
      isMounted: () => true,
      onOpenIdentity: (id) => openedIds.push(id),
      pushToast: (t) => toasts.push(t),
      translate: gt,
    });
    assert.equal(rpcCalls.length, 1);
    assert.equal(toasts.length, 1);

    // Verify bilingual messages exist for both zh-CN and en
    for (const key of [
      "gate.pendingMatch.toastTitle",
      "gate.pendingMatch.toastSingle",
      "gate.pendingMatch.toastMultiple",
      "gate.pendingMatch.toastAction",
    ]) {
      assert.ok(GATE_MESSAGES[key]?.["zh-CN"], `missing zh-CN for ${key}`);
      assert.ok(GATE_MESSAGES[key]?.en, `missing en for ${key}`);
    }
  });
});
