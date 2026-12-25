import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { build as esbuild } from "esbuild";
import { DEFAULT_UI_PREFERENCES } from "@hikoo-core/ai-law-contracts";

let cachedBundlePromise;
function loadBundle() {
  if (cachedBundlePromise) return cachedBundlePromise;
  cachedBundlePromise = (async () => {
    const resolveDir = fileURLToPath(new URL("../ui/src", import.meta.url));
    const resolveBareExternalPlugin = {
      name: "resolve-external",
      setup(b) {
        b.onResolve({ filter: /^(react|react\/jsx-runtime|react-dom|react-dom\/client|react-dom\/server)$/ }, (args) => ({
          path: import.meta.resolve(args.path),
          external: true,
        }));
        b.onResolve({ filter: /ProxyImportDrawer(?:\.js|\.tsx)?$/ }, () => ({
          path: "proxy-import-drawer-stub",
          namespace: "proxy-import-stub",
        }));
        b.onLoad({ filter: /.*/, namespace: "proxy-import-stub" }, () => ({
          contents: [
            "export let lastImportDrawerProps = null;",
            "export function ProxyImportDrawer(props) { lastImportDrawerProps = props; return null; }",
          ].join("\n"),
          loader: "js",
        }));
      },
    };
    const built = await esbuild({
      stdin: {
        contents: [
          'export * from "./network-types.ts";',
          'export * from "./gateway-draft.ts";',
          'export { i18n } from "@hikoo-core/ai-weaver-ui";',
          'export { PaperToastProvider, UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";',
          'export * as ImportDrawerStub from "./components/ProxyImportDrawer.js";',
          'export { ProxyTabView } from "./components/ProxyTabView.tsx";',
          'export { GatewayDetail } from "./components/GatewayDetail.tsx";',
        ].join("\n"),
        resolveDir,
        loader: "ts",
      },
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
      jsx: "automatic",
      plugins: [resolveBareExternalPlugin],
    });
    return import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
  })();
  return cachedBundlePromise;
}

class FakeNode {
  constructor(nodeType, nodeName, ownerDocument, text = "") {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
    this._text = text;
  }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
  get nextSibling() {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? this.parentNode.childNodes[i + 1] ?? null : null;
  }
  get previousSibling() {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i > 0 ? this.parentNode.childNodes[i - 1] ?? null : null;
  }
  get isConnected() {
    let cur = this;
    while (cur.parentNode) cur = cur.parentNode;
    return cur === this.ownerDocument || cur === this.ownerDocument?.documentElement;
  }
  get nodeValue() { return this._text; }
  set nodeValue(v) { this._text = String(v ?? ""); }
  get textContent() {
    return this.nodeType === 3 ? this._text : this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    if (this.nodeType === 3) {
      this._text = String(v ?? "");
    } else {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      if (v) this.appendChild(new FakeNode(3, "#text", this.ownerDocument, String(v)));
    }
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child, before) {
    if (!before) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(before);
    child.parentNode = this;
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

class FakeElement extends FakeNode {
  constructor(tag, ownerDocument, focusedLog) {
    super(1, tag.toUpperCase(), ownerDocument);
    this.tagName = tag.toUpperCase();
    this.namespaceURI = "http://www.w3.org/1999/xhtml";
    this.attrs = new Map();
    this.dataset = {};
    this.style = { setProperty() {}, removeProperty() {} };
    this.disabled = false;
    this.value = "";
    this.checked = false;
    this.inert = false;
    this._focusedLog = focusedLog;
  }
  get id() { return this.attrs.get("id") ?? ""; }
  set id(v) { this.attrs.set("id", String(v)); }
  get name() { return this.attrs.get("name") ?? ""; }
  set name(v) { this.attrs.set("name", String(v)); }
  get className() { return this.attrs.get("class") ?? ""; }
  set className(v) { this.attrs.set("class", String(v)); }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.get(k) ?? null; }
  hasAttribute(k) { return this.attrs.has(k); }
  removeAttribute(k) { this.attrs.delete(k); }
  addEventListener() {}
  removeEventListener() {}
  focus() {
    this._focusedLog.push({ id: this.id, name: this.name, tag: this.tagName });
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  blur() {}
  select() {}
  scrollIntoView() {}
  getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 32, width: 100, height: 32 }; }
  closest() { return null; }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  querySelectorAll(sel) {
    if (sel.startsWith("#")) {
      const targetId = sel.slice(1);
      return this.findAll((el) => el.id === targetId);
    }
    return [];
  }
  findAll(pred) {
    const out = [];
    const walk = (n) => {
      if (n instanceof FakeElement && pred(n)) out.push(n);
      for (const c of n.childNodes) walk(c);
    };
    walk(this);
    return out;
  }
}

