import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { build as esbuild } from "esbuild";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const UI_SRC_DIR = join(TEST_DIR, "..", "ui", "src");

async function loadUiBundle() {
  const tmp = await mkdtemp(join(tmpdir(), "gate-w4-ui-"));
  const outfile = join(tmp, "bundle.cjs");
  const require = createRequire(import.meta.url);
  const reactRoot = dirname(require.resolve("react/package.json"));
  const reactDomRoot = dirname(require.resolve("react-dom/package.json"));
  await esbuild({
    bundle: true,
    format: "cjs",
    platform: "node",
    outfile,
    jsx: "automatic",
    logLevel: "silent",
    alias: { react: reactRoot, "react-dom": reactDomRoot },
    define: { "process.env.NODE_ENV": '"development"' },
    stdin: {
      resolveDir: UI_SRC_DIR,
      loader: "tsx",
      contents: `
        import React, { act } from "react";
        import { createRoot } from "react-dom/client";
        export { React, act, createRoot };
        export { i18n } from "@hikoo-core/ai-weaver-ui";
        export { PaperToastProvider, UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";
        export { GATE_MESSAGES, gt } from "./i18n.ts";
        export {
          EMPTY_NETWORK_ROUTING,
          resolvePastedInputValue,
          splitProxyUrlCredentials,
        } from "./network-types.ts";
        export {
          EMPTY_NODE_DRAFT,
          applyFourPartProtocolChange,
          applyNodeUrlInputChange,
          commitNodeUrlCredentials,
        } from "./proxy-import-i18n.ts";
        export { buildGatewayPayload, createDraftFromGateway } from "./gateway-draft.ts";
        export { buildExportSnippet } from "./export-snippet.ts";
        export {
          EXPORT_KEY_PROBE_FINISHED_EVENT,
          INITIAL_EXPORT_PROBE_STATE,
          applyExportProbeFinishedEvent,
          applyExportProbeRpcError,
          applyExportProbeRpcResult,
          beginExportProbeState,
          collectGroupModelIds,
          formatProbeResultPresentation,
          resolveExportDefaultModel,
        } from "./external-config-model.ts";
        export { ProxyTabView } from "./components/ProxyTabView.tsx";
        export { GroupExportKeysSection } from "./components/GroupExportKeysSection.tsx";
        export { ModelGroupExportTabPanel } from "./components/ModelGroupStatusStrip.tsx";
        export { ExternalConfigDialog } from "./components/ExternalConfigDialog.tsx";
      `,
    },
  });
  return { mod: require(outfile), cleanup: () => rm(tmp, { recursive: true, force: true }) };
}

