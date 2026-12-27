import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";

let cachedPromise;
let cachedHookHarnessPromise;
function loadGatewayQuotaHookHarness() {
  if (cachedHookHarnessPromise) return cachedHookHarnessPromise;
  cachedHookHarnessPromise = (async () => {
    const resolveDir = fileURLToPath(new URL("../ui/src", import.meta.url));
    const hookPlugin = {
      name: "hook-quota-stub",
      setup(b) {
        b.onResolve({ filter: /^react$/ }, () => ({ path: "react", namespace: "hr-shared" }));
        b.onLoad({ filter: /.*/, namespace: "hr-shared" }, () => ({
          contents: [
            "let slots = [], idx = 0;",
            "export function __reset() { slots = []; idx = 0; }",
            "export function __begin() { idx = 0; }",
            "export function useState(init) { const i = idx++; if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init; return [slots[i], (v) => { slots[i] = typeof v === 'function' ? v(slots[i]) : v; }]; }",
            "export function useRef(init) { const i = idx++; if (!(i in slots)) slots[i] = { current: init }; return slots[i]; }",
            "export function useCallback(fn) { return fn; }",
            "export function useMemo(fn) { return fn(); }",
            "export function useEffect(fn) { fn(); }",
          ].join("\n"),
          loader: "js",
        }));
        b.onResolve({ filter: /^@hikoo-core\/ai-weaver-ui\/react$/ }, () => ({ path: "wr-shared", namespace: "hw-shared" }));
        b.onLoad({ filter: /.*/, namespace: "hw-shared" }, () => ({
          contents: [
            "export const __bridgeRef = { current: null };",
            "export const __listeners = new Map();",
            "export const __markedRefreshed = [];",
            "export function __emitEvent(topic, payload) { for (const fn of [...(__listeners.get(topic) ?? [])]) fn(payload); }",
            "export function useUiBridge() { return __bridgeRef.current; }",
            "export function useUiEvent(topic, fn) { let s = __listeners.get(topic); if (!s) __listeners.set(topic, (s = new Set())); s.clear(); s.add(fn); }",
            "export function useAutoQuotaRefresh() { return { markRefreshed(k) { __markedRefreshed.push(k); } }; }",
            "export function isFreshValidQuotaSnapshot(s, prev) { if (!s || s.stale || s.errorKind || s.state === 'unsupported') return false; const nextMs = Date.parse(s.checkedAt ?? ''); if (!Number.isFinite(nextMs)) return false; const prevMs = prev ? Date.parse(prev) : NaN; return !Number.isFinite(prevMs) || nextMs > prevMs; }",
            "export function isUnobservedQuotaTimestamp(v) { if (!v) return false; if (v === '1970-01-01T00:00:00.000Z') return true; const ts = Date.parse(v); return Number.isFinite(ts) && ts <= 0; }",
            "export function hasSubscriptionMetadataChanged(prev, next) { if ((prev?.subscriptionExpiresAt ?? '') !== (next?.subscriptionExpiresAt ?? '')) return true; if ((prev?.planLabel ?? '') !== (next?.planLabel ?? '')) return true; const po = prev?.subscriptionOverride; const no = next?.subscriptionOverride; if (Boolean(po) !== Boolean(no)) return true; return Boolean(po && no && (po.date !== no.date || po.renewalMode !== no.renewalMode)); }",
            "export function isSnapshotAutoRefreshSkippable(s) { return Boolean(s && (s.state === 'unsupported' || s.errorKind === 'auth' || s.errorKind === 'retired')); }",
            "export function resolveAutoRefreshResetsAt() { return null; }",
            "export function formatVortexError(e) { return String(e); }",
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
          'export { __reset, __begin } from "react";\n' +
          'export { __bridgeRef, __emitEvent, __markedRefreshed } from "@hikoo-core/ai-weaver-ui/react";\n' +
          'export { useGatewayQuota } from "./useGatewayQuota.ts";\n',
        resolveDir,
        loader: "ts",
      },
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
      plugins: [hookPlugin],
    });
    return import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
  })();
  return cachedHookHarnessPromise;
}

function loadGatewayQuotaModule() {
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
            "let slots = [];",
            "let idx = 0;",
            "export function __resetHookSlots() { slots = []; idx = 0; }",
            "export function __beginRender() { idx = 0; }",
            "export const createElement = () => null;",
            "export const createPortal = (c) => c;",
            "export const Fragment = Symbol.for('react.fragment');",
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
            "export function useEffect(fn) { fn(); }",
            "export const useLayoutEffect = () => null;",
            "export const useMemo = (fn) => fn();",
            "export const useCallback = (fn) => fn;",
            "export const useId = () => 'id';",
            "export const useContext = () => null;",
            "export const createContext = () => ({ Provider: () => null });",
            "export const useSyncExternalStore = (_s, snap) => snap();",
            "export const forwardRef = (fn) => fn;",
            "export const memo = (fn) => fn;",
            "export const jsx = () => null;",
            "export const jsxs = () => null;",
            "export default { createElement, Fragment, useState, useEffect, useMemo, useCallback, useRef };",
          ].join("\n"),
          loader: "js",
        }));
      },
    };
    const built = await esbuild({
      stdin: {
        contents:
          'export { __resetHookSlots, __beginRender } from "react";\n' +
          'export { createAutoQuotaScheduler } from "@hikoo-core/ai-weaver-ui/react";\n' +
          'export { resolveGatewayAutoCheckedAt, selectAutoRefreshGatewayProviders, classifyGatewayRefreshSnapshot } from "./useGatewayQuota.ts";\n',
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
    capabilities: { listModels: true, queryQuota: true, classifyError: true },
  },
  {
    id: "anthropic",
    name: "Anthropic",
    supportedProtocols: ["anthropic-messages"],
    quotaMode: "rate-limit-headers",
    capabilities: { listModels: true, queryQuota: false, classifyError: true },
  },
];

function makeProvider(overrides = {}) {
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
    diskDigest: "d1",
    confirmedDigest: "d1",
    ...overrides,
  };
}

