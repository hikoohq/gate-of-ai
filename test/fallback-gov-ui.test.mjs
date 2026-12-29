import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { build as esbuild } from "esbuild";
import { getReactProps, installFakeDom } from "@hikoo-core/ai-weaver-ui/testing/dom";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const UI_SRC_DIR = join(TEST_DIR, "..", "ui", "src");
const PROXY_STATUS = { running: true, port: 18321, actualPort: 18321, configuredPort: 18321, activeLeases: 0, inFlight: 0 };

let bundlePromise;
let bundleCleanup;
after(async () => { await bundleCleanup?.(); });

function loadUiBundle() {
  if (!bundlePromise) {
    bundlePromise = (async () => {
      const tmp = await mkdtemp(join(tmpdir(), "gate-w4-ui-"));
      bundleCleanup = () => rm(tmp, { recursive: true, force: true });
      const outfile = join(tmp, "bundle.cjs");
      const require = createRequire(import.meta.url);
      await esbuild({
        bundle: true,
        format: "cjs",
        platform: "node",
        outfile,
        jsx: "automatic",
        logLevel: "silent",
        alias: { react: dirname(require.resolve("react/package.json")), "react-dom": dirname(require.resolve("react-dom/package.json")) },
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
            export { EMPTY_NETWORK_ROUTING, resolvePastedInputValue, splitProxyUrlCredentials } from "./network-types.ts";
            export { EMPTY_NODE_DRAFT, applyFourPartProtocolChange, applyNodeUrlInputChange, commitNodeUrlCredentials } from "./proxy-import-i18n.ts";
            export { buildGatewayPayload, createDraftFromGateway } from "./gateway-draft.ts";
            export { buildExportSnippet } from "./export-snippet.ts";
            export {
              EXPORT_KEY_PROBE_FINISHED_EVENT, INITIAL_EXPORT_PROBE_STATE,
              applyExportProbeFinishedEvent, applyExportProbeRpcError, applyExportProbeRpcResult,
              beginExportProbeState, collectGroupModelIds, formatProbeResultPresentation, resolveExportDefaultModel,
            } from "./external-config-model.ts";
            export { ProxyTabView } from "./components/ProxyTabView.tsx";
            export { GroupExportKeysSection } from "./components/GroupExportKeysSection.tsx";
            export { ModelGroupExportTabPanel } from "./components/ModelGroupStatusStrip.tsx";
            export { ExternalConfigDialog } from "./components/ExternalConfigDialog.tsx";
          `,
        },
      });
      return require(outfile);
    })();
  }
  return bundlePromise;
}

function createFakeDom(t) {
  const OrigMessageChannel = globalThis.MessageChannel;
  const openChannels = [];
  globalThis.MessageChannel = class TrackedMessageChannel extends OrigMessageChannel {
    constructor() { super(); openChannels.push(this); }
  };
  const { doc, window: win, container, restore } = installFakeDom();
  const copied = [];
  const intervals = new Set();
  const timeouts = new Set();
  win.requestAnimationFrame = (cb) => { const h = setTimeout(() => cb(Date.now()), 0); h.unref?.(); timeouts.add(h); return h; };
  win.cancelAnimationFrame = (id) => { clearTimeout(id); timeouts.delete(id); };
  win.setTimeout = (fn, ms, ...args) => { const h = setTimeout(fn, ms, ...args); h.unref?.(); timeouts.add(h); return h; };
  win.clearTimeout = (id) => { clearTimeout(id); timeouts.delete(id); };
  win.setInterval = (fn, ms, ...args) => { const h = setInterval(fn, ms, ...args); h.unref?.(); intervals.add(h); return h; };
  win.clearInterval = (id) => { clearInterval(id); intervals.delete(id); };
  globalThis.requestAnimationFrame = win.requestAnimationFrame;
  globalThis.cancelAnimationFrame = win.cancelAnimationFrame;

  const savedNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    writable: true,
    value: { clipboard: { writeText: async (txt) => { copied.push(txt); } } },
  });
  t.after(() => {
    for (const h of intervals) clearInterval(h);
    for (const h of timeouts) clearTimeout(h);
    if (savedNav) Object.defineProperty(globalThis, "navigator", savedNav);
    else delete globalThis.navigator;
    restore();
    for (const ch of openChannels) { ch.port1.close(); ch.port2.close(); }
    globalThis.MessageChannel = OrigMessageChannel;
  });
  return { doc, container, copied, reactProps: getReactProps, activeIntervalCount: () => intervals.size };
}

function makeBridge(invoke, { onEvent = () => () => {}, prefs = { theme: "day", locale: "zh-CN" } } = {}) {
  return { invoke, onEvent, getPreferences: async () => prefs, onPreferencesChange: () => () => {} };
}

function makeKeyRow(keyId, name, secret, enabled = true) {
  return { groupId: "grp-1", keyId, name, prefix: "sk-hikoo-g-", suffix: secret.slice(-12), enabled, createdAt: "2026-12-27T00:00:00.000Z" };
}

async function mountInProviders(t, mod, bridge, element) {
  const dom = createFakeDom(t);
  const root = mod.createRoot(dom.container);
  const wrap = (el) =>
    mod.React.createElement(mod.UiBridgeProvider, { bridge, scrollbars: "native" },
      mod.React.createElement(mod.PaperToastProvider, null, el));
  const render = (el) => mod.act(async () => { root.render(wrap(el)); });
  const unmount = async () => {
    await mod.act(async () => { root.unmount(); });
    dom.container.remove();
  };
  await render(element);
  return { ...dom, render, unmount };
}

const byAction = (root, action) => root.findAll((el) => el.getAttribute("data-action") === action)[0];
const byBtn = (root, label) => root.findAll((el) => el.tagName === "BUTTON" && el.textContent === label)[0];
const preText = (root) => root.findAll((el) => el.tagName === "PRE")[0].textContent;
const click = (mod, el, arg) => mod.act(async () => { await getReactProps(el).onClick(arg); });

test("W4-05: typing four-part proxy URL preserves full characters; splits only on paste, blur, or confirm (colon password, IPv6, socks5h, clear/preserve auth)", async (t) => {
  const mod = await loadUiBundle();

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
  const ipv6Commit = mod.commitNodeUrlCredentials(mod.EMPTY_NODE_DRAFT, "[2001:db8::1]:6011:ipv6_user:sec:ret:99");
  assert.equal(ipv6Commit.url, "http://[2001:db8::1]:6011");
  assert.equal(ipv6Commit.host, "2001:db8::1");
  assert.equal(ipv6Commit.port, "6011");
  assert.equal(ipv6Commit.proxyUsername, "ipv6_user");
  assert.equal(ipv6Commit.proxyPassword, "sec:ret:99");

  // Legacy custom provider proxy: buildGatewayPayload splits unblurred four-part URL so plaintext never hits document.proxy.url.
  const providerPayload = mod.buildGatewayPayload({
    ...mod.createDraftFromGateway(),
    id: "p-custom-proxy",
    upstreamUrl: "https://api.example.com/v1",
    proxyMode: "custom",
    proxyUrl: "[2001:db8::1]:6011:u1:pass:colon",
    clearProxyAuth: true,
  }, undefined);
  assert.deepEqual(providerPayload.document.proxy, { mode: "custom", url: "http://[2001:db8::1]:6011" });
  assert.equal(providerPayload.proxyUsername, "u1");
  assert.equal(providerPayload.proxyPassword, "pass:colon");
  assert.equal(providerPayload.clearProxyAuth, undefined);

  // 2. DOM flow on ProxyTabView: paste splits immediately; typing stays intact until blur/confirm; existing auth preserve & clear work.
  const savePayloads = [];
  const bridge = makeBridge(async (method, params) => {
    if (method === "gateway.network.kernel.status") return { installed: true, pinnedVersion: "v1.0.0" };
    if (method === "gateway.network.routing.save") { savePayloads.push(params); return params.config; }
    return {};
  }, { prefs: { theme: "day", locale: "zh-CN", requireSaveConfirm: false } });
  const routing = {
    ...mod.EMPTY_NETWORK_ROUTING,
    nodes: [{ id: "existing-auth", name: "Existing Auth", protocol: "http", host: "127.0.0.1", port: 7890, hasAuth: true, enabled: true }],
  };
  const view = await mountInProviders(t, mod, bridge, mod.React.createElement(mod.ProxyTabView, {
    active: true, revealActive: true, secretResetTick: 0, proxyStatus: PROXY_STATUS, routing, routingLoaded: true,
    egressPresets: [], gateways: [], nodeTags: {},
    onProxyStatusChange: () => {}, onRoutingSaved: () => {}, onJumpProvider: () => {},
  }));
  const { doc, container, reactProps } = view;
  try {
    // Open Add Node dialog -> type four-part address with colon password -> confirm WITHOUT blur -> verify config & nodeAuth separation
    const addBtn = byAction(container, "add-proxy-node");
    await click(mod, addBtn, { currentTarget: addBtn });
    const nameInput = doc.body.findAll((el) => el.id.endsWith("-node-name"))[0];
    const urlInput = doc.body.findAll((el) => el.id.endsWith("-node-url"))[0];
    await mod.act(async () => {
      reactProps(nameInput).onChange({ target: { value: "Typed Node" } });
      reactProps(urlInput).onChange({ target: { value: "198.51.100.20:6011:alice:p:1:2" } });
    });
    assert.equal(urlInput.value, "198.51.100.20:6011:alice:p:1:2", "typing must not overwrite input mid-entry");
    const socksBtn = doc.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("SOCKS5"))[0];
    await click(mod, socksBtn);
    assert.equal(urlInput.value, "198.51.100.20:6011:alice:p:1:2", "protocol toggle before blur preserves typed raw input");

    // Confirm directly without blur -> splits into clean node + nodeAuth
    await click(mod, byAction(doc.body, "save-proxy-node"));

    // Open Add Node again -> test paste splits immediately
    await click(mod, addBtn, { currentTarget: addBtn });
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
    await click(mod, byAction(doc.body, "save-proxy-node"));

    // Edit existing-auth node -> clearProxyAuth explicitly
    const editBtns = container.findAll((el) => el.tagName === "BUTTON" && el.textContent === "编辑");
    assert.ok(editBtns.length >= 1, "expected edit button for existing node");
    await click(mod, editBtns[0], { currentTarget: editBtns[0] });
    const clearCheck = doc.body.findAll((el) => el.tagName === "INPUT" && (el.name === "clearProxyAuth" || el.getAttribute("name") === "clearProxyAuth"))[0];
    assert.ok(clearCheck, "expected clearProxyAuth checkbox in edit dialog");
    await mod.act(async () => { reactProps(clearCheck).onChange({ target: { checked: true } }); });
    await click(mod, byAction(doc.body, "save-proxy-node"));

    // Save page -> check payload has zero plaintext creds in config.nodes and exact nodeAuth entries
    const pageSave = byAction(container, "page-save");
    await click(mod, pageSave, { preventDefault() {}, stopPropagation() {} });
    if (savePayloads.length === 0) await click(mod, pageSave, { preventDefault() {}, stopPropagation() {} });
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
    await view.unmount();
  }
});

test("W4-21: export model collection filters unroutable default/virtual models and never falls back to stale disabled defaultModel", async (t) => {
  const mod = await loadUiBundle();
  const providers = [
    { id: "p-on", entryKind: "provider", protocol: "openai-chat", defaultModel: "fixture" },
    { id: "p-off", entryKind: "provider", protocol: "openai-chat", defaultModel: "disabled-only" },
    { id: "p-pass", entryKind: "provider", protocol: "openai-chat" },
    { id: "ext-1", entryKind: "external", protocol: "openai-chat", defaultModel: "ext-model" },
  ];

  const flatDisabledDefault = mod.collectGroupModelIds({
    entryKind: "group", defaultModel: "disabled-only",
    routes: [{ gatewayId: "p-on", enabled: true }, { gatewayId: "p-off", enabled: false }],
  }, providers);
  assert.deepEqual(flatDisabledDefault, ["fixture"]);
  assert.equal(mod.resolveExportDefaultModel("disabled-only", flatDisabledDefault), "fixture");

  const flatAllDisabled = mod.collectGroupModelIds({
    entryKind: "group", defaultModel: "disabled-only",
    routes: [{ gatewayId: "p-off", enabled: false }],
  }, providers);
  assert.deepEqual(flatAllDisabled, []);
  assert.equal(mod.resolveExportDefaultModel("disabled-only", flatAllDisabled), undefined);

  const flatPassthrough = mod.collectGroupModelIds({
    entryKind: "group", defaultModel: "public-alias",
    routes: [{ gatewayId: "p-pass", enabled: true }],
  }, providers);
  assert.deepEqual(flatPassthrough, ["public-alias"]);

  const vmModels = mod.collectGroupModelIds({
    entryKind: "group", defaultModel: "vm-dead",
    virtualModels: [
      { id: "vm-dead", exposed: true, routes: [{ gatewayId: "p-on", enabled: false }] },
      { id: "vm-hidden", exposed: false, routes: [{ gatewayId: "p-on", enabled: true }] },
      { id: "vm-missing", exposed: true, routes: [{ gatewayId: "missing-gw", enabled: true }] },
      { id: "vm-ext", exposed: true, routes: [{ gatewayId: "ext-1", enabled: true }] },
      { id: "vm-live", exposed: true, routes: [{ gatewayId: "p-on", enabled: true }] },
    ],
  }, providers);
  assert.deepEqual(vmModels, ["vm-live"]);
  assert.equal(mod.resolveExportDefaultModel("vm-dead", vmModels), "vm-live");

  const selectedDisabled = {
    id: "grp-1", name: "Team Group", entryKind: "group", defaultModel: "disabled-only",
    routes: [{ gatewayId: "p-off", enabled: false }, { gatewayId: "p-on", enabled: true }],
  };
  const renderPanel = (selected) => mod.React.createElement(mod.ModelGroupExportTabPanel, {
    selected, allGateways: providers, active: true, proxyStatus: PROXY_STATUS,
    onJumpPortConfig: () => {}, onStatus: () => {},
  });
  const bridge = makeBridge(async (method) => (method === "gateways.exportKeys.list" ? { keys: [] } : {}));
  const view = await mountInProviders(t, mod, bridge, renderPanel(selectedDisabled));
  try {
    assert.ok(preText(view.container).includes("fixture"), "snippet must fall back to first routable model");
    assert.equal(preText(view.container).includes("disabled-only"), false, "snippet must never reference disabled default model");

    await view.render(renderPanel({ ...selectedDisabled, routes: [{ gatewayId: "p-off", enabled: false }] }));
    assert.equal(preText(view.container).includes("disabled-only"), false, "empty routable set must not backfill disabled defaultModel");
    assert.ok(preText(view.container).includes("<MODEL_ID>"));
  } finally {
    await view.unmount();
  }
});

test("W4-23: disabled export keys never enter snippets or copy, clear revealed plaintext on disable, and preserve management view", async (t) => {
  const mod = await loadUiBundle();
  const secretA = "sk-hikoo-g-aaaaaaaaaaaaaaaaaaaaaaaa-1111111111111111111111111111111111111111111111111111111111111111";
  let keyRow = makeKeyRow("aaaaaaaaaaaaaaaaaaaaaaaa", "Key A", secretA);
  let revealCalls = 0;
  const bridge = makeBridge(async (method, params) => {
    if (method === "gateways.exportKeys.list") return { keys: [keyRow] };
    if (method === "gateways.exportKeys.reveal") { revealCalls += 1; return { keyId: params.keyId, apiKey: secretA }; }
    if (method === "gateways.exportKeys.update") { keyRow = { ...keyRow, enabled: params.enabled }; return keyRow; }
    return {};
  });
  const view = await mountInProviders(t, mod, bridge, mod.React.createElement(mod.GroupExportKeysSection, {
    groupId: "grp-1", groupName: "Group 1", defaultModel: "gpt-5", availableModels: ["gpt-5"],
    active: true, proxyStatus: PROXY_STATUS, onJumpPortConfig: () => {}, onStatus: () => {},
  }));
  const { container, copied } = view;
  try {
    await click(mod, byBtn(container, "查看"));
    assert.ok(preText(container).includes(secretA));

    await click(mod, byBtn(container, "停用"));
    assert.equal(preText(container).includes(secretA), false, "disabled key plaintext must immediately leave snippet");
    assert.ok(preText(container).includes("<YOUR_EXPORT_API_KEY>"));
    assert.equal(byAction(container, "copy-export-key").disabled, true, "disabled key row copy button must be disabled");
    assert.match(container.textContent, /均已停用/);

    await click(mod, byBtn(container, "查看"));
    assert.equal(preText(container).includes(secretA), false, "management reveal of disabled key must never populate snippet");

    const revealBeforeCopy = revealCalls;
    const copySnippetBtn = byAction(container, "copy-export-snippet");
    assert.equal(copySnippetBtn.textContent, "复制占位模板");
    await click(mod, copySnippetBtn);
    assert.equal(revealCalls, revealBeforeCopy, "copying placeholder template must not reveal disabled key");
    assert.equal(copied.at(-1)?.includes(secretA), false);
    assert.ok(copied.at(-1)?.includes("<YOUR_EXPORT_API_KEY>"));

    await click(mod, byBtn(container, "启用"));
    assert.equal(byAction(container, "copy-export-key").disabled, false, "re-enabled key row copy button must be enabled");
    const copySnippetReenabled = byAction(container, "copy-export-snippet");
    assert.equal(copySnippetReenabled.textContent, "复制配置");
    await click(mod, copySnippetReenabled);
    assert.ok(copied.at(-1)?.includes(secretA), "re-enabled key should populate copied live snippet");
  } finally {
    await view.unmount();
  }
});

test("W4-23: revoking revealed key immediately clears plaintext and blocks key-bearing copy/snippet on cleanupFailed or uncertain revoke error", async (t) => {
  const mod = await loadUiBundle();

  const runRevokeScenario = async (st, { secret, keyId, name, revokeImpl, listAfterRevoke }) => {
    const keyRow = makeKeyRow(keyId, name, secret);
    let revealCalls = 0, listCalls = 0, revokeCalls = 0;
    const statuses = [];
    const bridge = makeBridge(async (method, params) => {
      if (method === "gateways.exportKeys.list") return ++listCalls === 1 ? { keys: [keyRow] } : listAfterRevoke();
      if (method === "gateways.exportKeys.reveal") { revealCalls += 1; return { keyId: params.keyId, apiKey: secret }; }
      if (method === "gateways.exportKeys.revoke") return revokeImpl(++revokeCalls);
      return {};
    });
    const view = await mountInProviders(st, mod, bridge, mod.React.createElement(mod.GroupExportKeysSection, {
      groupId: "grp-1", groupName: "Group 1", defaultModel: "gpt-5", availableModels: ["gpt-5"],
      active: true, proxyStatus: PROXY_STATUS, onJumpPortConfig: () => {},
      onStatus: (text, isError) => statuses.push({ text, isError: Boolean(isError) }),
    }));
    try {
      await click(mod, byBtn(view.container, "查看"));
      assert.ok(preText(view.container).includes(secret));
      await click(mod, byBtn(view.container, "吊销"));
      const confirmRevokeBtn = byBtn(view.doc.body, "确认吊销");
      assert.ok(confirmRevokeBtn, "expected revoke confirm button");
      await click(mod, confirmRevokeBtn);
      return { ...view, statuses, getRevealCalls: () => revealCalls };
    } catch (err) {
      await view.unmount();
      throw err;
    }
  };

  await t.test("cleanupFailed: true purges cached plaintext and emits placeholder template", async (st) => {
    const secretCleanup = "sk-hikoo-g-bbbbbbbbbbbbbbbbbbbbbbbb-2222222222222222222222222222222222222222222222222222222222222222";
    const caseA = await runRevokeScenario(st, {
      secret: secretCleanup, keyId: "bbbbbbbbbbbbbbbbbbbbbbbb", name: "Key CleanupFail",
      revokeImpl: async () => ({ revoked: true, cleanupFailed: true }),
      listAfterRevoke: async () => ({ keys: [] }),
    });
    try {
      assert.equal(caseA.container.textContent.includes(secretCleanup), false, "cleanupFailed revoke must purge cached plaintext from DOM");
      assert.equal(preText(caseA.container).includes(secretCleanup), false);
      assert.ok(preText(caseA.container).includes("<YOUR_EXPORT_API_KEY>"));
      assert.match(caseA.container.textContent, /Vault 密文清理失败/);
      assert.ok(caseA.statuses.some((s) => s.isError && s.text.includes("Vault 密文清理失败") && !s.text.includes(secretCleanup)));

      const revealBeforeCopyA = caseA.getRevealCalls();
      const copySnippetA = byAction(caseA.container, "copy-export-snippet");
      assert.equal(copySnippetA.textContent, "复制占位模板");
      await click(mod, copySnippetA);
      assert.equal(caseA.getRevealCalls(), revealBeforeCopyA, "copying template after cleanupFailed must not re-reveal");
      assert.equal(caseA.copied.at(-1)?.includes(secretCleanup), false);
      assert.ok(caseA.copied.at(-1)?.includes("<YOUR_EXPORT_API_KEY>"));
    } finally {
      await caseA.unmount();
    }
  });

  await t.test("revoke throws + list fails: immediately clears plaintext, disables copy/view, blocks snippet backfill, and allows retry", async (st) => {
    const secretUncertain = "sk-hikoo-g-cccccccccccccccccccccccc-3333333333333333333333333333333333333333333333333333333333333333";
    const caseB = await runRevokeScenario(st, {
      secret: secretUncertain, keyId: "cccccccccccccccccccccccc", name: "Key Uncertain",
      revokeImpl: async (attempt) => { if (attempt === 1) throw new Error("vault delete EIO"); return { revoked: true }; },
      listAfterRevoke: async () => { throw new Error("list unavailable"); },
    });
    try {
      assert.equal(caseB.container.textContent.includes(secretUncertain), false, "thrown revoke must immediately clear cached plaintext");
      assert.match(caseB.container.textContent, /吊销结果未确认/);
      assert.match(caseB.container.textContent, /吊销结果尚未确认/);

      const copyKeyBtnB = byAction(caseB.container, "copy-export-key");
      assert.equal(copyKeyBtnB.disabled, true, "uncertain revoked key row copy button must be disabled");
      assert.equal(byBtn(caseB.container, "查看").disabled, true, "uncertain revoked key row view button must be disabled");

      const revealBeforeCopyB = caseB.getRevealCalls();
      await click(mod, copyKeyBtnB);
      assert.equal(caseB.getRevealCalls(), revealBeforeCopyB, "blocked copy-export-key click must not reveal");

      assert.equal(preText(caseB.container).includes(secretUncertain), false);
      assert.ok(preText(caseB.container).includes("<YOUR_EXPORT_API_KEY>"));
      const copySnippetB = byAction(caseB.container, "copy-export-snippet");
      assert.equal(copySnippetB.textContent, "复制占位模板");
      await click(mod, copySnippetB);
      assert.equal(caseB.getRevealCalls(), revealBeforeCopyB, "copying snippet after uncertain revoke must not reveal");
      assert.equal(caseB.copied.at(-1)?.includes(secretUncertain), false);
      assert.ok(caseB.copied.at(-1)?.includes("<YOUR_EXPORT_API_KEY>"));

      await click(mod, byBtn(caseB.container, "吊销"));
      await click(mod, byBtn(caseB.doc.body, "确认吊销"));
      assert.equal(caseB.container.findAll((el) => el.getAttribute("data-action") === "copy-export-key").length, 0);
    } finally {
      await caseB.unmount();
    }
  });

  await t.test("revoke throws + list reconciles empty: row removed cleanly with zero old plaintext", async (st) => {
    const secretSync = "sk-hikoo-g-dddddddddddddddddddddddd-4444444444444444444444444444444444444444444444444444444444444444";
    const caseC = await runRevokeScenario(st, {
      secret: secretSync, keyId: "dddddddddddddddddddddddd", name: "Key Reconciled",
      revokeImpl: async () => { throw new Error("storage sync failed"); },
      listAfterRevoke: async () => ({ keys: [] }),
    });
    try {
      assert.equal(caseC.container.textContent.includes(secretSync), false);
      assert.equal(caseC.container.findAll((el) => el.getAttribute("data-action") === "copy-export-key").length, 0);
      assert.ok(preText(caseC.container).includes("<YOUR_EXPORT_API_KEY>"));
    } finally {
      await caseC.unmount();
    }
  });
});

test("W4-25: phased export key probe distinguishes responding vs completed, prevents fast-complete regression, handles abort/retry/target-switch, and keeps legacy path", async (t) => {
  const mod = await loadUiBundle();
  const prevLocale = mod.i18n.get();
  t.after(() => mod.i18n.set(prevLocale));

  // 1. Pure state machine & presentation checks
  mod.i18n.set("zh-CN");
  const respPres = mod.formatProbeResultPresentation({ probeId: "p1", keyId: "k1", phase: "responding", connected: false, protocol: "openai-chat", path: "/v1/chat/completions", model: "gpt-5" });
  assert.equal(respPres.tone, "working");
  assert.match(respPres.badgeText, /响应中/);
  assert.doesNotMatch(respPres.badgeText, /已连通|15s/);

  const abortedPres = mod.formatProbeResultPresentation({ probeId: "p1", keyId: "k1", phase: "completed", connected: false, status: 200, errorKind: "upstream" });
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

  let st = mod.beginExportProbeState("probe-fast");
  const evRes = mod.applyExportProbeFinishedEvent(st, { probeId: "probe-fast", keyId: "k1", phase: "completed", connected: true, status: 200, errorKind: "none" });
  assert.equal(evRes.finalized, true);
  assert.equal(evRes.next.status, "completed");
  const lateRpc = mod.applyExportProbeRpcResult(evRes.next, "probe-fast", { probeId: "probe-fast", keyId: "k1", phase: "responding", connected: false });
  assert.equal(lateRpc.next.status, "completed", "late responding RPC must never overwrite completed event");
  assert.equal(lateRpc.responding, false);

  // 2. DOM flow on ExternalConfigDialog
  const eventHandlers = new Map();
  const emitEvent = (topic, payload) => { for (const fn of eventHandlers.get(topic) ?? []) fn(payload); };
  const probeCalls = [];
  let nextProbeResolver = null;
  const bridge = makeBridge(async (method, params) => {
    if (method === "gateways.externalConfig.list") return { path: "/tmp/m.json", managedEntries: [] };
    if (method === "gateways.externalConfig.preview") {
      return {
        path: "/tmp/m.json", exists: false, url: "http://127.0.0.1:18321/v1/chat/completions",
        portReady: true, action: "create", entry: { id: params.modelId, name: params.modelId, vendor: "openai", url: "http://127.0.0.1:18321/v1/chat/completions" },
        managedEntries: [],
      };
    }
    if (method === "gateways.exportKeys.probe") { probeCalls.push(params); return new Promise((resolve) => { nextProbeResolver = resolve; }); }
    return {};
  }, {
    onEvent: (topic, fn) => {
      if (!eventHandlers.has(topic)) eventHandlers.set(topic, new Set());
      eventHandlers.get(topic).add(fn);
      return () => eventHandlers.get(topic)?.delete(fn);
    },
  });
  const activeKey = makeKeyRow("aaaaaaaaaaaaaaaaaaaaaaaa", "Main Key", "111111111111");
  const view = await mountInProviders(t, mod, bridge, mod.React.createElement(mod.ExternalConfigDialog, {
    open: true, groupId: "grp-1", groupName: "Team", groupProtocol: "openai-chat",
    keys: [activeKey], defaultModel: "gpt-5", availableModels: ["gpt-5", "gpt-5-mini"],
    onClose: () => {}, onCreateDefaultKey: async () => null, onJumpPortConfig: () => {}, onStatus: () => {},
  }));
  const { doc, activeIntervalCount } = view;
  const startBtn = () => byAction(doc.body, "start-export-key-probe");
  const probeCard = () => doc.body.findAll((el) => el.hasAttribute("data-external-config-probe"))[0];
  const probePayload = (extra) => ({ keyId: activeKey.keyId, protocol: "openai-chat", path: "/v1/chat/completions", model: "gpt-5", ...extra });
  const resolveProbe = (extra) => mod.act(async () => { nextProbeResolver(probePayload(extra)); });
  const finishProbe = (extra) => mod.act(async () => { emitEvent(mod.EXPORT_KEY_PROBE_FINISHED_EVENT, probePayload({ phase: "completed", connected: true, status: 200, errorKind: "none", ...extra })); });

  try {
    assert.ok(eventHandlers.get(mod.EXPORT_KEY_PROBE_FINISHED_EVENT)?.size > 0, "dialog must subscribe to probeFinished event");

    // Probe #1: responding stops 15s timer & keeps retry enabled
    await click(mod, startBtn());
    assert.equal(probeCalls.length, 1);
    const probeId1 = probeCalls[0].probeId;
    assert.equal(typeof probeId1, "string");
    assert.ok(probeId1.length > 0);
    assert.equal(probeCard().getAttribute("data-probe-status"), "listening");

    await resolveProbe({ probeId: probeId1, phase: "responding", observedAt: "2026-12-27T09:00:00.000Z", connected: false });
    assert.equal(probeCard().getAttribute("data-probe-status"), "responding");
    assert.equal(activeIntervalCount(), 0, "15s first-request timer must stop immediately upon responding");
    assert.match(probeCard().textContent, /已收到请求 · 响应中/);
    assert.equal(startBtn().disabled, false, "retry must stay enabled during long response");

    // Probe #2: old probeId1 completion ignored; probeId2 completes cleanly
    await click(mod, startBtn());
    assert.equal(probeCalls.length, 2);
    const probeId2 = probeCalls[1].probeId;
    assert.notEqual(probeId2, probeId1);
    await finishProbe({ probeId: probeId1 });
    assert.equal(probeCard().getAttribute("data-probe-status"), "listening", "late completion from old probeId1 must be ignored");

    await resolveProbe({ probeId: probeId2, phase: "responding", connected: false });
    await finishProbe({ probeId: probeId2 });
    assert.equal(probeCard().getAttribute("data-probe-status"), "completed");
    assert.match(probeCard().textContent, /已连通.*gpt-5.*HTTP 200/);

    // Probe #3: legacy path (final result directly without phase)
    await click(mod, startBtn());
    await resolveProbe({ connected: true, status: 200, errorKind: "none" });
    assert.equal(probeCard().getAttribute("data-probe-status"), "completed");
    assert.match(probeCard().textContent, /已连通/);

    // Probe #4: switching target model invalidates probe and ignores late completion
    await click(mod, startBtn());
    const probeId4 = probeCalls[3].probeId;
    await resolveProbe({ probeId: probeId4, phase: "responding", connected: false });
    await click(mod, byBtn(doc.body, "gpt-5-mini"));
    assert.equal(probeCard().getAttribute("data-probe-status"), "idle");
    await finishProbe({ probeId: probeId4 });
    assert.equal(probeCard().getAttribute("data-probe-status"), "idle", "switching target must ignore late completion");
  } finally {
    await view.unmount();
  }
});

test("new gate-of-ai i18n keys have clean zh-CN & en copy with zero CJK leaks in en", async () => {
  const mod = await loadUiBundle();
  const newKeys = [
    "gate.proxyTab.nodeUrlHint", "gate.cred.foldPending", "gate.cred.pendingBadge",
    "gate.export.copyTemplate", "gate.export.templateLabel", "gate.export.disabledKeyCopyTip",
    "gate.export.uncertainKeyActionTip", "gate.export.allDisabledSnippetHint",
    "gate.export.revokeUncertainBadge", "gate.export.revokeUncertainHint",
    "gate.export.revokeUncertainErr", "gate.export.revokedCleanupFailedStatus",
  ];
  for (const key of newKeys) {
    const entry = mod.GATE_MESSAGES[key];
    assert.ok(entry && entry["zh-CN"]?.trim(), `missing zh-CN for ${key}`);
    assert.ok(entry && entry.en?.trim(), `missing en for ${key}`);
    assert.doesNotMatch(entry.en, /[\u4e00-\u9fff]/, `CJK character leaked in en copy for ${key}`);
  }
});
