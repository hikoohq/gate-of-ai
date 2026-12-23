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

function walkElements(node, visit) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walkElements(item, visit);
    return;
  }
  visit(node);
  if (node.props && node.props.children !== undefined) walkElements(node.props.children, visit);
  if (Array.isArray(node.children)) walkElements(node.children, visit);
}

function findElement(root, predicate) {
  let found = null;
  walkElements(root, (el) => {
    if (!found && predicate(el)) found = el;
  });
  return found;
}

async function loadProxyTabHarness() {
  const resolveDir = fileURLToPath(new URL("../ui/src", import.meta.url));
  const plugin = {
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
          "export const createElement = (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children } });",
          "export const jsx = (type, props) => ({ type, props: props ?? {} });",
          "export const jsxs = jsx;",
          "export const Fragment = Symbol.for('react.fragment');",
          "export const memo = (fn) => fn;",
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
          "export const useId = () => 'proxy-tab-test';",
          "export default { createElement, Fragment, memo, useState, useRef, useEffect, useMemo, useCallback, useId };",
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
          "export const toasts = [];",
          "export function __setBridge(b) { activeBridge = b; }",
          "const stableToast = { push(item) { toasts.push(item); } };",
          "export function useUiBridge() { return activeBridge; }",
          "export function usePaperToast() { return stableToast; }",
          "export function useUiLocale() { return 'zh-CN'; }",
          "export function getUiLocale() { return 'zh-CN'; }",
          "export function usePageDraftState(serverDraft, opts) {",
          "  const [draft, setDraftState] = useState(serverDraft);",
          "  const [changeToken, setToken] = useState(0);",
          "  const serverRef = useRef(serverDraft);",
          "  serverRef.current = serverDraft;",
          "  const setDraft = useCallback((next) => {",
          "    setDraftState((prev) => (typeof next === 'function' ? next(prev) : next));",
          "    setToken((t) => t + 1);",
          "  }, [setDraftState, setToken]);",
          "  const patchDraft = useCallback((patch) => setDraft((prev) => ({ ...prev, ...patch })), [setDraft]);",
          "  const reset = useCallback((next) => setDraftState(next ?? serverRef.current), [setDraftState]);",
          "  const dirty = opts?.isEqual ? !opts.isEqual(draft, serverDraft) : false;",
          "  return { draft, dirty, changeToken, setDraft, patchDraft, reset, replace: reset };",
          "}",
          "export const ActionableErrorNotice = 'ActionableErrorNotice';",
          "export const AdvancedSection = 'AdvancedSection';",
          "export const AnimatedCollapse = 'AnimatedCollapse';",
          "export const Button = 'Button';",
          "export const ConfigSectionCard = 'ConfigSectionCard';",
          "export const ConfirmDialog = 'ConfirmDialog';",
          "export const EmptyState = 'EmptyState';",
          "export const Field = 'Field';",
          "export const HelpTip = 'HelpTip';",
          "export const LightDialog = 'LightDialog';",
          "export const Notice = 'Notice';",
          "export const PageSaveBar = 'PageSaveBar';",
          "export const PaperSegmented = 'PaperSegmented';",
          "export const Select = 'Select';",
          "export const StatusBadge = 'StatusBadge';",
          "export const UserTagEditor = 'UserTagEditor';",
          "export const focusFormField = () => {};",
          "export const formatVortexError = (err) => String(err ?? '');",
          "export const collectProviderCatalogModelsUi = () => [];",
          "export const extractMarketCategories = () => [];",
          "export const formatMarketSourceLabel = () => '';",
          "export const getGatewayNativeProtocolsUi = () => [];",
        ].join("\n"),
        loader: "js",
      }));
    },
  };

  const built = await esbuild({
    stdin: {
      contents: [
        "import * as ReactStub from 'react';",
        "import * as WeaverStub from '@hikoo-core/ai-weaver-ui/react';",
        "import { ProxyTabView } from './components/ProxyTabView.tsx';",
        "export { ReactStub, WeaverStub, ProxyTabView };",
      ].join("\n"),
      resolveDir,
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    plugins: [plugin],
  });
  return import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
}

const SAMPLE_ROUTING = {
  specVersion: "1",
  defaultNodeId: "direct",
  rules: [],
  nodes: [
    { id: "n1", name: "Tokyo VLESS", protocol: "vless", host: "1.example.com", port: 443, enabled: true, hasAuth: true },
    { id: "n2", name: "Osaka Trojan", protocol: "trojan", host: "2.example.com", port: 443, enabled: true, hasAuth: true },
    { id: "n3", name: "SG SS", protocol: "ss", host: "3.example.com", port: 8388, enabled: true, hasAuth: true },
  ],
};

const SAMPLE_PROXY_STATUS = {
  running: true,
  host: "127.0.0.1",
  port: 47890,
  configuredPort: 47890,
};

