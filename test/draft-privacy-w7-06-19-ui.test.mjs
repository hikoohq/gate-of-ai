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
    const externalReactPlugin = {
      name: "external-react",
      setup(b) {
        b.onResolve({ filter: /^(react|react\/jsx-runtime|react-dom|react-dom\/client|react-dom\/server)$/ }, (args) => ({
          path: import.meta.resolve(args.path),
          external: true,
        }));
        b.onResolve({ filter: /ExternalConfigDialog(?:\.js|\.tsx)?$/ }, () => ({
          path: "ext-cfg-stub",
          namespace: "ext-cfg-stub",
        }));
        b.onLoad({ filter: /.*/, namespace: "ext-cfg-stub" }, () => ({
          contents: [
            "export let lastExternalConfigProps = null;",
            "export function ExternalConfigDialog(props) { lastExternalConfigProps = props; return null; }",
          ].join("\n"),
          loader: "js",
        }));
      },
    };
    const built = await esbuild({
      stdin: {
        contents: [
          'export { PaperToastProvider, UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";',
          'export { GroupExportKeysSection } from "./components/GroupExportKeysSection.tsx";',
          'export { useGatewayController } from "./useGatewayController.ts";',
          'export * as ExternalConfigStub from "./components/ExternalConfigDialog.js";',
        ].join("\n"),
        resolveDir,
        loader: "ts",
      },
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
      jsx: "automatic",
      plugins: [externalReactPlugin],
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
  append(...nodes) {
    for (const n of nodes) {
      if (typeof n === "string") this.appendChild(new FakeNode(3, "#text", this.ownerDocument, n));
      else if (n) this.appendChild(n);
    }
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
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
  constructor(tag, ownerDocument) {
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
  focus() {}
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
  constructor() {
    super(9, "#document", null);
    this.activeElement = null;
    this.documentElement = new FakeElement("html", this);
    this.body = new FakeElement("body", this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.defaultView = null;
  }
  createElement(tag) { return new FakeElement(tag, this); }
  createElementNS(_ns, tag) { return new FakeElement(tag, this); }
  createTextNode(text) { return new FakeNode(3, "#text", this, text); }
  getElementById(id) { return this.body.findAll((el) => el.id === id)[0] ?? null; }
  querySelector(sel) { return this.body.querySelector(sel); }
  querySelectorAll(sel) { return this.body.querySelectorAll(sel); }
  addEventListener() {}
  removeEventListener() {}
}

async function withFakeDom(fn) {
  const doc = new FakeDocument();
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
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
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
    return await fn({ container, doc });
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
  for (let i = 0; i < n; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 15));
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeBridge(invokeImpl) {
  return {
    platform: "darwin",
    nodeId: "local",
    invoke: invokeImpl,
    onEvent: () => () => {},
    getPreferences: async () => DEFAULT_UI_PREFERENCES,
    setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, ...patch }),
    onPreferencesChange: () => () => {},
  };
}

const PROXY_STATUS = {
  running: true,
  host: "127.0.0.1",
  port: 18321,
  actualPort: 18321,
  configuredPort: 18321,
  activeLeases: 0,
  inFlight: 0,
  diagnostics: [],
};

test("W7-06: initial export-key list failure is separated from confirmed empty state and offers refresh recovery", async () => {
  const { PaperToastProvider, UiBridgeProvider, GroupExportKeysSection } = await loadBundle();
  let listCalls = 0;
  let failList = true;
  const bridge = makeBridge(async (method) => {
    if (method === "gateways.exportKeys.list") {
      listCalls += 1;
      if (failList) throw new Error("vault locked");
      return { keys: [] };
    }
    return {};
  });

  await withFakeDom(async ({ container }) => {
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          createElement(
            UiBridgeProvider,
            { bridge },
            createElement(
              PaperToastProvider,
              null,
              createElement(GroupExportKeysSection, {
                groupId: "grp-1",
                groupName: "Team",
                active: true,
                proxyStatus: PROXY_STATUS,
                onJumpPortConfig: () => {},
                onStatus: () => {},
              }),
            ),
          ),
        );
        await flush();
      });

      const buttonsBefore = container.findAll((el) => el.tagName === "BUTTON");
      assert.equal(
        buttonsBefore.some((btn) => btn.textContent.includes("一键生成默认接入 Key")),
        false,
        "must not show create-default button when initial list read failed",
      );
      const retryBtn = buttonsBefore.find((btn) => btn.getAttribute("data-action") === "retry-export-keys");
      assert.ok(retryBtn, "must provide a refresh/retry button on read failure");

      failList = false;
      await act(async () => {
        reactProps(retryBtn).onClick?.();
        await flush();
      });

      assert.equal(listCalls, 2);
      const buttonsAfter = container.findAll((el) => el.tagName === "BUTTON");
      assert.equal(
        buttonsAfter.some((btn) => btn.textContent.includes("一键生成默认接入 Key")),
        true,
        "confirmed empty list after retry should show create-default button",
      );
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
});

test("W7-06: creating default key merges record by keyId immediately even if follow-up list read fails", async () => {
  const { PaperToastProvider, UiBridgeProvider, GroupExportKeysSection, ExternalConfigStub } = await loadBundle();
  let listCalls = 0;
  let createCalls = 0;
  let failNextList = false;
  const createdKey = {
    groupId: "grp-1",
    keyId: "key-abc",
    name: "默认接入 Key",
    prefix: "sk-hikoo-g-",
    suffix: "123456",
    enabled: true,
    createdAt: "2026-12-27T10:00:00.000Z",
  };
  const bridge = makeBridge(async (method) => {
    if (method === "gateways.exportKeys.list") {
      listCalls += 1;
      if (failNextList) throw new Error("read-back failed");
      return { keys: createCalls > 0 ? [createdKey] : [] };
    }
    if (method === "gateways.exportKeys.create") {
      createCalls += 1;
      return createdKey;
    }
    return {};
  });

  await withFakeDom(async ({ container }) => {
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          createElement(
            UiBridgeProvider,
            { bridge },
            createElement(
              PaperToastProvider,
              null,
              createElement(GroupExportKeysSection, {
                groupId: "grp-1",
                groupName: "Team",
                active: true,
                proxyStatus: PROXY_STATUS,
                onJumpPortConfig: () => {},
                onStatus: () => {},
              }),
            ),
          ),
        );
        await flush();
      });

      const createBtn = container
        .findAll((el) => el.tagName === "BUTTON")
        .find((btn) => btn.textContent.includes("一键生成默认接入 Key"));
      assert.ok(createBtn);

      failNextList = true;
      await act(async () => {
        reactProps(createBtn).onClick?.();
        await flush();
      });

      assert.equal(createCalls, 1);
      assert.equal(container.textContent.includes("默认接入 Key"), true, "created key must be visible immediately");
      assert.equal(container.textContent.includes("sk-hikoo-g-…123456"), true);
      assert.equal(
        container.findAll((el) => el.tagName === "BUTTON").some((btn) => btn.textContent.includes("一键生成默认接入 Key")),
        false,
        "default create CTA must disappear once key was created so user cannot accidentally create a second default key",
      );
      assert.equal(ExternalConfigStub.lastExternalConfigProps?.keys?.length, 1);
      assert.equal(ExternalConfigStub.lastExternalConfigProps?.keys?.[0]?.keyId, "key-abc");

      const retryBtn = container
        .findAll((el) => el.tagName === "BUTTON")
        .find((btn) => btn.getAttribute("data-action") === "retry-export-keys");
      assert.ok(retryBtn, "must show refresh recovery action after read-back failure");

      failNextList = false;
      await act(async () => {
        reactProps(retryBtn).onClick?.();
        await flush();
      });
      assert.equal(createCalls, 1, "refresh recovery must never invoke create again");
      assert.equal(listCalls, 3);
      assert.equal(
        container.findAll((el) => el.tagName === "BUTTON").some((btn) => btn.getAttribute("data-action") === "retry-export-keys"),
        false,
        "error notice clears once refresh succeeds",
      );
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
});

