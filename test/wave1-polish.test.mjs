import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createGatewayUsageDataSource,
  isValidAdapterEgressDomain,
  isValidAdapterHttpUrl,
  isValidAdapterQuotaEndpoint,
  isValidAdapterQuotaPath,
  isValidAdapterRelativePath,
  isValidProxyRoutePattern,
  parseBoundedUnitPrice,
  parseCustomRoutePatterns,
  parseOptionalPositiveBudget,
  resolveVmDefaultOnEdit,
  routePatternPreview,
  shiftTrackedIndexOnMove,
  shiftTrackedIndexOnRemove,
  validateCustomRouteDomains,
  validateOptionalIntRange,
  validateRetryableStatusesInput,
} from "../ui/src/gate-validation.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LEGACY_TERMS =
  /友AI之馆|万径通|AI之手|命途|AI的回响|忆庭|AI 市集|AI市集|云石市集|星河阁|Library of AI|Gate of AI|Hand of AI|Path of AI|Echoes of AI|Market of AI/;

function collectFiles(dir, exts) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(full, exts));
    else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out;
}

describe("gate-of-ai Wave 1 polish guards & validation helpers", () => {
  it("#29/#63/#69 budget, pricing, and gateway failover policy validators enforce strict bounds", () => {
    // #29 Budget validation (> 0 and <= cap)
    assert.deepEqual(parseOptionalPositiveBudget(""), { ok: true, value: null });
    assert.deepEqual(parseOptionalPositiveBudget("0"), { ok: false, reason: "must_be_positive" });
    assert.deepEqual(parseOptionalPositiveBudget("-5"), { ok: false, reason: "must_be_positive" });
    assert.equal(parseOptionalPositiveBudget("1e10").ok, false);
    assert.deepEqual(parseOptionalPositiveBudget("100.5"), { ok: true, value: 100.5 });
    assert.equal(parseOptionalPositiveBudget("12.5", { integer: true }).ok, false);
    assert.deepEqual(parseOptionalPositiveBudget("500000", { integer: true }), { ok: true, value: 500000 });

    // #69 Model pricing validation (0..10000)
    assert.deepEqual(parseBoundedUnitPrice("0"), { ok: true, value: 0 });
    assert.deepEqual(parseBoundedUnitPrice("15.5"), { ok: true, value: 15.5 });
    assert.deepEqual(parseBoundedUnitPrice("-1"), { ok: false, reason: "invalid" });
    assert.equal(parseBoundedUnitPrice("10001").ok, false);

    // #63 Gateway timeout / cooldown / maxAttempts / retryable statuses
    assert.equal(validateOptionalIntRange("", 5000, 600000), "ok");
    assert.equal(validateOptionalIntRange("4999", 5000, 600000), "invalid");
    assert.equal(validateOptionalIntRange("600001", 5000, 600000), "invalid");
    assert.equal(validateOptionalIntRange("120.5", 5000, 600000), "invalid");
    assert.equal(validateOptionalIntRange("30000", 5000, 600000), "ok");
    const nonRetryable = new Set([400, 401, 403, 404]);
    assert.equal(validateRetryableStatusesInput("429, 500, 503", nonRetryable).valid, true);
    assert.equal(validateRetryableStatusesInput("200, 429", nonRetryable).valid, false);
    assert.equal(validateRetryableStatusesInput("401, 429", nonRetryable).valid, false);
    assert.equal(validateRetryableStatusesInput("abc", nonRetryable).valid, false);
  });

  it("#77/#103 proxy route pattern & local adapter field validators reject malformed inputs", () => {
    // #77 Custom proxy route patterns: split ONLY on comma/newline so whitespace inside one entry is rejected
    assert.deepEqual(parseCustomRoutePatterns("api.openai.com, *.anthropic.com\n10.0.0.0/8"), [
      "api.openai.com",
      "*.anthropic.com",
      "10.0.0.0/8",
    ]);
    assert.equal(isValidProxyRoutePattern("api.openai.com"), true);
    assert.equal(isValidProxyRoutePattern("*.example.com"), true);
    assert.equal(isValidProxyRoutePattern("192.168.1.0/24"), true);
    assert.equal(isValidProxyRoutePattern("not a domain"), false);
    assert.equal(isValidProxyRoutePattern("https://api.openai.com"), false);
    assert.equal(isValidProxyRoutePattern("*."), false);
    // Reject malformed numeric IPs & numeric TLDs (#77/#103)
    assert.equal(isValidProxyRoutePattern("999.1.2.3"), false);
    assert.equal(isValidProxyRoutePattern("012.2.3.4"), false);
    assert.equal(isValidProxyRoutePattern("*.999.1.2.3"), false);
    assert.equal(isValidProxyRoutePattern("foo.123"), false);
    assert.equal(isValidProxyRoutePattern("127.0.0.1"), true);
    assert.equal(isValidAdapterEgressDomain("999.1.2.3"), false);
    assert.equal(isValidAdapterEgressDomain("012.2.3.4"), false);
    assert.equal(isValidAdapterEgressDomain("*.foo.123"), false);
    assert.equal(isValidAdapterEgressDomain("127.0.0.1"), true);

    const invalid = validateCustomRouteDomains("api.openai.com\nnot a domain, https://bad.example");
    assert.deepEqual(invalid, { ok: false, reason: "invalid", invalidPatterns: ["not a domain", "https://bad.example"] });

    // Strip credentials, query strings, fragments, and clamp long echoes (#77/#103 P2-5)
    const leak = validateCustomRouteDomains(
      "https://user:supersecret@example.test/v1?token=secret123#frag, user2:pw@bad.host?k=1",
    );
    assert.equal(leak.ok, false);
    assert.deepEqual(leak.invalidPatterns, ["https://example.test/v1", "bad.host"]);
    for (const echoed of leak.invalidPatterns ?? []) {
      assert.equal(echoed.includes("supersecret"), false);
      assert.equal(echoed.includes("secret123"), false);
      assert.equal(echoed.includes("pw"), false);
      assert.equal(echoed.includes("frag"), false);
    }
    const longSanitized = routePatternPreview(`https://u:p@${"a".repeat(90)}.example/path?secret=1`);
    assert.equal(longSanitized.length <= 64, true);
    assert.equal(longSanitized.includes("secret"), false);

    // #103 Local adapter validators
    assert.equal(isValidAdapterHttpUrl("https://api.example.com/v1"), true);
    assert.equal(isValidAdapterHttpUrl("ftp://api.example.com"), false);
    assert.equal(isValidAdapterHttpUrl("https://user:pass@api.example.com"), false);
    assert.equal(isValidAdapterRelativePath("/v1/models"), true);
    assert.equal(isValidAdapterRelativePath("v1/models"), false);
    assert.equal(isValidAdapterQuotaEndpoint("https://api.example.com/usage"), true);
    assert.equal(isValidAdapterQuotaEndpoint("/v1/balance"), true);
    assert.equal(isValidAdapterQuotaEndpoint("not-an-endpoint"), false);
    assert.equal(isValidAdapterQuotaPath("data.balance"), true);
    assert.equal(isValidAdapterQuotaPath("data..balance"), false);
    assert.equal(isValidAdapterEgressDomain("api.example.com"), true);
    assert.equal(isValidAdapterEgressDomain("https://api.example.com"), false);
  });

  it("#18 UsagePanel dataSource stays purely read-only with bounded RPC counts and no refresh self-loop", async () => {
    const calls = [];
    let hostRefreshCount = 0;
    const mockBridge = {
      async invoke(method, params) {
        calls.push({ method, params });
        return { ok: true };
      },
    };
    const ds = createGatewayUsageDataSource(mockBridge, () => "unavailable");

    // Simulate UsageDashboard lifecycle: initial load -> manual refresh -> filter change -> host refreshSeq push
    await ds.fetchSummary({ range: "7d", groupBy: "model" });
    await ds.fetchSummary({ range: "7d", groupBy: "model" });
    await ds.fetchSummary({ range: "30d", groupBy: "member" });
    await ds.fetchSummary({ range: "30d", groupBy: "member" });
    await ds.fetchLedger({ range: "30d", groupBy: "detail" });

    assert.equal(hostRefreshCount, 0);
    assert.equal(calls.filter((c) => c.method === "gateway.usage.summary").length, 4);
    assert.equal(calls.filter((c) => c.method === "gateway.usage.ledger").length, 1);
    assert.equal(calls.every((c) => c.params.source === "gateway"), true);

    const usagePanelSrc = readFileSync(resolve(REPO_ROOT, "ui/src/components/UsagePanel.tsx"), "utf8");
    assert.equal(usagePanelSrc.includes("onRefreshHostRef"), false, "UsagePanel must not invoke host refresh inside fetchSummary");
    assert.equal(usagePanelSrc.includes("didInitialFetchRef"), false, "UsagePanel must not carry didInitialFetchRef side effect");
    assert.match(usagePanelSrc, /setConfirmingReset\(false\);\s*\}, \[scopedGatewayId\]\)/);
  });

  it("#104 clearing and retyping the default virtual model keeps defaultModel bound across B -> '' -> C", () => {
    let vms = [{ id: "A" }, { id: "B" }];
    let defaultModel = "B";
    let tracked = null;

    // Step 1: user selects all & clears "B" -> ""
    const step1 = resolveVmDefaultOnEdit({
      virtualModels: vms,
      defaultModel,
      vmIdx: 1,
      nextId: "",
      trackedDefaultIdx: tracked,
    });
    assert.equal(step1.shouldFollowDefault, true);
    assert.equal(step1.nextDefaultModel, "");
    assert.equal(step1.nextTrackedDefaultIdx, 1);
    vms = vms.map((v, i) => (i === 1 ? { id: "" } : v));
    defaultModel = step1.nextDefaultModel;
    tracked = step1.nextTrackedDefaultIdx;

    // Step 2: user types "C" into the same row -> defaultModel follows to "C" (does NOT fall back to "A")
    const step2 = resolveVmDefaultOnEdit({
      virtualModels: vms,
      defaultModel,
      vmIdx: 1,
      nextId: "C",
      trackedDefaultIdx: tracked,
    });
    assert.equal(step2.shouldFollowDefault, true);
    assert.equal(step2.nextDefaultModel, "C");
    assert.equal(step2.nextTrackedDefaultIdx, 1);

    // Explicitly clearing defaultModel dropdown (tracked = null) must not hijack later empty-row edits
    const explicitClear = resolveVmDefaultOnEdit({
      virtualModels: [{ id: "A" }, { id: "" }],
      defaultModel: "",
      vmIdx: 1,
      nextId: "D",
      trackedDefaultIdx: null,
    });
    assert.equal(explicitClear.shouldFollowDefault, false);
    assert.equal(explicitClear.nextDefaultModel, "");

    // Reordering / removing rows preserves tracked index consistency
    assert.equal(shiftTrackedIndexOnMove(1, 1, 0), 0);
    assert.equal(shiftTrackedIndexOnMove(0, 1, 0), 1);
    assert.equal(shiftTrackedIndexOnRemove(2, 0), 1);
    assert.equal(shiftTrackedIndexOnRemove(1, 1), null);
  });

  it("#17/#79/#103 static terminology, EN table, and i18n key completeness guard", () => {
    const uiFiles = [
      resolve(REPO_ROOT, "ui/index.html"),
      ...collectFiles(resolve(REPO_ROOT, "ui/src"), [".ts", ".tsx"]),
    ];
    for (const file of uiFiles) {
      const content = readFileSync(file, "utf8");
      const match = content.match(LEGACY_TERMS);
      assert.equal(match, null, `Legacy term "${match?.[0]}" found in ${file}`);
    }

    for (const rel of ["src/contract.ts", "src/router.ts", "src/plugin.ts", "src/external-config.ts"]) {
      const content = readFileSync(resolve(REPO_ROOT, rel), "utf8");
      const match = content.match(LEGACY_TERMS);
      assert.equal(match, null, `Legacy term "${match?.[0]}" found in ${rel}`);
      assert.equal(content.includes("模型与网络"), false, `Legacy bookmark name "模型与网络" found in ${rel}`);
    }
    const manifest = JSON.parse(readFileSync(resolve(REPO_ROOT, "plugin.json"), "utf8"));
    for (const field of [manifest.name ?? "", manifest.ui?.title ?? ""]) {
      const match = field.match(LEGACY_TERMS);
      assert.equal(match, null, `Legacy term "${match?.[0]}" found in plugin.json`);
    }

    const i18nText = readFileSync(resolve(REPO_ROOT, "ui/src/i18n.ts"), "utf8");
    const keys = new Set();
    for (const m of i18nText.matchAll(/"([a-zA-Z0-9_.-]+)"\s*:\s*\{/g)) {
      keys.add(m[1]);
    }

    // #103 Quota mode dropdown labels must not embed raw English enum ids in Chinese copy
    assert.equal(i18nText.includes("(manual-only)"), false);
    assert.equal(i18nText.includes("(rate-limit-headers)"), false);
    assert.equal(i18nText.includes("(balance-api)"), false);

    // Zero Han characters in EN i18n values
    for (const m of i18nText.matchAll(/\ben\s*:\s*"((?:\\.|[^"\\])*)"/g)) {
      assert.equal(
        /\p{Script=Han}/u.test(m[1]),
        false,
        `Unexpected CJK character in EN i18n string: "${m[1]}"`,
      );
    }

    // Every literal gt("gate....") call in UI must exist in i18n.ts
    for (const file of uiFiles) {
      if ((!file.endsWith(".ts") && !file.endsWith(".tsx")) || file.endsWith("/i18n.ts")) continue;
      const content = readFileSync(file, "utf8");
      for (const m of content.matchAll(/\bgt\(\s*"(gate\.[a-zA-Z0-9_.-]+)"/g)) {
        assert.ok(keys.has(m[1]), `Missing i18n key "${m[1]}" referenced in ${file}`);
      }
    }
  });
});