describe("#157 ProxyTabView probe-all re-entry guard and single kernel status refresh", () => {
  it("guards rapid double-clicks on Probe All, runs all nodes concurrently once, refreshes kernel status once per batch, and recovers for next run", async () => {
    const { ReactStub, WeaverStub, ProxyTabView } = await loadProxyTabHarness();
    ReactStub.__reset();
    WeaverStub.toasts.length = 0;

    const pendingByNode = new Map();
    const probeCalls = [];
    let kernelStatusCalls = 0;
    let shouldFailN2 = false;

    const bridge = {
      invoke(method, params) {
        if (method === "gateway.network.kernel.status") {
          kernelStatusCalls += 1;
          return Promise.resolve({
            kernel: "xray-core",
            installed: true,
            state: "running",
            activeNodeIds: [],
            pid: 1234,
            lastError: null,
          });
        }
        if (method === "gateway.network.nodes.test") {
          probeCalls.push(params.nodeId);
          const d = createDeferred();
          const list = pendingByNode.get(params.nodeId) ?? [];
          list.push(d);
          pendingByNode.set(params.nodeId, list);
          return d.promise;
        }
        return Promise.resolve({});
      },
    };

    WeaverStub.__setBridge(bridge);
    const props = {
      active: true,
      revealActive: false,
      secretResetTick: 0,
      proxyStatus: SAMPLE_PROXY_STATUS,
      routing: SAMPLE_ROUTING,
      routingLoaded: true,
      egressPresets: [],
      gateways: [],
      nodeTags: {},
      onProxyStatusChange: () => {},
      onRoutingSaved: () => {},
      onJumpProvider: () => {},
    };

    const render = () => {
      ReactStub.__beginRender();
      const tree = ProxyTabView(props);
      ReactStub.__flushEffects();
      return tree;
    };

    let tree = render();
    // Drain initial active-tab kernel status refresh effect
    await Promise.resolve();
    const initialKernelCalls = kernelStatusCalls;

    const probeAllBtn = findElement(tree, (el) => el.props?.["data-action"] === "probe-all-nodes");
    assert.ok(probeAllBtn, "must render probe-all-nodes button");
    assert.equal(probeAllBtn.props.disabled, false);

    // Fire TWO rapid clicks before first batch finishes (re-entry counterexample)
    const run1 = probeAllBtn.props.onClick();
    const run2 = probeAllBtn.props.onClick();

    // Must fire exactly 3 concurrent node probes, NOT 6!
    assert.deepEqual(probeCalls, ["n1", "n2", "n3"], "re-entrant click must not launch duplicate node probes");

    // Re-render while in-flight: button must be disabled and busy
    tree = render();
    const busyBtn = findElement(tree, (el) => el.props?.["data-action"] === "probe-all-nodes");
    assert.equal(busyBtn.props.disabled, true, "probe-all button must be disabled while probing");

    // Resolve all 3 nodes concurrently
    pendingByNode.get("n1").shift().resolve({ ok: true, latencyMs: 42 });
    pendingByNode.get("n2").shift().resolve({ ok: true, latencyMs: 55 });
    pendingByNode.get("n3").shift().resolve({ ok: true, latencyMs: 63 });
    await Promise.all([run1, run2]);
    await new Promise((r) => setImmediate(r));

    // Kernel status must be refreshed EXACTLY ONCE for the whole 3-node batch (not 3x)
    assert.equal(
      kernelStatusCalls - initialKernelCalls,
      1,
      `expected exactly 1 kernel status refresh after 3-node batch, got ${kernelStatusCalls - initialKernelCalls}`,
    );

    // After settling, button must re-enable and support a fresh run (even if a node errors)
    tree = render();
    const readyBtn = findElement(tree, (el) => el.props?.["data-action"] === "probe-all-nodes");
    assert.equal(readyBtn.props.disabled, false, "probe-all button must re-enable after batch completes");

    shouldFailN2 = true;
    const run3 = readyBtn.props.onClick();
    assert.equal(probeCalls.length, 6, "subsequent click after settlement must start a fresh batch");
    pendingByNode.get("n1").shift().resolve({ ok: true, latencyMs: 38 });
    if (shouldFailN2) pendingByNode.get("n2").shift().reject(new Error("timeout"));
    pendingByNode.get("n3").shift().resolve({ ok: true, latencyMs: 50 });
    await run3;
    await new Promise((r) => setImmediate(r));

    assert.equal(
      kernelStatusCalls - initialKernelCalls,
      2,
      "second batch must also trigger exactly 1 kernel status refresh even on partial error",
    );
    tree = render();
    assert.equal(
      findElement(tree, (el) => el.props?.["data-action"] === "probe-all-nodes").props.disabled,
      false,
      "lock must release cleanly after error",
    );
  });
});