function makeProvider(overrides = {}) {
  return {
    id: "gw-1",
    entryKind: "provider",
    name: "Initial Name",
    description: "Initial desc",
    protocol: "openai-chat",
    upstreamUrl: "https://api.example.com/v1",
    timeoutMs: 120000,
    authMode: "api-key",
    hasApiKey: true,
    defaultModel: "gpt-4o",
    models: [{ id: "gpt-4o", requestModel: "gpt-4o" }],
    headers: {},
    userTags: [],
    ...overrides,
  };
}

test("W7-19: editing gateway during in-flight save preserves post-submit input and keeps dirty true", async () => {
  const { PaperToastProvider, UiBridgeProvider, useGatewayController } = await loadBundle();
  const initialProvider = makeProvider();
  const saveDeferred = deferred();
  let serverProvider = initialProvider;

  const bridge = makeBridge(async (method, params) => {
    if (method === "gateways.list") {
      return { gateways: [serverProvider], issues: [], proxy: PROXY_STATUS };
    }
    if (method === "gateways.get") return serverProvider;
    if (method === "gateways.adapters") return { adapters: [], subscriptionTargets: [] };
    if (method === "gateway.network.routing.get") return { defaultMode: "direct", customRules: [] };
    if (method === "gateways.merge.preview") return { candidates: [] };
    if (method === "gateways.save") {
      serverProvider = { ...serverProvider, name: params.name, description: params.description };
      return await saveDeferred.promise;
    }
    return {};
  });

  let latestCtrl = null;
  function Harness() {
    latestCtrl = useGatewayController({ visible: true, autoQuotaActive: false });
    return null;
  }

  await withFakeDom(async ({ container }) => {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(UiBridgeProvider, { bridge }, createElement(PaperToastProvider, null, createElement(Harness))),
      );
      await flush();
    });

    await act(async () => {
      latestCtrl.openEditor(initialProvider);
      await flush();
    });

    await act(async () => {
      latestCtrl.handleDraftChange((prev) => ({ ...prev, name: "Saved Name" }));
      await flush();
    });
    assert.equal(latestCtrl.dirty, true);

    let savePromise;
    await act(async () => {
      savePromise = latestCtrl.handleSave();
      await Promise.resolve();
    });

    // User keeps typing a new description while save is still in flight
    await act(async () => {
      latestCtrl.handleDraftChange((prev) => ({ ...prev, description: "Typed during save" }));
      await flush();
    });

    const savedFromServer = makeProvider({ name: "Saved Name", description: "Initial desc" });
    await act(async () => {
      saveDeferred.resolve(savedFromServer);
      await savePromise;
      await flush();
    });

    assert.equal(latestCtrl.draft.name, "Saved Name", "saved field adopts server value");
    assert.equal(latestCtrl.draft.description, "Typed during save", "post-submit input must not be clobbered");
    assert.equal(latestCtrl.dirty, true, "post-submit input must remain dirty until saved");
    await act(async () => { root.unmount(); });
  });
});