class FakeDocument extends FakeNode {
  constructor(focusedLog) {
    super(9, "#document", null);
    this._focusedLog = focusedLog;
    this.activeElement = null;
    this.documentElement = new FakeElement("html", this, focusedLog);
    this.body = new FakeElement("body", this, focusedLog);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.defaultView = null;
  }
  createElement(tag) { return new FakeElement(tag, this, this._focusedLog); }
  createElementNS(_ns, tag) { return new FakeElement(tag, this, this._focusedLog); }
  createTextNode(text) { return new FakeNode(3, "#text", this, text); }
  getElementById(id) { return this.body.findAll((el) => el.id === id)[0] ?? null; }
  querySelector(sel) { return this.body.querySelector(sel); }
  querySelectorAll(sel) { return this.body.querySelectorAll(sel); }
  addEventListener() {}
  removeEventListener() {}
}

async function withFakeDom(fn) {
  const focusedLog = [];
  const doc = new FakeDocument(focusedLog);
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const raf = (cb) => setTimeout(() => cb(Date.now()), 0);
  const cancelRaf = (id) => clearTimeout(id);
  class FakeIFrame extends FakeElement {}
  const win = {
    document: doc,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrame,
    HTMLInputElement: FakeElement,
    HTMLTextAreaElement: FakeElement,
    HTMLSelectElement: FakeElement,
    SVGElement: FakeElement,
    requestAnimationFrame: raf,
    cancelAnimationFrame: cancelRaf,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };
  doc.defaultView = win;

  const keys = [
    "window", "document", "Node", "Element", "HTMLElement", "HTMLIFrameElement", "HTMLInputElement",
    "HTMLTextAreaElement", "HTMLSelectElement", "SVGElement",
    "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT",
  ];
  const saved = new Map();
  for (const k of keys) if (k in globalThis) saved.set(k, globalThis[k]);
  globalThis.window = win;
  globalThis.document = doc;
  globalThis.Node = FakeNode;
  globalThis.Element = FakeElement;
  globalThis.HTMLElement = FakeElement;
  globalThis.HTMLIFrameElement = FakeIFrame;
  globalThis.HTMLInputElement = FakeElement;
  globalThis.HTMLTextAreaElement = FakeElement;
  globalThis.HTMLSelectElement = FakeElement;
  globalThis.SVGElement = FakeElement;
  globalThis.requestAnimationFrame = raf;
  globalThis.cancelAnimationFrame = cancelRaf;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  try {
    return await fn({ container, doc, focusedLog });
  } finally {
    for (const k of keys) {
      if (saved.has(k)) globalThis[k] = saved.get(k);
      else delete globalThis[k];
    }
  }
}

const reactProps = (el) => {
  const k = Object.keys(el).find((key) => key.startsWith("__reactProps$"));
  return k ? el[k] : {};
};
const flush = async (n = 8) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 10));
};

function makeBridge(overrides = {}) {
  return {
    platform: "darwin",
    nodeId: "local",
    invoke: async (method, params) => {
      if (overrides.invoke) return overrides.invoke(method, params);
      if (method === "network.proxyKernel.status") return { installed: false, running: false, platforms: [] };
      return {};
    },
    onEvent: () => () => {},
    getPreferences: async () => DEFAULT_UI_PREFERENCES,
    setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, ...patch }),
    onPreferencesChange: () => () => {},
  };
}

