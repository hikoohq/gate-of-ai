import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";

async function loadGatewayHarness() {
  const resolveDir = fileURLToPath(new URL("../ui/src", import.meta.url));
  const reactStubPlugin = {
    name: "virtual-react-and-weaver-stub",
    setup(b) {
      b.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, (args) => ({
        path: args.path,
        namespace: "react-stub",
      }));
      b.onLoad({ filter: /.*/, namespace: "react-stub" }, () => ({
        contents: [
          "let slots = [];",
          "let idx = 0;",
          "let pendingEffects = [];",
          "let cleanups = new Map();",
          "export function __reset() {",
          "  for (const fn of cleanups.values()) fn?.();",
          "  slots = []; idx = 0; pendingEffects = []; cleanups.clear();",
          "}",
          "export function __beginRender() { idx = 0; pendingEffects = []; }",
          "export function __flushEffects() {",
          "  for (const eff of pendingEffects) {",
          "    const prev = cleanups.get(eff.slot);",
          "    if (prev) prev();",
          "    const next = eff.fn();",
          "    cleanups.set(eff.slot, typeof next === 'function' ? next : null);",
          "  }",
          "  pendingEffects = [];",
          "}",
          "const depsChanged = (a, b) => !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));",
          "export const createElement = () => null;",
          "export const createPortal = (c) => c;",
          "export const Fragment = Symbol.for('react.fragment');",
          "export function useState(init) {",
          "  const i = idx++;",
          "  if (!(i in slots)) {",
          "    const entry = { value: typeof init === 'function' ? init() : init, set: null };",
          "    entry.set = (v) => { entry.value = typeof v === 'function' ? v(entry.value) : v; };",
          "    slots[i] = entry;",
          "  }",
          "  return [slots[i].value, slots[i].set];",
          "}",
          "export function useRef(init) {",
          "  const i = idx++;",
          "  if (!(i in slots)) slots[i] = { current: init };",
          "  return slots[i];",
          "}",
          "export function useEffect(fn, deps) {",
          "  const i = idx++;",
          "  const prev = slots[i];",
          "  if (!prev || depsChanged(prev.deps, deps)) {",
          "    slots[i] = { deps };",
          "    pendingEffects.push({ slot: i, fn });",
          "  }",
          "}",
          "export const useLayoutEffect = useEffect;",
          "export function useMemo(fn, deps) {",
          "  const i = idx++;",
          "  const prev = slots[i];",
          "  if (!prev || depsChanged(prev.deps, deps)) slots[i] = { deps, value: fn() };",
          "  return slots[i].value;",
          "}",
          "export function useCallback(fn, deps) {",
          "  const i = idx++;",
          "  const prev = slots[i];",
          "  if (!prev || depsChanged(prev.deps, deps)) slots[i] = { deps, value: fn };",
          "  return slots[i].value;",
          "}",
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
      b.onResolve({ filter: /^@hikoo-core\/ai-weaver-ui\/react$/ }, () => ({
        path: "weaver-react-stub",
        namespace: "weaver-stub",
      }));
      b.onLoad({ filter: /.*/, namespace: "weaver-stub" }, () => ({
        contents: [
          "import { useCallback, useRef, useState } from 'react';",
          "let activeBridge = null;",
          "const listeners = new Map();",
          "export function __setBridge(b) { activeBridge = b; }",
          "export function __clearEvents() { listeners.clear(); }",
          "export function __emitEvent(topic, payload) {",
          "  const set = listeners.get(topic);",
          "  if (!set) return;",
          "  for (const fn of [...set]) fn(payload);",
          "}",
          "const stableToast = { push() {} };",
          "const stablePrefs = { preferences: { locale: 'zh-CN', theme: 'day' } };",
          "export function useUiBridge() { return activeBridge; }",
          "export function usePaperToast() { return stableToast; }",
          "export function useUiPreferences() { return stablePrefs; }",
          "export function usePageDraftState(serverDraft, opts) {",
          "  const [draft, setDraftState] = useState(serverDraft);",
          "  const [changeToken, setToken] = useState(0);",
          "  const serverRef = useRef(serverDraft);",
          "  serverRef.current = serverDraft;",
          "  const setDraft = useCallback((next) => {",
          "    setDraftState((prev) => (typeof next === 'function' ? next(prev) : next));",
          "    setToken((t) => t + 1);",
          "  }, [setDraftState, setToken]);",
          "  const reset = useCallback((next) => setDraftState(next ?? serverRef.current), [setDraftState]);",
          "  const dirty = opts?.isEqual ? !opts.isEqual(draft, serverDraft) : draft !== serverDraft;",
          "  return { draft, dirty, changeToken, setDraft, reset, replace: reset };",
          "}",
          "export function useAutoQuotaRefresh() {}",
          "export const GATEWAY_PROTOCOL_ORDER = ['openai-chat', 'openai-responses', 'anthropic-messages', 'gemini'];",
          "export const collectProviderCatalogModelsUi = () => [];",
          "export const extractMarketCategories = () => [];",
          "export const formatMarketSourceLabel = () => '';",
          "export const formatVortexError = (err) => String(err ?? '');",
          "export const getGatewayNativeProtocolsUi = () => [];",
          "export const formatGatewayProtocolsShort = () => '';",
          "export const isFreshValidQuotaSnapshot = (s, prev) => { if (!s || s.stale || s.errorKind || s.state === 'unsupported') return false; const nextMs = Date.parse(s.checkedAt ?? ''); if (!Number.isFinite(nextMs)) return false; const prevMs = prev ? Date.parse(prev) : NaN; return !Number.isFinite(prevMs) || nextMs > prevMs; };",
          "export const isUnobservedQuotaTimestamp = (v) => { if (!v) return false; if (v === '1970-01-01T00:00:00.000Z') return true; const ts = Date.parse(v); return Number.isFinite(ts) && ts <= 0; };",
          "export const hasSubscriptionMetadataChanged = (prev, next) => { if ((prev?.subscriptionExpiresAt ?? '') !== (next?.subscriptionExpiresAt ?? '')) return true; if ((prev?.planLabel ?? '') !== (next?.planLabel ?? '')) return true; const po = prev?.subscriptionOverride; const no = next?.subscriptionOverride; if (Boolean(po) !== Boolean(no)) return true; return Boolean(po && no && (po.date !== no.date || po.renewalMode !== no.renewalMode)); };",
          "export const isSnapshotAutoRefreshSkippable = () => false;",
          "export const resolveAutoRefreshResetsAt = () => null;",
          "export const sound = { play() {} };",
          "export function useUiEvent(topic, handler) {",
          "  let set = listeners.get(topic);",
          "  if (!set) listeners.set(topic, (set = new Set()));",
          "  set.clear();",
          "  set.add(handler);",
          "}",
        ].join("\n"),
        loader: "js",
      }));
      b.onResolve({ filter: /^\.\/components\/DiagnosticsUsageSection\.js$/ }, (args) => ({
        path: args.path,
        namespace: "gate-component-stub",
      }));
      b.onLoad({ filter: /.*/, namespace: "gate-component-stub" }, () => ({
        contents: "export const formatProbeFailureSummary = () => ''; export const formatTestResultSummary = () => '';",
        loader: "js",
      }));
    },
  };
  const built = await esbuild({
    stdin: {
      contents:
        'export { __reset, __beginRender, __flushEffects } from "react";\n' +
        'export { __setBridge, __clearEvents, __emitEvent } from "@hikoo-core/ai-weaver-ui/react";\n' +
        'export { classifyGatewayOpenDataChange, useGatewayController } from "./useGatewayController.ts";\n',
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
}

describe("Gate of AI opendata.changed filtering and hidden-view dirty coalescing (P6b)", () => {
  it("classifies relevant vs irrelevant opendata.changed kinds accurately", async () => {
    const { classifyGatewayOpenDataChange } = await loadGatewayHarness();
    assert.deepEqual(classifyGatewayOpenDataChange(undefined), { relevant: true, resetSecrets: true, networkRoutingOnlyWhenBusy: false });
    assert.deepEqual(classifyGatewayOpenDataChange({ kind: "gateway" }), { relevant: true, resetSecrets: true, networkRoutingOnlyWhenBusy: false });
    assert.deepEqual(classifyGatewayOpenDataChange({ kind: "network-routing" }), { relevant: true, resetSecrets: true, networkRoutingOnlyWhenBusy: true });
    assert.deepEqual(classifyGatewayOpenDataChange({ kind: "identity" }), { relevant: true, resetSecrets: false, networkRoutingOnlyWhenBusy: false });
    assert.deepEqual(classifyGatewayOpenDataChange({ kind: "harness" }), { relevant: true, resetSecrets: false, networkRoutingOnlyWhenBusy: false });
    assert.deepEqual(classifyGatewayOpenDataChange({ kind: "user-tags" }), { relevant: true, resetSecrets: false, networkRoutingOnlyWhenBusy: false });
    assert.deepEqual(classifyGatewayOpenDataChange({ kind: "user-tags", resourceKind: "gateway" }), { relevant: true, resetSecrets: false, networkRoutingOnlyWhenBusy: false });

    for (const ignored of [
      { kind: "workspace" },
      { kind: "skill" },
      { kind: "mcp" },
      { kind: "combination" },
      { kind: "user-tags", resourceKind: "skill" },
      { kind: "user-tags", resourceKind: "session" },
      { kind: "echoes" },
    ]) {
      assert.equal(classifyGatewayOpenDataChange(ignored).relevant, false, JSON.stringify(ignored));
    }
  });

  it("defers background opendata refreshes while hidden, flushes once on return, and skips zero-dirty returns", async () => {
    const mod = await loadGatewayHarness();
    mod.__reset();
    mod.__clearEvents();
    const prevDocument = globalThis.document;
    const prevWindow = globalThis.window;
    globalThis.document = { documentElement: { lang: "zh-CN", dataset: {} } };
    globalThis.window = { setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {} };
    try {

    const calls = [];
    const bridge = {
      invoke: async (method) => {
        calls.push(method);
        if (method === "gateways.list") {
          return { gateways: [], issues: [], proxy: { running: false, host: "127.0.0.1", port: 0, activeLeases: 0, inFlight: 0, diagnostics: [] } };
        }
        if (method === "gateways.adapters") return { adapters: [] };
        if (method === "gateway.network.routing.get") return { enabled: false, mode: "direct", rules: [], proxies: [] };
        if (method === "gateways.merge.preview") return { candidates: [] };
        return {};
      },
    };
    mod.__setBridge(bridge);

    const render = (visible) => {
      mod.__beginRender();
      const ctrl = mod.useGatewayController({ visible });
      mod.__flushEffects();
      return ctrl;
    };

    // 1. Initial mount loads the 4-way refresh once.
    render(true);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(calls.filter((m) => m === "gateways.list").length, 1);
    calls.length = 0;

    // 2. While visible, irrelevant kinds trigger 0 RPCs.
    mod.__emitEvent("opendata.changed", { kind: "workspace" });
    mod.__emitEvent("opendata.changed", { kind: "skill" });
    mod.__emitEvent("opendata.changed", { kind: "mcp" });
    mod.__emitEvent("opendata.changed", { kind: "combination" });
    mod.__emitEvent("opendata.changed", { kind: "user-tags", resourceKind: "skill" });
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(calls, []);

    // 3. Hide -> return with no relevant changes => 0 RPCs.
    render(false);
    mod.__emitEvent("opendata.changed", { kind: "workspace" });
    mod.__emitEvent("opendata.changed", { kind: "skill" });
    render(true);
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(calls, []);

    // 4. Hide -> multiple relevant events => 0 RPCs while hidden, then exactly 1 coalesced 4-way refresh on return.
    render(false);
    mod.__emitEvent("opendata.changed", { kind: "gateway" });
    mod.__emitEvent("opendata.changed", { kind: "identity" });
    mod.__emitEvent("opendata.changed", { kind: "network-routing" });
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(calls, []);

    render(true);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(calls.filter((m) => m === "gateways.list").length, 1);
    assert.equal(calls.filter((m) => m === "gateways.adapters").length, 1);
    assert.equal(calls.filter((m) => m === "gateway.network.routing.get").length, 1);
    assert.equal(calls.filter((m) => m === "gateways.merge.preview").length, 1);
    calls.length = 0;

    // 5. While editing a dirty draft in hidden state, network-routing marks only networkRouting dirty and flushes only routing on return.
    const ctrlBeforeEdit = render(true);
    ctrlBeforeEdit.openEditor(undefined, "provider");
    const ctrlEditing = render(true);
    ctrlEditing.handleDraftChange((prev) => ({ ...prev, name: "Unsaved Draft" }));
    render(false);
    mod.__emitEvent("opendata.changed", { kind: "network-routing" });
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(calls, []);

    render(true);
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(calls, ["gateway.network.routing.get"]);
    calls.length = 0;

    // 6. T3-4: While busy (deleteTarget open), hidden gateway change preserves full dirty and flushes once busy ends.
    const ctrlIdle = render(true);
    ctrlIdle.clearSelection();
    const ctrlCleared = render(true);
    ctrlCleared.setDeleteTarget({ id: "gw-1", name: "GW 1", entryKind: "provider" });
    render(true);
    render(false);
    mod.__emitEvent("opendata.changed", { kind: "gateway" });
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(calls, []);

    // Returning visible while delete confirm is still open keeps full dirty without firing gateways.list.
    const ctrlStillDeleting = render(true);
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(calls, []);

    // Cancelling delete confirmation releases busy state and immediately consumes the preserved full dirty once.
    ctrlStillDeleting.setDeleteTarget(null);
    render(true);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(calls.filter((m) => m === "gateways.list").length, 1);
    calls.length = 0;

    // 7. T3-5: Under occluded window (document.hidden=true), shell.visibility=true still flushes dirty once.
    const ctrlOccluded = render(true);
    ctrlOccluded.handleDocumentHidden(true);
    ctrlOccluded.handleShellVisibility(false);
    mod.__emitEvent("opendata.changed", { kind: "gateway" });
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(calls, []);

    ctrlOccluded.handleShellVisibility(true);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(calls.filter((m) => m === "gateways.list").length, 1);
    } finally {
      mod.__reset();
      globalThis.document = prevDocument;
      globalThis.window = prevWindow;
    }
  });
});