test("W7-19: creating gateway preserves input typed during save and catalog refresh without losing dirty state", async () => {
  const { PaperToastProvider, UiBridgeProvider, useGatewayController } = await loadBundle();
  const createdServer = makeProvider({ id: "gw-new", name: "New GW", description: "First desc" });
  const saveDeferred = deferred();
  const postCreateListDeferred = deferred();
  let listCount = 0;

  const bridge = makeBridge(async (method) => {
    if (method === "gateways.list") {
      listCount += 1;
      if (listCount === 1) return { gateways: [], issues: [], proxy: PROXY_STATUS };
      return await postCreateListDeferred.promise;
    }
    if (method === "gateways.get") return createdServer;
    if (method === "gateways.adapters") return { adapters: [], subscriptionTargets: [] };
    if (method === "gateway.network.routing.get") return { defaultMode: "direct", customRules: [] };
    if (method === "gateways.merge.preview") return { candidates: [] };
    if (method === "gateways.save") return await saveDeferred.promise;
    return {};
  });

  let latestCtrl = null;
  function Harness() {
    latestCtrl = useGatewayController({ visible: true, autoQuotaActive: false });
    return null;
  }

  await withFakeDom(async ({ container }) => {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(UiBridgeProvider, { bridge }, createElement(PaperToastProvider, null, createElement(Harness))),
      );
      await flush();
    });

    await act(async () => {
      latestCtrl.openEditor(undefined, "provider");
      await flush();
    });
    await act(async () => {
      latestCtrl.handleDraftChange((prev) => ({
        ...prev,
        id: "gw-new",
        name: "New GW",
        description: "First desc",
        upstreamUrl: "https://api.example.com/v1",
        apiKey: "sk-test-123",
      }));
      await flush();
    });

    let savePromise;
    await act(async () => {
      savePromise = latestCtrl.handleSave();
      await Promise.resolve();
    });

    // Save resolves, now catalog refresh is still pending
    await act(async () => {
      saveDeferred.resolve(createdServer);
      await flush();
    });

    // User types extra description while catalog refresh is in flight
    await act(async () => {
      latestCtrl.handleDraftChange((prev) => ({ ...prev, description: "Edited during refresh" }));
      await flush();
    });

    await act(async () => {
      postCreateListDeferred.resolve({ gateways: [createdServer], issues: [], proxy: PROXY_STATUS });
      await savePromise;
      await flush();
    });

    assert.equal(latestCtrl.creating, false, "must transition to created gateway edit mode");
    assert.equal(latestCtrl.selected?.id, "gw-new");
    assert.equal(latestCtrl.draft.description, "Edited during refresh", "edits typed during create/refresh must carry into edit mode");
    assert.equal(latestCtrl.draft.apiKey, "", "submitted apiKey should clear after server persisted it");
    assert.equal(latestCtrl.dirty, true, "carried-over post-create edit must remain marked dirty");
    await act(async () => { root.unmount(); });
  });
});

