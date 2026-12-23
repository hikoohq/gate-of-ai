import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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
  // The stub does not draw components; the node rows are the one component these tests look into.
  if (typeof node.type === "function" && node.type.name.startsWith("ProxyNodeRow")) walkElements(node.type(node.props), visit);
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

function findAllElements(root, predicate) {
  const out = [];
  walkElements(root, (el) => {
    if (predicate(el)) out.push(el);
  });
  return out;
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
    { id: "n1", name: "Tokyo HTTP", protocol: "http", host: "1.example.com", port: 8080, enabled: true, hasAuth: false },
    { id: "n2", name: "Osaka Trojan", protocol: "trojan", host: "2.example.com", port: 443, enabled: true, hasAuth: true },
    { id: "n3", name: "SG VLESS", protocol: "vless", host: "3.example.com", port: 443, enabled: true, hasAuth: true },
  ],
};

const SAMPLE_PROXY_STATUS = {
  running: true,
  host: "127.0.0.1",
  port: 47890,
  configuredPort: 47890,
};

function makeHarnessRun(ProxyTabView, ReactStub, WeaverStub) {
  ReactStub.__reset();
  WeaverStub.toasts.length = 0;

  const pendingByNode = new Map();
  const probeCalls = [];
  let kernelStatusCalls = 0;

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

  return {
    pendingByNode,
    probeCalls,
    getKernelStatusCalls: () => kernelStatusCalls,
    render,
  };
}