function createFakeDom(t) {
  const OrigMessageChannel = globalThis.MessageChannel;
  const openChannels = [];
  globalThis.MessageChannel = class TrackedMessageChannel extends OrigMessageChannel {
    constructor() { super(); openChannels.push(this); }
  };
  t.after(() => {
    for (const ch of openChannels) { ch.port1.close(); ch.port2.close(); }
    globalThis.MessageChannel = OrigMessageChannel;
  });

  class FakeNode {
    constructor(nodeType, nodeName, ownerDocument, text = "") {
      this.nodeType = nodeType; this.nodeName = nodeName; this.ownerDocument = ownerDocument;
      this.parentNode = null; this.childNodes = []; this._text = text;
    }
    get firstChild() { return this.childNodes[0] ?? null; }
    get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
    get nextSibling() { if (!this.parentNode) return null; const i = this.parentNode.childNodes.indexOf(this); return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null; }
    get previousSibling() { if (!this.parentNode) return null; const i = this.parentNode.childNodes.indexOf(this); return i > 0 ? (this.parentNode.childNodes[i - 1] ?? null) : null; }
    get nodeValue() { return this._text; }
    set nodeValue(v) { this._text = String(v ?? ""); }
    get textContent() { return (this.nodeType === 3 || this.nodeType === 8) ? this._text : this.childNodes.map((c) => c.textContent).join(""); }
    set textContent(v) { if (this.nodeType === 3 || this.nodeType === 8) { this._text = String(v ?? ""); return; } for (const c of this.childNodes) c.parentNode = null; this.childNodes = []; if (v) this.appendChild(new FakeNode(3, "#text", this.ownerDocument, String(v))); }
    appendChild(child) { if (child.parentNode) child.parentNode.removeChild(child); child.parentNode = this; this.childNodes.push(child); return child; }
    insertBefore(child, ref) { if (!ref) return this.appendChild(child); if (child.parentNode) child.parentNode.removeChild(child); const i = this.childNodes.indexOf(ref); child.parentNode = this; if (i < 0) this.childNodes.push(child); else this.childNodes.splice(i, 0, child); return child; }
    removeChild(child) { const i = this.childNodes.indexOf(child); if (i >= 0) this.childNodes.splice(i, 1); child.parentNode = null; return child; }
    contains(other) { let cur = other; while (cur) { if (cur === this) return true; cur = cur.parentNode; } return false; }
  }
  class FakeElement extends FakeNode {
    constructor(tagName, ownerDocument, ns) {
      super(1, tagName.toUpperCase(), ownerDocument);
      this.tagName = tagName.toUpperCase(); this.namespaceURI = ns || "http://www.w3.org/1999/xhtml";
      this.attributes = new Map(); this.style = { setProperty(k, v) { this[k] = String(v); }, removeProperty(k) { delete this[k]; } };
      this.dataset = {}; this._value = ""; this.checked = false; this.disabled = false; this.inert = false;
      this.selectionStart = null; this.selectionEnd = null; this._listeners = new Map();
    }
    get value() { return this._value; }
    set value(v) { this._value = String(v ?? ""); }
    get children() { return this.childNodes.filter((n) => n instanceof FakeElement); }
    get isConnected() { let cur = this; while (cur) { if (cur === this.ownerDocument) return true; cur = cur.parentNode; } return false; }
    get id() { return this.attributes.get("id") ?? ""; }
    set id(v) { this.attributes.set("id", String(v)); }
    get className() { return this.attributes.get("class") ?? ""; }
    set className(v) { this.attributes.set("class", String(v)); }
    get classList() {
      const read = () => new Set((this.attributes.get("class") ?? "").split(/\s+/).filter(Boolean));
      const write = (s) => { if (!s.size) this.attributes.delete("class"); else this.attributes.set("class", [...s].join(" ")); };
      return { contains: (n) => read().has(n), add: (...ns) => { const s = read(); ns.forEach((n) => n && s.add(n)); write(s); }, remove: (...ns) => { const s = read(); ns.forEach((n) => s.delete(n)); write(s); } };
    }
    setAttribute(name, val) { this.attributes.set(name, String(val)); if (name === "disabled") this.disabled = true; if (name === "hidden") this.hidden = true; if (name === "inert") this.inert = true; }
    removeAttribute(name) { this.attributes.delete(name); if (name === "disabled") this.disabled = false; if (name === "hidden") this.hidden = false; if (name === "inert") this.inert = false; }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    hasAttribute(name) { return this.attributes.has(name); }
    closest(sel) { let cur = this; while (cur instanceof FakeElement) { if (sel.includes("hidden") && cur.hasAttribute("hidden")) return cur; if (sel.includes("inert") && cur.hasAttribute("inert")) return cur; cur = cur.parentNode; } return null; }
    addEventListener(type, fn) { let s = this._listeners.get(type); if (!s) { s = new Set(); this._listeners.set(type, s); } s.add(fn); }
    removeEventListener(type, fn) { this._listeners.get(type)?.delete(fn); }
    dispatchEvent() { return true; }
    focus() {}
    blur() {}
    scrollIntoView() {}
    getBoundingClientRect() { return { top: 0, left: 0, bottom: 20, right: 100, width: 100, height: 20 }; }
    findAll(pred) { const out = []; const walk = (n) => { for (const c of n.childNodes) { if (c instanceof FakeElement) { if (pred(c)) out.push(c); walk(c); } } }; walk(this); return out; }
    querySelectorAll(sel) { return this.findAll((el) => el.tagName === sel.toUpperCase()); }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  }
  class FakeDocument extends FakeNode {
    constructor() {
      super(9, "#document", null);
      this.documentElement = new FakeElement("html", this);
      this.body = new FakeElement("body", this);
      this.documentElement.appendChild(this.body);
      this.appendChild(this.documentElement);
      this.activeElement = this.body;
    }
    createElement(tag) { return new FakeElement(tag, this); }
    createElementNS(ns, tag) { return new FakeElement(tag, this, ns); }
    createTextNode(txt) { return new FakeNode(3, "#text", this, String(txt)); }
    createComment(txt) { return new FakeNode(8, "#comment", this, String(txt)); }
    addEventListener() {}
    removeEventListener() {}
    querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  }

  const copied = [];
  const doc = new FakeDocument();
  const intervals = new Set();
  const timeouts = new Set();
  const win = {
    document: doc, Node: FakeNode, Element: FakeElement, HTMLElement: FakeElement,
    HTMLInputElement: FakeElement, HTMLTextAreaElement: FakeElement, HTMLSelectElement: FakeElement,
    HTMLButtonElement: FakeElement, HTMLIFrameElement: FakeElement, SVGElement: FakeElement,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame: (cb) => { const h = setTimeout(() => cb(Date.now()), 0); h.unref?.(); timeouts.add(h); return h; },
    cancelAnimationFrame: (id) => { clearTimeout(id); timeouts.delete(id); },
    setTimeout: (fn, ms, ...args) => { const h = setTimeout(fn, ms, ...args); h.unref?.(); timeouts.add(h); return h; },
    clearTimeout: (id) => { clearTimeout(id); timeouts.delete(id); },
    setInterval: (fn, ms, ...args) => { const h = setInterval(fn, ms, ...args); h.unref?.(); intervals.add(h); return h; },
    clearInterval: (id) => { clearInterval(id); intervals.delete(id); },
    addEventListener() {}, removeEventListener() {},
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    innerWidth: 1280, innerHeight: 860,
  };
  doc.defaultView = win;
  const prevGlobals = new Map();
  const assigned = {
    window: win, document: doc, Node: FakeNode, Element: FakeElement, HTMLElement: FakeElement,
    HTMLInputElement: FakeElement, HTMLTextAreaElement: FakeElement, HTMLSelectElement: FakeElement,
    HTMLButtonElement: FakeElement, HTMLIFrameElement: FakeElement, SVGElement: FakeElement, IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: win.requestAnimationFrame, cancelAnimationFrame: win.cancelAnimationFrame,
    matchMedia: win.matchMedia,
    navigator: { clipboard: { writeText: async (txt) => { copied.push(txt); } } },
  };
  for (const [k, v] of Object.entries(assigned)) {
    prevGlobals.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }
  t.after(() => {
    for (const h of intervals) clearInterval(h);
    for (const h of timeouts) clearTimeout(h);
    for (const [k, d] of prevGlobals.entries()) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete globalThis[k];
    }
  });
  const reactProps = (el) => {
    const k = Object.keys(el).find((key) => key.startsWith("__reactProps$"));
    return k ? el[k] : null;
  };
  return { doc, copied, reactProps, activeIntervalCount: () => intervals.size };
}

