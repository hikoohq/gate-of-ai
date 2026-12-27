import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";

const NOW = Date.parse("2026-12-14T18:00:00.000Z");

let cachedPromise;
function importQuotaModules() {
  if (cachedPromise) return cachedPromise;
  cachedPromise = (async () => {
    const resolveDir = fileURLToPath(new URL("../ui/src", import.meta.url));
    const reactStubPlugin = {
      name: "virtual-react-stub",
      setup(b) {
        b.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, (args) => ({
          path: args.path,
          namespace: "react-stub",
        }));
        b.onLoad({ filter: /.*/, namespace: "react-stub" }, () => ({
          contents: [
            "const noop = () => null;",
            "export const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children });",
            "export const createPortal = (children) => children;",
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
          'export { projectDisplayQuota, summarizeDisplayQuota } from "@hikoo-core/ai-weaver-ui/react";\n' +
          'export * from "./quota-adapter.ts";\n' +
          'export * from "./quota-presentation.ts";\n' +
          'export { expireElapsedCooldowns, isProviderCredentialReady } from "./gateway-summary.ts";\n' +
          'export { GATE_MESSAGES } from "./i18n.ts";\n',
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
  return cachedPromise;
}

const ADAPTERS = [
  {
    id: "deepseek",
    name: "DeepSeek",
    supportedProtocols: ["openai-chat"],
    quotaMode: "balance-api",
    consoleUrl: "https://platform.deepseek.com/usage",
    capabilities: { listModels: true, queryQuota: true, classifyError: true },
  },
  {
    id: "anthropic",
    name: "Anthropic",
    supportedProtocols: ["anthropic-messages"],
    quotaMode: "rate-limit-headers",
    consoleUrl: "https://console.anthropic.com/settings/billing",
    capabilities: { listModels: true, queryQuota: false, classifyError: true },
  },
  {
    id: "siliconflow",
    name: "SiliconFlow",
    supportedProtocols: ["openai-chat"],
    quotaMode: "manual-only",
    consoleUrl: "https://cloud.siliconflow.cn",
    capabilities: { listModels: true, queryQuota: false, classifyError: true },
  },
  {
    id: "opencode-go",
    name: "OpenCode Go",
    supportedProtocols: ["openai-chat", "anthropic-messages"],
    quotaMode: "balance-api",
    capabilities: { listModels: false, queryQuota: true, classifyError: true },
  },
];

function makeProvider(overrides) {
  return {
    id: "p1",
    name: "Provider 1",
    entryKind: "provider",
    protocol: "openai-chat",
    adapter: "deepseek",
    upstreamUrl: "https://api.deepseek.com",
    authMode: "api-key",
    apiKeyConfigured: true,
    subscriptionAuthorized: false,
    proxyAuthConfigured: false,
    configConfirmed: true,
    diskDigest: "digest-1",
    confirmedDigest: "digest-1",
    health: { status: "healthy", consecutiveFailures: 0 },
    ...overrides,
  };
}

test("F2/F6/F9: resolveProviderQuotaView separates 402 vs 429 vs 503, hides stale available balance on 402, and suppresses fake checkedAt", async () => {
  const {
    i18n,
    resolveProviderQuotaView,
    resolveQuotaDisplayState,
    projectDisplayQuota,
    summarizeDisplayQuota,
  } = await importQuotaModules();
  const prev = i18n.get();
  i18n.set("zh-CN");
  try {
    // 1. External readonly
    const extView = resolveProviderQuotaView(makeProvider({ id: "ext-1", entryKind: "external" }), ADAPTERS, { nowMs: NOW });
    assert.equal(extView.snapshot?.unsupportedReason, "external-readonly");
    assert.equal(extView.snapshot?.state, "unsupported");
    assert.equal(extView.canRefresh, false);

    // 2. Not queried: suppresses synthetic checkedAt so UI never shows "刚刚更新"
    const notQueried = resolveProviderQuotaView(
      makeProvider({
        id: "ds-1",
        quota: {
          gatewayId: "ds-1",
          state: "unknown",
          source: "adapter-query",
          checkedAt: new Date(NOW).toISOString(),
        },
      }),
      ADAPTERS,
      { nowMs: NOW },
    );
    assert.equal(notQueried.snapshot?.unsupportedReason, "not-queried");
    assert.equal(notQueried.snapshot?.checkedAt, undefined);
    assert.equal(notQueried.canRefresh, true);
    assert.equal(notQueried.snapshot?.consoleUrl, "https://platform.deepseek.com/usage");

    // 2b. First transient failure without prior balance also hides checkedAt ("上次成功于 刚刚更新")
    const firstTransient = resolveProviderQuotaView(
      makeProvider({
        id: "ds-tr",
        quota: {
          gatewayId: "ds-tr",
          state: "unknown",
          errorKind: "transient",
          message: "上游暂时无法查询余额，请稍后再试。",
          source: "adapter-query",
          checkedAt: new Date(NOW).toISOString(),
        },
      }),
      ADAPTERS,
      { nowMs: NOW },
    );
    assert.equal(firstTransient.snapshot?.checkedAt, undefined);

    // 2c. Deterministic auth error without prior balance also hides synthetic checkedAt (no "刚刚更新" next to "凭据异常")
    const firstAuthErr = resolveProviderQuotaView(
      makeProvider({
        id: "ds-auth",
        quota: {
          gatewayId: "ds-auth",
          state: "unknown",
          errorKind: "auth",
          message: "API Key 无效或已过期",
          source: "adapter-query",
          checkedAt: new Date(NOW).toISOString(),
        },
      }),
      ADAPTERS,
      { nowMs: NOW },
    );
    assert.equal(firstAuthErr.snapshot?.errorKind, "auth");
    assert.equal(firstAuthErr.snapshot?.checkedAt, undefined);

    // 3. Temporary 429 rate_limited keeps amber state, compact balance label, and non-duplicated ETA guidance
    const rlView = resolveProviderQuotaView(
      makeProvider({
        id: "ds-rl",
        name: "DeepSeek 主力",
        quota: {
          gatewayId: "ds-rl",
          state: "rate_limited",
          remaining: 42.5,
          unit: "usd",
          resetsAt: new Date(NOW + 45_000).toISOString(),
          source: "response-header",
          checkedAt: new Date(NOW).toISOString(),
          message: "上游额度已耗尽",
        },
        health: { status: "cooldown", consecutiveFailures: 1, lastHttpStatus: 429, cooldownUntil: NOW + 45_000 },
      }),
      ADAPTERS,
      { nowMs: NOW },
    );
    assert.equal(rlView.snapshot?.state, "rate_limited");
    assert.equal(rlView.snapshot?.statusLabel, "限流 · $42.50");
    assert.doesNotMatch(rlView.snapshot?.message ?? "", /已耗尽|exhausted/i);
    assert.match(rlView.snapshot?.message ?? "", /45 秒后恢复/);
    assert.equal(rlView.snapshot?.guidance, undefined);
    assert.equal(rlView.sourceLabel, "响应头");

    // 4. Hard 402 refusal: omits current remaining/limit/balanceBreakdown ("Available Balance"),
    //    never synthesizes 2m countdown, never auto-recovers after +10m, and stays exhausted even if health is still healthy!
    const hard402Quota = {
      gatewayId: "ds-402",
      state: "exhausted",
      remaining: 18,
      limit: 50,
      unit: "usd",
      balanceBreakdown: [{ label: "充值", amount: 18, unit: "usd", kind: "cash" }],
      resetsAt: new Date(NOW + 60_000).toISOString(),
      windows: [{ key: "rpm", unit: "requests", remaining: 58, limit: 60, resetsAt: new Date(NOW + 60_000).toISOString() }],
      source: "runtime-error",
      checkedAt: new Date(NOW).toISOString(),
    };
    // Even if health hasn't updated from healthy yet, runtime-error/exhausted must NOT be misclassified as rate_limited (H2)!
    assert.equal(resolveQuotaDisplayState(hard402Quota, { status: "healthy", consecutiveFailures: 0 }, NOW), "exhausted");

    const hard402 = resolveProviderQuotaView(
      makeProvider({
        id: "ds-402",
        name: "DeepSeek 欠费",
        quota: hard402Quota,
        health: { status: "exhausted", consecutiveFailures: 1, lastHttpStatus: 402 },
      }),
      ADAPTERS,
      { nowMs: NOW },
    );
    assert.equal(hard402.snapshot?.state, "exhausted");
    assert.equal(hard402.snapshot?.remaining, undefined);
    assert.equal(hard402.snapshot?.limit, undefined);
    assert.equal(hard402.snapshot?.balanceBreakdown, undefined);
    assert.equal(hard402.snapshot?.resetsAt, undefined);
    assert.equal(hard402.snapshot?.windows, undefined);
    assert.equal(hard402.sourceLabel, "运行期");
    assert.equal(hard402.snapshot?.statusLabel, "已用完 · 原余额 $18.00 / $50.00");
    assert.match(hard402.snapshot?.guidance ?? "", /\$18\.00/);
    const hard402NowSummary = summarizeDisplayQuota(hard402.snapshot, "zh-CN", NOW + 30_000);
    assert.equal(hard402NowSummary.resetCompact, null);
    assert.equal(hard402NowSummary.tone, "error");
    const hard402Later = projectDisplayQuota(hard402.snapshot, NOW + 600_000);
    assert.equal(hard402Later?.state, "exhausted");
    assert.equal(hard402Later?.resetsAt, undefined);

    // 4b. Reverse transition (H2): prior 402 health + fresh non-stale ok adapter query resolves to ok!
    assert.equal(
      resolveQuotaDisplayState(
        {
          gatewayId: "ds-402",
          state: "ok",
          remaining: 47,
          unit: "usd",
          source: "adapter-query",
          checkedAt: new Date(NOW + 5_000).toISOString(),
        },
        { status: "exhausted", consecutiveFailures: 1, lastHttpStatus: 402 },
        NOW + 5_000,
      ),
      "ok",
    );

    // 5. 503 outage cooldown keeps actual ok balance & emits outage guidance (not rate_limited)
    const outage503 = resolveProviderQuotaView(
      makeProvider({
        id: "ds-503",
        quota: {
          gatewayId: "ds-503",
          state: "ok",
          remaining: 50,
          unit: "cny",
          source: "adapter-query",
          checkedAt: new Date(NOW).toISOString(),
        },
        health: { status: "cooldown", consecutiveFailures: 3, lastHttpStatus: 503, cooldownUntil: NOW + 30_000 },
      }),
      ADAPTERS,
      { nowMs: NOW },
    );
    assert.equal(outage503.snapshot?.state, "ok");
    assert.match(outage503.snapshot?.guidance ?? "", /故障冷却中/);
    assert.doesNotMatch(outage503.snapshot?.guidance ?? "", /限流/);

    // 6. Rate-limit headers, manual-only, retired
    const anthView = resolveProviderQuotaView(
      makeProvider({ id: "anth", adapter: "anthropic", protocol: "anthropic-messages" }),
      ADAPTERS,
      { nowMs: NOW },
    );
    assert.equal(anthView.snapshot?.unsupportedReason, "rate-limit-headers");
    assert.equal(anthView.canRefresh, false);

    const sfView = resolveProviderQuotaView(
      makeProvider({ id: "sf", adapter: "siliconflow" }),
      ADAPTERS,
      { nowMs: NOW },
    );
    assert.equal(sfView.snapshot?.unsupportedReason, "manual-only");
    assert.equal(sfView.canRefresh, false);

    const retiredView = resolveProviderQuotaView(
      makeProvider({
        id: "ret",
        quota: {
          gatewayId: "ret",
          state: "unsupported",
          errorKind: "retired",
          consoleUrl: "javascript:alert(1)",
          source: "adapter-query",
          checkedAt: new Date(NOW).toISOString(),
        },
      }),
      ADAPTERS,
      { nowMs: NOW },
    );
    assert.equal(retiredView.snapshot?.unsupportedReason, "retired");
    assert.equal(retiredView.snapshot?.consoleUrl, undefined);

    // 7. Compact EN badge length keeps amounts readable without truncation on 390px/1440px (F9)
    i18n.set("en");
    const hard402En = resolveProviderQuotaView(
      makeProvider({
        id: "ds-402",
        name: "DeepSeek 402",
        quota: hard402Quota,
        health: { status: "exhausted", consecutiveFailures: 1, lastHttpStatus: 402 },
      }),
      ADAPTERS,
      { nowMs: NOW, locale: "en" },
    );
    assert.equal(hard402En.snapshot?.statusLabel, "Exhausted · prev $18.00 / $50.00");
    assert.equal(hard402En.snapshot?.remaining, undefined);
  } finally {
    i18n.set(prev);
  }
});

test("F3: periodic exhaustion auto-recovers at reset deadline & MiniMax text-5h recovery is not overridden by video-7d 0%", async () => {
  const {
    i18n,
    resolveProviderQuotaView,
    expireElapsedCooldowns,
    projectDisplayQuota,
  } = await importQuotaModules();
  const prev = i18n.get();
  i18n.set("zh-CN");
  try {
    // 1. 5h periodic window exhausted, resets in 1s -> at +1050ms UI state & expireElapsedCooldowns converge to ok/healthy
    const periodicGw = makeProvider({
      id: "oc-5h",
      adapter: "opencode-go",
      health: { status: "exhausted", consecutiveFailures: 1, lastErrorCode: "upstream_quota_exhausted" },
      quota: {
        gatewayId: "oc-5h",
        state: "exhausted",
        resetsAt: new Date(NOW + 1_000).toISOString(),
        windows: [
          { key: "5h", label: "5h", windowMinutes: 300, usedPercent: 100, unit: "percent", resetsAt: new Date(NOW + 1_000).toISOString() },
        ],
        source: "adapter-query",
        checkedAt: new Date(NOW).toISOString(),
      },
    });
    assert.equal(resolveProviderQuotaView(periodicGw, ADAPTERS, { nowMs: NOW }).snapshot?.state, "exhausted");
    const afterReset = resolveProviderQuotaView(periodicGw, ADAPTERS, { nowMs: NOW + 1_050 });
    assert.equal(afterReset.snapshot?.state, "ok");
    assert.equal(afterReset.snapshot?.guidance, undefined);
    const expired = expireElapsedCooldowns([periodicGw], NOW + 1_050);
    assert.equal(expired.changed, true);
    assert.deepEqual(expired.expiredIds, ["oc-5h"]);
    assert.equal(expired.gateways[0].health?.status, "healthy");
    assert.equal(expired.gateways[0].quota?.state, "ok");

    // 2. MiniMax text-5h resets at +1s while video-7d stays 0% (resets at +60s):
    //    metric tiles retain BOTH windows while state remains "ok"!
    const mmGw = makeProvider({
      id: "mm-1",
      quota: {
        gatewayId: "mm-1",
        state: "ok",
        windows: [
          { key: "text-5h", label: "text 5h", group: "text", windowMinutes: 300, usedPercent: 65, unit: "percent", resetsAt: new Date(NOW + 1_000).toISOString() },
          { key: "video-7d", label: "video 7d", group: "video", windowMinutes: 10080, usedPercent: 100, unit: "percent", resetsAt: new Date(NOW + 60_000).toISOString() },
        ],
        source: "adapter-query",
        checkedAt: new Date(NOW).toISOString(),
      },
    });
    const mmView = resolveProviderQuotaView(mmGw, ADAPTERS, { nowMs: NOW + 1_050 });
    assert.equal(mmView.snapshot?.state, "ok");
    assert.equal(mmView.snapshot?.windows?.length, 2);
    const mmProjected = projectDisplayQuota(mmView.snapshot, NOW + 1_050);
    assert.equal(mmProjected?.state, "ok");
  } finally {
    i18n.set(prev);
  }
});

test("F4/F7: multi-VM independent ranks & active flags, model/protocol/configConfirmed filtering, 503 amber dot, and config error isolation", async () => {
  const {
    i18n,
    buildRouteMatrixRows,
    buildGroupPoolInlineItems,
    resolveActiveRouteIndices,
    canQueryProviderQuota,
    isProviderCredentialReady,
  } = await importQuotaModules();
  const prev = i18n.get();
  i18n.set("zh-CN");
  try {
    const pA = makeProvider({
      id: "prov-a",
      name: "Provider A",
      protocol: "openai-chat",
      models: [{ id: "aa" }],
      defaultModel: "aa",
      quota: {
        gatewayId: "prov-a",
        state: "ok",
        windows: [{ key: "5h", windowMinutes: 300, usedPercent: 40, resetsAt: new Date(NOW + 24 * 3_600_000).toISOString() }],
        source: "adapter-query",
        checkedAt: new Date(NOW).toISOString(),
      },
    });
    const pB = makeProvider({
      id: "prov-b",
      name: "Provider B",
      protocol: "anthropic-messages",
      models: [{ id: "bb" }],
      defaultModel: "bb",
      quota: {
        gatewayId: "prov-b",
        state: "ok",
        windows: [{ key: "5h", windowMinutes: 300, usedPercent: 20, resetsAt: new Date(NOW + 4 * 3_600_000).toISOString() }],
        source: "adapter-query",
        checkedAt: new Date(NOW).toISOString(),
      },
    });
    const pUnconfirmed = makeProvider({
      id: "prov-unconf",
      name: "Unconfirmed Key",
      configConfirmed: false,
      apiKeyConfigured: true,
    });
    const p503 = makeProvider({
      id: "prov-503",
      name: "Moonshot 503",
      health: { status: "cooldown", consecutiveFailures: 2, lastHttpStatus: 503, cooldownUntil: NOW + 45_000 },
      quota: { gatewayId: "prov-503", state: "ok", remaining: 25, unit: "usd", source: "adapter-query", checkedAt: new Date(NOW).toISOString() },
    });
    const byId = new Map([pA, pB, pUnconfirmed, p503].map((p) => [p.id, p]));

    // 1. Flat route model filtering (H4 case 1): defaultModel "bb" skips A (only "aa"), picks B!
    const flatRes = resolveActiveRouteIndices(
      [{ gatewayId: "prov-a", enabled: true }, { gatewayId: "prov-b", enabled: true }],
      "priority",
      byId,
      { nowMs: NOW, isVirtualModel: false, modelId: "bb" },
    );
    assert.deepEqual([...flatRes.indices], [1]);

    // 2. Multi-VM independent ranks & active (H4 case 2 + UX-1):
    //    VM1 has A(disabled, a-old) + B; VM2 has B + A(enabled, a-new).
    //    Each VM restarts at rank #1, labels carry VM prefix, neither reuses disabled A's model, and BOTH mark B active!
    const multiVmGroup = {
      id: "g-multi",
      name: "Multi VM",
      entryKind: "group",
      strategy: "priority",
      virtualModels: [
        {
          id: "vm-1",
          exposed: true,
          routes: [
            { gatewayId: "prov-a", model: "a-old", enabled: false },
            { gatewayId: "prov-b", model: "b-1", enabled: true },
          ],
        },
        {
          id: "vm-2",
          exposed: true,
          routes: [
            { gatewayId: "prov-b", model: "b-2", enabled: true },
            { gatewayId: "prov-a", model: "a-new", enabled: true },
          ],
        },
      ],
    };
    const multiItems = buildGroupPoolInlineItems(multiVmGroup, [pA, pB], ADAPTERS, { nowMs: NOW });
    assert.equal(multiItems.length, 4);
    assert.deepEqual(multiItems.map((i) => i.rank), [1, 2, 1, 2]);
    assert.match(multiItems[0].label, /^vm-1 · /);
    assert.match(multiItems[2].label, /^vm-2 · /);
    assert.equal(multiItems[0].active, false);
    assert.equal(multiItems[1].active, true);
    assert.equal(multiItems[2].active, true);
    assert.equal(multiItems[3].active, false);
    assert.equal(multiItems[3].subtitle, "a-new");

    // 3. smart-reset mixed protocols (H4 case 3):
    //    Without ingressProtocol, marks both as protocol-aware candidates (does not claim Anthropic beats Chat).
    //    With explicit openai-chat ingressProtocol, native Chat (pA) precedes bridged Anthropic (pB)!
    const mixedNoIngress = resolveActiveRouteIndices(
      [{ gatewayId: "prov-a", enabled: true }, { gatewayId: "prov-b", enabled: true }],
      "smart-reset",
      byId,
      { nowMs: NOW, isVirtualModel: true },
    );
    assert.deepEqual([...mixedNoIngress.indices], [0, 1]);
    assert.match(mixedNoIngress.reason, /入口协议/);

    const mixedChatIngress = resolveActiveRouteIndices(
      [{ gatewayId: "prov-a", enabled: true }, { gatewayId: "prov-b", enabled: true }],
      "smart-reset",
      byId,
      { nowMs: NOW, isVirtualModel: true, ingressProtocol: "openai-chat" },
    );
    assert.deepEqual([...mixedChatIngress.indices], [0]);

    // 4. configConfirmed === false (H4 case 4): excluded from ready, active, and queryable; shows unconfirmed status
    assert.equal(isProviderCredentialReady(pUnconfirmed), false);
    assert.equal(canQueryProviderQuota(pUnconfirmed, ADAPTERS), false);
    const unconfMatrix = buildRouteMatrixRows({
      rowIdPrefix: "vm:0",
      routes: [
        { gatewayId: "prov-unconf", model: "", enabled: true },
        { gatewayId: "prov-a", model: "", enabled: true },
      ],
      strategy: "priority",
      byId,
      adapters: ADAPTERS,
      isVirtualModel: true,
      isDraftDirty: true,
      nowMs: NOW,
    });
    assert.equal(unconfMatrix[0].isActive, false);
    assert.equal(unconfMatrix[0].canRefresh, false);
    assert.match(unconfMatrix[0].statusOverride?.label ?? "", /重新确认/);
    assert.equal(unconfMatrix[1].isActive, true);
    assert.match(unconfMatrix[1].activeReason ?? "", /预览/);

    // 5. F7: 503 outage cooldown gets amber "low" state (not green "ok") + balance text; missing provider gets "unsupported" (never "exhausted")
    const edgeGroup = {
      id: "g-edge",
      name: "Edge Group",
      entryKind: "group",
      strategy: "priority",
      routes: [
        { gatewayId: "prov-503", enabled: true },
        { gatewayId: "ghost-missing", enabled: true },
      ],
    };
    const edgeItems = buildGroupPoolInlineItems(edgeGroup, [p503], ADAPTERS, { nowMs: NOW });
    assert.equal(edgeItems[0].state, "low");
    assert.equal(edgeItems[0].snapshot?.state, "low");
    assert.match(edgeItems[0].summaryText ?? "", /冷却.*\$25\.00/);
    assert.equal(edgeItems[1].state, "unsupported");
    assert.equal(edgeItems[1].snapshot?.state, "unsupported");
    assert.notEqual(edgeItems[1].state, "exhausted");
  } finally {
    i18n.set(prev);
  }
});

test("F8: EN localization translates all backend Chinese balanceBreakdown labels and quota messages with zero CJK leak", async () => {
  const { i18n, resolveProviderQuotaView, localizeBackendQuotaMessage } = await importQuotaModules();
  const prev = i18n.get();
  i18n.set("en");
  try {
    const deepseekView = resolveProviderQuotaView(
      makeProvider({
        id: "ds-en",
        name: "My Custom DeepSeek",
        quota: {
          gatewayId: "ds-en",
          state: "ok",
          remaining: 15,
          unit: "cny",
          balanceBreakdown: [
            { label: "钱包余额", amount: 15, unit: "cny" },
            { label: "赠金", amount: 5, unit: "cny", kind: "grant" },
            { label: "充值", amount: 10, unit: "cny", kind: "cash" },
          ],
          message: "上游当前不可用，余额仍有剩余。",
          source: "adapter-query",
          checkedAt: new Date(NOW).toISOString(),
        },
      }),
      ADAPTERS,
      { nowMs: NOW, locale: "en" },
    );
    const labels = (deepseekView.snapshot?.balanceBreakdown ?? []).map((b) => b.label);
    assert.deepEqual(labels, ["Wallet balance", "Granted", "Topped up"]);
    assert.doesNotMatch(deepseekView.snapshot?.message ?? "", /[\u4e00-\u9fff]/);
    assert.match(deepseekView.snapshot?.message ?? "", /unavailable/i);

    const openRouterView = resolveProviderQuotaView(
      makeProvider({
        id: "or-en",
        name: "OpenRouter",
        quota: {
          gatewayId: "or-en",
          state: "low",
          remaining: 7.2,
          limit: 50,
          unit: "usd",
          balanceBreakdown: [
            { label: "Key 限额余量", amount: 7.2, unit: "usd", kind: "key-limit" },
            { label: "账户总余额", amount: 24.8, unit: "usd", kind: "account-credits" },
          ],
          source: "adapter-query",
          checkedAt: new Date(NOW).toISOString(),
        },
      }),
      ADAPTERS,
      { nowMs: NOW, locale: "en" },
    );
    assert.deepEqual(
      (openRouterView.snapshot?.balanceBreakdown ?? []).map((b) => b.label),
      ["Key limit remaining", "Account balance"],
    );

    const backendSamples = [
      "无单 Key 限额（已用 $12.34）",
      "后付费账户（按量计费）",
      "MiniMax 账户余额不足。",
      "MiniMax Token Plan 鉴权失败：请确认使用订阅套餐 Key 且国内(.com)/国际(.io)区一致（普通按量 Key 不支持该查询接口）。",
      "刷新余额失败：上游拒绝余额查询，请核对 API Key。",
      "上游暂时无法查询余额，请稍后再试。显示上次成功查询的余额。",
      "上游返回 HTTP 502。",
      "余额查询中断，请检查网络后再试。",
      "余额接口已退役，请在供应商控制台查看余额。",
    ];
    for (const sample of backendSamples) {
      const translated = localizeBackendQuotaMessage(sample, "en");
      assert.ok(translated && translated.length > 0, `Expected non-empty EN translation for: ${sample}`);
      assert.doesNotMatch(translated, /[\u4e00-\u9fff]/, `Unexpected CJK leak in EN translation: ${translated}`);
    }
  } finally {
    i18n.set(prev);
  }
});

test("ui-polish-kit guardrails: zero hardcoded hex, zero transition:all, and QuotaStatusValue retired", async () => {
  const { GATE_MESSAGES } = await importQuotaModules();

  const legacyPath = fileURLToPath(new URL("../ui/src/components/QuotaStatusValue.tsx", import.meta.url));
  assert.equal(existsSync(legacyPath), false, "QuotaStatusValue.tsx must stay deleted");

  for (const rel of ["../ui/src/styles/gate-ux17.css", "../ui/src/styles.css"]) {
    const rawCss = await readFile(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
    const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, "");
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, `${rel} must not contain hardcoded hex colors`);
    assert.equal(/transition\s*:\s*all\b/i.test(css), false, `${rel} must not use transition: all`);
  }

  for (const key of [
    "gate.quota.gridTitle",
    "gate.quota.refreshGroupAll",
    "gate.quota.refreshModelPool",
    "gate.group.outageOnlyTitle",
    "gate.group.allBlockedTitle",
    "gate.group.resetUnsavedHint",
    "gate.card.status.unconfirmed",
  ]) {
    const entry = GATE_MESSAGES[key];
    assert.ok(entry?.["zh-CN"], `Missing zh-CN for ${key}`);
    assert.ok(entry?.en, `Missing en for ${key}`);
    assert.doesNotMatch(entry.en, /[\u4e00-\u9fff]/, `Unexpected CJK in EN entry ${key}`);
  }
});

test("F1/F6/F10: useGatewayQuota blocks stale in-flight overwrites, preserves mid-flight events, reports honest failures, and batches >200 IDs", async () => {
  const resolveDir = fileURLToPath(new URL("../ui/src", import.meta.url));
  const hookTestPlugin = {
    name: "hook-harness-stub",
    setup(b) {
      b.onResolve({ filter: /^react$/ }, () => ({ path: "react", namespace: "hook-react" }));
      b.onLoad({ filter: /.*/, namespace: "hook-react" }, () => ({
        contents: [
          "let slots = [];",
          "let idx = 0;",
          "export function __resetHookSlots() { slots = []; idx = 0; }",
          "export function __beginRender() { idx = 0; }",
          "export function useState(init) {",
          "  const i = idx++;",
          "  if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init;",
          "  const set = (v) => { slots[i] = typeof v === 'function' ? v(slots[i]) : v; };",
          "  return [slots[i], set];",
          "}",
          "export function useRef(init) {",
          "  const i = idx++;",
          "  if (!(i in slots)) slots[i] = { current: init };",
          "  return slots[i];",
          "}",
          "export function useCallback(fn) { return fn; }",
          "export function useMemo(fn) { return fn(); }",
          "export function useEffect(fn) { fn(); }",
        ].join("\n"),
        loader: "js",
      }));
      b.onResolve({ filter: /^@hikoo-core\/ai-weaver-ui\/react$/ }, () => ({
        path: "weaver-react",
        namespace: "hook-weaver",
      }));
      b.onLoad({ filter: /.*/, namespace: "hook-weaver" }, () => ({
        contents: [
          "export const __bridgeRef = { current: null };",
          "export const __events = new Map();",
          "export function useUiBridge() { return __bridgeRef.current; }",
          "export function useUiEvent(name, handler) { __events.set(name, handler); }",
          "export function useAutoQuotaRefresh() { return { markRefreshed() {} }; }",
          "export function isFreshValidQuotaSnapshot(s, prev) { if (!s || s.stale || s.errorKind || s.state === 'unsupported') return false; const nextMs = Date.parse(s.checkedAt ?? ''); if (!Number.isFinite(nextMs)) return false; const prevMs = prev ? Date.parse(prev) : NaN; return !Number.isFinite(prevMs) || nextMs > prevMs; }",
          "export function isUnobservedQuotaTimestamp(v) { if (!v) return false; if (v === '1970-01-01T00:00:00.000Z') return true; const ts = Date.parse(v); return Number.isFinite(ts) && ts <= 0; }",
          "export function hasSubscriptionMetadataChanged(prev, next) { if ((prev?.subscriptionExpiresAt ?? '') !== (next?.subscriptionExpiresAt ?? '')) return true; if ((prev?.planLabel ?? '') !== (next?.planLabel ?? '')) return true; const po = prev?.subscriptionOverride; const no = next?.subscriptionOverride; if (Boolean(po) !== Boolean(no)) return true; return Boolean(po && no && (po.date !== no.date || po.renewalMode !== no.renewalMode)); }",
          "export function isSnapshotAutoRefreshSkippable(s) { return Boolean(s && (s.state === 'unsupported' || s.errorKind === 'auth' || s.errorKind === 'retired')); }",
          "export function resolveAutoRefreshResetsAt() { return null; }",
          "export function formatVortexError(e) { return e instanceof Error ? e.message : String(e); }",
          "export const GATEWAY_PROTOCOL_ORDER = ['openai-chat', 'openai-responses', 'anthropic-messages'];",
          "export const collectProviderCatalogModelsUi = () => [];",
          "export const extractMarketCategories = () => [];",
          "export const formatGatewayProtocolsShort = () => '';",
          "export const formatMarketSourceLabel = () => '';",
          "export const getGatewayNativeProtocolsUi = () => ['openai-chat'];",
        ].join("\n"),
        loader: "js",
      }));
    },
  };

  const built = await esbuild({
    stdin: {
      contents:
        'export { i18n } from "@hikoo-core/ai-weaver-ui";\n' +
        'export { __resetHookSlots, __beginRender } from "react";\n' +
        'export { __bridgeRef, __events } from "@hikoo-core/ai-weaver-ui/react";\n' +
        'export { useGatewayQuota } from "./useGatewayQuota.ts";\n',
      resolveDir,
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    plugins: [hookTestPlugin],
  });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
  const prevLocale = mod.i18n.get();
  mod.i18n.set("en");

  try {
    const deferred = () => {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    mod.__resetHookSlots();
    const notices = [];
    let listState = {
      gateways: [
        makeProvider({ id: "A", name: "Prov A" }),
        makeProvider({ id: "B", name: "Prov B" }),
      ],
      issues: [],
      proxy: { running: true, host: "127.0.0.1", port: 18321, activeLeases: 0, inFlight: 0, diagnostics: [] },
    };
    let selected = listState.gateways[0];
    const creatingRef = { current: false };
    const dirtyRef = { current: false };

    const setListState = (updater) => {
      listState = typeof updater === "function" ? updater(listState) : updater;
    };
    const setSelected = (updater) => {
      selected = typeof updater === "function" ? updater(selected) : updater;
    };
    const renderHook = () => {
      mod.__beginRender();
      return mod.useGatewayQuota({
        selected,
        gateways: listState.gateways,
        creatingRef,
        dirtyRef,
        setListState,
        setSelected,
        setStatus: () => {},
        setActionNotice: (n) => { if (n) notices.push(n); },
      });
    };

    // Scenario 1 (F1/H1): Refresh A -> resetQuotaUi -> Refresh A again -> newer 7 resolves first, stale 86 resolves later -> stays 7!
    const d1 = deferred();
    const d2 = deferred();
    let callCount = 0;
    mod.__bridgeRef.current = {
      invoke: () => (++callCount === 1 ? d1.promise : d2.promise),
    };
    let hook = renderHook();
    const p1 = hook.handleRefreshProviderQuota("A");
    hook.resetQuotaUi();
    hook = renderHook();
    const p2 = hook.handleRefreshProviderQuota("A");

    d2.resolve({
      snapshots: [{ gatewayId: "A", state: "ok", remaining: 7, unit: "usd", source: "adapter-query", checkedAt: new Date(NOW).toISOString() }],
    });
    await p2;
    assert.equal(listState.gateways.find((g) => g.id === "A")?.quota?.remaining, 7);
    assert.equal(selected?.quota?.remaining, 7);

    d1.resolve({
      snapshots: [{ gatewayId: "A", state: "ok", remaining: 86, unit: "usd", source: "adapter-query", checkedAt: new Date(NOW).toISOString() }],
    });
    await p1;
    assert.equal(listState.gateways.find((g) => g.id === "A")?.quota?.remaining, 7);
    assert.equal(selected?.quota?.remaining, 7);

    // Scenario 2 (F1/H1): Pool refresh [A, B] -> mid-flight quota.changed sets A=0 -> older pool response [A=87, B=99] preserves A=0 and applies B=99!
    const dPool = deferred();
    mod.__bridgeRef.current = { invoke: () => dPool.promise };
    hook = renderHook();
    const pPool = hook.handleRefreshPoolProviders(["A", "B"]);
    const onQuotaChanged = mod.__events.get("hikoo.gate-of-ai.quota.changed");
    assert.ok(onQuotaChanged);
    onQuotaChanged({
      gatewayId: "A",
      snapshot: { gatewayId: "A", state: "exhausted", remaining: 0, unit: "usd", source: "runtime-error", checkedAt: new Date(NOW + 1000).toISOString() },
    });
    dPool.resolve({
      snapshots: [
        { gatewayId: "A", state: "ok", remaining: 87, unit: "usd", source: "adapter-query", checkedAt: new Date(NOW).toISOString() },
        { gatewayId: "B", state: "ok", remaining: 99, unit: "usd", source: "adapter-query", checkedAt: new Date(NOW).toISOString() },
      ],
    });
    await pPool;
    assert.equal(listState.gateways.find((g) => g.id === "A")?.quota?.remaining, 0);
    assert.equal(listState.gateways.find((g) => g.id === "A")?.quota?.state, "exhausted");
    assert.equal(listState.gateways.find((g) => g.id === "B")?.quota?.remaining, 99);

    // Scenario 3 (F6/M1): Stale fallback rejects with warn (never green ok) & empty pool rejects (never "refreshed 0")
    notices.length = 0;
    mod.__bridgeRef.current = {
      invoke: async () => ({
        snapshots: [{
          gatewayId: "A",
          state: "ok",
          remaining: 18,
          unit: "usd",
          stale: true,
          errorKind: "transient",
          message: "上游暂时无法查询余额，请稍后再试。显示上次成功查询的余额。",
          source: "adapter-query",
          checkedAt: new Date(NOW).toISOString(),
        }],
      }),
    };
    hook = renderHook();
    await assert.rejects(() => hook.handleRefreshProviderQuota("A"));
    assert.equal(notices.at(-1)?.tone, "warn");
    assert.doesNotMatch(notices.at(-1)?.text ?? "", /[\u4e00-\u9fff]/);

    notices.length = 0;
    mod.__bridgeRef.current = { invoke: async () => ({ snapshots: [] }) };
    hook = renderHook();
    await assert.rejects(() => hook.handleRefreshPoolProviders(["A", "B"]));
    assert.equal(notices.at(-1)?.tone, "warn");

    // Scenario 4 (F10/O2): 201 unique provider IDs are chunked into batches of <= 200
    const manyProviders = Array.from({ length: 201 }, (_, i) => makeProvider({ id: `p-${i}`, name: `P${i}` }));
    listState = { ...listState, gateways: manyProviders };
    const batchSizes = [];
    mod.__bridgeRef.current = {
      invoke: async (_cmd, args) => {
        batchSizes.push(args.ids.length);
        return {
          snapshots: args.ids.map((id) => ({
            gatewayId: id,
            state: "ok",
            remaining: 10,
            unit: "usd",
            source: "adapter-query",
            checkedAt: new Date(NOW).toISOString(),
          })),
        };
      },
    };
    hook = renderHook();
    await hook.handleRefreshPoolProviders(manyProviders.map((p) => p.id));
    assert.deepEqual(batchSizes, [200, 1]);
  } finally {
    mod.i18n.set(prevLocale);
  }
});