test("UI-02: creating a new provider does not auto-focus bottom URL input or mark aria-invalid until blur/submit", async () => {
  const {
    EMPTY_NETWORK_ROUTING,
    GatewayDetail,
    PaperToastProvider,
    UiBridgeProvider,
    createDraftFromGateway,
    i18n,
  } = await loadBundle();
  const prevLocale = i18n.get();
  i18n.set("zh-CN");
  try {
    await withFakeDom(async ({ container, focusedLog }) => {
      const bridge = makeBridge();
      const emptyDraft = createDraftFromGateway(undefined, "provider");
      let saveCalls = 0;
      const root = createRoot(container);

      const renderDetail = (draft) =>
        createElement(
          UiBridgeProvider,
          { bridge, scrollbars: "native" },
          createElement(
            PaperToastProvider,
            null,
            createElement(GatewayDetail, {
              active: true,
              secretResetTick: 0,
              editorKey: "create-1",
              creating: true,
              selected: undefined,
              allGateways: [],
              allUserTags: [],
              draft,
              dirty: false,
              sectionDirty: {
                connBasic: false, connAuth: false, proxy: false, models: false, headers: false, tags: false,
                groupBasic: false, groupRoutes: false, groupFailover: false,
              },
              draftChangeToken: 0,
              routing: EMPTY_NETWORK_ROUTING,
              adapters: [],
              subscriptionTargets: [],
              subscriptionStatus: null,
              subscriptionLoading: false,
              subscriptionBusy: null,
              onSubscriptionStart: () => {},
              onSubscriptionCancel: () => {},
              onSubscriptionLogout: () => {},
              diagnostics: [],
              proxyStatus: { running: true, port: 18321, actualPort: 18321, configuredPort: 18321, activeLeases: 0, inFlight: 0 },
              testResult: null,
              onDismissTestResult: () => {},
              saving: false,
              testing: false,
              testingProtocol: null,
              quotaRefreshing: false,
              quotaRefreshingIds: new Set(),
              onRefreshQuota: () => {},
              onRefreshProviderQuota: () => {},
              onRefreshPoolProviders: () => {},
              apiKeyEditSeq: 0,
              proxyCredEditSeq: 0,
              onOpenGlobalProxy: () => {},
              onOpenUsageTab: () => {},
              onReset: () => {},
              onTest: () => {},
              onSave: () => { saveCalls += 1; },
              onDelete: () => {},
              onDraftChange: () => {},
              onAdapterChange: () => {},
              collectRemoteDraft: () => ({ document: {} }),
              onModelsFetched: () => {},
              onPickDefault: () => {},
              onPickMapping: () => {},
              onStatus: () => {},
              onHealthResetDone: () => {},
              onCooldownExpired: () => {},
              onHealthError: () => {},
            }),
          ),
        );

      try {
        // 1) Initial mount: must NOT auto-focus bottom upstreamUrl input and must NOT mark aria-invalid
        await act(async () => {
          root.render(renderDetail(emptyDraft));
          await flush();
        });
        const urlInput = container.findAll((el) => el.name.startsWith("upstreamUrl-"))[0];
        assert.ok(urlInput, "expected upstreamUrl input in create provider form");
        assert.equal(
          urlInput.getAttribute("aria-invalid"),
          null,
          "initial create provider render must not mark empty URL aria-invalid before blur or submit",
        );
        assert.equal(
          focusedLog.some((item) => item.name.startsWith("upstreamUrl-")),
          false,
          "initial create provider render must not auto-focus bottom URL input",
        );

        // 2) Blur URL input while empty: marks aria-invalid="true" without jumping focus back
        await act(async () => {
          reactProps(urlInput).onBlur?.();
          await flush();
        });
        assert.equal(urlInput.getAttribute("aria-invalid"), "true", "blur on empty URL should show validation error");
        assert.equal(
          focusedLog.some((item) => item.name.startsWith("upstreamUrl-")),
          false,
          "blur validation must not steal focus",
        );

        // 3) Explicit submit with valid ID and empty URL: focuses offending URL input
        await act(async () => {
          root.render(renderDetail({ ...emptyDraft, id: "my-provider" }));
          await flush();
        });
        const saveBtn = container.findAll((el) => el.getAttribute("data-action") === "page-save")[0];
        assert.ok(saveBtn, "expected page-save button");
        await act(async () => {
          reactProps(saveBtn).onClick?.();
          await flush();
        });
        assert.equal(saveCalls, 0);
        assert.equal(
          focusedLog.some((item) => item.name.startsWith("upstreamUrl-")),
          true,
          "explicit submit with invalid URL should focus offending URL input",
        );
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  } finally {
    i18n.set(prevLocale);
  }
});

test("PLG-05: staging deletion of node A then batch-importing node B does not resurrect node A", async () => {
  const {
    EMPTY_NETWORK_ROUTING,
    ImportDrawerStub,
    PaperToastProvider,
    ProxyTabView,
    UiBridgeProvider,
    i18n,
  } = await loadBundle();
  const prevLocale = i18n.get();
  i18n.set("zh-CN");
  try {
    await withFakeDom(async ({ container }) => {
      const nodeA = { id: "node-a", name: "Old Node A", protocol: "http", host: "127.0.0.1", port: 8080 };
      const nodeB = { id: "node-b", name: "Keep Node B", protocol: "http", host: "127.0.0.1", port: 8081 };
      const nodeC = { id: "node-c", name: "Imported Node C", protocol: "http", host: "127.0.0.1", port: 8082 };
      let currentRouting = { ...EMPTY_NETWORK_ROUTING, nodes: [nodeA, nodeB] };
      let lastDirty = false;
      const savedPayloads = [];
      const bridge = makeBridge({
        invoke: async (method, params) => {
          if (method === "network.routing.save") {
            savedPayloads.push(params);
            return { config: params.config };
          }
          if (method === "network.proxyKernel.status") return { installed: false, running: false, platforms: [] };
          return {};
        },
      });
      const root = createRoot(container);

      const renderProxy = (routing) =>
        createElement(
          UiBridgeProvider,
          { bridge, scrollbars: "native" },
          createElement(
            PaperToastProvider,
            null,
            createElement(ProxyTabView, {
              active: true,
              revealActive: true,
              secretResetTick: 0,
              routing,
              routingLoaded: true,
              egressPresets: [],
              gateways: [],
              proxyStatus: { running: true, port: 18321, actualPort: 18321, configuredPort: 18321, activeLeases: 0, inFlight: 0 },
              nodeTags: {},
              onRoutingSaved: (next) => {
                currentRouting = next;
              },
              onProxyStatusChange: () => {},
              onJumpProvider: () => {},
              onDirtyChange: (d) => { lastDirty = d; },
            }),
          ),
        );

      try {
        await act(async () => {
          root.render(renderProxy(currentRouting));
          await flush();
        });
        assert.match(container.textContent, /Old Node A/);
        assert.match(container.textContent, /Keep Node B/);

        // 1) Stage delete of node A (in draft only)
        const deleteBtns = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "删除");
        assert.ok(deleteBtns.length >= 2, "expected delete buttons for node A and node B");
        await act(async () => {
          reactProps(deleteBtns[0]).onClick?.();
          await flush();
        });
        assert.doesNotMatch(container.textContent, /Old Node A/);
        assert.equal(lastDirty, true, "staging deletion should mark proxy tab dirty");

        // 2) Batch import node C (server returns all persisted nodes [nodeA, nodeB, nodeC] with importedIds: ["node-c"])
        assert.ok(ImportDrawerStub.lastImportDrawerProps?.onImportCommitted);
        const serverAfterImport = { ...EMPTY_NETWORK_ROUTING, nodes: [nodeA, nodeB, nodeC] };
        await act(async () => {
          ImportDrawerStub.lastImportDrawerProps.onImportCommitted({
            config: serverAfterImport,
            importedIds: ["node-c"],
            skippedCount: 0,
          });
          root.render(renderProxy(currentRouting));
          await flush();
        });

        assert.doesNotMatch(container.textContent, /Old Node A/, "staged deleted node A must NOT resurrect after import");
        assert.match(container.textContent, /Keep Node B/);
        assert.match(container.textContent, /Imported Node C/);
        assert.equal(lastDirty, true, "proxy tab must stay dirty so user can save deletion of node A");
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  } finally {
    i18n.set(prevLocale);
  }
});