test("W4-05: typing four-part proxy URL preserves full characters; splits only on paste, blur, or confirm (colon password, IPv6, socks5h, clear/preserve auth)", async (t) => {
  const { mod, cleanup } = await loadUiBundle();
  t.after(cleanup);

  // 1. Character-by-character typing keeps raw url intact and does not clobber password mid-entry.
  let draft = { ...mod.EMPTY_NODE_DRAFT };
  const fullTyped = "198.51.100.10:6011:demo_user:p:a:s:s";
  for (let i = 1; i <= fullTyped.length; i += 1) {
    const slice = fullTyped.slice(0, i);
    draft = mod.applyNodeUrlInputChange(draft, slice);
    assert.equal(draft.url, slice, `url must stay intact at char ${i}`);
    assert.equal(draft.proxyUsername, "");
    assert.equal(draft.proxyPassword, "");
  }
  assert.equal(draft.fourPartDetected, true);

  // Switching four-part protocol to SOCKS5 before blur preserves raw url and maps protocol to socks5h.
  draft = mod.applyFourPartProtocolChange(draft, "socks5");
  assert.equal(draft.url, fullTyped);
  assert.equal(draft.fourPartProtocol, "socks5");
  assert.equal(draft.protocol, "socks5h");

  // On blur, credentials split cleanly into cleanUrl + proxyUsername + proxyPassword (including colons!).
  const committed = mod.commitNodeUrlCredentials(draft);
  assert.equal(committed.url, "socks5h://198.51.100.10:6011");
  assert.equal(committed.protocol, "socks5h");
  assert.equal(committed.proxyUsername, "demo_user");
  assert.equal(committed.proxyPassword, "p:a:s:s");
  assert.equal(committed.clearProxyAuth, false);

  // Switching protocol after split updates cleanUrl scheme cleanly.
  const backToHttp = mod.applyFourPartProtocolChange(committed, "http");
  assert.equal(backToHttp.url, "http://198.51.100.10:6011");
  assert.equal(backToHttp.protocol, "http");

  // IPv6 four-part commit works accurately.
  const ipv6Commit = mod.commitNodeUrlCredentials(
    mod.EMPTY_NODE_DRAFT,
    "[2001:db8::1]:6011:ipv6_user:sec:ret:99",
  );
  assert.equal(ipv6Commit.url, "http://[2001:db8::1]:6011");
  assert.equal(ipv6Commit.host, "2001:db8::1");
  assert.equal(ipv6Commit.port, "6011");
  assert.equal(ipv6Commit.proxyUsername, "ipv6_user");
  assert.equal(ipv6Commit.proxyPassword, "sec:ret:99");

  // Legacy custom provider proxy: buildGatewayPayload splits unblurred four-part URL so plaintext never hits document.proxy.url.
  const providerDraft = {
    ...mod.createDraftFromGateway(),
    id: "p-custom-proxy",
    upstreamUrl: "https://api.example.com/v1",
    proxyMode: "custom",
    proxyUrl: "[2001:db8::1]:6011:u1:pass:colon",
    clearProxyAuth: true,
  };
  const providerPayload = mod.buildGatewayPayload(providerDraft, undefined);
  assert.deepEqual(providerPayload.document.proxy, { mode: "custom", url: "http://[2001:db8::1]:6011" });
  assert.equal(providerPayload.proxyUsername, "u1");
  assert.equal(providerPayload.proxyPassword, "pass:colon");
  assert.equal(providerPayload.clearProxyAuth, undefined);

  // 2. DOM flow on ProxyTabView: paste splits immediately; typing stays intact until blur/confirm; existing auth preserve & clear work.
  const { doc, reactProps } = createFakeDom(t);
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = mod.createRoot(container);
  const savePayloads = [];
  const bridge = {
    invoke: async (method, params) => {
      if (method === "gateway.network.kernel.status") return { installed: true, pinnedVersion: "v1.0.0" };
      if (method === "gateway.network.routing.save") {
        savePayloads.push(params);
        return params.config;
      }
      return {};
    },
    onEvent: () => () => {},
    getPreferences: async () => ({ theme: "day", locale: "zh-CN", requireSaveConfirm: false }),
    onPreferencesChange: () => () => {},
  };
  const routing = {
    ...mod.EMPTY_NETWORK_ROUTING,
    nodes: [
      { id: "existing-auth", name: "Existing Auth", protocol: "http", host: "127.0.0.1", port: 7890, hasAuth: true, enabled: true },
    ],
  };
  try {
    await mod.act(async () => {
      root.render(
        mod.React.createElement(
          mod.UiBridgeProvider,
          { bridge, scrollbars: "native" },
          mod.React.createElement(
            mod.PaperToastProvider,
            null,
            mod.React.createElement(mod.ProxyTabView, {
              active: true,
              revealActive: true,
              secretResetTick: 0,
              proxyStatus: { running: true, port: 18321, actualPort: 18321, configuredPort: 18321, activeLeases: 0, inFlight: 0 },
              routing,
              routingLoaded: true,
              egressPresets: [],
              gateways: [],
              nodeTags: {},
              onProxyStatusChange: () => {},
              onRoutingSaved: () => {},
              onJumpProvider: () => {},
            }),
          ),
        ),
      );
    });

    // Open Add Node dialog -> type four-part address with colon password -> confirm WITHOUT blur -> verify config & nodeAuth separation
    const addBtn = container.findAll((el) => el.getAttribute("data-action") === "add-proxy-node")[0];
    await mod.act(async () => { reactProps(addBtn).onClick({ currentTarget: addBtn }); });
    const nameInput = doc.body.findAll((el) => el.id.endsWith("-node-name"))[0];
    const urlInput = doc.body.findAll((el) => el.id.endsWith("-node-url"))[0];
    await mod.act(async () => {
      reactProps(nameInput).onChange({ target: { value: "Typed Node" } });
      reactProps(urlInput).onChange({ target: { value: "198.51.100.20:6011:alice:p:1:2" } });
    });
    assert.equal(urlInput.value, "198.51.100.20:6011:alice:p:1:2", "typing must not overwrite input mid-entry");
    const socksBtn = doc.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("SOCKS5"))[0];
    await mod.act(async () => { reactProps(socksBtn).onClick(); });
    assert.equal(urlInput.value, "198.51.100.20:6011:alice:p:1:2", "protocol toggle before blur preserves typed raw input");

    // Confirm directly without blur -> splits into clean node + nodeAuth
    const confirmBtn = doc.body.findAll((el) => el.getAttribute("data-action") === "save-proxy-node")[0];
    await mod.act(async () => { await reactProps(confirmBtn).onClick(); });

    // Open Add Node again -> test paste splits immediately
    await mod.act(async () => { reactProps(addBtn).onClick({ currentTarget: addBtn }); });
    const urlInput2 = doc.body.findAll((el) => el.id.endsWith("-node-url"))[0];
    let prevented = false;
    await mod.act(async () => {
      reactProps(urlInput2).onPaste({
        clipboardData: { getData: () => "[2001:db8::2]:6012:bob:pw:colon" },
        currentTarget: urlInput2,
        preventDefault: () => { prevented = true; },
      });
    });
    assert.equal(prevented, true, "pasting four-part proxy must prevent raw paste and split immediately");
    assert.equal(urlInput2.value, "http://[2001:db8::2]:6012");
    assert.match(doc.body.textContent, /待保存|已填入凭据（保存后写入 Vault）/, "ux-4: pasted credentials show pending-save state before saving");
    const confirmBtn2 = doc.body.findAll((el) => el.getAttribute("data-action") === "save-proxy-node")[0];
    await mod.act(async () => { await reactProps(confirmBtn2).onClick(); });

    // Edit existing-auth node -> clearProxyAuth explicitly
    const editBtns = container.findAll((el) => el.tagName === "BUTTON" && el.textContent === "编辑");
    assert.ok(editBtns.length >= 1, "expected edit button for existing node");
    await mod.act(async () => { reactProps(editBtns[0]).onClick({ currentTarget: editBtns[0] }); });
    const clearCheck = doc.body.findAll(
      (el) => el.tagName === "INPUT" && (el.name === "clearProxyAuth" || el.getAttribute("name") === "clearProxyAuth"),
    )[0];
    assert.ok(clearCheck, "expected clearProxyAuth checkbox in edit dialog");
    await mod.act(async () => { reactProps(clearCheck).onChange({ target: { checked: true } }); });
    const confirmEdit = doc.body.findAll((el) => el.getAttribute("data-action") === "save-proxy-node")[0];
    await mod.act(async () => { await reactProps(confirmEdit).onClick(); });

    // Save page -> check payload has zero plaintext creds in config.nodes and exact nodeAuth entries
    const pageSave = container.findAll((el) => el.getAttribute("data-action") === "page-save")[0];
    await mod.act(async () => { await reactProps(pageSave).onClick({ preventDefault() {}, stopPropagation() {} }); });
    if (savePayloads.length === 0) {
      await mod.act(async () => { await reactProps(pageSave).onClick({ preventDefault() {}, stopPropagation() {} }); });
    }
    assert.equal(savePayloads.length, 1);
    const saved = savePayloads[0];
    assert.equal(JSON.stringify(saved.config.nodes).includes("p:1:2"), false, "password must never enter config.nodes");
    assert.equal(JSON.stringify(saved.config.nodes).includes("pw:colon"), false, "password must never enter config.nodes");
    const typedNode = saved.config.nodes.find((n) => n.name === "Typed Node");
    assert.equal(typedNode.protocol, "socks5h");
    assert.equal(typedNode.host, "198.51.100.20");
    assert.equal(typedNode.port, 6011);
    assert.deepEqual(saved.nodeAuth[typedNode.id], { username: "alice", password: "p:1:2" });
    const ipv6Node = saved.config.nodes.find((n) => n.host === "2001:db8::2");
    assert.deepEqual(saved.nodeAuth[ipv6Node.id], { username: "bob", password: "pw:colon" });
    assert.equal(saved.nodeAuth["existing-auth"], null, "explicit clearProxyAuth sends null");
  } finally {
    await mod.act(async () => { root.unmount(); });
    doc.body.removeChild(container);
  }
});