describe("Gate of AI quota auto-refresh UI selection & scheduling behavior", () => {
  it("selects only confirmed, credential-ready, queryable API-key providers and skips skippable snapshots", async () => {
    const { selectAutoRefreshGatewayProviders } = await loadGatewayQuotaModule();
    const gateways = [
      makeProvider({ id: "eligible-ok", quota: { gatewayId: "eligible-ok", state: "ok", source: "adapter-query", checkedAt: "2026-12-16T00:00:00.000Z" } }),
      makeProvider({ id: "eligible-429", quota: { gatewayId: "eligible-429", state: "rate_limited", source: "adapter-query", checkedAt: "2026-12-16T00:00:00.000Z", resetsAt: "2026-12-16T00:02:00.000Z" } }),
      makeProvider({ id: "eligible-placeholder", quota: { gatewayId: "eligible-placeholder", state: "unknown", source: "adapter-query", checkedAt: "" } }),
      makeProvider({ id: "eligible-uncached", quota: undefined }),
      makeProvider({ id: "skip-external", entryKind: "external" }),
      makeProvider({ id: "skip-group", entryKind: "group" }),
      makeProvider({ id: "skip-subscription", authMode: "subscription" }),
      makeProvider({ id: "skip-no-key", apiKeyConfigured: false }),
      makeProvider({ id: "skip-unconfirmed", configConfirmed: false }),
      makeProvider({ id: "skip-no-query-adapter", adapter: "anthropic" }),
      makeProvider({ id: "skip-unsupported", quota: { gatewayId: "skip-unsupported", state: "unsupported", source: "adapter-query", checkedAt: "2026-12-16T00:00:00.000Z" } }),
      makeProvider({ id: "skip-auth-err", quota: { gatewayId: "skip-auth-err", state: "unknown", errorKind: "auth", source: "adapter-query", checkedAt: "2026-12-16T00:00:00.000Z" } }),
      makeProvider({ id: "skip-retired", quota: { gatewayId: "skip-retired", state: "unknown", errorKind: "retired", source: "adapter-query", checkedAt: "2026-12-16T00:00:00.000Z" } }),
    ];

    const selected = selectAutoRefreshGatewayProviders(gateways, ADAPTERS);
    assert.deepEqual(
      selected.map((g) => g.id),
      ["eligible-ok", "eligible-429", "eligible-placeholder", "eligible-uncached"],
    );
  });

  it("treats never-observed placeholder checkedAt='' as uncached so first paint triggers immediate async refresh without waiting 5 minutes", async () => {
    const { resolveGatewayAutoCheckedAt, createAutoQuotaScheduler } = await loadGatewayQuotaModule();
    const nowStart = Date.parse("2026-12-16T01:00:00.000Z");
    const freshCheckedAt = new Date(nowStart - 60_000).toISOString();

    assert.equal(resolveGatewayAutoCheckedAt(undefined), null);
    assert.equal(
      resolveGatewayAutoCheckedAt({ gatewayId: "p-new", state: "unknown", source: "adapter-query", checkedAt: "" }),
      null,
    );
    assert.equal(
      resolveGatewayAutoCheckedAt({ gatewayId: "p-fresh", state: "ok", source: "adapter-query", checkedAt: freshCheckedAt }),
      freshCheckedAt,
    );

    let nowMs = nowStart;
    let nextId = 1;
    const timers = new Map();
    const calls = [];
    const scheduler = createAutoQuotaScheduler({
      maxConcurrency: 4,
      now: () => nowMs,
      setTimer: (fn, ms) => {
        const id = nextId++;
        timers.set(id, { at: nowMs + Math.max(0, ms), fn });
        return id;
      },
      clearTimer: (id) => timers.delete(id),
    });

    const advance = async (ms) => {
      const end = nowMs + ms;
      while (true) {
        let pick = null;
        for (const [id, t] of timers) {
          if (t.at <= end && (!pick || t.at < pick.at)) pick = { id, ...t };
        }
        if (!pick) break;
        timers.delete(pick.id);
        nowMs = Math.max(nowMs, pick.at);
        pick.fn();
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      }
      nowMs = end;
    };

    const providers = [
      makeProvider({ id: "p-new", quota: { gatewayId: "p-new", state: "unknown", source: "adapter-query", checkedAt: "" } }),
      makeProvider({ id: "p-fresh", quota: { gatewayId: "p-fresh", state: "ok", source: "adapter-query", checkedAt: freshCheckedAt } }),
    ];

    scheduler.setTargets(
      providers.map((gw) => ({
        key: `gateway:${gw.id}`,
        tier: "online",
        checkedAt: resolveGatewayAutoCheckedAt(gw.quota),
        refresh: async () => {
          calls.push({ id: gw.id, at: nowMs });
          return new Date(nowMs).toISOString();
        },
      })),
    );
    scheduler.setActive(true);

    // Immediate async refresh catches never-observed p-new without touching fresh p-fresh.
    await advance(0);
    assert.deepEqual(calls.map((c) => c.id), ["p-new"]);

    // Fresh p-fresh waits remaining 240s of 5-minute online tier.
    await advance(239_000);
    assert.deepEqual(calls.map((c) => c.id), ["p-new"]);

    await advance(1_000);
    assert.deepEqual(calls.map((c) => c.id), ["p-new", "p-fresh"]);

    scheduler.dispose();
  });

  it("invokes gateways.quota.get silently with auto:true without polluting refreshingIds or notices", async () => {
    const resolveDir = fileURLToPath(new URL("../ui/src", import.meta.url));
    const hookPlugin = {
      name: "hook-auto-stub",
      setup(b) {
        b.onResolve({ filter: /^react$/ }, () => ({ path: "react", namespace: "hr" }));
        b.onLoad({ filter: /.*/, namespace: "hr" }, () => ({
          contents: [
            "let slots = [], idx = 0;",
            "export function __reset() { slots = []; idx = 0; }",
            "export function __begin() { idx = 0; }",
            "export function useState(init) { const i = idx++; if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init; return [slots[i], (v) => { slots[i] = typeof v === 'function' ? v(slots[i]) : v; }]; }",
            "export function useRef(init) { const i = idx++; if (!(i in slots)) slots[i] = { current: init }; return slots[i]; }",
            "export function useCallback(fn) { return fn; }",
            "export function useMemo(fn) { return fn(); }",
            "export function useEffect(fn) { fn(); }",
          ].join("\n"),
          loader: "js",
        }));
        b.onResolve({ filter: /^@hikoo-core\/ai-weaver-ui\/react$/ }, () => ({ path: "wr", namespace: "hw" }));
        b.onLoad({ filter: /.*/, namespace: "hw" }, () => ({
          contents: [
            "export const __bridgeRef = { current: null };",
            "export const __captured = { options: null };",
            "export function useUiBridge() { return __bridgeRef.current; }",
            "export function useUiEvent() {}",
            "export function useAutoQuotaRefresh(opts) { __captured.options = opts; return { markRefreshed() {} }; }",
            "export function isFreshValidQuotaSnapshot(s, prev) { if (!s || s.stale || s.errorKind || s.state === 'unsupported') return false; const nextMs = Date.parse(s.checkedAt ?? ''); if (!Number.isFinite(nextMs)) return false; const prevMs = prev ? Date.parse(prev) : NaN; return !Number.isFinite(prevMs) || nextMs > prevMs; }",
            "export function isUnobservedQuotaTimestamp(v) { if (!v) return false; if (v === '1970-01-01T00:00:00.000Z') return true; const ts = Date.parse(v); return Number.isFinite(ts) && ts <= 0; }",
            "export function hasSubscriptionMetadataChanged(prev, next) { if ((prev?.subscriptionExpiresAt ?? '') !== (next?.subscriptionExpiresAt ?? '')) return true; if ((prev?.planLabel ?? '') !== (next?.planLabel ?? '')) return true; const po = prev?.subscriptionOverride; const no = next?.subscriptionOverride; if (Boolean(po) !== Boolean(no)) return true; return Boolean(po && no && (po.date !== no.date || po.renewalMode !== no.renewalMode)); }",
            "export function isSnapshotAutoRefreshSkippable(s) { return Boolean(s && (s.state === 'unsupported' || s.errorKind === 'auth' || s.errorKind === 'retired')); }",
            "export function resolveAutoRefreshResetsAt() { return null; }",
            "export function formatVortexError(e) { return String(e); }",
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
          'export { __reset, __begin } from "react";\n' +
          'export { __bridgeRef, __captured } from "@hikoo-core/ai-weaver-ui/react";\n' +
          'export { useGatewayQuota } from "./useGatewayQuota.ts";\n',
        resolveDir,
        loader: "ts",
      },
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
      plugins: [hookPlugin],
    });
    const mod = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
    mod.__reset();

    const invocations = [];
    const notices = [];
    const statuses = [];
    let listState = {
      gateways: [makeProvider({ id: "p-auto", quota: { gatewayId: "p-auto", state: "unknown", source: "adapter-query", checkedAt: "" } })],
      issues: [],
      proxy: { running: true, listening: true, host: "127.0.0.1", configuredPort: 19234, actualPort: 19234 },
    };
    mod.__bridgeRef.current = {
      invoke: async (method, params) => {
        invocations.push({ method, params });
        return {
          snapshots: [
            { gatewayId: "p-auto", state: "ok", remaining: 19.5, unit: "usd", source: "adapter-query", checkedAt: "2026-12-16T01:05:00.000Z" },
          ],
        };
      },
    };

    mod.__begin();
    const hook = mod.useGatewayQuota({
      active: true,
      selected: listState.gateways[0],
      gateways: listState.gateways,
      adapters: ADAPTERS,
      creatingRef: { current: false },
      dirtyRef: { current: false },
      setListState: (fn) => { listState = typeof fn === "function" ? fn(listState) : fn; },
      setSelected: () => {},
      setStatus: (t, err) => statuses.push({ t, err }),
      setActionNotice: (n) => { if (n) notices.push(n); },
    });

    assert.equal(mod.__captured.options.active, true);
    assert.equal(mod.__captured.options.maxConcurrency, 4);
    assert.equal(mod.__captured.options.targets.length, 1);
    assert.equal(mod.__captured.options.targets[0].checkedAt, null);

    await mod.__captured.options.targets[0].refresh();
    assert.deepEqual(invocations, [{ method: "gateways.quota.get", params: { ids: ["p-auto"], refresh: true, auto: true } }]);
    assert.equal(listState.gateways[0].quota.remaining, 19.5);
    assert.equal(hook.quotaRefreshingIds.size, 0, "silent auto-refresh must not populate refreshingIds");
    assert.deepEqual(notices, [], "silent auto-refresh must not emit action notices");
    assert.deepEqual(statuses, [], "silent auto-refresh must not emit status banners");
  });

  it("returns explicit QuotaRefreshResult and treats unchanged checkedAt cached snapshots as unchanged instead of refreshed", async () => {
    const { classifyGatewayRefreshSnapshot } = await loadGatewayQuotaModule();
    const t0 = "2026-12-16T01:00:00.000Z";
    const t1 = "2026-12-16T01:05:00.000Z";
    assert.equal(
      classifyGatewayRefreshSnapshot({ gatewayId: "p1", state: "ok", source: "adapter-query", checkedAt: t0 }, t0),
      "unchanged",
    );
    assert.equal(
      classifyGatewayRefreshSnapshot({ gatewayId: "p1", state: "ok", source: "adapter-query", checkedAt: t1 }, t0),
      "fresh",
    );
    assert.equal(
      classifyGatewayRefreshSnapshot({ gatewayId: "p1", state: "ok", source: "adapter-query", checkedAt: t1, stale: true }, t0),
      "stale",
    );
    assert.equal(
      classifyGatewayRefreshSnapshot({ gatewayId: "p1", state: "unsupported", source: "adapter-query", checkedAt: t1 }, t0),
      "unsupported",
    );

    const mod = await loadGatewayQuotaHookHarness();
    mod.__reset();
    mod.__markedRefreshed.length = 0;

    let nextCheckedAt = t0;
    const notices = [];
    const dirtyRef = { current: false };
    let listState = {
      gateways: [makeProvider({ id: "p1", quota: { gatewayId: "p1", state: "ok", remaining: 10, unit: "usd", source: "adapter-query", checkedAt: t0 } })],
      issues: [],
      proxy: { running: true, listening: true, host: "127.0.0.1", configuredPort: 19234, actualPort: 19234 },
    };
    mod.__bridgeRef.current = {
      invoke: async () => ({
        snapshots: [{ gatewayId: "p1", state: "ok", remaining: 10, unit: "usd", source: "adapter-query", checkedAt: nextCheckedAt }],
      }),
    };

    mod.__begin();
    const hook = mod.useGatewayQuota({
      active: true,
      selected: listState.gateways[0],
      gateways: listState.gateways,
      adapters: ADAPTERS,
      creatingRef: { current: false },
      dirtyRef,
      setListState: (fn) => { listState = typeof fn === "function" ? fn(listState) : fn; },
      setSelected: () => {},
      setStatus: () => {},
      setActionNotice: (n) => { if (n) notices.push(n); },
    });

    // Dirty form aborts cleanly with "unchanged" (never green refreshed)
    dirtyRef.current = true;
    assert.equal(await hook.handleRefreshQuota(), "unchanged");
    dirtyRef.current = false;

    // Unchanged checkedAt returns "unchanged" and warn notice for both single and pool refresh
    assert.equal(await hook.handleRefreshProviderQuota("p1"), "unchanged");
    assert.equal(notices.at(-1)?.tone, "warn");
    assert.equal(await hook.handleRefreshPoolProviders(["p1"]), "unchanged");
    assert.equal(notices.at(-1)?.tone, "warn");

    // Advancing checkedAt returns "refreshed" and ok notice
    nextCheckedAt = t1;
    assert.equal(await hook.handleRefreshProviderQuota("p1"), "refreshed");
    assert.equal(notices.at(-1)?.tone, "ok");

    // Partial pool refresh (1 fresh + 1 unchanged) must return "unchanged" + warn notice, NEVER "refreshed"
    listState = {
      ...listState,
      gateways: [
        makeProvider({ id: "p1", name: "P1", quota: { gatewayId: "p1", state: "ok", remaining: 10, unit: "usd", source: "adapter-query", checkedAt: t0 } }),
        makeProvider({ id: "p2", name: "P2", quota: { gatewayId: "p2", state: "ok", remaining: 10, unit: "usd", source: "adapter-query", checkedAt: t0 } }),
      ],
    };
    mod.__bridgeRef.current = {
      invoke: async () => ({
        snapshots: [
          { gatewayId: "p1", state: "ok", remaining: 10, unit: "usd", source: "adapter-query", checkedAt: t1 },
          { gatewayId: "p2", state: "ok", remaining: 10, unit: "usd", source: "adapter-query", checkedAt: t0 },
        ],
      }),
    };
    mod.__begin();
    const partialHook = mod.useGatewayQuota({
      active: true,
      selected: listState.gateways[0],
      gateways: listState.gateways,
      adapters: ADAPTERS,
      creatingRef: { current: false },
      dirtyRef,
      setListState: (fn) => { listState = typeof fn === "function" ? fn(listState) : fn; },
      setSelected: () => {},
      setStatus: () => {},
      setActionNotice: (n) => { if (n) notices.push(n); },
    });
    assert.equal(await partialHook.handleRefreshPoolProviders(["p1", "p2"]), "unchanged");
    assert.equal(notices.at(-1)?.tone, "warn");
  });

  it("#170 event arriving before RPC response does not swallow single refresh ok/auth feedback, and multi-batch pool (>200) uses final effective state without misreporting all-green", async () => {
    const mod = await loadGatewayQuotaHookHarness();
    mod.__reset();
    mod.__markedRefreshed.length = 0;

    const t0 = "2026-12-24T01:00:00.000Z";
    const t1 = "2026-12-24T01:05:00.000Z";
    const t2 = "2026-12-24T01:06:00.000Z";
    const notices = [];
    let listState = {
      gateways: [
        makeProvider({ id: "p-ok", name: "P-OK", quota: { gatewayId: "p-ok", state: "ok", remaining: 10, unit: "usd", source: "adapter-query", checkedAt: t0 } }),
        makeProvider({ id: "p-auth", name: "P-Auth", quota: { gatewayId: "p-auth", state: "ok", remaining: 10, unit: "usd", source: "adapter-query", checkedAt: t0 } }),
      ],
      issues: [],
      proxy: { running: true, listening: true, host: "127.0.0.1", configuredPort: 19234, actualPort: 19234 },
    };

    // Case 1a: quota.changed fresh ok event arrives BEFORE gateways.quota.get RPC resolves -> must return "refreshed", emit ok notice, call markRefreshed
    mod.__bridgeRef.current = {
      invoke: async (_m, params) => {
        const id = params.ids[0];
        if (id === "p-ok") {
          const snap = { gatewayId: "p-ok", state: "ok", remaining: 25, unit: "usd", source: "adapter-query", checkedAt: t1 };
          mod.__emitEvent("hikoo.gate-of-ai.quota.changed", { gatewayId: "p-ok", snapshot: snap });
          return { snapshots: [snap] };
        }
        const authSnap = { gatewayId: "p-auth", state: "unknown", errorKind: "auth", message: "API key invalid", source: "adapter-query", checkedAt: t1 };
        mod.__emitEvent("hikoo.gate-of-ai.quota.changed", { gatewayId: "p-auth", snapshot: authSnap });
        return { snapshots: [authSnap] };
      },
    };
    mod.__begin();
    const hook = mod.useGatewayQuota({
      active: true,
      selected: listState.gateways[0],
      gateways: listState.gateways,
      adapters: ADAPTERS,
      creatingRef: { current: false },
      dirtyRef: { current: false },
      setListState: (fn) => { listState = typeof fn === "function" ? fn(listState) : fn; },
      setSelected: () => {},
      setStatus: () => {},
      setActionNotice: (n) => { if (n) notices.push(n); },
    });

    const okResult = await hook.handleRefreshProviderQuota("p-ok");
    assert.equal(okResult, "refreshed", "fresh ok event before RPC must not be swallowed as unchanged");
    assert.equal(notices.at(-1)?.tone, "ok", "must show ok notice when event arrives before RPC");
    assert.ok(mod.__markedRefreshed.includes("gateway:p-ok"), "must call markRefreshed when event arrives before RPC");

    // Case 1b: quota.changed auth error event arrives BEFORE RPC resolves -> must reject with warn notice, NOT silently return "unchanged"
    notices.length = 0;
    await assert.rejects(() => hook.handleRefreshProviderQuota("p-auth"));
    assert.equal(notices.at(-1)?.tone, "warn", "auth error event before RPC must emit warn notice");
    assert.equal(mod.__markedRefreshed.includes("gateway:p-auth"), false, "auth error must not call markRefreshed");

    // Case 2: 250-route multi-batch pool refresh where batch 1 route #0 gets overwritten by a later auth error event during batch 2
    mod.__reset();
    mod.__markedRefreshed.length = 0;
    notices.length = 0;
    const poolProviders = Array.from({ length: 250 }, (_, i) =>
      makeProvider({
        id: `route-${i}`,
        name: `Route ${i}`,
        quota: { gatewayId: `route-${i}`, state: "ok", remaining: 10, unit: "usd", source: "adapter-query", checkedAt: t0 },
      }),
    );
    listState = { ...listState, gateways: poolProviders };
    let batchNum = 0;
    mod.__bridgeRef.current = {
      invoke: async (_m, params) => {
        batchNum += 1;
        if (batchNum === 2) {
          // While batch 2 is in flight, route-0 (from batch 1) receives a newer auth error event!
          mod.__emitEvent("hikoo.gate-of-ai.quota.changed", {
            gatewayId: "route-0",
            snapshot: { gatewayId: "route-0", state: "unknown", errorKind: "auth", message: "401 expired", source: "adapter-query", checkedAt: t2 },
          });
        }
        return {
          snapshots: params.ids.map((id) => ({
            gatewayId: id,
            state: "ok",
            remaining: 15,
            unit: "usd",
            source: "adapter-query",
            checkedAt: t1,
          })),
        };
      },
    };
    mod.__begin();
    const poolHook = mod.useGatewayQuota({
      active: true,
      selected: listState.gateways[0],
      gateways: listState.gateways,
      adapters: ADAPTERS,
      creatingRef: { current: false },
      dirtyRef: { current: false },
      setListState: (fn) => { listState = typeof fn === "function" ? fn(listState) : fn; },
      setSelected: () => {},
      setStatus: () => {},
      setActionNotice: (n) => { if (n) notices.push(n); },
    });

    const poolResult = await poolHook.handleRefreshPoolProviders(poolProviders.map((g) => g.id));
    assert.equal(batchNum, 2, "250 routes must split across 2 batches (200 + 50)");
    assert.equal(poolResult, "unchanged", "batch 1 route overwritten by later auth error during batch 2 must NOT report all-green refreshed");
    assert.equal(notices.at(-1)?.tone, "warn", "pool refresh must surface warn partial summary when route-0 failed");
    assert.equal(mod.__markedRefreshed.includes("gateway:route-0"), false, "overwritten failed route-0 must NOT be marked refreshed");
    assert.equal(mod.__markedRefreshed.includes("gateway:route-1"), true, "genuinely refreshed route-1 must be marked refreshed");
  });

  it("B04 & B09: pool refresh treats exhausted runtime-error snapshot as non-fresh failure without markRefreshed, and unifies event/RPC arbitration across listState and summary", async () => {
    const mod = await loadGatewayQuotaHookHarness();
    const t0 = "2026-12-24T01:00:00.000Z";
    const t1 = "2026-12-24T01:05:00.000Z";
    const t2 = "2026-12-24T01:06:00.000Z";
    const baseProxy = { running: true, listening: true, host: "127.0.0.1", configuredPort: 19234, actualPort: 19234 };

    // B04: 250-route pool refresh where route-0 gets t1 ok in batch 1, then t2 exhausted (source=runtime-error, no errorKind) during batch 2
    mod.__reset();
    mod.__markedRefreshed.length = 0;
    let notices = [];
    const poolProviders = Array.from({ length: 250 }, (_, i) =>
      makeProvider({
        id: `route-${i}`,
        name: `Route ${i}`,
        quota: { gatewayId: `route-${i}`, state: "ok", remaining: 10, unit: "usd", source: "adapter-query", checkedAt: t0 },
      }),
    );
    let listState = { gateways: poolProviders, issues: [], proxy: baseProxy };
    let batchNum = 0;
    mod.__bridgeRef.current = {
      invoke: async (_m, params) => {
        batchNum += 1;
        if (batchNum === 2) {
          mod.__emitEvent("hikoo.gate-of-ai.quota.changed", {
            gatewayId: "route-0",
            snapshot: { gatewayId: "route-0", state: "exhausted", remaining: 0, unit: "usd", source: "runtime-error", checkedAt: t2 },
          });
        }
        return {
          snapshots: params.ids.map((id) => ({
            gatewayId: id,
            state: "ok",
            remaining: 15,
            unit: "usd",
            source: "adapter-query",
            checkedAt: t1,
          })),
        };
      },
    };
    mod.__begin();
    const b04Hook = mod.useGatewayQuota({
      active: true,
      selected: listState.gateways[0],
      gateways: listState.gateways,
      adapters: ADAPTERS,
      creatingRef: { current: false },
      dirtyRef: { current: false },
      setListState: (fn) => { listState = typeof fn === "function" ? fn(listState) : fn; },
      setSelected: () => {},
      setStatus: () => {},
      setActionNotice: (n) => { if (n) notices.push(n); },
    });
    const b04Result = await b04Hook.handleRefreshPoolProviders(poolProviders.map((g) => g.id));
    assert.equal(b04Result, "unchanged", "B04: exhausted route in pool must NOT report all-green refreshed");
    assert.equal(notices.at(-1)?.tone, "warn", "B04: pool refresh must warn when a route is exhausted");
    assert.equal(mod.__markedRefreshed.includes("gateway:route-0"), false, "B04: exhausted route-0 must NOT be marked refreshed");
    assert.equal(mod.__markedRefreshed.includes("gateway:route-1"), true, "B04: healthy fresh route-1 must still be marked refreshed");
    assert.equal(listState.gateways[0].quota.state, "exhausted");

    // B09 Case 1: Batch 1 route-0 returns t1 ok, late older t0 auth event arrives during batch 2 -> listState & summary both keep t1 ok
    mod.__reset();
    mod.__markedRefreshed.length = 0;
    notices = [];
    const twoRoutes = [
      makeProvider({ id: "r0", name: "R0", quota: { gatewayId: "r0", state: "ok", remaining: 10, unit: "usd", source: "adapter-query", checkedAt: t0 } }),
      makeProvider({ id: "r1", name: "R1", quota: { gatewayId: "r1", state: "ok", remaining: 10, unit: "usd", source: "adapter-query", checkedAt: t0 } }),
    ];
    listState = { gateways: twoRoutes, issues: [], proxy: baseProxy };
    mod.__bridgeRef.current = {
      invoke: async (_m, params) => {
        const res = {
          snapshots: params.ids.map((id) => ({
            gatewayId: id,
            state: "ok",
            remaining: 20,
            unit: "usd",
            source: "adapter-query",
            checkedAt: t1,
          })),
        };
        return res;
      },
    };
    mod.__begin();
    const b09Hook1 = mod.useGatewayQuota({
      active: true,
      selected: listState.gateways[0],
      gateways: listState.gateways,
      adapters: ADAPTERS,
      creatingRef: { current: false },
      dirtyRef: { current: false },
      setListState: (fn) => { listState = typeof fn === "function" ? fn(listState) : fn; },
      setSelected: () => {},
      setStatus: () => {},
      setActionNotice: (n) => { if (n) notices.push(n); },
    });
    const r1Res = await b09Hook1.handleRefreshPoolProviders(["r0", "r1"]);
    assert.equal(r1Res, "refreshed");
    // Late stale t0 auth event arrives after t1 ok -> must NOT overwrite listState!
    mod.__emitEvent("hikoo.gate-of-ai.quota.changed", {
      gatewayId: "r0",
      snapshot: { gatewayId: "r0", state: "unknown", errorKind: "auth", message: "stale 401", source: "adapter-query", checkedAt: t0 },
    });
    assert.equal(listState.gateways[0].quota.state, "ok", "B09: late older t0 auth event must not overwrite newer t1 ok in listState");
    assert.equal(listState.gateways[0].quota.checkedAt, t1);

    // B09 Case 2: Event t1 ok arrives before RPC resolves with newer t2 auth -> BOTH listState and summary adopt t2 auth, NO markRefreshed
    mod.__reset();
    mod.__markedRefreshed.length = 0;
    notices = [];
    listState = { gateways: twoRoutes.map((g) => ({ ...g })), issues: [], proxy: baseProxy };
    mod.__bridgeRef.current = {
      invoke: async () => {
        mod.__emitEvent("hikoo.gate-of-ai.quota.changed", {
          gatewayId: "r0",
          snapshot: { gatewayId: "r0", state: "ok", remaining: 12, unit: "usd", source: "adapter-query", checkedAt: t1 },
        });
        return {
          snapshots: [
            { gatewayId: "r0", state: "unknown", errorKind: "auth", message: "401 expired", source: "adapter-query", checkedAt: t2 },
            { gatewayId: "r1", state: "ok", remaining: 20, unit: "usd", source: "adapter-query", checkedAt: t1 },
          ],
        };
      },
    };
    mod.__begin();
    const b09Hook2 = mod.useGatewayQuota({
      active: true,
      selected: listState.gateways[0],
      gateways: listState.gateways,
      adapters: ADAPTERS,
      creatingRef: { current: false },
      dirtyRef: { current: false },
      setListState: (fn) => { listState = typeof fn === "function" ? fn(listState) : fn; },
      setSelected: () => {},
      setStatus: () => {},
      setActionNotice: (n) => { if (n) notices.push(n); },
    });
    const r2Res = await b09Hook2.handleRefreshPoolProviders(["r0", "r1"]);
    assert.equal(listState.gateways[0].quota.errorKind, "auth", "B09: newer t2 auth RPC must not be dropped because earlier t1 event arrived");
    assert.equal(r2Res, "unchanged", "B09: summary must reflect t2 auth error");
    assert.equal(mod.__markedRefreshed.includes("gateway:r0"), false, "B09: r0 with newer t2 auth must NOT be marked refreshed");
    assert.equal(mod.__markedRefreshed.includes("gateway:r1"), true);
  });
});