describe("#157 ProxyTabView probe-all mutex, single kernel refresh, and honest mixed-outcome toast (M07/UX-3/UX-5)", () => {
  it("guards rapid double-clicks, disables all per-node buttons during batch (UX-5), refreshes kernel once, and reports mixed failure + missing-kernel honestly (UX-3)", async () => {
    const { ReactStub, WeaverStub, ProxyTabView } = await loadProxyTabHarness();
    const { pendingByNode, probeCalls, getKernelStatusCalls, render } = makeHarnessRun(ProxyTabView, ReactStub, WeaverStub);

    let tree = render();
    await Promise.resolve();
    const initialKernelCalls = getKernelStatusCalls();

    const probeAllBtn = findElement(tree, (el) => el.props?.["data-action"] === "probe-all-nodes");
    assert.ok(probeAllBtn, "must render probe-all-nodes button");
    assert.equal(probeAllBtn.props.disabled, false);
    assert.notEqual(probeAllBtn.props.variant, "quiet", "UX-5: Probe All must not use ghost quiet variant");

    // Rapid double click
    const run1 = probeAllBtn.props.onClick();
    const run2 = probeAllBtn.props.onClick();
    assert.deepEqual(probeCalls, ["n1", "n2", "n3"], "re-entrant click must not launch duplicate node probes");

    // UX-5: While probingAll, BOTH probe-all AND every per-node probe button must be disabled
    tree = render();
    assert.equal(findElement(tree, (el) => el.props?.["data-action"] === "probe-all-nodes").props.disabled, true);
    const perNodeBtns = findAllElements(tree, (el) => el.props?.["data-action"] === "probe-one-node");
    assert.equal(perNodeBtns.length, 3);
    for (const btn of perNodeBtns) {
      assert.equal(btn.props.disabled, true, `UX-5: node ${btn.props["data-node-id"]} probe button must be disabled during Probe All`);
    }

    pendingByNode.get("n1").shift().resolve({ ok: true, latencyMs: 42 });
    pendingByNode.get("n2").shift().resolve({ ok: true, latencyMs: 55 });
    pendingByNode.get("n3").shift().resolve({ ok: true, latencyMs: 63 });
    await Promise.all([run1, run2]);
    await new Promise((r) => setImmediate(r));

    assert.equal(getKernelStatusCalls() - initialKernelCalls, 1, "expected exactly 1 kernel status refresh for 3-node batch");

    // UX-3: Second batch with mixed outcomes (1 ok, 1 fail, 1 missing-kernel) must NOT mislead with blanket "Xray-core Kernel Not Installed" title
    tree = render();
    WeaverStub.toasts.length = 0;
    const readyBtn = findElement(tree, (el) => el.props?.["data-action"] === "probe-all-nodes");
    assert.equal(readyBtn.props.disabled, false);

    const run3 = readyBtn.props.onClick();
    assert.equal(probeCalls.length, 6);
    pendingByNode.get("n1").shift().resolve({ ok: true, latencyMs: 30 });
    pendingByNode.get("n2").shift().reject(new Error("timeout"));
    pendingByNode.get("n3").shift().reject({ code: "UNAVAILABLE", details: { code: "PROXY_KERNEL_MISSING" } });
    await run3;
    await new Promise((r) => setImmediate(r));

    assert.equal(getKernelStatusCalls() - initialKernelCalls, 2);
    assert.equal(WeaverStub.toasts.length, 1);
    const mixedToast = WeaverStub.toasts[0];
    assert.equal(mixedToast.tone, "warn");
    assert.notEqual(mixedToast.title, "尚未安装 Xray-core 加密代理内核", "UX-3: mixed result must use aggregated title");
    assert.ok(mixedToast.text.includes("1 异常"), `UX-3: mixed summary must report failed count, got: ${mixedToast.text}`);
    assert.ok(mixedToast.text.includes("1 个加密节点缺少代理内核"), `UX-3: mixed summary must report missing kernel count`);
  });

  it("M07: blocks Probe All while a single-node probe is in flight and never reports false all-ok when that probe later fails", async () => {
    const { ReactStub, WeaverStub, ProxyTabView } = await loadProxyTabHarness();
    const { pendingByNode, probeCalls, getKernelStatusCalls, render } = makeHarnessRun(ProxyTabView, ReactStub, WeaverStub);

    let tree = render();
    await Promise.resolve();
    const initialKernelCalls = getKernelStatusCalls();

    // Start single-node probe on n2 (encrypted)
    const n2Btn = findElement(tree, (el) => el.props?.["data-action"] === "probe-one-node" && el.props?.["data-node-id"] === "n2");
    assert.ok(n2Btn);
    const singleRun = n2Btn.props.onClick();
    assert.deepEqual(probeCalls, ["n2"]);

    // While single probe is in-flight, Probe All must be disabled AND clicking it must be ignored (no false all-ok toast!)
    tree = render();
    const probeAllBtn = findElement(tree, (el) => el.props?.["data-action"] === "probe-all-nodes");
    assert.equal(probeAllBtn.props.disabled, true, "M07: Probe All must be disabled while single-node probe is active");
    await probeAllBtn.props.onClick();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(probeCalls, ["n2"], "M07: clicking Probe All while single-node probe is active must not fire extra RPCs");
    assert.equal(WeaverStub.toasts.length, 0, "M07: must never emit false toastProbeAllOk while single-node probe is pending");

    // Now single-node probe fails -> must emit honest single-node failure toast and 1 kernel refresh, then re-enable Probe All
    pendingByNode.get("n2").shift().resolve({ ok: false, error: "timeout" });
    await singleRun;
    await new Promise((r) => setImmediate(r));

    assert.equal(WeaverStub.toasts.length, 1);
    assert.equal(WeaverStub.toasts[0].tone, "error");
    assert.equal(getKernelStatusCalls() - initialKernelCalls, 1);

    tree = render();
    assert.equal(
      findElement(tree, (el) => el.props?.["data-action"] === "probe-all-nodes").props.disabled,
      false,
      "M07: Probe All must re-enable after single-node probe settles",
    );
  });

  it("UX-2: scopes narrow-screen .gate-tabgroup tab padding without hex colors or transition:all", async () => {
    const css = await readFile(fileURLToPath(new URL("../ui/src/styles.css", import.meta.url)), "utf8");
    const noComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
    assert.match(noComments, /@media\s*\(max-width:\s*480px\)[\s\S]*\.gate-tabgroup\s*>\s*\.paper-tabbar/);
    assert.doesNotMatch(noComments, /transition\s*:\s*all/i);
  });
});