test("W4-21: export model collection filters unroutable default/virtual models and never falls back to stale disabled defaultModel", async (t) => {
  const { mod, cleanup } = await loadUiBundle();
  t.after(cleanup);

  const providers = [
    { id: "p-on", entryKind: "provider", protocol: "openai-chat", defaultModel: "fixture" },
    { id: "p-off", entryKind: "provider", protocol: "openai-chat", defaultModel: "disabled-only" },
    { id: "p-pass", entryKind: "provider", protocol: "openai-chat" },
    { id: "ext-1", entryKind: "external", protocol: "openai-chat", defaultModel: "ext-model" },
  ];

  // Flat group with disabled default route must NOT include disabled defaultModel.
  const flatDisabledDefault = mod.collectGroupModelIds(
    {
      entryKind: "group",
      defaultModel: "disabled-only",
      routes: [
        { gatewayId: "p-on", enabled: true },
        { gatewayId: "p-off", enabled: false },
      ],
    },
    providers,
  );
  assert.deepEqual(flatDisabledDefault, ["fixture"]);
  assert.equal(mod.resolveExportDefaultModel("disabled-only", flatDisabledDefault), "fixture");

  // Flat group with all routes disabled yields [] and undefined default (never stale defaultModel!).
  const flatAllDisabled = mod.collectGroupModelIds(
    {
      entryKind: "group",
      defaultModel: "disabled-only",
      routes: [{ gatewayId: "p-off", enabled: false }],
    },
    providers,
  );
  assert.deepEqual(flatAllDisabled, []);
  assert.equal(mod.resolveExportDefaultModel("disabled-only", flatAllDisabled), undefined);

  // Flat group with undeclared passthrough provider preserves defaultModel per ai-scroll-spec rules.
  const flatPassthrough = mod.collectGroupModelIds(
    {
      entryKind: "group",
      defaultModel: "public-alias",
      routes: [{ gatewayId: "p-pass", enabled: true }],
    },
    providers,
  );
  assert.deepEqual(flatPassthrough, ["public-alias"]);

  // Virtual model group excludes hidden, empty-route, all-disabled-route, missing-provider, and external-target virtual models.
  const vmModels = mod.collectGroupModelIds(
    {
      entryKind: "group",
      defaultModel: "vm-dead",
      virtualModels: [
        { id: "vm-dead", exposed: true, routes: [{ gatewayId: "p-on", enabled: false }] },
        { id: "vm-hidden", exposed: false, routes: [{ gatewayId: "p-on", enabled: true }] },
        { id: "vm-missing", exposed: true, routes: [{ gatewayId: "missing-gw", enabled: true }] },
        { id: "vm-ext", exposed: true, routes: [{ gatewayId: "ext-1", enabled: true }] },
        { id: "vm-live", exposed: true, routes: [{ gatewayId: "p-on", enabled: true }] },
      ],
    },
    providers,
  );
  assert.deepEqual(vmModels, ["vm-live"]);
  assert.equal(mod.resolveExportDefaultModel("vm-dead", vmModels), "vm-live");

  // DOM verification: ModelGroupExportTabPanel falls back snippet to live model and never prints disabled defaultModel.
  const { doc } = createFakeDom(t);
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = mod.createRoot(container);
  const bridge = {
    invoke: async (method) => (method === "gateways.exportKeys.list" ? { keys: [] } : {}),
    onEvent: () => () => {},
    getPreferences: async () => ({ theme: "day", locale: "zh-CN" }),
    onPreferencesChange: () => () => {},
  };
  try {
    const selectedDisabled = {
      id: "grp-1",
      name: "Team Group",
      entryKind: "group",
      defaultModel: "disabled-only",
      routes: [
        { gatewayId: "p-off", enabled: false },
        { gatewayId: "p-on", enabled: true },
      ],
    };
    await mod.act(async () => {
      root.render(
        mod.React.createElement(
          mod.UiBridgeProvider,
          { bridge, scrollbars: "native" },
          mod.React.createElement(
            mod.PaperToastProvider,
            null,
            mod.React.createElement(mod.ModelGroupExportTabPanel, {
              selected: selectedDisabled,
              allGateways: providers,
              active: true,
              proxyStatus: { running: true, port: 18321, actualPort: 18321, configuredPort: 18321, activeLeases: 0, inFlight: 0 },
              onJumpPortConfig: () => {},
              onStatus: () => {},
            }),
          ),
        ),
      );
    });
    const pre = container.findAll((el) => el.tagName === "PRE")[0];
    assert.ok(pre.textContent.includes("fixture"), "snippet must fall back to first routable model");
    assert.equal(pre.textContent.includes("disabled-only"), false, "snippet must never reference disabled default model");

    // All routes disabled -> empty routable set -> uses placeholder, never disabled-only.
    await mod.act(async () => {
      root.render(
        mod.React.createElement(
          mod.UiBridgeProvider,
          { bridge, scrollbars: "native" },
          mod.React.createElement(
            mod.PaperToastProvider,
            null,
            mod.React.createElement(mod.ModelGroupExportTabPanel, {
              selected: { ...selectedDisabled, routes: [{ gatewayId: "p-off", enabled: false }] },
              allGateways: providers,
              active: true,
              proxyStatus: { running: true, port: 18321, actualPort: 18321, configuredPort: 18321, activeLeases: 0, inFlight: 0 },
              onJumpPortConfig: () => {},
              onStatus: () => {},
            }),
          ),
        ),
      );
    });
    const preEmpty = container.findAll((el) => el.tagName === "PRE")[0];
    assert.equal(preEmpty.textContent.includes("disabled-only"), false, "empty routable set must not backfill disabled defaultModel");
    assert.ok(preEmpty.textContent.includes("<MODEL_ID>"));
  } finally {
    await mod.act(async () => { root.unmount(); });
    doc.body.removeChild(container);
  }
});

