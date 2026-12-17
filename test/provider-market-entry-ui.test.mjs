import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const CJK_RE = /[\u4e00-\u9fff]/;

test("GatewayCatalogTab renders persistent provider market button in 0-item and N-item states, never on groups", async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), "gate-market-entry-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const outfile = join(tmp, "catalog-tab.cjs");
  const require = createRequire(import.meta.url);
  const reactRoot = dirname(require.resolve("react/package.json"));

  await build({
    bundle: true,
    format: "cjs",
    platform: "node",
    outfile,
    jsx: "automatic",
    logLevel: "silent",
    alias: { react: reactRoot },
    define: { "process.env.NODE_ENV": '"production"' },
    stdin: {
      resolveDir: fileURLToPath(new URL("../ui/src", import.meta.url)),
      loader: "tsx",
      contents: `
        import { renderToStaticMarkup } from "react-dom/server";
        import { i18n } from "@hikoo-core/ai-weaver-ui";
        import { PaperToastProvider, UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";
        import { GatewayCatalogTab } from "./components/GatewayCatalogTab.tsx";
        import { createDraftFromGateway } from "./gateway-draft.ts";
        import { gt } from "./i18n.ts";

        const bridge = {
          platform: "darwin",
          invoke: async () => ({}),
          onEvent: () => () => undefined,
          getPreferences: async () => ({ locale: "zh-CN", theme: "day", density: "compact", motion: "system" }),
          setPreferences: async (p) => p,
          onPreferencesChange: () => () => undefined,
        };

        function makeCtrl(entryKind, gateways) {
          return {
            listState: { gateways, issues: [], nodeTags: {} },
            adapters: [],
            localAdapterCount: 0,
            localAdapterIssues: [],
            setLocalAdapterIssues: () => {},
            egressPresets: [],
            networkRouting: { specVersion: "1", nodes: [], rules: [] },
            networkRoutingLoaded: true,
            networkRoutingError: null,
            refreshNetworkRouting: async () => {},
            subscriptionTargets: [],
            selected: null,
            creating: false,
            createExiting: false,
            draft: createDraftFromGateway(undefined, entryKind),
            dirty: false,
            sectionDirty: {},
            draftChangeToken: 0,
            desktopMode: "split",
            setDesktopMode: () => {},
            mobileView: "list",
            setMobileView: () => {},
            usageRefreshSeq: 0,
            setUsageRefreshSeq: () => {},
            secretResetTick: 0,
            bumpSecretResetTick: () => {},
            lastSync: new Date(),
            statusMessage: "",
            statusIsError: false,
            setStatus: () => {},
            setActionNotice: () => {},
            testResult: null,
            clearTestResult: () => {},
            refreshing: false,
            saving: false,
            testing: false,
            testingProtocol: null,
            mergeCandidates: [],
            quotaRefreshing: false,
            quotaRefreshingIds: new Set(),
            subscriptionStatus: null,
            subscriptionLoading: false,
            subscriptionBusy: false,
            deleteTarget: null,
            setDeleteTarget: () => {},
            deleting: false,
            pendingDiscard: null,
            setPendingDiscard: () => {},
            requestDiscard: () => {},
            confirmDiscard: () => {},
            pendingKeyReuseConfirm: null,
            handleConfirmKeyReuse: () => {},
            handleCancelKeyReuse: () => {},
            apiKeyEditSeq: 0,
            proxyCredEditSeq: 0,
            presetResetTick: 0,
            editorGen: 0,
            providerCount: gateways.filter((g) => g.entryKind !== "group").length,
            groupCount: gateways.filter((g) => g.entryKind === "group").length,
            attentionCount: 0,
            allUserTags: [],
            openEditor: () => {},
            startDerivedGroup: () => {},
            handleResetDraft: () => {},
            clearSelection: () => {},
            cancelCreate: () => {},
            withDiscardGuard: (fn) => fn(),
            refresh: async () => {},
            handleSelectGateway: () => {},
            handleDraftChange: () => {},
            handleAdapterChange: () => {},
            handleSelectPreset: () => {},
            handleSelectSubscriptionPreset: () => {},
            handleSwitchSourceMode: () => {},
            handleSave: async () => {},
            handleLocalAdapterSaved: async () => {},
            handleLocalAdapterDeleted: async () => {},
            handleTest: async () => {},
            handleConfirmDelete: async () => {},
            handleCooldownExpired: () => {},
            handleModelsFetched: () => {},
            handlePickDefault: () => {},
            handlePickMapping: () => {},
            handleMergedProviders: async () => {},
            collectRemoteDraft: () => null,
            handleNetworkRoutingSaved: () => {},
            handleProxyStatusUpdated: () => {},
            handleRefreshQuota: async () => {},
            handleRefreshProviderQuota: async () => {},
            handleRefreshPoolProviders: async () => {},
            handleSubscriptionStart: async () => {},
            handleSubscriptionCancel: async () => {},
            handleSubscriptionLogout: async () => {},
          };
        }

        export function renderTab(entryKind, gateways, includeMarketHandler = true) {
          return renderToStaticMarkup(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <GatewayCatalogTab
                  entryKind={entryKind}
                  active={true}
                  ctrl={makeCtrl(entryKind, gateways)}
                  onStartNew={() => {}}
                  onOpenMarket={includeMarketHandler ? () => {} : undefined}
                  onOpenProxyTab={() => {}}
                  onOpenUsageTab={() => {}}
                />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        }
        export { gt, i18n };
      `,
    },
  });

  const { renderTab, gt, i18n } = require(outfile);

  const emptyProviderHtml = renderTab("provider", []);
  assert.match(emptyProviderHtml, /data-action="open-provider-market"/);
  assert.match(emptyProviderHtml, /gate-catalog-layout--provider/);
  assert.match(emptyProviderHtml, /data-sld-custom-compact="true"/);

  const populatedProviderHtml = renderTab("provider", [
    {
      id: "openai-demo",
      entryKind: "provider",
      name: "OpenAI Demo",
      protocol: "openai-responses",
      upstreamUrl: "https://api.openai.com/v1",
      authMode: "bearer",
      enabled: true,
      hasApiKey: true,
      userTags: [],
    },
  ]);
  assert.match(populatedProviderHtml, /data-action="open-provider-market"/);
  assert.match(populatedProviderHtml, /gate-catalog-layout--provider/);

  const groupHtml = renderTab("group", [], false);
  assert.doesNotMatch(groupHtml, /data-action="open-provider-market"/);
  assert.doesNotMatch(groupHtml, /gate-catalog-layout--provider/);

  const prev = i18n.get();
  try {
    for (const locale of ["zh-CN", "en"]) {
      i18n.set(locale);
      for (const value of [
        gt("gate.market.installFromMarket"),
        gt("gate.market.backToProviders"),
        gt("gate.market.installRefreshWarn"),
        gt("gate.market.uninstallRefreshWarn", { id: "demo-provider" }),
      ]) {
        assert.ok(value.length > 0);
        assert.equal(/\{[a-zA-Z0-9_]+\}/.test(value), false);
        if (locale === "en") assert.equal(CJK_RE.test(value), false, `English leaked Chinese: ${value}`);
      }
    }
  } finally {
    i18n.set(prev);
  }
});
