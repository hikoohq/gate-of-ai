import { getReactProps, withFakeDom as withSharedFakeDom } from "@hikoo-core/ai-weaver-ui/testing/dom";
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

function withFakeDom(fn) {
  return withSharedFakeDom(({ doc, container }) => {
    const focusedLog = [];
    const wrapEl = (el) => {
      const origFocus = el.focus.bind(el);
      el.focus = () => { focusedLog.push({ id: el.id, name: el.name, tag: el.tagName }); origFocus(); };
      el.select = () => {};
      return el;
    };
    const origCreate = doc.createElement.bind(doc);
    const origCreateNS = doc.createElementNS.bind(doc);
    doc.createElement = (tag) => wrapEl(origCreate(tag));
    doc.createElementNS = (ns, tag) => wrapEl(origCreateNS(ns, tag));
    return fn({ container, doc, focusedLog });
  });
}

const reactProps = (el) => getReactProps(el) ?? {};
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