test("W4-23: disabled export keys never enter snippets or copy, clear revealed plaintext on disable, and preserve management view", async (t) => {
  const { mod, cleanup } = await loadUiBundle();
  t.after(cleanup);

  const { doc, copied, reactProps } = createFakeDom(t);
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = mod.createRoot(container);

  const secretA = "sk-hikoo-g-aaaaaaaaaaaaaaaaaaaaaaaa-1111111111111111111111111111111111111111111111111111111111111111";
  let keyRow = {
    groupId: "grp-1",
    keyId: "aaaaaaaaaaaaaaaaaaaaaaaa",
    name: "Key A",
    prefix: "sk-hikoo-g-",
    suffix: "111111111111",
    enabled: true,
    createdAt: "2026-12-27T00:00:00.000Z",
  };
  let revealCalls = 0;
  const bridge = {
    invoke: async (method, params) => {
      if (method === "gateways.exportKeys.list") return { keys: [keyRow] };
      if (method === "gateways.exportKeys.reveal") {
        revealCalls += 1;
        return { keyId: params.keyId, apiKey: secretA };
      }
      if (method === "gateways.exportKeys.update") {
        keyRow = { ...keyRow, enabled: params.enabled };
        return keyRow;
      }
      return {};
    },
    onEvent: () => () => {},
    getPreferences: async () => ({ theme: "day", locale: "zh-CN" }),
    onPreferencesChange: () => () => {},
  };

  try {
    await mod.act(async () => {
      root.render(
        mod.React.createElement(
          mod.UiBridgeProvider,
          { bridge, scrollbars: "native" },
          mod.React.createElement(
            mod.PaperToastProvider,
            null,
            mod.React.createElement(mod.GroupExportKeysSection, {
              groupId: "grp-1",
              groupName: "Group 1",
              defaultModel: "gpt-5",
              availableModels: ["gpt-5"],
              active: true,
              proxyStatus: { running: true, port: 18321, actualPort: 18321, configuredPort: 18321, activeLeases: 0, inFlight: 0 },
              onJumpPortConfig: () => {},
              onStatus: () => {},
            }),
          ),
        ),
      );
    });

    // Reveal while enabled -> snippet embeds live key
    const viewBtn = container.findAll((el) => el.tagName === "BUTTON" && el.textContent === "查看")[0];
    await mod.act(async () => { await reactProps(viewBtn).onClick(); });
    assert.ok(container.findAll((el) => el.tagName === "PRE")[0].textContent.includes(secretA));

    // Disable key -> revealed plaintext clears immediately from row AND snippet; copy-key button disabled; notice appears
    const disableBtn = container.findAll((el) => el.tagName === "BUTTON" && el.textContent === "停用")[0];
    await mod.act(async () => { await reactProps(disableBtn).onClick(); });
    const preAfterDisable = container.findAll((el) => el.tagName === "PRE")[0];
    assert.equal(preAfterDisable.textContent.includes(secretA), false, "disabled key plaintext must immediately leave snippet");
    assert.ok(preAfterDisable.textContent.includes("<YOUR_EXPORT_API_KEY>"));
    const copyKeyBtn = container.findAll((el) => el.getAttribute("data-action") === "copy-export-key")[0];
    assert.equal(copyKeyBtn.disabled, true, "disabled key row copy button must be disabled");
    assert.match(container.textContent, /均已停用/);

    // Management view ("查看") on disabled key still works, yet snippet MUST still use placeholder and never leak it!
    const viewBtnAfter = container.findAll((el) => el.tagName === "BUTTON" && el.textContent === "查看")[0];
    await mod.act(async () => { await reactProps(viewBtnAfter).onClick(); });
    assert.equal(container.findAll((el) => el.tagName === "PRE")[0].textContent.includes(secretA), false, "management reveal of disabled key must never populate snippet");

    // Clicking copy template copies ONLY placeholder without invoking reveal!
    const revealBeforeCopy = revealCalls;
    const copySnippetBtn = container.findAll((el) => el.getAttribute("data-action") === "copy-export-snippet")[0];
    assert.equal(copySnippetBtn.textContent, "复制占位模板");
    await mod.act(async () => { await reactProps(copySnippetBtn).onClick(); });
    assert.equal(revealCalls, revealBeforeCopy, "copying placeholder template must not reveal disabled key");
    assert.equal(copied.at(-1)?.includes(secretA), false);
    assert.ok(copied.at(-1)?.includes("<YOUR_EXPORT_API_KEY>"));

    // Re-enabling restores copy-key and live snippet copy.
    const enableBtn = container.findAll((el) => el.tagName === "BUTTON" && el.textContent === "启用")[0];
    await mod.act(async () => { await reactProps(enableBtn).onClick(); });
    const copyKeyBtnReenabled = container.findAll((el) => el.getAttribute("data-action") === "copy-export-key")[0];
    assert.equal(copyKeyBtnReenabled.disabled, false, "re-enabled key row copy button must be enabled");
    const copySnippetReenabled = container.findAll((el) => el.getAttribute("data-action") === "copy-export-snippet")[0];
    assert.equal(copySnippetReenabled.textContent, "复制配置");
    await mod.act(async () => { await reactProps(copySnippetReenabled).onClick(); });
    assert.ok(copied.at(-1)?.includes(secretA), "re-enabled key should populate copied live snippet");
  } finally {
    await mod.act(async () => { root.unmount(); });
    doc.body.removeChild(container);
  }
});