test("W7-19: GATEWAY_KEY_DESTINATION_CHANGED confirmation preserves post-submit edits", async () => {
  const { PaperToastProvider, UiBridgeProvider, useGatewayController } = await loadBundle();
  const initialProvider = makeProvider();
  let saveAttempts = 0;
  const confirmSaveDeferred = deferred();

  const bridge = makeBridge(async (method, params) => {
    if (method === "gateways.list") return { gateways: [initialProvider], issues: [], proxy: PROXY_STATUS };
    if (method === "gateways.get") return initialProvider;
    if (method === "gateways.adapters") return { adapters: [], subscriptionTargets: [] };
    if (method === "gateway.network.routing.get") return { defaultMode: "direct", customRules: [] };
    if (method === "gateways.merge.preview") return { candidates: [] };
    if (method === "gateways.save") {
      saveAttempts += 1;
      if (saveAttempts === 1 && !params.confirmReuseApiKey) {
        const err = new Error("destination changed");
        err.code = "FAILED_PRECONDITION";
        err.details = {
          code: "GATEWAY_KEY_DESTINATION_CHANGED",
          changedFields: ["upstreamUrl"],
          previous: { upstreamUrl: "https://api.example.com/v1" },
          next: { upstreamUrl: "https://api.new-host.com/v1" },
        };
        throw err;
      }
      return await confirmSaveDeferred.promise;
    }
    return {};
  });

  let latestCtrl = null;
  function Harness() {
    latestCtrl = useGatewayController({ visible: true, autoQuotaActive: false });
    return null;
  }

  await withFakeDom(async ({ container }) => {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(UiBridgeProvider, { bridge }, createElement(PaperToastProvider, null, createElement(Harness))),
      );
      await flush();
    });

    await act(async () => {
      latestCtrl.openEditor(initialProvider);
      await flush();
    });
    await act(async () => {
      latestCtrl.handleDraftChange((prev) => ({ ...prev, upstreamUrl: "https://api.new-host.com/v1" }));
      await flush();
    });
    await act(async () => {
      await latestCtrl.handleSave();
      await flush();
    });
    assert.ok(latestCtrl.pendingKeyReuseConfirm, "must trigger key reuse confirmation");

    let confirmPromise;
    await act(async () => {
      confirmPromise = latestCtrl.handleConfirmKeyReuse();
      await Promise.resolve();
    });
    await act(async () => {
      latestCtrl.handleDraftChange((prev) => ({ ...prev, description: "Edited during confirm save" }));
      await flush();
    });
    await act(async () => {
      confirmSaveDeferred.resolve(makeProvider({ upstreamUrl: "https://api.new-host.com/v1" }));
      await confirmPromise;
      await flush();
    });

    assert.equal(latestCtrl.draft.upstreamUrl, "https://api.new-host.com/v1");
    assert.equal(latestCtrl.draft.description, "Edited during confirm save");
    assert.equal(latestCtrl.dirty, true);
    await act(async () => { root.unmount(); });
  });
});
