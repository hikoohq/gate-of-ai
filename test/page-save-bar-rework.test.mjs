import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { act, createElement, Profiler } from "react";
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
      },
    };
    const built = await esbuild({
      stdin: {
        contents: [
          'export * from "./network-types.ts";',
          'export * from "./gateway-draft.ts";',
          'export { GATE_MESSAGES, gt } from "./i18n.ts";',
          'export { i18n } from "@hikoo-core/ai-weaver-ui";',
          'export { PaperToastProvider, UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";',
          'export { ProxyTabView } from "./components/ProxyTabView.tsx";',
          'export { GatewayDetail } from "./components/GatewayDetail.tsx";',
          'export { UsageBudgetDrawer } from "./components/UsageBudgetDrawer.tsx";',
          'export { ExternalConfigDialog } from "./components/ExternalConfigDialog.tsx";',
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
  addEventListener() {}
  removeEventListener() {}
  dispatchEvent() { return true; }
}

class FakeElement extends FakeNode {
  constructor(tagName, ownerDocument) {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.attributes = new Map();
    this.style = {
      setProperty: () => {},
      removeProperty: () => {},
    };
    this.dataset = {};
    this._value = "";
    this.checked = false;
    this.disabled = false;
  }
  get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
  get classList() {
    const list = () => (this.getAttribute("class") || "").split(/\s+/).filter(Boolean);
    return {
      contains: (name) => list().includes(name),
      add: () => {},
      remove: () => {},
      toggle: () => {},
    };
  }
  get id() { return this.attributes.get("id") ?? ""; }
  set id(v) { this.attributes.set("id", String(v)); }
  get className() { return this.attributes.get("class") ?? ""; }
  set className(v) { this.attributes.set("class", String(v)); }
  get value() { return this._value; }
  set value(v) { this._value = String(v ?? ""); }
  setAttribute(k, v) {
    this.attributes.set(k, String(v));
    if (k === "disabled") this.disabled = true;
  }
  removeAttribute(k) {
    this.attributes.delete(k);
    if (k === "disabled") this.disabled = false;
  }
  getAttribute(k) { return this.attributes.get(k) ?? null; }
  hasAttribute(k) { return this.attributes.has(k); }
  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  blur() {}
  scrollIntoView() {}
  getBoundingClientRect() { return { top: 0, left: 0, right: 200, bottom: 32, width: 200, height: 32 }; }
  closest() { return null; }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  querySelectorAll(sel) {
    const m = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(sel.trim());
    if (!m) return [];
    const [, attr, val] = m;
    return this.findAll((el) => (val === undefined ? el.hasAttribute(attr) : el.getAttribute(attr) === val));
  }
  findAll(pred, out = []) {
    for (const c of this.childNodes) {
      if (c instanceof FakeElement) {
        if (pred(c)) out.push(c);
        c.findAll(pred, out);
      }
    }
    return out;
  }
}

class FakeDocument extends FakeNode {
  constructor() {
    super(9, "#document", null);
    this.ownerDocument = this;
    this.documentElement = new FakeElement("html", this);
    this.head = new FakeElement("head", this);
    this.body = new FakeElement("body", this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;
    this.defaultView = null;
  }
  createElement(tag) { return new FakeElement(tag, this); }
  createElementNS(_ns, tag) { return new FakeElement(tag, this); }
  createTextNode(text) { return new FakeNode(3, "#text", this, text); }
  createComment(text) { return new FakeNode(8, "#comment", this, text); }
  getElementById(id) { return this.body.findAll((el) => el.id === id)[0] ?? null; }
  querySelector(sel) { return this.body.querySelector(sel); }
  querySelectorAll(sel) { return this.body.querySelectorAll(sel); }
}

function reactProps(el) {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? el[key] : undefined;
}

async function withFakeDom(fn) {
  const doc = new FakeDocument();
  const win = {
    document: doc,
    navigator: { userAgent: "node-test", platform: "MacIntel" },
    HTMLElement: FakeElement,
    Element: FakeElement,
    Node: FakeNode,
    HTMLInputElement: FakeElement,
    HTMLTextAreaElement: FakeElement,
    HTMLSelectElement: FakeElement,
    HTMLButtonElement: FakeElement,
    HTMLIFrameElement: FakeElement,
    Document: FakeDocument,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    setTimeout,
    clearTimeout,
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
  };
  doc.defaultView = win;
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const keys = [
    "window", "document", "HTMLElement", "Element", "Node",
    "HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "HTMLButtonElement", "HTMLIFrameElement",
    "Document", "IS_REACT_ACT_ENVIRONMENT", "requestAnimationFrame", "cancelAnimationFrame",
    "getComputedStyle",
  ];
  const saved = new Map();
  for (const k of keys) {
    if (k in globalThis) saved.set(k, globalThis[k]);
  }
  Object.assign(globalThis, {
    window: win,
    document: doc,
    HTMLElement: FakeElement,
    Element: FakeElement,
    Node: FakeNode,
    HTMLInputElement: FakeElement,
    HTMLTextAreaElement: FakeElement,
    HTMLSelectElement: FakeElement,
    HTMLButtonElement: FakeElement,
    HTMLIFrameElement: FakeElement,
    Document: FakeDocument,
    IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    getComputedStyle: win.getComputedStyle,
  });
  try {
    return await fn({ document: doc, container });
  } finally {
    for (const k of keys) {
      if (saved.has(k)) globalThis[k] = saved.get(k);
      else delete globalThis[k];
    }
  }
}

async function flush() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

function makeBridge(invokeHandler, prefOverrides = {}) {
  const prefs = { ...DEFAULT_UI_PREFERENCES, confirmBeforeSave: false, ...prefOverrides };
  const calls = [];
  const bridge = {
    platform: "darwin",
    homeDir: "/Users/tester",
    nodeId: "local",
    invoke: async (method, params) => {
      calls.push({ method, params });
      return invokeHandler ? invokeHandler(method, params) : {};
    },
    onEvent: () => () => {},
    getPreferences: async () => prefs,
    setPreferences: async (patch) => Object.assign(prefs, patch),
    onPreferencesChange: () => () => {},
  };
  return { bridge, calls };
}

test("B01 (M1): buildNetworkRoutingSaveConfig & normalizeSavedNetworkRouting preserve marketMirrorUrl when set and omit when cleared", async () => {
  const { buildNetworkRoutingSaveConfig, normalizeSavedNetworkRouting, PROXY_NODE_SYSTEM } = await loadBundle();
  const draft = {
    specVersion: "1",
    nodes: [{ id: "tokyo", name: "Tokyo", protocol: "http", host: "127.0.0.1", port: 7890, hasAuth: false, enabled: true }],
    rules: [{ id: "r1", kind: "custom", label: "Example", domains: ["example.com"], nodeId: "tokyo", enabled: true }],
    defaultNodeId: "tokyo",
    harnessLockdown: false,
  };

  // Shell Settings configured a mirror -> Proxy save preserves it
  const withMirror = buildNetworkRoutingSaveConfig(draft, { marketMirrorUrl: "https://mirror.example.com/market" });
  assert.equal(withMirror.marketMirrorUrl, "https://mirror.example.com/market");
  assert.equal(normalizeSavedNetworkRouting(withMirror).marketMirrorUrl, "https://mirror.example.com/market");

  // Shell Settings cleared the mirror -> Proxy save omits it (never fabricates empty string or resurrects)
  const withoutMirror = buildNetworkRoutingSaveConfig(
    { ...draft, marketMirrorUrl: "https://stale.example.com" },
    {},
  );
  assert.equal("marketMirrorUrl" in withoutMirror, false);
  assert.equal("marketMirrorUrl" in normalizeSavedNetworkRouting(withoutMirror), false);

  // Rules referencing a deleted node safely fall back to system
  const orphanDraft = { ...draft, nodes: [], defaultNodeId: "tokyo" };
  const cleaned = buildNetworkRoutingSaveConfig(orphanDraft, { marketMirrorUrl: "https://mirror.example.com/market" });
  assert.equal(cleaned.defaultNodeId, PROXY_NODE_SYSTEM);
  assert.equal(cleaned.rules[0].nodeId, PROXY_NODE_SYSTEM);
  assert.equal(cleaned.marketMirrorUrl, "https://mirror.example.com/market");
});

test("B08 (M7): resolveNextPendingNodeAuth distinguishes cancel-staged, explicit clear (null), and replace", async () => {
  const { resolveNextPendingNodeAuth } = await loadBundle();

  // 1. Stage new credential on unauthenticated node
  const staged = resolveNextPendingNodeAuth({}, {
    nodeId: "n1",
    clearProxyAuth: false,
    newAuth: { username: "u1", password: "p1" },
  });
  assert.deepEqual(staged, { n1: { username: "u1", password: "p1" } });

  // 2. Reopen editor and clear inputs without checking clearProxyAuth -> revokes staged auth completely!
  const revoked = resolveNextPendingNodeAuth(staged, {
    nodeId: "n1",
    clearProxyAuth: false,
    newAuth: null,
  });
  assert.equal("n1" in revoked, false);
  assert.deepEqual(revoked, {});

  // 3. Explicit clearProxyAuth -> stores null so backend deletes Vault secret
  const cleared = resolveNextPendingNodeAuth(staged, {
    nodeId: "n1",
    clearProxyAuth: true,
    newAuth: null,
  });
  assert.deepEqual(cleared, { n1: null });

  // 4. Unchecking clearProxyAuth without new secret -> revokes clear back to untouched server state
  const unCleared = resolveNextPendingNodeAuth(cleared, {
    nodeId: "n1",
    clearProxyAuth: false,
    newAuth: null,
  });
  assert.equal("n1" in unCleared, false);
});

test("B11 (M9): buildEditedStandardProxyNode preserves enabled:false on existing disabled node and defaults true on new node", async () => {
  const { buildEditedStandardProxyNode } = await loadBundle();
  const disabledExisting = {
    id: "n-off",
    name: "Disabled Node",
    protocol: "http",
    host: "127.0.0.1",
    port: 7890,
    hasAuth: false,
    enabled: false,
  };
  const edited = buildEditedStandardProxyNode({
    existing: disabledExisting,
    id: "n-off",
    name: "Disabled Node Renamed",
    protocol: "http",
    host: "127.0.0.1",
    port: 7890,
    hasAuth: false,
  });
  assert.equal(edited.enabled, false, "editing a disabled standard node must preserve enabled:false");
  assert.equal(edited.name, "Disabled Node Renamed");

  const created = buildEditedStandardProxyNode({
    id: "n-new",
    name: "New Node",
    protocol: "socks5",
    host: "127.0.0.1",
    port: 1080,
    hasAuth: false,
  });
  assert.equal(created.enabled, true, "newly created standard node defaults to enabled:true");
});

test("B12 + UX3 (M10): active i18n copy has zero misleading instant-save or legacy button text in zh-CN and en", async () => {
  const { GATE_MESSAGES, gt, i18n } = await loadBundle();
  const prevLocale = i18n.get();
  try {
    const keys = [
      "gate.detail.tags.subEdit",
      "gate.detail.tags.hintEdit",
      "gate.proxyTab.card1.sub",
      "gate.discard.textProxy",
    ];
    for (const key of keys) {
      assert.ok(key in GATE_MESSAGES, `key ${key} must exist`);
      i18n.set("zh-CN");
      const zh = gt(key);
      assert.doesNotMatch(zh, /即时生效|即时热生效|保存路由规则并热生效|不影响上方主表单保存状态/);
      assert.match(zh, /底部「保存」/);

      i18n.set("en");
      const en = gt(key);
      assert.doesNotMatch(en, /take effect immediately|save immediately|live hot-reload|without affecting main form/i);
      assert.match(en, /Save below/i);
    }
  } finally {
    i18n.set(prevLocale);
  }
});

test("UX2: validateProviderEndpointsForSave rejects bad-url/empty/non-http with protocol-specific bilingual message and skips groups/subscriptions", async () => {
  const { createDraftFromGateway, validateProviderEndpointsForSave, i18n } = await loadBundle();
  const prevLocale = i18n.get();
  try {
    const baseDraft = createDraftFromGateway({
      id: "anthropic-main",
      name: "Anthropic",
      entryKind: "provider",
      protocol: "anthropic-messages",
      upstreamUrl: "https://api.anthropic.com",
      authMode: "api-key",
      apiKeyConfigured: true,
      document: {
        specVersion: "1",
        name: "Anthropic",
        protocol: "anthropic-messages",
        upstreamUrl: "https://api.anthropic.com",
      },
    });

    assert.equal(validateProviderEndpointsForSave(baseDraft), null);

    // Invalid URL in zh-CN & en
    const badDraft = {
      ...baseDraft,
      endpoints: {
        ...baseDraft.endpoints,
        "anthropic-messages": { ...baseDraft.endpoints["anthropic-messages"], upstreamUrl: "bad-url" },
      },
    };
    i18n.set("zh-CN");
    const zhErr = validateProviderEndpointsForSave(badDraft);
    assert.equal(zhErr?.protocol, "anthropic-messages");
    assert.equal(zhErr?.code, "invalid_url");
    assert.match(zhErr?.message ?? "", /Anthropic.*http:\/\/.*https:\/\//);

    i18n.set("en");
    const enErr = validateProviderEndpointsForSave(badDraft);
    assert.equal(enErr?.protocol, "anthropic-messages");
    assert.match(enErr?.message ?? "", /Anthropic.*http:\/\/.*https:\/\//i);

    // Empty URL
    const emptyDraft = {
      ...baseDraft,
      endpoints: {
        ...baseDraft.endpoints,
        "anthropic-messages": { ...baseDraft.endpoints["anthropic-messages"], upstreamUrl: "   " },
      },
    };
    assert.equal(validateProviderEndpointsForSave(emptyDraft)?.code, "empty");

    // Non-http(s) scheme
    const ftpDraft = {
      ...baseDraft,
      endpoints: {
        ...baseDraft.endpoints,
        "anthropic-messages": { ...baseDraft.endpoints["anthropic-messages"], upstreamUrl: "ftp://example.com" },
      },
    };
    assert.equal(validateProviderEndpointsForSave(ftpDraft)?.code, "invalid_url");

    // Model groups & subscription providers bypass upstream URL validation
    assert.equal(validateProviderEndpointsForSave({ ...badDraft, entryKind: "group" }), null);
    assert.equal(validateProviderEndpointsForSave({ ...badDraft, authMode: "subscription" }), null);
  } finally {
    i18n.set(prevLocale);
  }
});

test("W16-M12: disabled protocol with invalid URL is caught, discardable, and backend details map to protocol without leaking raw URL", async () => {
  const {
    createDraftFromGateway,
    discardDisabledEndpointDraft,
    parseBackendProviderEndpointUrlError,
    validateProviderEndpointsForSave,
    i18n,
  } = await loadBundle();
  const prevLocale = i18n.get();
  i18n.set("zh-CN");
  try {
    const baseDraft = createDraftFromGateway({
      id: "multi-gw",
      name: "Multi",
      entryKind: "provider",
      protocol: "openai-chat",
      upstreamUrl: "https://api.example.com/v1",
      authMode: "api-key",
      apiKeyConfigured: true,
      document: {
        specVersion: "1",
        name: "Multi",
        protocol: "openai-chat",
        upstreamUrl: "https://api.example.com/v1",
      },
    });
    // Positive: disabled endpoint with query string is flagged on that protocol, and discarding clears it while keeping primary intact
    const withBadDisabled = {
      ...baseDraft,
      endpoints: {
        ...baseDraft.endpoints,
        "openai-responses": { ...baseDraft.endpoints["openai-responses"], enabled: false, upstreamUrl: "https://api.example.com/v1?bad=1" },
      },
    };
    const err = validateProviderEndpointsForSave(withBadDisabled);
    assert.equal(err?.protocol, "openai-responses");
    assert.equal(err?.disabled, true);
    const cleaned = discardDisabledEndpointDraft(withBadDisabled, "openai-responses");
    assert.equal(cleaned.endpoints["openai-responses"].upstreamUrl, "");
    assert.equal(cleaned.endpoints["openai-chat"].upstreamUrl, "https://api.example.com/v1");
    assert.equal(validateProviderEndpointsForSave(cleaned), null);

    // Boundary 1: valid disabled endpoint passes and stays preserved
    const withValidDisabled = {
      ...baseDraft,
      endpoints: {
        ...baseDraft.endpoints,
        "openai-responses": { ...baseDraft.endpoints["openai-responses"], enabled: false, upstreamUrl: "https://api.example.com/responses" },
      },
    };
    assert.equal(validateProviderEndpointsForSave(withValidDisabled), null);

    // Boundary 2: credentials in URL rejected & backend details={field:"upstreamUrl",protocol} maps cleanly without echoing URL
    const credDraft = {
      ...baseDraft,
      endpoints: {
        ...baseDraft.endpoints,
        "openai-chat": { ...baseDraft.endpoints["openai-chat"], upstreamUrl: "https://user:secret@api.example.com/v1" },
      },
    };
    const credErr = validateProviderEndpointsForSave(credDraft);
    assert.equal(credErr?.protocol, "openai-chat");
    assert.doesNotMatch(credErr?.message ?? "", /secret/);
    const backendMapped = parseBackendProviderEndpointUrlError(
      { code: "INVALID_ARGUMENT", message: "bad", details: { field: "upstreamUrl", protocol: "openai-responses" } },
      withBadDisabled,
    );
    assert.equal(backendMapped?.protocol, "openai-responses");
    assert.equal(backendMapped?.disabled, true);
  } finally {
    i18n.set(prevLocale);
  }
});

test("B02a + B03 + B07 (DOM): ProxyTabView blocks save when routing failed to load, resets cleanly on resetSeq, and freezes mutations while saving", async () => {
  const {
    EMPTY_NETWORK_ROUTING,
    PaperToastProvider,
    ProxyTabView,
    UiBridgeProvider,
    i18n,
  } = await loadBundle();
  const prevLocale = i18n.get();
  i18n.set("zh-CN");
  try {
    await withFakeDom(async ({ container }) => {
      let resolveSave;
      const { bridge, calls } = makeBridge((method, params) => {
        if (method === "gateway.network.kernel.status") return { installed: false, pinnedVersion: "v1.0.0" };
        if (method === "gateway.network.routing.save") {
          return new Promise((resolve) => {
            resolveSave = () => resolve({ ...params.config, listenPort: params.listenPort });
          });
        }
        if (method === "gateway.status") return { running: true, port: 18322, actualPort: 18322, configuredPort: 18322, activeLeases: 0, inFlight: 0 };
        return {};
      });
      const root = createRoot(container);
      const baseProps = {
        active: true,
        revealActive: true,
        secretResetTick: 0,
        resetSeq: 0,
        proxyStatus: { running: true, port: 18321, actualPort: 18321, configuredPort: 18321, activeLeases: 0, inFlight: 0 },
        routing: {
          ...EMPTY_NETWORK_ROUTING,
          marketMirrorUrl: "https://mirror.example.com/market",
          nodes: [{ id: "n1", name: "Node 1", protocol: "http", host: "127.0.0.1", port: 7890, hasAuth: false, enabled: true }],
        },
        routingLoaded: false,
        routingError: "daemon unreachable",
        egressPresets: [],
        gateways: [],
        nodeTags: {},
        onProxyStatusChange: () => {},
        onRoutingSaved: () => {},
        onJumpProvider: () => {},
        onDirtyChange: () => {},
      };
      let retried = 0;

      const renderProxy = async (overrides = {}) => {
        await act(async () => {
          root.render(
            createElement(
              UiBridgeProvider,
              { bridge, scrollbars: "native" },
              createElement(
                PaperToastProvider,
                null,
                createElement(ProxyTabView, {
                  ...baseProps,
                  onRetryRouting: () => { retried += 1; },
                  ...overrides,
                }),
              ),
            ),
          );
          await flush();
        });
      };

      try {
        // B02a: routingLoaded=false -> error notice + retry button + disabled mutation controls & PageSaveBar
        await renderProxy({ routingLoaded: false });
        const retryBtn = container.findAll((el) => el.getAttribute("data-action") === "error-retry")[0];
        assert.ok(retryBtn, "Retry button must render when routing failed to load");
        const addBtn = container.findAll((el) => el.getAttribute("data-action") === "add-proxy-node")[0];
        assert.equal(addBtn.disabled, true, "Add node button must be disabled before routing loads");
        const portInput = container.findAll((el) => el.id === "gate-listen-port")[0];
        assert.equal(portInput.disabled, true, "Port input must be disabled before routing loads");
        const saveBtn = container.findAll((el) => el.getAttribute("data-action") === "page-save")[0];
        assert.equal(saveBtn.disabled, true, "PageSaveBar save must be disabled when routingLoaded=false");
        await act(async () => { reactProps(retryBtn).onClick(); });
        assert.equal(retried, 1);

        // Once routingLoaded=true -> edit port, then trigger B03 resetSeq -> port & dirty reset cleanly!
        let dirtyReported = false;
        await renderProxy({ routingLoaded: true, onDirtyChange: (d) => { dirtyReported = d; } });
        const livePortInput = container.findAll((el) => el.id === "gate-listen-port")[0];
        assert.equal(livePortInput.disabled, false);
        await act(async () => {
          reactProps(livePortInput).onChange({ target: { value: "18322" } });
          await flush();
        });
        assert.equal(dirtyReported, true);
        assert.equal(livePortInput.value, "18322");

        await renderProxy({ routingLoaded: true, resetSeq: 1, onDirtyChange: (d) => { dirtyReported = d; } });
        assert.equal(dirtyReported, false, "resetSeq must clear dirty state");
        assert.equal(container.findAll((el) => el.id === "gate-listen-port")[0].value, "18321", "resetSeq must revert portInput");

        // B07: edit port -> start in-flight save -> all mutating controls freeze until save resolves!
        await act(async () => {
          reactProps(container.findAll((el) => el.id === "gate-listen-port")[0]).onChange({ target: { value: "18322" } });
          await flush();
        });
        const liveSaveBtn = container.findAll((el) => el.getAttribute("data-action") === "page-save")[0];
        await act(async () => {
          reactProps(liveSaveBtn).onClick();
          await flush();
        });
        const saveCall = calls.find((c) => c.method === "gateway.network.routing.save");
        assert.ok(saveCall, "save RPC should be in flight");
        assert.equal(saveCall.params.config.marketMirrorUrl, "https://mirror.example.com/market", "B01: save payload preserves marketMirrorUrl");
        assert.equal(container.findAll((el) => el.getAttribute("data-action") === "add-proxy-node")[0].disabled, true, "B07: Add node frozen during save");
        assert.equal(container.findAll((el) => el.id === "gate-listen-port")[0].disabled, true, "B07: Port input frozen during save");
        const deleteBtn = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("删除"))[0];
        assert.equal(deleteBtn.disabled, true, "B07: Node delete frozen during save");

        await act(async () => {
          resolveSave();
          await flush();
        });
        assert.equal(container.findAll((el) => el.getAttribute("data-action") === "add-proxy-node")[0].disabled, false, "controls re-enable after save");
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  } finally {
    i18n.set(prevLocale);
  }
});

test("UX2 (DOM): GatewayDetail blocks save with bad-url, stays 0 RPC, and marks URL field & PageSaveBar error", async () => {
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
    await withFakeDom(async ({ container }) => {
      const { bridge } = makeBridge();
      const selected = {
        id: "anthropic-flagship",
        name: "Anthropic 旗舰通道",
        entryKind: "provider",
        protocol: "anthropic-messages",
        upstreamUrl: "https://api.anthropic.com",
        authMode: "api-key",
        apiKeyConfigured: true,
        userTags: [],
        document: {
          specVersion: "1",
          name: "Anthropic 旗舰通道",
          protocol: "anthropic-messages",
          upstreamUrl: "https://api.anthropic.com",
        },
      };
      const baseDraft = createDraftFromGateway(selected, "provider");
      const badDraft = {
        ...baseDraft,
        name: "Anthropic Edited",
        upstreamUrl: "bad-url",
        endpoints: {
          ...baseDraft.endpoints,
          "anthropic-messages": { ...baseDraft.endpoints["anthropic-messages"], upstreamUrl: "bad-url" },
        },
      };
      let saveCalls = 0;
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(
              UiBridgeProvider,
              { bridge, scrollbars: "native" },
              createElement(
                PaperToastProvider,
                null,
                createElement(GatewayDetail, {
                  active: true,
                  secretResetTick: 0,
                  editorKey: "ed-1",
                  creating: false,
                  selected,
                  allGateways: [selected],
                  allUserTags: [],
                  draft: badDraft,
                  dirty: true,
                  sectionDirty: {
                    connBasic: true, connAuth: false, proxy: false, models: true, headers: false, tags: false,
                    groupBasic: false, groupRoutes: false, groupFailover: false,
                  },
                  draftChangeToken: 1,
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
            ),
          );
          await flush();
        });

        const saveBtn = container.findAll((el) => el.getAttribute("data-action") === "page-save")[0];
        assert.ok(saveBtn);
        await act(async () => {
          reactProps(saveBtn).onClick();
          await flush();
        });

        assert.equal(saveCalls, 0, "invalid upstream URL must block save RPC");
        const urlInput = container.findAll(
          (el) => el.name === "upstreamUrl-anthropic-messages" || el.getAttribute("name") === "upstreamUrl-anthropic-messages",
        )[0];
        assert.ok(urlInput);
        assert.equal(urlInput.getAttribute("aria-invalid"), "true", "offending URL input must be marked aria-invalid");
        const saveBar = container.findAll((el) => el.getAttribute("data-page-save-bar") === "true")[0];
        assert.equal(saveBar.getAttribute("data-has-error"), "true", "PageSaveBar must reflect field error");
        assert.match(saveBar.textContent, /Anthropic.*http:\/\/.*https:\/\//);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  } finally {
    i18n.set(prevLocale);
  }
});

test("B03 (static): GatewayApp isolates Proxy discard confirmation from provider discard state", () => {
  const src = readFileSync(fileURLToPath(new URL("../ui/src/GatewayApp.tsx", import.meta.url)), "utf8");
  assert.match(src, /pendingProxyDiscard/);
  assert.match(src, /setProxyResetSeq/);
  assert.match(src, /resetSeq=\{proxyResetSeq\}/);
  assert.doesNotMatch(src, /ctrl\.requestDiscard\(\(\) => \{\s*setProxyDirty\(false\)/);
});

test("AD (DOM): unsaved nodes show save-first probe hints, bottom save bar prompts, and four-part SOCKS5 maps to socks5h", async () => {
  const {
    EMPTY_NETWORK_ROUTING,
    PaperToastProvider,
    ProxyTabView,
    UiBridgeProvider,
    fourPartProtocolOption,
    fourPartProtocolValue,
    GATE_MESSAGES,
    gt,
    i18n,
  } = await loadBundle();
  const { useUiBridge } = await import("@hikoo-core/ai-weaver-ui/react");
  void useUiBridge;
  const prevLocale = i18n.get();
  i18n.set("zh-CN");
  try {
    // Copy keys exist in both languages and never reuse the routing-rules dirty hint.
    for (const key of ["gate.proxyTab.probeNeedSave", "gate.proxyTab.probeAllUnsaved", "gate.proxyTab.saveBarUnsavedNodes", "gate.proxyTab.fourPartProtoSocks5"]) {
      assert.ok(key in GATE_MESSAGES, `${key} must exist`);
      i18n.set("zh-CN");
      assert.match(gt(key, { count: 1 }), /保存|远程 DNS/);
      i18n.set("en");
      assert.ok(gt(key, { count: 1 }).length > 0);
    }
    i18n.set("zh-CN");
    assert.match(gt("gate.proxyTab.probeNeedSave"), /页面底部保存/);
    assert.doesNotMatch(gt("gate.proxyTab.probeNeedSave"), /路由规则有未保存修改/);
    i18n.set("en");
    assert.match(gt("gate.proxyTab.probeNeedSave"), /Save at the bottom/);

    await withFakeDom(async ({ container }) => {
      const { bridge } = makeBridge((method) => {
        if (method === "gateway.network.kernel.status") return { installed: true, pinnedVersion: "v1.0.0" };
        return {};
      });
      const root = createRoot(container);
      const baseProps = {
        active: true,
        revealActive: true,
        secretResetTick: 0,
        resetSeq: 0,
        proxyStatus: { running: true, port: 18321, actualPort: 18321, configuredPort: 18321, activeLeases: 0, inFlight: 0 },
        routing: {
          ...EMPTY_NETWORK_ROUTING,
          nodes: [{ id: "n-saved", name: "Saved Node", protocol: "http", host: "127.0.0.1", port: 7890, hasAuth: false, enabled: true }],
        },
        routingLoaded: true,
        egressPresets: [],
        gateways: [],
        nodeTags: {},
        onProxyStatusChange: () => {},
        onRoutingSaved: () => {},
        onJumpProvider: () => {},
        onDirtyChange: () => {},
      };
      const renderProxy = async (overrides = {}) => {
        await act(async () => {
          root.render(
            createElement(
              UiBridgeProvider,
              { bridge, scrollbars: "native" },
              createElement(PaperToastProvider, null, createElement(ProxyTabView, { ...baseProps, ...overrides })),
            ),
          );
          await flush();
        });
      };
      try {
        await renderProxy();
        // Saved-only routing: probe-all enabled with no save-first title.
        let probeAll = container.findAll((el) => el.getAttribute("data-action") === "probe-all-nodes")[0];
        assert.ok(probeAll);
        assert.equal(probeAll.disabled, false);
        assert.ok(!probeAll.getAttribute("title"), "no hint needed when all nodes are saved");

        // Add a node via the editor dialog (draft state, not yet saved).
        const addBtn = container.findAll((el) => el.getAttribute("data-action") === "add-proxy-node")[0];
        await act(async () => {
          reactProps(addBtn).onClick({ currentTarget: addBtn });
          await flush();
        });
        const doc = container.ownerDocument;
        const nameInput = doc.body.findAll((el) => el.id && el.id.endsWith("-node-name"))[0];
        const urlInput = doc.body.findAll((el) => el.id && el.id.endsWith("-node-url"))[0];
        assert.ok(nameInput && urlInput, "node editor dialog must render");
        await act(async () => {
          reactProps(nameInput).onChange({ target: { value: "Draft SOCKS" } });
          reactProps(urlInput).onChange({ target: { value: "198.51.100.10:1080:user:pass" } });
          await flush();
        });
        // Four-part default protocol control offers HTTP and SOCKS5 (remote DNS).
        const segButtons = doc.body.findAll((el) => el.tagName === "BUTTON" && (el.textContent === "HTTP" || el.textContent.includes("SOCKS5")));
        assert.ok(segButtons.some((el) => (el.textContent || "").includes("SOCKS5")), "four-part protocol segmented control must include SOCKS5");
        const socksBtn = segButtons.find((el) => (el.textContent || "").includes("SOCKS5"));
        await act(async () => {
          reactProps(socksBtn)?.onClick?.();
          await flush();
        });
        const saveNodeBtn = doc.body.findAll((el) => el.getAttribute("data-action") === "save-proxy-node")[0];
        assert.ok(saveNodeBtn);
        await act(async () => {
          reactProps(saveNodeBtn).onClick();
          await flush();
        });

        // Draft node is listed, probe buttons are disabled with the dedicated save-first hint.
        probeAll = container.findAll((el) => el.getAttribute("data-action") === "probe-all-nodes")[0];
        assert.equal(probeAll.disabled, true, "probe-all disabled while an unsaved node exists");
        assert.match(probeAll.getAttribute("title") || "", /保存/);
        assert.doesNotMatch(probeAll.getAttribute("title") || "", /路由规则有未保存修改/);
        const probeButtons = container.findAll((el) => el.tagName === "BUTTON" && el.textContent === "测延迟");
        assert.equal(probeButtons.length, 2, "saved + draft node probe buttons must render");
        const draftProbe = probeButtons.find((el) => el.disabled);
        assert.ok(draftProbe, "draft node probe button must be disabled");
        assert.match(draftProbe.getAttribute("title") || "", /页面底部保存/);
        assert.doesNotMatch(draftProbe.getAttribute("title") || "", /路由规则有未保存修改/);
        const savedProbe = probeButtons.find((el) => !el.disabled);
        assert.ok(savedProbe, "saved node probe button stays enabled");
        assert.ok(!savedProbe.getAttribute("title"), "saved node probe has no save-first hint");

        // Bottom save bar clearly flags the pending node save.
        const saveBar = container.findAll((el) => el.getAttribute("data-page-save-bar") === "true")[0];
        assert.ok(saveBar);
        assert.equal(saveBar.getAttribute("data-dirty"), "true");
        assert.match(saveBar.textContent, /待保存/);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });

    // Protocol mapping helpers: SOCKS5 option -> socks5h, legacy socks5 still readable as SOCKS5.
    assert.equal(fourPartProtocolValue("socks5"), "socks5h");
    assert.equal(fourPartProtocolValue("http"), "http");
    assert.equal(fourPartProtocolOption("socks5"), "socks5");
    assert.equal(fourPartProtocolOption("socks5h"), "socks5");
    assert.equal(fourPartProtocolOption("http"), "http");
  } finally {
    i18n.set(prevLocale);
  }
});

test("Wave B M1 + M7 (DOM): clean saved GatewayDetail stabilizes without render loop and createExiting blocks save", async () => {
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
    await withFakeDom(async ({ container }) => {
      const { bridge } = makeBridge();
      const selected = {
        id: "anthropic-clean",
        name: "Anthropic Clean",
        entryKind: "provider",
        protocol: "anthropic-messages",
        upstreamUrl: "https://api.anthropic.com",
        authMode: "api-key",
        apiKeyConfigured: true,
        userTags: [],
        document: {
          specVersion: "1",
          name: "Anthropic Clean",
          protocol: "anthropic-messages",
          upstreamUrl: "https://api.anthropic.com",
        },
      };
      const baseDraft = createDraftFromGateway(selected, "provider");
      const cleanSectionDirty = {
        connBasic: false, connAuth: false, proxy: false, models: false, headers: false, tags: false,
        groupBasic: false, groupRoutes: false, groupFailover: false,
      };
      let commits = 0;
      let saveCalls = 0;
      const root = createRoot(container);
      const makeDetailProps = (overrides = {}) => ({
        active: true,
        secretResetTick: 0,
        editorKey: "ed-clean",
        creating: false,
        createExiting: false,
        selected,
        allGateways: [selected],
        allUserTags: [],
        draft: baseDraft,
        dirty: false,
        sectionDirty: cleanSectionDirty,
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
        ...overrides,
      });
      const renderTree = async (overrides = {}) => {
        await act(async () => {
          root.render(
            createElement(
              UiBridgeProvider,
              { bridge, scrollbars: "native" },
              createElement(
                PaperToastProvider,
                null,
                createElement(
                  Profiler,
                  { id: "gw-clean", onRender: () => { commits += 1; } },
                  createElement(GatewayDetail, makeDetailProps(overrides)),
                ),
              ),
            ),
          );
          await flush();
        });
      };
      try {
        // M1: clean saved provider opens stably with zero update loop
        await renderTree();
        assert.ok(commits <= 4, `clean saved GatewayDetail must stabilize (commits=${commits})`);
        const beforeRerender = commits;
        await renderTree();
        assert.ok(commits - beforeRerender <= 2, "no-change re-render stays stable");

        // M7: createExiting disables PageSaveBar, marks shell inert, and yields 0 save calls
        const createDraft = { ...baseDraft, id: "new-provider" };
        await renderTree({
          creating: true,
          createExiting: true,
          selected: undefined,
          allGateways: [],
          draft: createDraft,
          dirty: true,
        });
        const saveBtn = container.findAll((el) => el.getAttribute("data-action") === "page-save")[0];
        assert.ok(saveBtn, "create save button should exist");
        assert.equal(saveBtn.disabled, true, "save button must be disabled while createExiting=true");
        const editorEl = container.findAll((el) => el.id === "gateway-editor")[0];
        assert.equal(editorEl?.inert, true, "exiting create shell must be inert");
        await act(async () => {
          reactProps(saveBtn).onClick?.();
          await flush();
        });
        assert.equal(saveCalls, 0, "clicking save while createExiting=true must trigger 0 saves");
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  } finally {
    i18n.set(prevLocale);
  }
});

test("Wave B M4 + M5 (DOM): ExternalConfigDialog requires ConfirmDialog on remove; UsageBudgetDrawer guards baseline, late responses, and integer tokens", async () => {
  const {
    ExternalConfigDialog,
    PaperToastProvider,
    UiBridgeProvider,
    UsageBudgetDrawer,
    i18n,
  } = await loadBundle();
  const prevLocale = i18n.get();
  i18n.set("zh-CN");
  try {
    await withFakeDom(async ({ container }) => {
      let resolveBudgetGet;
      const { bridge, calls } = makeBridge((method) => {
        if (method === "gateways.externalConfig.list") {
          return {
            path: "/tmp/ext.json",
            managedEntries: [{ id: "demo-model", protocol: "openai-chat", url: "http://127.0.0.1:18321/v1" }],
          };
        }
        if (method === "gateways.externalConfig.preview") {
          return { path: "/tmp/ext.json", managedEntries: [{ id: "demo-model", protocol: "openai-chat", url: "http://127.0.0.1:18321/v1" }], json: "{}" };
        }
        if (method === "gateway.usage.budget.get") {
          return new Promise((resolve) => {
            resolveBudgetGet = resolve;
          });
        }
        return {};
      });
      const root = createRoot(container);
      const doc = container.ownerDocument;
      try {
        // M4: ExternalConfigDialog remove asks ConfirmDialog; Cancel performs 0 writes
        await act(async () => {
          root.render(
            createElement(
              UiBridgeProvider,
              { bridge, scrollbars: "native" },
              createElement(
                PaperToastProvider,
                null,
                createElement(ExternalConfigDialog, {
                  open: true,
                  groupId: "grp-1",
                  groupName: "Group 1",
                  keys: [{ id: "k1", name: "Key 1", prefix: "hk_1", enabled: true, createdAt: "2026-01-01T00:00:00Z" }],
                  availableModels: ["demo-model"],
                  onClose: () => {},
                  onCreateDefaultKey: async () => null,
                  onJumpPortConfig: () => {},
                  onStatus: () => {},
                }),
              ),
            ),
          );
          await flush();
        });
        const removeBtn = doc.body.findAll((el) => el.tagName === "BUTTON" && el.textContent === "移除")[0];
        assert.ok(removeBtn, "Remove button must render for managed external config entry");
        await act(async () => {
          reactProps(removeBtn).onClick();
          await flush();
        });
        assert.equal(
          calls.filter((c) => c.method === "gateways.externalConfig.remove").length,
          0,
          "clicking Remove must not invoke remove RPC before confirmation",
        );
        const confirmDialog = doc.body.findAll((el) => el.getAttribute("role") === "alertdialog")[0];
        assert.ok(confirmDialog, "ConfirmDialog must open on remove click");
        assert.match(confirmDialog.textContent, /demo-model/);
        const cancelConfirmBtn = confirmDialog.findAll((el) => el.tagName === "BUTTON" && el.textContent === "取消")[0];
        await act(async () => {
          reactProps(cancelConfirmBtn).onClick();
          await flush();
        });
        assert.equal(
          calls.filter((c) => c.method === "gateways.externalConfig.remove").length,
          0,
          "cancelling ConfirmDialog must perform 0 remove RPCs",
        );

        // M5: UsageBudgetDrawer disables save without baseline, keeps user edits on late budget.get, rejects decimal tokens
        await act(async () => {
          root.render(
            createElement(
              UiBridgeProvider,
              { bridge, scrollbars: "native" },
              createElement(
                PaperToastProvider,
                null,
                createElement(UsageBudgetDrawer, {
                  open: true,
                  status: undefined,
                  onClose: () => {},
                  onSaved: () => {},
                }),
              ),
            ),
          );
          await flush();
        });
        const saveBudgetBtn = doc.body.findAll((el) => el.getAttribute("data-action") === "save-budget")[0];
        assert.ok(saveBudgetBtn);
        assert.equal(saveBudgetBtn.disabled, true, "Save budget must stay disabled before baseline loads");
        const dusdInput = doc.body.findAll((el) => el.id && el.id.endsWith("-dusd"))[0];
        const dtokInput = doc.body.findAll((el) => el.id && el.id.endsWith("-dtok"))[0];
        await act(async () => {
          reactProps(dusdInput).onChange({ target: { value: "99" } });
          await flush();
        });
        await act(async () => {
          resolveBudgetGet({ dailyUsd: 10, monthlyUsd: 200, dailyTokens: 5000, monthlyTokens: null });
          await flush();
        });
        assert.equal(dusdInput.value, "99", "late budget.get must not overwrite user-edited dailyUsd");
        assert.equal(dtokInput.value, "5000", "untouched dailyTokens still hydrates from budget.get");
        assert.equal(doc.body.findAll((el) => el.getAttribute("data-action") === "save-budget")[0].disabled, false);

        // Decimal token input must be rejected (0 save RPC)
        await act(async () => {
          reactProps(dtokInput).onChange({ target: { value: "12.5" } });
          await flush();
        });
        await act(async () => {
          reactProps(doc.body.findAll((el) => el.getAttribute("data-action") === "save-budget")[0]).onClick();
          await flush();
        });
        assert.equal(
          calls.filter((c) => c.method === "gateway.usage.budget.save").length,
          0,
          "decimal token cap must be rejected before RPC",
        );
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  } finally {
    i18n.set(prevLocale);
  }
});