test("W4-23: revoking revealed key immediately clears plaintext and blocks key-bearing copy/snippet on cleanupFailed or uncertain revoke error", async (t) => {
  const { mod, cleanup } = await loadUiBundle();
  t.after(cleanup);

  const runRevokeScenario = async (st, { secret, keyId, name, revokeImpl, listAfterRevoke }) => {
    const { doc, copied, reactProps } = createFakeDom(st);
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const root = mod.createRoot(container);

    const keyRow = {
      groupId: "grp-1",
      keyId,
      name,
      prefix: "sk-hikoo-g-",
      suffix: secret.slice(-12),
      enabled: true,
      createdAt: "2026-12-27T00:00:00.000Z",
    };
    let revealCalls = 0;
    let listCalls = 0;
    let revokeCalls = 0;
    const statuses = [];
    const bridge = {
      invoke: async (method, params) => {
        if (method === "gateways.exportKeys.list") {
          listCalls += 1;
          if (listCalls === 1) return { keys: [keyRow] };
          return listAfterRevoke();
        }
        if (method === "gateways.exportKeys.reveal") {
          revealCalls += 1;
          return { keyId: params.keyId, apiKey: secret };
        }
        if (method === "gateways.exportKeys.revoke") {
          revokeCalls += 1;
          return revokeImpl(revokeCalls);
        }
        return {};
      },
      onEvent: () => () => {},
      getPreferences: async () => ({ theme: "day", locale: "zh-CN" }),
      onPreferencesChange: () => () => {},
    };

    try {
      await mod.act(async () => {
        root.render(
          mod.React.createElement(
            mod.UiBridgeProvider,
            { bridge, scrollbars: "native" },
            mod.React.createElement(
              mod.PaperToastProvider,
              null,
              mod.React.createElement(mod.GroupExportKeysSection, {
                groupId: "grp-1",
                groupName: "Group 1",
                defaultModel: "gpt-5",
                availableModels: ["gpt-5"],
                active: true,
                proxyStatus: { running: true, port: 18321, actualPort: 18321, configuredPort: 18321, activeLeases: 0, inFlight: 0 },
                onJumpPortConfig: () => {},
                onStatus: (text, isError) => statuses.push({ text, isError: Boolean(isError) }),
              }),
            ),
          ),
        );
      });

      // Reveal unique enabled key first so plaintext is cached and shown in row + snippet.
      const viewBtn = container.findAll((el) => el.tagName === "BUTTON" && el.textContent === "查看")[0];
      await mod.act(async () => { await reactProps(viewBtn).onClick(); });
      assert.ok(container.findAll((el) => el.tagName === "PRE")[0].textContent.includes(secret));

      // Trigger Revoke -> confirm in dialog.
      const revokeBtn = container.findAll((el) => el.tagName === "BUTTON" && el.textContent === "吊销")[0];
      await mod.act(async () => { reactProps(revokeBtn).onClick(); });
      const confirmRevokeBtn = doc.body.findAll((el) => el.tagName === "BUTTON" && el.textContent === "确认吊销")[0];
      assert.ok(confirmRevokeBtn, "expected revoke confirm button");
      await mod.act(async () => { await reactProps(confirmRevokeBtn).onClick(); });

      return {
        doc,
        container,
        copied,
        reactProps,
        statuses,
        getRevealCalls: () => revealCalls,
        dispose: async () => {
          await mod.act(async () => { root.unmount(); });
          doc.body.removeChild(container);
        },
      };
    } catch (err) {
      await mod.act(async () => { root.unmount(); });
      doc.body.removeChild(container);
      throw err;
    }
  };

  await t.test("cleanupFailed: true purges cached plaintext and emits placeholder template", async (st) => {
    const secretCleanup = "sk-hikoo-g-bbbbbbbbbbbbbbbbbbbbbbbb-2222222222222222222222222222222222222222222222222222222222222222";
    const caseA = await runRevokeScenario(st, {
      secret: secretCleanup,
      keyId: "bbbbbbbbbbbbbbbbbbbbbbbb",
      name: "Key CleanupFail",
      revokeImpl: async () => ({ revoked: true, cleanupFailed: true }),
      listAfterRevoke: async () => ({ keys: [] }),
    });
    try {
      assert.equal(caseA.container.textContent.includes(secretCleanup), false, "cleanupFailed revoke must purge cached plaintext from DOM");
      const preA = caseA.container.findAll((el) => el.tagName === "PRE")[0];
      assert.equal(preA.textContent.includes(secretCleanup), false);
      assert.ok(preA.textContent.includes("<YOUR_EXPORT_API_KEY>"));
      assert.match(caseA.container.textContent, /Vault 密文清理失败/);
      assert.ok(caseA.statuses.some((s) => s.isError && s.text.includes("Vault 密文清理失败") && !s.text.includes(secretCleanup)));

      const revealBeforeCopyA = caseA.getRevealCalls();
      const copySnippetA = caseA.container.findAll((el) => el.getAttribute("data-action") === "copy-export-snippet")[0];
      assert.equal(copySnippetA.textContent, "复制占位模板");
      await mod.act(async () => { await caseA.reactProps(copySnippetA).onClick(); });
      assert.equal(caseA.getRevealCalls(), revealBeforeCopyA, "copying template after cleanupFailed must not re-reveal");
      assert.equal(caseA.copied.at(-1)?.includes(secretCleanup), false);
      assert.ok(caseA.copied.at(-1)?.includes("<YOUR_EXPORT_API_KEY>"));
    } finally {
      await caseA.dispose();
    }
  });

  await t.test("revoke throws + list fails: immediately clears plaintext, disables copy/view, blocks snippet backfill, and allows retry", async (st) => {
    const secretUncertain = "sk-hikoo-g-cccccccccccccccccccccccc-3333333333333333333333333333333333333333333333333333333333333333";
    const caseB = await runRevokeScenario(st, {
      secret: secretUncertain,
      keyId: "cccccccccccccccccccccccc",
      name: "Key Uncertain",
      revokeImpl: async (attempt) => {
        if (attempt === 1) throw new Error("vault delete EIO");
        return { revoked: true };
      },
      listAfterRevoke: async () => { throw new Error("list unavailable"); },
    });
    try {
      assert.equal(caseB.container.textContent.includes(secretUncertain), false, "thrown revoke must immediately clear cached plaintext");
      assert.match(caseB.container.textContent, /吊销结果未确认/);
      assert.match(caseB.container.textContent, /吊销结果尚未确认/);

      const copyKeyBtnB = caseB.container.findAll((el) => el.getAttribute("data-action") === "copy-export-key")[0];
      assert.equal(copyKeyBtnB.disabled, true, "uncertain revoked key row copy button must be disabled");
      const viewBtnB = caseB.container.findAll((el) => el.tagName === "BUTTON" && el.textContent === "查看")[0];
      assert.equal(viewBtnB.disabled, true, "uncertain revoked key row view button must be disabled");

      const revealBeforeCopyB = caseB.getRevealCalls();
      await mod.act(async () => { await caseB.reactProps(copyKeyBtnB).onClick(); });
      assert.equal(caseB.getRevealCalls(), revealBeforeCopyB, "blocked copy-export-key click must not reveal");

      const preB = caseB.container.findAll((el) => el.tagName === "PRE")[0];
      assert.equal(preB.textContent.includes(secretUncertain), false);
      assert.ok(preB.textContent.includes("<YOUR_EXPORT_API_KEY>"));
      const copySnippetB = caseB.container.findAll((el) => el.getAttribute("data-action") === "copy-export-snippet")[0];
      assert.equal(copySnippetB.textContent, "复制占位模板");
      await mod.act(async () => { await caseB.reactProps(copySnippetB).onClick(); });
      assert.equal(caseB.getRevealCalls(), revealBeforeCopyB, "copying snippet after uncertain revoke must not reveal");
      assert.equal(caseB.copied.at(-1)?.includes(secretUncertain), false);
      assert.ok(caseB.copied.at(-1)?.includes("<YOUR_EXPORT_API_KEY>"));

      // Retrying revoke succeeds cleanly and removes the uncertain row.
      const retryRevokeBtn = caseB.container.findAll((el) => el.tagName === "BUTTON" && el.textContent === "吊销")[0];
      await mod.act(async () => { caseB.reactProps(retryRevokeBtn).onClick(); });
      const confirmRetry = caseB.doc.body.findAll((el) => el.tagName === "BUTTON" && el.textContent === "确认吊销")[0];
      await mod.act(async () => { await caseB.reactProps(confirmRetry).onClick(); });
      assert.equal(caseB.container.findAll((el) => el.getAttribute("data-action") === "copy-export-key").length, 0);
    } finally {
      await caseB.dispose();
    }
  });

  await t.test("revoke throws + list reconciles empty: row removed cleanly with zero old plaintext", async (st) => {
    const secretSync = "sk-hikoo-g-dddddddddddddddddddddddd-4444444444444444444444444444444444444444444444444444444444444444";
    const caseC = await runRevokeScenario(st, {
      secret: secretSync,
      keyId: "dddddddddddddddddddddddd",
      name: "Key Reconciled",
      revokeImpl: async () => { throw new Error("storage sync failed"); },
      listAfterRevoke: async () => ({ keys: [] }),
    });
    try {
      assert.equal(caseC.container.textContent.includes(secretSync), false);
      assert.equal(caseC.container.findAll((el) => el.getAttribute("data-action") === "copy-export-key").length, 0);
      const preC = caseC.container.findAll((el) => el.tagName === "PRE")[0];
      assert.ok(preC.textContent.includes("<YOUR_EXPORT_API_KEY>"));
    } finally {
      await caseC.dispose();
    }
  });
});

