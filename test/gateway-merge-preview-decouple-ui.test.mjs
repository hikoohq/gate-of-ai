import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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
          "const pushedToasts = [];",
          "const stableToast = { push(t) { pushedToasts.push(t); } };",
          "export function __getToasts() { return pushedToasts; }",
          "export function __clearToasts() { pushedToasts.length = 0; }",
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
        'export { __setBridge, __clearEvents, __emitEvent, __getToasts, __clearToasts } from "@hikoo-core/ai-weaver-ui/react";\n' +
        'export { useGatewayController } from "./useGatewayController.ts";\n',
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

describe("Item 5: Gate of AI decouples gateways.merge.preview from blocking primary list load", () => {
  it("commits listState/loadedOnce immediately while merge.preview is still pending, preserves user draft on late arrival, and drops stale preview responses", async () => {
    const mod = await loadGatewayHarness();
    mod.__reset();
    mod.__clearEvents();
    const prevDocument = globalThis.document;
    const prevWindow = globalThis.window;
    globalThis.document = { documentElement: { lang: "zh-CN", dataset: {} } };
    globalThis.window = { setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {} };

    try {
      const previewDeferreds = [];
      mod.__setBridge({
        invoke: async (method) => {
          if (method === "gateways.list") {
            return {
              gateways: [{ id: "gw-alpha", name: "Alpha Gateway", entryKind: "provider", endpoint: "https://a.example", protocols: ["openai-chat"] }],
              issues: [],
              proxy: { running: false, host: "127.0.0.1", port: 0, activeLeases: 0, inFlight: 0, diagnostics: [] },
            };
          }
          if (method === "gateways.adapters") return { adapters: [] };
          if (method === "gateway.network.routing.get") return { enabled: false, mode: "direct", rules: [], proxies: [] };
          if (method === "gateways.merge.preview") {
            const d = createDeferred();
            previewDeferreds.push(d);
            return d.promise;
          }
          return {};
        },
      });

      const render = (visible = true) => {
        mod.__beginRender();
        const ctrl = mod.useGatewayController({ visible });
        mod.__flushEffects();
        return ctrl;
      };

      // 1. Mount triggers primary list + non-blocking merge.preview.
      render(true);
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(previewDeferreds.length, 1);

      // Even though merge.preview #1 is STILL unresolved, listState & loadedOnce must ALREADY be committed!
      const ctrlReady = render(true);
      assert.equal(ctrlReady.loadedOnce, true);
      assert.equal(ctrlReady.refreshing, false);
      assert.equal(ctrlReady.listState?.gateways.length, 1);
      assert.equal(ctrlReady.listState?.gateways[0]?.id, "gw-alpha");
      assert.deepEqual(ctrlReady.mergeCandidates, []);

      // 2. User opens editor and types unsaved draft while preview #1 is still in flight.
      ctrlReady.openEditor(undefined, "provider");
      const ctrlEditing = render(true);
      ctrlEditing.handleDraftChange((prev) => ({ ...prev, name: "In-Progress Draft" }));

      // 3. Trigger a second refresh so preview #2 starts before preview #1 resolves.
      const ctrlBeforeRefresh2 = render(true);
      const refresh2Promise = ctrlBeforeRefresh2.refresh();
      await refresh2Promise;
      assert.equal(previewDeferreds.length, 2);

      // Preview #2 resolves first with latest candidates.
      previewDeferreds[1].resolve({ candidates: [{ key: "cand-v2", label: "Candidate V2" }] });
      await new Promise((r) => setTimeout(r, 0));
      const ctrlAfterV2 = render(true);
      assert.equal(ctrlAfterV2.mergeCandidates.length, 1);
      assert.equal(ctrlAfterV2.mergeCandidates[0].key, "cand-v2");
      // Active unsaved draft must remain intact!
      assert.equal(ctrlAfterV2.draft.name, "In-Progress Draft");

      // Stale preview #1 resolves late -> MUST be discarded by seq guard!
      previewDeferreds[0].resolve({ candidates: [{ key: "stale-v1", label: "Stale V1" }] });
      await new Promise((r) => setTimeout(r, 0));
      const ctrlAfterStale = render(true);
      assert.equal(ctrlAfterStale.mergeCandidates.length, 1);
      assert.equal(ctrlAfterStale.mergeCandidates[0].key, "cand-v2");
      assert.equal(ctrlAfterStale.draft.name, "In-Progress Draft");
    } finally {
      mod.__reset();
      globalThis.document = prevDocument;
      globalThis.window = prevWindow;
    }
  });

  it("#173 refresh sequence guard drops stale list/detail results and late errors without overwriting newer refresh or prematurely ending refreshing", async () => {
    const mod = await loadGatewayHarness();
    mod.__reset();
    mod.__clearEvents();
    mod.__clearToasts();
    const prevDocument = globalThis.document;
    const prevWindow = globalThis.window;
    globalThis.document = { documentElement: { lang: "zh-CN", dataset: {} } };
    globalThis.window = { setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {} };

    try {
      const listDeferreds = [];
      mod.__setBridge({
        invoke: async (method) => {
          if (method === "gateways.list") {
            const d = createDeferred();
            listDeferreds.push(d);
            return d.promise;
          }
          if (method === "gateways.adapters") return { adapters: [] };
          if (method === "gateway.network.routing.get") return { enabled: false, mode: "direct", rules: [], proxies: [] };
          if (method === "gateways.merge.preview") return { candidates: [] };
          return {};
        },
      });

      const render = (visible = true) => {
        mod.__beginRender();
        const ctrl = mod.useGatewayController({ visible });
        mod.__flushEffects();
        return ctrl;
      };

      // Mount triggers refresh #1 (slow, hangs)
      render(true);
      assert.equal(listDeferreds.length, 1);

      // Start refresh #2 (fast) before #1 settles
      const ctrl1 = render(true);
      const p2 = ctrl1.refresh(false);
      assert.equal(listDeferreds.length, 2);

      // Refresh #2 resolves first with gw-v2
      listDeferreds[1].resolve({
        gateways: [{ id: "gw-v2", name: "Fresh V2", entryKind: "provider", endpoint: "https://v2.example", protocols: ["openai-chat"] }],
        issues: [],
        proxy: { running: false, host: "127.0.0.1", port: 0, activeLeases: 0, inFlight: 0, diagnostics: [] },
      });
      await p2;
      const ctrlAfter2 = render(true);
      assert.equal(ctrlAfter2.refreshing, false);
      assert.equal(ctrlAfter2.listState.gateways[0]?.id, "gw-v2");

      // Stale refresh #1 resolves LATE with gw-v1 -> MUST NOT overwrite gw-v2!
      listDeferreds[0].resolve({
        gateways: [{ id: "gw-v1", name: "Stale V1", entryKind: "provider", endpoint: "https://v1.example", protocols: ["openai-chat"] }],
        issues: [],
        proxy: { running: false, host: "127.0.0.1", port: 0, activeLeases: 0, inFlight: 0, diagnostics: [] },
      });
      await new Promise((r) => setTimeout(r, 10));
      const ctrlAfterStale1 = render(true);
      assert.equal(ctrlAfterStale1.listState.gateways[0]?.id, "gw-v2", "stale refresh #1 must not overwrite newer #2 list");

      // Second test: slow refresh #3 rejects AFTER refresh #4 starts -> must NOT turn off refreshing while #4 is in flight and must NOT push stale error toast!
      mod.__clearToasts();
      const p3 = ctrlAfterStale1.refresh(false);
      assert.equal(listDeferreds.length, 3);
      const ctrlDuring3 = render(true);
      const p4 = ctrlDuring3.refresh(false);
      assert.equal(listDeferreds.length, 4);

      listDeferreds[2].reject(new Error("stale timeout from refresh #3"));
      await p3;
      const ctrlWhile4Running = render(true);
      assert.equal(ctrlWhile4Running.refreshing, true, "stale refresh #3 finally must not clear refreshing while #4 is still running");
      assert.equal(ctrlWhile4Running.listLoadError, null, "stale refresh #3 error must not set listLoadError");
      assert.equal(mod.__getToasts().length, 0, "stale refresh #3 error must not pop toast");

      listDeferreds[3].resolve({
        gateways: [{ id: "gw-v4", name: "Fresh V4", entryKind: "provider", endpoint: "https://v4.example", protocols: ["openai-chat"] }],
        issues: [],
        proxy: { running: false, host: "127.0.0.1", port: 0, activeLeases: 0, inFlight: 0, diagnostics: [] },
      });
      await p4;
      const ctrlAfter4 = render(true);
      assert.equal(ctrlAfter4.refreshing, false);
      assert.equal(ctrlAfter4.listState.gateways[0]?.id, "gw-v4");

      // B11: Superseded refresh(false, ["gw-installed"]) rejecting late after newer refresh succeeded with "gw-installed" must NOT throw stale error
      mod.__clearToasts();
      const p5 = ctrlAfter4.refresh(false, ["gw-installed"]);
      assert.equal(listDeferreds.length, 5);
      const ctrlDuring5 = render(true);
      const p6 = ctrlDuring5.refresh(false);
      assert.equal(listDeferreds.length, 6);
      listDeferreds[5].resolve({
        gateways: [{ id: "gw-installed", name: "Installed", entryKind: "provider", endpoint: "https://inst.example", protocols: ["openai-chat"] }],
        issues: [],
        proxy: { running: false, host: "127.0.0.1", port: 0, activeLeases: 0, inFlight: 0, diagnostics: [] },
      });
      await p6;
      listDeferreds[4].reject(new Error("late timeout from superseded install refresh"));
      await assert.doesNotReject(p5, "B11: superseded install refresh must not throw stale error when newer refresh already loaded expected target");
      assert.equal(mod.__getToasts().length, 0);

      // B11 negative control: if newer refresh succeeded WITHOUT expected target, superseded call still rejects with localMissing
      const p7 = render(true).refresh(false, ["gw-missing"]);
      const p8 = render(true).refresh(false);
      listDeferreds[7].resolve({
        gateways: [{ id: "gw-installed", name: "Installed", entryKind: "provider", endpoint: "https://inst.example", protocols: ["openai-chat"] }],
        issues: [],
        proxy: { running: false, host: "127.0.0.1", port: 0, activeLeases: 0, inFlight: 0, diagnostics: [] },
      });
      await p8;
      listDeferreds[6].reject(new Error("late timeout"));
      await assert.rejects(p7, /gw-missing/, "B11: must still report missing target if latest refresh did not contain it");

      // B11 negative control: if latest refresh itself failed (not superseded), throwOnError still rejects
      const p9 = render(true).refresh(false, undefined, { throwOnError: true });
      listDeferreds[8].reject(new Error("real current failure"));
      await assert.rejects(p9, /real current failure/, "B11: current real failure must not be swallowed");
    } finally {
      mod.__reset();
      mod.__clearToasts();
      globalThis.document = prevDocument;
      globalThis.window = prevWindow;
    }
  });
});