test("W4-25: phased export key probe distinguishes responding vs completed, prevents fast-complete regression, handles abort/retry/target-switch, and keeps legacy path", async (t) => {
  const { mod, cleanup } = await loadUiBundle();
  t.after(cleanup);

  const prevLocale = mod.i18n.get();
  t.after(() => mod.i18n.set(prevLocale));

  // 1. Pure state machine & presentation checks
  mod.i18n.set("zh-CN");
  const respPres = mod.formatProbeResultPresentation({
    probeId: "p1",
    keyId: "k1",
    phase: "responding",
    connected: false,
    protocol: "openai-chat",
    path: "/v1/chat/completions",
    model: "gpt-5",
  });
  assert.equal(respPres.tone, "working");
  assert.match(respPres.badgeText, /响应中/);
  assert.doesNotMatch(respPres.badgeText, /已连通|15s/);

  const abortedPres = mod.formatProbeResultPresentation({
    probeId: "p1",
    keyId: "k1",
    phase: "completed",
    connected: false,
    status: 200,
    errorKind: "upstream",
  });
  assert.equal(abortedPres.tone, "error");
  assert.match(abortedPres.badgeText, /中断|未成功/);
  assert.doesNotMatch(abortedPres.badgeText, /已连通|链路已通/);

  mod.i18n.set("en");
  const enResp = mod.formatProbeResultPresentation({ probeId: "p1", keyId: "k1", phase: "responding", connected: false, path: "/v1/messages", model: "claude" });
  assert.equal(enResp.tone, "working");
  assert.doesNotMatch(enResp.badgeText + enResp.detailText, /[\u4e00-\u9fff]/);
  const enAbort = mod.formatProbeResultPresentation({ probeId: "p1", keyId: "k1", phase: "completed", connected: false, status: 200, errorKind: "upstream" });
  assert.equal(enAbort.tone, "error");
  assert.doesNotMatch(enAbort.badgeText + enAbort.detailText, /[\u4e00-\u9fff]/);
  mod.i18n.set("zh-CN");

  // Fast completion: probeFinished event arrives BEFORE RPC returns responding -> must stay completed!
  let st = mod.beginExportProbeState("probe-fast");
  const evRes = mod.applyExportProbeFinishedEvent(st, {
    probeId: "probe-fast",
    keyId: "k1",
    phase: "completed",
    connected: true,
    status: 200,
    errorKind: "none",
  });
  assert.equal(evRes.finalized, true);
  assert.equal(evRes.next.status, "completed");
  const lateRpc = mod.applyExportProbeRpcResult(evRes.next, "probe-fast", {
    probeId: "probe-fast",
    keyId: "k1",
    phase: "responding",
    connected: false,
  });
  assert.equal(lateRpc.next.status, "completed", "late responding RPC must never overwrite completed event");
  assert.equal(lateRpc.responding, false);

  // 2. DOM flow on ExternalConfigDialog
  const { doc, reactProps, activeIntervalCount } = createFakeDom(t);
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = mod.createRoot(container);

  const eventHandlers = new Map();
  const emitEvent = (topic, payload) => {
    for (const fn of eventHandlers.get(topic) ?? []) fn(payload);
  };
  const probeCalls = [];
  let nextProbeResolver = null;
  const bridge = {
    invoke: async (method, params) => {
      if (method === "gateways.externalConfig.list") return { path: "/tmp/m.json", managedEntries: [] };
      if (method === "gateways.externalConfig.preview") {
        return {
          path: "/tmp/m.json", exists: false, url: "http://127.0.0.1:18321/v1/chat/completions",
          portReady: true, action: "create", entry: { id: params.modelId, name: params.modelId, vendor: "openai", url: "http://127.0.0.1:18321/v1/chat/completions" },
          managedEntries: [],
        };
      }
      if (method === "gateways.exportKeys.probe") {
        probeCalls.push(params);
        return new Promise((resolve) => { nextProbeResolver = resolve; });
      }
      return {};
    },
    onEvent: (topic, fn) => {
      if (!eventHandlers.has(topic)) eventHandlers.set(topic, new Set());
      eventHandlers.get(topic).add(fn);
      return () => eventHandlers.get(topic)?.delete(fn);
    },
    getPreferences: async () => ({ theme: "day", locale: "zh-CN" }),
    onPreferencesChange: () => () => {},
  };

  const activeKey = {
    groupId: "grp-1",
    keyId: "aaaaaaaaaaaaaaaaaaaaaaaa",
    name: "Main Key",
    prefix: "sk-hikoo-g-",
    suffix: "111111111111",
    enabled: true,
    createdAt: "2026-12-27T00:00:00.000Z",
  };

  try {
    await mod.act(async () => {
      root.render(
        mod.React.createElement(
          mod.UiBridgeProvider,
          { bridge, scrollbars: "native" },
          mod.React.createElement(
            mod.PaperToastProvider,
            null,
            mod.React.createElement(mod.ExternalConfigDialog, {
              open: true,
              groupId: "grp-1",
              groupName: "Team",
              groupProtocol: "openai-chat",
              keys: [activeKey],
              defaultModel: "gpt-5",
              availableModels: ["gpt-5", "gpt-5-mini"],
              onClose: () => {},
              onCreateDefaultKey: async () => null,
              onJumpPortConfig: () => {},
              onStatus: () => {},
            }),
          ),
        ),
      );
    });

    assert.ok(eventHandlers.get(mod.EXPORT_KEY_PROBE_FINISHED_EVENT)?.size > 0, "dialog must subscribe to probeFinished event");

    // Start probe #1 -> sends probeId -> RPC returns responding -> timer stops, shows 响应中, button enabled for retry
    const startBtn = () => doc.body.findAll((el) => el.getAttribute("data-action") === "start-export-key-probe")[0];
    const probeCard = () => doc.body.findAll((el) => el.hasAttribute("data-external-config-probe"))[0];
    await mod.act(async () => { reactProps(startBtn()).onClick(); });
    assert.equal(probeCalls.length, 1);
    const probeId1 = probeCalls[0].probeId;
    assert.equal(typeof probeId1, "string");
    assert.ok(probeId1.length > 0);
    assert.equal(probeCard().getAttribute("data-probe-status"), "listening");

    await mod.act(async () => {
      nextProbeResolver({
        probeId: probeId1,
        keyId: activeKey.keyId,
        phase: "responding",
        observedAt: "2026-12-27T09:00:00.000Z",
        protocol: "openai-chat",
        path: "/v1/chat/completions",
        model: "gpt-5",
        connected: false,
      });
    });
    assert.equal(probeCard().getAttribute("data-probe-status"), "responding");
    assert.equal(activeIntervalCount(), 0, "15s first-request timer must stop immediately upon responding");
    assert.match(probeCard().textContent, /已收到请求 · 响应中/);
    assert.equal(startBtn().disabled, false, "retry must stay enabled during long response");

    // Retry probe #2 while probe #1 is still responding -> old probeId1 completion MUST NOT settle probe #2!
    await mod.act(async () => { reactProps(startBtn()).onClick(); });
    assert.equal(probeCalls.length, 2);
    const probeId2 = probeCalls[1].probeId;
    assert.notEqual(probeId2, probeId1);
    await mod.act(async () => {
      emitEvent(mod.EXPORT_KEY_PROBE_FINISHED_EVENT, {
        probeId: probeId1,
        keyId: activeKey.keyId,
        phase: "completed",
        connected: true,
        status: 200,
        errorKind: "none",
        protocol: "openai-chat",
        path: "/v1/chat/completions",
        model: "gpt-5",
      });
    });
    assert.equal(probeCard().getAttribute("data-probe-status"), "listening", "late completion from old probeId1 must be ignored");

    // Complete probe #2 via responding -> completed (connected: true)
    await mod.act(async () => {
      nextProbeResolver({
        probeId: probeId2,
        keyId: activeKey.keyId,
        phase: "responding",
        protocol: "openai-chat",
        path: "/v1/chat/completions",
        model: "gpt-5",
        connected: false,
      });
    });
    await mod.act(async () => {
      emitEvent(mod.EXPORT_KEY_PROBE_FINISHED_EVENT, {
        probeId: probeId2,
        keyId: activeKey.keyId,
        phase: "completed",
        connected: true,
        status: 200,
        errorKind: "none",
        protocol: "openai-chat",
        path: "/v1/chat/completions",
        model: "gpt-5",
      });
    });
    assert.equal(probeCard().getAttribute("data-probe-status"), "completed");
    assert.match(probeCard().textContent, /已连通.*gpt-5.*HTTP 200/);

    // Probe #3: legacy path (RPC returns final result directly without phase) still works
    await mod.act(async () => { reactProps(startBtn()).onClick(); });
    await mod.act(async () => {
      nextProbeResolver({
        connected: true,
        keyId: activeKey.keyId,
        protocol: "openai-chat",
        path: "/v1/chat/completions",
        model: "gpt-5",
        status: 200,
        errorKind: "none",
      });
    });
    assert.equal(probeCard().getAttribute("data-probe-status"), "completed");
    assert.match(probeCard().textContent, /已连通/);

    // Probe #4: switching target model while responding invalidates probe and ignores late completion
    await mod.act(async () => { reactProps(startBtn()).onClick(); });
    const probeId4 = probeCalls[3].probeId;
    await mod.act(async () => {
      nextProbeResolver({
        probeId: probeId4,
        keyId: activeKey.keyId,
        phase: "responding",
        protocol: "openai-chat",
        path: "/v1/chat/completions",
        model: "gpt-5",
        connected: false,
      });
    });
    const miniChip = doc.body.findAll((el) => el.tagName === "BUTTON" && el.textContent === "gpt-5-mini")[0];
    await mod.act(async () => { reactProps(miniChip).onClick(); });
    assert.equal(probeCard().getAttribute("data-probe-status"), "idle");
    await mod.act(async () => {
      emitEvent(mod.EXPORT_KEY_PROBE_FINISHED_EVENT, {
        probeId: probeId4,
        keyId: activeKey.keyId,
        phase: "completed",
        connected: true,
        status: 200,
        errorKind: "none",
      });
    });
    assert.equal(probeCard().getAttribute("data-probe-status"), "idle", "switching target must ignore late completion");
  } finally {
    await mod.act(async () => { root.unmount(); });
    doc.body.removeChild(container);
  }
});

test("new gate-of-ai i18n keys have clean zh-CN & en copy with zero CJK leaks in en", async (t) => {
  const { mod, cleanup } = await loadUiBundle();
  t.after(cleanup);

  const newKeys = [
    "gate.proxyTab.nodeUrlHint",
    "gate.cred.foldPending",
    "gate.cred.pendingBadge",
    "gate.export.copyTemplate",
    "gate.export.templateLabel",
    "gate.export.disabledKeyCopyTip",
    "gate.export.uncertainKeyActionTip",
    "gate.export.allDisabledSnippetHint",
    "gate.export.revokeUncertainBadge",
    "gate.export.revokeUncertainHint",
    "gate.export.revokeUncertainErr",
    "gate.export.revokedCleanupFailedStatus",
  ];
  for (const key of newKeys) {
    const entry = mod.GATE_MESSAGES[key];
    assert.ok(entry && entry["zh-CN"]?.trim(), `missing zh-CN for ${key}`);
    assert.ok(entry && entry.en?.trim(), `missing en for ${key}`);
    assert.doesNotMatch(entry.en, /[\u4e00-\u9fff]/, `CJK character leaked in en copy for ${key}`);
  }
});
