import * as assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { chmod, mkdir, readFile, stat, symlink, unlink, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate as turn, setTimeout as delay } from "node:timers/promises";
import {
  classifyQuotaState, computeQuotaLinearForecast, primaryQuotaWindowKey, quotaAlertDedupKey, QUOTA_BALANCE_SERIES_KEY,
  quotaWindowSeriesKey, VortexError,
  type HarnessModelEndpoint,
} from "@hikoo-core/ai-law-contracts";
import { isProviderGateway, validateGateway, type Gateway, type ProviderGateway } from "@hikoo-core/ai-scroll-spec";
import { BUILTIN_BY_ID } from "./adapter-presets.js";
import { AdapterRegistry } from "./adapters.js";
import { Gateways } from "./gateways.js";
import { HealthTracker } from "./health.js";
import { miniMaxErrorClassifier, replayUpstreamPrefix, upstreamUrl } from "./upstream.js";
import { PLUGIN_ID, usesOpenCodeGoQuota, type GatewayListItem, type GatewayModelListResult,
  type GatewayQuotaQueryResult, type GatewayQuotaSnapshot, type GatewayTestResult } from "./contract.js";
import { apiKey, group, http, json, post, provider, routeFixtureHttps, setup, ui } from "./gateway.test.js";
import { parseQuotaResponseHeaders } from "./quota-headers.js";
import { quotaValuesSchema } from "./quota-store.js";
import {
  parseDeepSeekQuota, parseMiniMaxQuota, parseMoonshotQuota, parseOpenCodeGoQuota, parseOpenRouterCredits,
  parseOpenRouterQuota, parseStepFunQuota, QuotaTracker, type QuotaValues,
} from "./quota.js";
import { upstreamHeaders } from "./upstream.js";
import { readErrorPrefix } from "./transport.js";
import { BurnRateHistory, smartResetRank } from "./quota-analysis.js";
import { oauth, protocol as subscriptionProtocol } from "./test/subscription-fixture.js";

const openRouter = (url: string, fields = {}) => provider(url, { authMode: "api-key", adapter: "openrouter", ...fields });
const realSetTimeout = setTimeout;
const quotas = (app: Awaited<ReturnType<typeof setup>>, ids: string[], refresh = false, auto?: boolean) =>
  app.call<GatewayQuotaQueryResult>("gateways.quota.get", { ids, refresh, ...(auto !== undefined && { auto }) }).then(({ snapshots }) => snapshots);
type App = Awaited<ReturnType<typeof setup>>;
const quotaTopic = PLUGIN_ID + ".quota.changed";
const cachePath = (app: App) => join(app.home, "cache", "quota-snapshots.json");
const cacheRows = async (app: App) => (JSON.parse(await readFile(cachePath(app), "utf8")) as { entries: Record<string, {
  fingerprint: string; snapshot?: GatewayQuotaSnapshot; headerSnapshot?: GatewayQuotaSnapshot;
}> }).entries;
const listUi = (app: App, autoRefresh?: boolean) => app.call<{ gateways: GatewayListItem[] }>("gateways.list", { autoRefresh }, ui).then(result => result.gateways);
const selectUi = (app: App, id: string, autoRefresh?: boolean) => app.call<GatewayListItem>("gateways.get", { id, autoRefresh }, ui);

async function waitUntil(t: TestContext, events: EventEmitter, name: string, ready: () => boolean) {
  while (!ready()) await once(events, name, { signal: t.signal });
}

function nextQuota(app: App, id: string, match: (snapshot: GatewayQuotaSnapshot) => boolean) {
  return new Promise<GatewayQuotaSnapshot>(resolve => {
    const receive = ({ gatewayId, snapshot }: { gatewayId: string; snapshot: GatewayQuotaSnapshot }) => {
      if (gatewayId !== id || !match(snapshot)) return;
      app.events.off(quotaTopic, receive);
      resolve(snapshot);
    };
    app.events.on(quotaTopic, receive);
  });
}

function captureHeaderObserver(t: TestContext) {
  let tracker: QuotaTracker | undefined;
  let catalog: Map<string, Gateway> | undefined;
  const setCatalog = QuotaTracker.prototype.setCatalog;
  t.mock.method(QuotaTracker.prototype, "setCatalog", function (this: QuotaTracker, gateways: Map<string, Gateway>) {
    tracker = this;
    catalog = gateways;
    setCatalog.call(this, gateways);
  });
  return (id: string, headers: Record<string, string>, status = 200) => {
    const gateway = catalog?.get(id);
    assert.ok(tracker && gateway && isProviderGateway(gateway));
    tracker.observeHeaders(gateway, new Headers(headers), status);
  };
}

test("gateway forecasts isolate OpenCode Go query and inference windows and restore balance history", async t => {
  const start = Date.UTC(2026, 10, 1), minute = 60_000;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  let rolling = 10, balance = 60, queryCount = 0, balanceCount = 0;
  let resetsAt = new Date(start + 3 * minute).toISOString();
  const observeHeaders = captureHeaderObserver(t);
  const upstream = QuotaTracker.prototype as unknown as { query(id: string): Promise<{ values: QuotaValues }> };
  t.mock.method(upstream, "query", async (id: string) => {
    if (id === "go") {
      queryCount++;
      return { values: parseOpenCodeGoQuota({
        status: 200, headers: {}, body: JSON.stringify({ usage: { rolling: { percent: rolling, resetsAt } } }),
      }) };
    }
    assert.equal(id, "wallet");
    balanceCount++;
    return { values: parseOpenRouterQuota(JSON.stringify({ limit_remaining: balance })) };
  });
  const app = await setup(t);
  await app.save("go", provider("https://opencode.ai/inference/go/openai/v1", {
    adapter: "opencode-go", authMode: undefined, authHeader: "x-api-key", authPrefix: "",
  }), { apiKey });
  const wallet = openRouter("https://openrouter.ai/api/v1");
  await app.save("wallet", wallet, { apiKey });
  const published = new Map<string, GatewayQuotaSnapshot>();
  app.events.on(quotaTopic, ({ gatewayId, snapshot }) => published.set(gatewayId, snapshot));
  await quotas(app, ["go", "wallet"], true);

  t.mock.timers.tick(minute / 2);
  observeHeaders("go", { "anthropic-ratelimit-unified-5h-utilization": "0.70" });
  assert.deepEqual((await quotas(app, ["go"]))[0].sampleHistory?.["5h"].points, [{ t: start, v: 10 }]);

  t.mock.timers.tick(minute / 2);
  rolling = 20;
  balance = 50;
  const [periodic, absolute] = await quotas(app, ["go", "wallet"], true);
  assert.deepEqual(periodic.sampleHistory?.["5h"].points, [{ t: start, v: 10 }, { t: start + minute, v: 20 }]);
  assert.deepEqual(absolute.sampleHistory?.[QUOTA_BALANCE_SERIES_KEY].points, [{ t: start, v: 60 }, { t: start + minute, v: 50 }]);
  const periodPrediction = computeQuotaLinearForecast({ series: periodic.sampleHistory?.["5h"], currentUsedPercent: rolling,
    resetsAt, lookback: "1h", nowMs: Date.now() });
  const balancePrediction = computeQuotaLinearForecast({ series: absolute.sampleHistory?.[QUOTA_BALANCE_SERIES_KEY],
    currentRemaining: balance, lookback: "1h", nowMs: Date.now() });
  assert.deepEqual([periodPrediction.rateText, periodPrediction.etaText, balancePrediction.rateText, balancePrediction.etaText],
    ["600%/H", "8M", "$600/H", "5M"]);
  assert.deepEqual(published.get("go")?.sampleHistory, periodic.sampleHistory);

  await app.restart();
  assert.deepEqual((await quotas(app, ["go", "wallet"])).map(row => row.sampleHistory), [periodic.sampleHistory, absolute.sampleHistory]);
  const cached = await cacheRows(app);
  assert.deepEqual(cached.go.headerSnapshot?.sampleHistory?.["5h"].points, [{ t: start + minute / 2, v: 70 }]);
  if (process.platform !== "win32") assert.equal((await stat(cachePath(app))).mode & 0o777, 0o600);
  t.mock.timers.tick(2 * minute);
  assert.equal((await quotas(app, ["go"]))[0].windows?.[0].resetElapsed, true);
  rolling = 0;
  resetsAt = new Date(Date.now() + 5 * 60 * minute).toISOString();
  const [rolled] = await quotas(app, ["go"], true);
  assert.deepEqual(rolled.sampleHistory?.["5h"].points, [{ t: start + 3 * minute, v: 0 }]);
  assert.equal(computeQuotaLinearForecast({ series: rolled.sampleHistory?.["5h"], currentUsedPercent: 0,
    lookback: "1h", nowMs: Date.now() }).etaText, "--");

  await app.save("wallet", wallet, { apiKey: "rotated-key" });
  assert.equal((await quotas(app, ["wallet"]))[0].sampleHistory, undefined);
  await app.call("gateways.delete", { id: "go" }, ui);
  assert.deepEqual(await cacheRows(app), {});
  assert.deepEqual([queryCount, balanceCount], [3, 2]);
});

test("response-header forecasts sample only windows measured by a successful response", async t => {
  const start = Date.UTC(2026, 10, 1), minute = 60_000, resetsAt = new Date(start + 60 * minute).toISOString();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const observeHeaders = captureHeaderObserver(t);
  const app = await setup(t);
  await app.save("headers", provider("https://fixture.invalid/v1"));
  await quotas(app, ["headers"]);
  observeHeaders("headers", {
    "anthropic-ratelimit-unified-5h-utilization": "0.15", "anthropic-ratelimit-unified-5h-reset": resetsAt,
    "anthropic-ratelimit-unified-7d-utilization": "0.20", "anthropic-ratelimit-unified-7d-reset": resetsAt,
  });
  t.mock.timers.tick(minute);
  observeHeaders("headers", {
    "anthropic-ratelimit-unified-7d-utilization": "0.40", "anthropic-ratelimit-unified-7d-reset": resetsAt,
  });
  const [measured] = await quotas(app, ["headers"]);
  assert.deepEqual(measured.sampleHistory?.["5h"].points, [{ t: start, v: 15 }]);
  assert.deepEqual(measured.sampleHistory?.["7d"].points, [{ t: start, v: 20 }, { t: start + minute, v: 40 }]);

  t.mock.timers.tick(minute);
  observeHeaders("headers", {
    "anthropic-ratelimit-unified-5h-utilization": "0.90", "anthropic-ratelimit-unified-5h-reset": resetsAt, "retry-after": "30",
  }, 429);
  assert.deepEqual((await quotas(app, ["headers"]))[0].sampleHistory, measured.sampleHistory);
  await app.restart();
  assert.deepEqual((await quotas(app, ["headers"]))[0].sampleHistory, measured.sampleHistory);
});

function forecastWindow(snapshot: GatewayQuotaSnapshot, key: string) {
  const window = snapshot.windows?.find(row => row.key === key);
  assert.ok(window);
  return computeQuotaLinearForecast({
    series: snapshot.sampleHistory?.[quotaWindowSeriesKey(window)],
    currentUsedPercent: window.usedPercent,
    currentRemaining: window.remaining,
    resetsAt: window.resetsAt,
    unit: window.unit,
    lookback: "1h",
    nowMs: Date.now(),
  });
}

test("429 keeps the measured ETA in the same cycle and drops an old cycle forecast", async t => {
  const start = Date.UTC(2026, 10, 1), minute = 60_000;
  const oldReset = new Date(start + 3 * minute).toISOString();
  const newReset = new Date(start + 5 * 60 * minute).toISOString();
  const weeklyReset = new Date(start + 7 * 24 * 60 * minute).toISOString();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const observeHeaders = captureHeaderObserver(t);
  const app = await setup(t);
  const id = "forecast-429";
  await app.save(id, provider("https://fixture.invalid/v1"));
  await quotas(app, [id]);
  const published: GatewayQuotaSnapshot[] = [];
  app.events.on(quotaTopic, ({ gatewayId, snapshot }) => { if (gatewayId === id) published.push(snapshot); });
  const observe = (usage: string, reset: string, status = 200) => observeHeaders(id, {
    "anthropic-ratelimit-unified-5h-utilization": usage,
    "anthropic-ratelimit-unified-5h-reset": reset,
    ...(status === 429 ? { "retry-after": "30" } : {
      "anthropic-ratelimit-unified-7d-utilization": usage, "anthropic-ratelimit-unified-7d-reset": weeklyReset,
    }),
  }, status);
  const read = async () => (await quotas(app, [id]))[0];
  const forecastValues = (row: GatewayQuotaSnapshot) => {
    const { rateText, etaText } = forecastWindow(row, "5h");
    return [row.state, rateText, etaText];
  };
  observe("0.10", oldReset);
  t.mock.timers.tick(minute);
  observe("0.20", oldReset);
  const measured = await read();
  const measuredForecast = forecastWindow(measured, "5h");
  assert.ok(measuredForecast.etaMs! > Date.parse(oldReset) - Date.now());

  t.mock.timers.tick(11_000);
  observe("0.90", oldReset, 429);
  const sameCycle = await read();
  assert.equal(sameCycle.windows?.find(window => window.key === "5h")?.usedPercent, 90);
  assert.deepEqual(sameCycle.sampleHistory?.["5h"], measured.sampleHistory?.["5h"]);

  t.mock.timers.tick(1000);
  observe("0.0", newReset, 429);
  const newCycle = await read();
  assert.deepEqual([measured, sameCycle, newCycle].map(forecastValues), [
    ["ok", "600%/H", "8M"], ["rate_limited", "600%/H", "8M"], ["rate_limited", "--", "--"],
  ]);
  assert.equal(newCycle.sampleHistory?.["5h"], undefined);
  assert.deepEqual(newCycle.sampleHistory?.["7d"], measured.sampleHistory?.["7d"]);
  assert.deepEqual(published.at(-1)?.sampleHistory, newCycle.sampleHistory);
});

test("OpenRouter balance forecasts use dollars across cap changes and restart on top-ups", async t => {
  const start = Date.UTC(2026, 10, 1), minute = 60_000;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const amounts = new Map([
    ["changed-cap", { limit_remaining: 80, limit: 100 }],
    ["top-up", { limit_remaining: 90, limit: 100 }],
  ]);
  const upstream = QuotaTracker.prototype as unknown as { query(id: string): Promise<{ values: QuotaValues }> };
  t.mock.method(upstream, "query", async (id: string) => ({
    values: parseOpenRouterQuota(JSON.stringify(amounts.get(id))),
  }));
  const app = await setup(t);
  const ids = [...amounts.keys()];
  for (const id of ids) await app.save(id, openRouter("https://openrouter.ai/api/v1"), { apiKey });
  await quotas(app, ids, true);

  t.mock.timers.tick(minute);
  amounts.set("changed-cap", { limit_remaining: 80, limit: 200 });
  amounts.set("top-up", { limit_remaining: 80, limit: 100 });
  const [changed, consumed] = await quotas(app, ids, true);
  const forecastBalance = (row: GatewayQuotaSnapshot) => {
    const series = row.sampleHistory?.[QUOTA_BALANCE_SERIES_KEY];
    const { rateText, etaText } = computeQuotaLinearForecast({
      series, currentRemaining: row.remaining, unit: row.unit, lookback: "1h", nowMs: Date.now(),
    });
    return [series?.kind, series?.points.map(point => point.v), rateText, etaText];
  };

  t.mock.timers.tick(minute);
  amounts.set("top-up", { limit_remaining: 160, limit: 200 });
  const [toppedUp] = await quotas(app, ["top-up"], true);
  assert.deepEqual([changed, consumed, toppedUp].map(forecastBalance), [
    ["balance", [80, 80], "$0/H", "--"],
    ["balance", [90, 80], "$600/H", "8M"],
    ["balance", [160], "--", "--"],
  ]);
  await app.restart();
  const [restored] = await quotas(app, ["top-up"]);
  assert.deepEqual(restored.sampleHistory, toppedUp.sampleHistory);
});

test("daily request forecasts use exact counts with and without a declared limit", async t => {
  const start = Date.UTC(2026, 10, 1), minute = 60_000;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const observeHeaders = captureHeaderObserver(t);
  const app = await setup(t);
  const ids = ["daily", "capped-daily"];
  for (const id of ids) await app.save(id, provider("https://fixture.invalid/v1"));
  await quotas(app, ids);
  const observe = (remaining: string) => {
    for (const id of ids) observeHeaders(id, {
      "x-ratelimit-remaining-requests-day": remaining,
      ...(id === "capped-daily" && { "x-ratelimit-limit-requests-day": "10000" }),
    });
  };
  observe("9000");
  t.mock.timers.tick(minute);
  observe("8999");
  const measured = await quotas(app, ids);
  const prediction = (row: GatewayQuotaSnapshot) => {
    const { unit, ratePerHour, etaMs, etaText } = forecastWindow(row, "rpd");
    return [row.sampleHistory?.rpd.points.map(point => point.v), unit, ratePerHour, etaMs, etaText];
  };
  const expected = [[9000, 8999], "requests", 60, 8999 * minute, "6.2D"];
  assert.deepEqual(measured.map(prediction), [expected, expected]);
  await app.restart();
  assert.deepEqual((await quotas(app, ids)).map(prediction), [expected, expected]);
});

test("reopens private quota snapshots and retains reset cycles without restoring health", { timeout: 5000 }, async t => {
  const start = Date.parse("2026-12-01T00:00:00Z");
  const week = 7 * 24 * 3_600_000;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  let throttled = false;
  const origin = await http(t, (req, res) => {
    if (req.method === "GET") return json(res, { limit_remaining: 0, limit: 100 });
    res.setHeader("anthropic-ratelimit-unified-5h-utilization", "0.25");
    res.setHeader("anthropic-ratelimit-unified-5h-reset", new Date(start + 3_600_000).toISOString());
    res.setHeader("anthropic-ratelimit-unified-7d-utilization", "0.85");
    res.setHeader("anthropic-ratelimit-unified-7d-reset", new Date(start + week).toISOString());
    res.setHeader("x-codex-primary-used-percent", "15");
    res.setHeader("x-ratelimit-remaining-requests", "9");
    if (throttled) {
      res.setHeader("retry-after", "30");
      res.setHeader("x-ratelimit-reset-requests", "30s");
      return json(res, { error: { message: "Rate limit exceeded" } }, 429);
    }
    json(res, {});
  });
  const app = await setup(t);
  await app.save("balance", openRouter(origin), { apiKey });
  const { endpoint } = await app.issue(await app.save("windows", provider(origin)));
  await app.save("group", group(["balance"]));
  await quotas(app, ["balance"], true);
  await (await post(endpoint)).text();
  assert.ok((await app.get("windows")).quota?.windows?.some(window => window.key === "primary"));
  assert.equal((await app.get("balance")).health.status, "exhausted");
  await app.restart();
  const rows = await cacheRows(app);
  assert.deepEqual(Object.keys(rows).sort(), ["balance", "windows"]);
  assert.deepEqual(rows.windows.headerSnapshot?.windows?.map(w => w.key), ["5h", "7d"]);
  // Windows stat synthesizes mode bits and cannot verify POSIX cache permissions.
  if (process.platform !== "win32") {
    assert.equal((await stat(cachePath(app))).mode & 0o777, 0o600);
    assert.equal((await stat(dirname(cachePath(app)))).mode & 0o777, 0o700);
  }
  const listed = new Map((await listUi(app)).map(item => [item.id, item]));
  assert.deepEqual([listed.get("balance")?.quota?.state, listed.get("balance")?.health.status,
    (await selectUi(app, "group")).quota?.remaining], ["exhausted", "healthy", 0]);
  assert.deepEqual((await app.get("windows")).quota?.windows?.map(w => w.usedPercent), [25, 85]);

  throttled = true;
  const resumed = await app.issue(await app.get("windows"));
  const limited = await post(resumed.endpoint);
  await limited.text();
  assert.equal(limited.status, 429);
  const duringCooldown = (await app.get("windows")).quota;
  assert.equal(duringCooldown?.state, "rate_limited");
  assert.ok(duringCooldown.windows?.some(window => window.key === "rpm"));

  await chmod(cachePath(app), 0o644);
  t.mock.timers.tick(3_600_000);
  const windows = async () => (await app.get("windows")).quota;
  const projected = await windows();
  assert.equal(projected?.state, "low");
  assert.deepEqual(projected.windows?.map(({ key, usedPercent, resetElapsed, resetsAt }) => [key, usedPercent, resetElapsed, resetsAt]),
    [["5h", 0, true, undefined], ["7d", 85, undefined, new Date(start + week).toISOString()]]);
  assert.equal(projected.resetsAt, new Date(start + week).toISOString());
  await app.restart();
  // Windows stat cannot verify that restart restores POSIX owner-only permissions.
  if (process.platform !== "win32") assert.equal((await stat(cachePath(app))).mode & 0o777, 0o600);
  assert.deepEqual((await windows())?.windows, projected.windows);
  t.mock.timers.tick(week - 3_600_000);
  await app.restart();
  const reset = await windows();
  assert.deepEqual([reset?.source, reset?.state, reset?.resetsAt], ["response-header", "ok", undefined]);
  assert.deepEqual(reset?.windows?.map(({ key, usedPercent, resetElapsed }) => [key, usedPercent, resetElapsed]),
    [["5h", 0, true], ["7d", 0, true]]);
  assert.deepEqual((await cacheRows(app)).windows.headerSnapshot?.windows, rows.windows.headerSnapshot?.windows);

  const path = cachePath(app);
  const bytes = await readFile(path);
  await writeFile(path, "{broken");
  await app.restart();
  assert.equal((await app.get("balance")).quota?.remaining, undefined);
  // Windows lacks O_NOFOLLOW for opening the quota snapshot cache.
  if (process.platform !== "win32") {
    const target = join(app.home, "unrelated.json");
    await unlink(path);
    await writeFile(target, bytes, { mode: 0o644 });
    await symlink(target, path);
    await app.restart();
    assert.equal((await app.get("balance")).quota?.remaining, undefined);
    assert.equal((await stat(target)).mode & 0o777, 0o644);
    assert.deepEqual(await readFile(target), bytes);
  }
});

test("quota persistence sanitizes credential echoes and projects loaded data onto allowed fields", { timeout: 5000 }, async t => {
  const managementKey = "fixture-management-secret", proxyUsername = "fixture-proxy-user", proxyPassword = 'fixture-"proxy-pass"';
  const token = "sk-proj-EXAMPLE1234567890123456789";
  const credentials = [apiKey, managementKey, proxyUsername, proxyPassword, token];
  const proxy = await http(t, (_req, res) => json(res, { echo: credentials }));
  const builtin = BUILTIN_BY_ID.get("openrouter")!;
  t.mock.method(AdapterRegistry.prototype, "resolveQuota", async () => ({ ...builtin,
    planQuotaQuery: async () => ({ url: "http://quota.fixture.invalid/key", method: "GET" }),
    parseQuota: async () => ({ state: "ok", remaining: 9, unit: "usd", message: credentials.join("\n") + "\u0000",
      balanceBreakdown: [{ label: managementKey, amount: 9, unit: "usd" }], windows: [{ key: apiKey, usedPercent: 10 }],
      rawResponse: credentials, stale: true, burnRate: { percentPerHour: 10 } }),
  }));
  const app = await setup(t);
  await app.save("private", openRouter("https://openrouter.ai/api/v1", { proxy: { mode: "custom", url: proxy } }),
    { apiKey, managementKey, proxyUsername, proxyPassword });
  const [first] = await quotas(app, ["private"], true);
  assert.ok(credentials.every(value => !first.message?.includes(value) && !first.message?.includes("\u0000")));
  assert.deepEqual([first.balanceBreakdown?.[0]?.label, first.windows], ["[REDACTED]", undefined]);
  await app.restart();
  const bytes = await readFile(cachePath(app), "utf8");
  for (const value of [...credentials, "rawResponse", "burnRate", '"stale"']) assert.ok(!bytes.includes(value));
  const rows = await cacheRows(app), saved = rows.private.snapshot!;
  assert.deepEqual([saved.remaining, saved.balanceBreakdown?.[0]?.label, saved.windows], [9, "[REDACTED]", undefined]);

  await writeFile(cachePath(app), JSON.stringify({ version: 1, entries: {
    private: { ...rows.private, snapshot: { ...saved, message: `echo ${token}\r\npassword=loaded-pass`,
      consoleUrl: "https://name:loaded-pass@quota.example.test/", apiKey, burnRate: { percentPerHour: 10 },
      balanceBreakdown: [{ label: token, amount: 9, unit: "usd" }] } },
    invalid: { fingerprint: "malformed", snapshot: saved },
  } }));
  await app.restart();
  const clean = await cacheRows(app);
  const reopened = (await app.get("private")).quota;
  assert.deepEqual(Object.keys(clean), ["private"]);
  assert.equal(clean.private.snapshot?.consoleUrl, undefined);
  assert.deepEqual([reopened?.remaining, reopened?.consoleUrl, reopened?.balanceBreakdown?.[0]?.label],
    [9, "https://openrouter.ai/settings/credits", "[REDACTED]"]);
  const cleaned = await readFile(cachePath(app), "utf8");
  for (const value of [token, "loaded-pass", apiKey, "burnRate"]) assert.ok(!cleaned.includes(value));

  const invalidFallback = t.mock.method(AdapterRegistry.prototype, "builtinInfo", () => ({
    ...builtin.info, consoleUrl: "http://quota.example.test/billing",
  }));
  assert.equal((await app.get("private")).quota?.consoleUrl, undefined);
  invalidFallback.mock.restore();

  const consoleUrl = "https://quota.example.test/billing";
  clean.private.snapshot = { ...clean.private.snapshot!, consoleUrl };
  await writeFile(cachePath(app), JSON.stringify({ version: 1, entries: clean }));
  await app.restart();
  assert.equal((await app.get("private")).quota?.consoleUrl, consoleUrl);
});

test("partial successful response headers preserve existing cycles in memory and on disk", async t => {
  const now = Date.parse("2026-12-01T00:00:00Z");
  const reset = (ms: number) => new Date(now + ms).toISOString();
  t.mock.timers.enable({ apis: ["Date"], now });
  let headers: Record<string, string> = {
    "anthropic-ratelimit-unified-5h-utilization": "0.25", "anthropic-ratelimit-unified-5h-reset": reset(120_000),
    "anthropic-ratelimit-unified-7d-utilization": "0.6", "anthropic-ratelimit-unified-7d-reset": reset(3600_000),
  };
  const origin = await http(t, (_req, res) => {
    for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
    json(res, {});
  });
  const app = await setup(t);
  const { endpoint } = await app.issue(await app.save("windows", provider(origin)));
  const infer = async () => {
    const response = await post(endpoint);
    assert.equal(response.status, 200);
    await response.text();
    return (await app.get("windows")).quota?.windows?.map(({ key, usedPercent }) => [key, usedPercent]);
  };
  assert.deepEqual(await infer(), [["5h", 25], ["7d", 60]]);
  headers = { "x-ratelimit-remaining-requests": "5", "x-ratelimit-limit-requests": "10", "x-ratelimit-reset-requests": "1s" };
  assert.deepEqual(await infer(), [["5h", 25], ["7d", 60], ["rpm", 50]]);
  t.mock.timers.tick(1000);
  const afterShort = await app.get("windows");
  assert.deepEqual(afterShort.quota?.windows?.map(({ key }) => key), ["5h", "7d"]);
  headers = { "anthropic-ratelimit-unified-7d-utilization": "0.7", "anthropic-ratelimit-unified-7d-reset": reset(3600_000) };
  assert.deepEqual(await infer(), [["5h", 25], ["7d", 70]]);
  await app.restart();
  assert.deepEqual((await app.get("windows")).quota?.windows?.map(({ key, usedPercent, resetsAt }) => [key, usedPercent, resetsAt]),
    [["5h", 25, reset(120_000)], ["7d", 70, reset(3600_000)]]);
});

test("saved and offline gateway changes evict old quota snapshots", { timeout: 5000 }, async t => {
  const origin = await http(t, (req, res) => json(res, { limit_remaining: req.url?.startsWith("/runtime/") ? 0 : 23 }));
  const app = await setup(t), original = openRouter(origin);
  const restore = (id: string) => app.save(id, original, { apiKey });
  for (const edit of [
    () => app.save("edited", original, { apiKey: "rotated-key" }),
    () => app.save("edited", original, { clearApiKey: true }),
    () => app.save("edited", openRouter(origin + "/rebound"), { apiKey }),
    () => app.save("edited", openRouter(origin, { adapter: "deepseek" }), { apiKey }),
  ]) {
    await restore("edited");
    assert.equal((await quotas(app, ["edited"], true))[0].remaining, 23);
    await edit();
    assert.equal((await app.get("edited")).quota?.remaining, undefined);
    assert.equal((await cacheRows(app)).edited, undefined);
  }
  await restore("edited");
  await quotas(app, ["edited"], true);
  await app.call("gateways.delete", { id: "edited" }, ui);
  assert.equal((await cacheRows(app)).edited, undefined);
  await assert.rejects(app.get("edited"), { code: "NOT_FOUND" });

  const ids = ["runtime", "restart", "no-key", "converted", "deleted"];
  for (const id of ids) await restore(id);
  await quotas(app, ids, true);
  await app.restart();
  await app.save("runtime", openRouter(origin + "/runtime"), { apiKey });
  await quotas(app, ["runtime"], true);
  assert.equal((await app.get("runtime")).health.status, "exhausted");
  const file = (id: string) => join(app.home, "gateways", id + ".json");
  const editAdapter = (id: string) => writeFile(file(id), JSON.stringify({ ...original, adapter: "deepseek" }));
  await editAdapter("runtime");
  assert.equal((await app.get("runtime")).quota?.remaining, undefined);
  assert.equal((await app.get("runtime")).health.status, "healthy");
  await editAdapter("restart");
  await writeFile(file("converted"), JSON.stringify(group(["runtime"])));
  await unlink(file("deleted"));
  app.secrets.delete(`plugins/${PLUGIN_ID}/no-key`);
  await app.restart();
  assert.deepEqual(await cacheRows(app), {});
  assert.ok((await quotas(app, ids)).every(row => row.remaining === undefined));
});

test("quota cache failures leave startup, committed edits and disposal usable", { timeout: 5000 }, async t => {
  const origin = await http(t, (_req, res) => json(res, { limit_remaining: 23 }));
  const app = await setup(t), document = openRouter(origin);
  for (const id of ["a", "b"]) await app.save(id, document, { apiKey });
  await quotas(app, ["a", "b"], true);
  await app.restart();
  const file = cachePath(app);
  const original = JSON.stringify({ version: 1, entries: await cacheRows(app), extra: true });
  await writeFile(file, original);
  for (const method of ["readProviderMap", "readyProviderIds"] as const) {
    const failing = t.mock.method(Gateways.prototype, method, async () => { throw new Error("Catalog unavailable"); });
    await app.restart();
    failing.mock.restore();
    assert.equal((await app.get("a")).quota?.remaining, undefined);
    assert.equal(await readFile(file, "utf8"), original);
  }
  await app.restart();
  assert.equal((await app.get("a")).quota?.remaining, 23);
  await unlink(file);
  await mkdir(file); // Atomic replacement of a directory fails even for a privileged test runner.
  assert.equal((await app.save("a", document, { apiKey: "replacement" })).quota?.remaining, undefined);
  await app.call("gateways.delete", { id: "b" }, ui);
  await app.restart();
  await assert.rejects(app.get("b"), { code: "NOT_FOUND" });
});

test("adapter RPC timers are unrefed and infrastructure errors keep the last good balance", { timeout: 5000 }, async t => {
  const origin = await http(t, (_req, res) => json(res, {}));
  let failure: VortexError | undefined;
  const app = await setup(t, { id: "quota-fixture", capabilities: { queryQuota: true }, methods: {
    "providerAdapter.planQuotaQuery": () => {
      if (failure) throw failure;
      return { method: "GET", url: origin + "/quota" };
    },
    "providerAdapter.parseQuota": () => ({ state: "ok", remaining: 23, unit: "usd" }),
  } });
  await app.save("quota", openRouter(origin, { adapter: "quota-fixture" }), { apiKey });
  const timers: ReturnType<typeof setTimeout>[] = [];
  t.mock.method(globalThis, "setTimeout", (...args: Parameters<typeof setTimeout>) => {
    const timer = realSetTimeout(...args);
    if (args[1] === 5000) timers.push(timer);
    return timer;
  });
  await quotas(app, ["quota"], true);
  assert.ok(timers.length > 0 && timers.every(timer => !timer.hasRef()));
  const credential = "sk-test-EXAMPLE1234567890123456789";
  for (const code of ["UNAVAILABLE", "TIMEOUT", "BUSY", "INTERNAL"] as const) {
    failure = new VortexError(code, "Bearer " + credential);
    const [quota] = await quotas(app, ["quota"], true);
    assert.deepEqual([quota.errorKind, quota.stale, quota.remaining], ["transient", true, 23]);
    assert.ok(quota.message?.includes("[REDACTED]") && !quota.message.includes(credential));
  }
  await app.restart();
  assert.equal((await app.get("quota")).quota?.remaining, 23);
  for (const [code, kind] of [["UNAUTHORIZED", "auth"], ["FAILED_PRECONDITION", "auth"], ["INVALID_ARGUMENT", "parse"]] as const) {
    failure = new VortexError(code, "Fixture");
    assert.equal((await quotas(app, ["quota"], true))[0].errorKind, kind);
  }
});

test("manual quota requests take priority and promote the queued flight they join", { timeout: 5000 }, async t => {
  const arrivals = new EventEmitter(), hits: string[] = [];
  const inProgress = new Map<string, ServerResponse>();
  const origin = await http(t, (req, res) => {
    const id = req.url!.split("/")[1];
    hits.push(id);
    inProgress.set(id, res);
    arrivals.emit("request");
  });
  const app = await setup(t);
  for (const id of ["a", "b", "c", "d", "e", "f"]) await app.save(id, openRouter(origin + "/" + id), { apiKey });
  await listUi(app);
  await waitUntil(t, arrivals, "request", () => hits.length >= 4);
  assert.deepEqual([...hits].sort(), ["a", "b", "c", "d"]);
  await app.save("manual", openRouter(origin + "/manual"), { apiKey });
  const readCatalog = Gateways.prototype.readProviderMap;
  t.mock.method(Gateways.prototype, "readProviderMap", async function (this: Gateways) {
    const map = await readCatalog.call(this);
    void turn().then(() => arrivals.emit("catalog"));
    return map;
  });
  const firstRead = once(arrivals, "catalog", { signal: t.signal });
  const manual = quotas(app, ["manual"], true);
  await firstRead;
  const secondRead = once(arrivals, "catalog", { signal: t.signal });
  const promoted = quotas(app, ["f"], true);
  await secondRead;
  const finish = (id: string) => json(inProgress.get(id)!, { limit_remaining: 23 });
  finish("a");
  await waitUntil(t, arrivals, "request", () => hits.length >= 5);
  assert.equal(hits[4], "manual");
  finish("manual");
  await waitUntil(t, arrivals, "request", () => hits.length >= 6);
  assert.equal(hits[5], "f");
  json(inProgress.get("f")!, {}, 503);
  await waitUntil(t, arrivals, "request", () => hits.length >= 7);
  assert.deepEqual(hits.slice(4), ["manual", "f", "e"]);
  for (const id of ["b", "c", "d", "e"]) finish(id);
  assert.equal((await manual)[0].remaining, 23);
  assert.equal((await promoted)[0].errorKind, "transient");
});

test("a newer 402 survives an older balance query and recovered inference refreshes quota", { timeout: 5000 }, async t => {
  const arrived = new EventEmitter();
  let oldResponse: ServerResponse | undefined;
  let exhausted = true, balance = 23;
  const origin = await http(t, (req, res) => {
    if (req.method === "GET") {
      if (oldResponse) return json(res, { limit_remaining: balance });
      oldResponse = res;
      arrived.emit("balance");
      return;
    }
    if (exhausted) {
      res.setHeader("anthropic-ratelimit-unified-5h-utilization", "1");
      return json(res, {}, 402);
    }
    json(res, {});
  });
  const app = await setup(t);
  const { endpoint } = await app.issue(await app.save("quota", openRouter(origin), { apiKey }));
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2026-12-01T00:00:00Z") });
  const infer = async (status: number) => {
    const reply = await post(endpoint);
    assert.equal(reply.status, status);
    await reply.text();
    await turn();
  };
  const old = quotas(app, ["quota"], true);
  await waitUntil(t, arrived, "balance", () => oldResponse !== undefined);
  t.mock.timers.tick(1);
  await infer(402);
  json(oldResponse!, { limit_remaining: balance });
  const [afterOldQuery] = await old;
  assert.deepEqual([afterOldQuery.state, afterOldQuery.windows?.[0]?.usedPercent, (await app.get("quota")).health.status],
    ["exhausted", 100, "exhausted"]);
  assert.equal((await quotas(app, ["quota"], true))[0].state, "ok");
  assert.equal((await app.get("quota")).health.status, "healthy");

  await infer(402);
  t.mock.timers.tick(3 * 60_000);
  exhausted = false;
  balance = 34;
  const refreshed = nextQuota(app, "quota", row => row.remaining === balance);
  await infer(200);
  t.mock.timers.tick(1500);
  await refreshed;
});

test("UI reads can opt out and explicit automatic quota shares a four-slot pool with manual callers", { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T00:00:00Z") });
  const hits: string[] = [], active = new Set<ServerResponse>(), requests = new EventEmitter();
  let held = true, peak = 0;
  const origin = await http(t, (req, res) => {
    hits.push(req.url!.split("/")[1]);
    active.add(res);
    peak = Math.max(peak, active.size);
    res.once("finish", () => active.delete(res));
    if (!held) json(res, { limit_remaining: 23 });
    requests.emit("arrival");
  });
  const app = await setup(t);
  const ids = ["a", "b", "c", "d", "e", "f"];
  for (const id of ids) await app.save(id, openRouter(origin + "/" + id), { apiKey });
  await app.save("missing", openRouter(origin + "/missing"));
  const unconfirmed = (url: string) => openRouter(origin + "/unconfirmed", { endpoints: { "openai-responses": { upstreamUrl: url } } });
  await app.save("unconfirmed", unconfirmed(origin + "/original"), { apiKey });
  await writeFile(join(app.home, "gateways", "unconfirmed.json"), JSON.stringify(unconfirmed(origin + "/updated")));
  await app.save("group", group(["a", "missing", "unconfirmed"]));
  await app.call("gateways.list");
  await app.get("a");
  await quotas(app, ids);
  assert.deepEqual(hits, []);

  const first = await listUi(app, false);
  assert.ok(first.every(item => item.quota?.remaining === undefined && item.quota?.checkedAt === ""));
  assert.equal(first.find(item => item.id === "unconfirmed")?.configConfirmed, false);
  assert.equal((await selectUi(app, "group", false)).quota?.checkedAt, "");
  await delay(15);
  assert.deepEqual(hits, []);
  const automatic = quotas(app, [...ids, "missing", "unconfirmed", "group"], true, true);
  await waitUntil(t, requests, "arrival", () => hits.length === 4);
  for (let i = 0; i < 17; i++) assert.equal((await selectUi(app, hits[0])).quota?.remaining, undefined);
  assert.equal((await quotas(app, [hits[0]], true, true))[0].remaining, undefined);
  const joined = quotas(app, [hits[0]], true);
  await delay(15);
  assert.equal(hits.length, 4);
  held = false;
  for (const res of active) json(res, { limit_remaining: 23 });
  assert.equal((await joined)[0].remaining, 23);
  const [cached] = await automatic, { checkedAt } = cached;
  assert.equal(cached.remaining, 23);
  assert.deepEqual([peak, [...hits].sort()], [4, ids]);

  t.mock.timers.tick(5 * 60_000 - 1);
  assert.deepEqual((await quotas(app, [cached.gatewayId], true, true))[0], cached);
  await listUi(app);
  t.mock.timers.tick(1);
  const groupUpdate = nextQuota(app, "group", row => row.checkedAt !== checkedAt && row.state === "ok");
  assert.equal((await selectUi(app, "group")).quota?.checkedAt, checkedAt);
  await groupUpdate;
  assert.deepEqual(hits.slice(6), ["a"]);
  t.mock.timers.tick(5 * 60_000 - 1);
  const batch = ids.slice(1).map(id => nextQuota(app, id, row => row.checkedAt !== checkedAt));
  assert.equal((await listUi(app)).find(item => item.id === "b")?.quota?.checkedAt, checkedAt);
  await Promise.all(batch);
  assert.deepEqual(hits.slice(7).sort(), ids.slice(1));
  for (const id of ["missing", "unconfirmed"]) assert.equal((await app.get(id)).quota?.errorKind, undefined);
});

test("explicit automatic quota preserves valid cache on throttling, transient and parse errors", { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T00:00:00Z") });
  const ids = ["throttled", "transient", "parse"], failed = new Set<string>(), hits: string[] = [];
  const origin = await http(t, (req, res) => {
    const id = req.url!.split("/")[1];
    hits.push(id);
    if (!failed.has(id)) return json(res, { limit_remaining: 23 });
    if (id === "throttled") {
      res.setHeader("retry-after", "600");
      return json(res, { error: { message: "insufficient_quota" } }, 429);
    }
    if (id === "transient") return json(res, {}, 503);
    res.end("{malformed");
  });
  const app = await setup(t);
  for (const id of ids) await app.save(id, openRouter(origin + "/" + id), { apiKey });
  const cached = await quotas(app, ids, true);
  for (const id of ids) failed.add(id);
  const updates: string[] = [];
  app.events.on(quotaTopic, ({ gatewayId }: { gatewayId: string }) => updates.push(gatewayId));
  hits.length = 0;
  t.mock.timers.tick(5 * 60_000);
  assert.deepEqual(await quotas(app, ids, true, true), cached);
  assert.deepEqual([...hits].sort(), [...ids].sort());
  assert.deepEqual(updates, []);
  assert.equal((await app.get("throttled")).health.status, "healthy");

  t.mock.timers.tick(59_999);
  assert.deepEqual(await quotas(app, ids, true, true), cached);
  assert.equal(hits.length, ids.length);
  t.mock.timers.tick(1);
  await quotas(app, ids, true, true);
  assert.deepEqual(hits.slice(ids.length), ["transient"]);
  t.mock.timers.tick(119_999);
  await quotas(app, ids, true, true);
  assert.deepEqual(hits.slice(ids.length), ["transient"]);
  t.mock.timers.tick(1);
  await quotas(app, ids, true, true);
  assert.deepEqual(hits.slice(ids.length), ["transient", "transient"]);

  failed.delete("parse");
  const [manual] = await quotas(app, ["parse"], true);
  assert.notEqual(manual.checkedAt, cached[2].checkedAt);
  t.mock.timers.tick(5 * 60_000);
  const [recovered] = await quotas(app, ["parse"], true, true);
  assert.notEqual(recovered.checkedAt, manual.checkedAt);
  t.mock.timers.tick(2 * 60_000 - 1);
  assert.deepEqual((await quotas(app, ["throttled"], true, true))[0], cached[0]);
  assert.equal(hits.filter(id => id === "throttled").length, 1);
  t.mock.timers.tick(1);
  failed.delete("throttled");
  assert.notEqual((await quotas(app, ["throttled"], true, true))[0].checkedAt, cached[0].checkedAt);
});

test("incomplete Moonshot and StepFun balances back off without discarding the last amount", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T00:00:00Z") });
  const ids = ["moonshot", "stepfun"], hits: string[] = [];
  let phase: "initial" | "missing" | "recovered" = "initial";
  routeFixtureHttps(t, await http(t, (req, res) => {
    const moonshot = req.url?.endsWith("/balance");
    hits.push(moonshot ? "moonshot" : "stepfun");
    if (moonshot) return json(res, { data: phase === "missing" ? {} : { available_balance: phase === "initial" ? 42 : 0 } });
    if (phase === "recovered") return json(res, { type: "postpaid" });
    return json(res, { type: "prepaid", ...(phase === "initial" && { balance: 42 }) });
  }));
  const app = await setup(t);
  await app.save("moonshot", provider("https://api.moonshot.cn/v1", { adapter: "moonshot", authMode: "api-key" }), { apiKey });
  await app.save("stepfun", provider("https://api.stepfun.com/v1", { adapter: "stepfun", authMode: "api-key" }), { apiKey });
  const cached = await quotas(app, ids, true);
  assert.deepEqual(cached.map(row => row.remaining), [42, 42]);
  t.mock.timers.tick(5 * 60_000);
  phase = "missing";
  assert.deepEqual(await quotas(app, ids, true, true), cached);
  assert.deepEqual(hits.slice(2).sort(), ids);
  t.mock.timers.tick(10 * 60_000 - 1);
  assert.deepEqual(await quotas(app, ids, true, true), cached);
  assert.equal(hits.length, 4);
  t.mock.timers.tick(1);
  phase = "recovered";
  const [zero, postpaid] = await quotas(app, ids, true, true);
  assert.deepEqual([zero.state, zero.remaining, zero.errorKind], ["exhausted", 0, undefined]);
  assert.deepEqual([postpaid.state, postpaid.remaining, postpaid.errorKind], ["ok", undefined, undefined]);
  const prepaidZero = parseStepFunQuota('{"type":"prepaid","balance":0}');
  assert.deepEqual([prepaidZero.state, prepaidZero.remaining], ["exhausted", 0]);
});

test("real inference coalesces a delayed refresh and respects cooldown, fresh headers and exhaustion", { timeout: 5000 }, async t => {
  const hits: string[] = [];
  const origin = await http(t, (req, res) => {
    const id = req.url!.split("/")[1];
    if (req.method === "GET") {
      hits.push(id);
      return json(res, { limit_remaining: id === "empty" ? 0 : 22 });
    }
    if (id === "failure") return json(res, {}, 500);
    if (id === "headers") res.setHeader("anthropic-ratelimit-unified-5h-utilization", "0.20");
    if (id === "empty") res.setHeader("anthropic-ratelimit-unified-5h-utilization", "1");
    if (id === "short") res.setHeader("x-ratelimit-remaining-requests", "9");
    if (id === "expired") {
      res.setHeader("anthropic-ratelimit-unified-5h-utilization", "0.20");
      res.setHeader("anthropic-ratelimit-unified-5h-reset", new Date(Date.now() - 1).toISOString());
    }
    json(res, {});
  });
  const app = await setup(t), endpoints = new Map<string, HarnessModelEndpoint>();
  for (const id of ["plain", "headers", "short", "expired", "empty", "failure"]) {
    endpoints.set(id, (await app.issue(await app.save(id, openRouter(origin + "/" + id), { apiKey }))).endpoint);
  }
  const { endpoint: grouped } = await app.issue(await app.save("group", group(["plain"])));
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2026-12-01T00:00:00Z") });
  const infer = async (id: string, status = 200) => {
    const res = await post(endpoints.get(id)!);
    assert.equal(res.status, status);
    await res.text();
    await turn();
  };
  const first = nextQuota(app, "plain", row => row.remaining === 22);
  await infer("plain");
  t.mock.timers.tick(1000);
  await infer("plain");
  assert.deepEqual(hits, []);
  t.mock.timers.tick(500);
  const initial = await first;
  await (await post(grouped)).text();
  await turn();
  t.mock.timers.tick(1500);
  await quotas(app, ["empty"], true);
  t.mock.timers.tick(3 * 60_000);
  await infer("headers");
  await infer("empty");
  await infer("failure", 500);
  t.mock.timers.tick(1500);
  await new Promise<void>(resolve => realSetTimeout(resolve, 15));
  assert.deepEqual(hits, ["plain", "empty"]);
  for (const id of ["short", "expired"]) {
    const updated = nextQuota(app, id, row => row.remaining === 22);
    await infer(id);
    t.mock.timers.tick(1500);
    await updated;
  }

  const refreshed = nextQuota(app, "plain", row => row.checkedAt !== initial.checkedAt);
  await (await post(grouped)).text();
  await turn();
  t.mock.timers.tick(1500);
  await refreshed;
  const beforeManual = Date.now();
  t.mock.timers.tick(3 * 60_000);
  await infer("plain");
  assert.ok(Date.parse((await quotas(app, ["plain"], true))[0].checkedAt) > beforeManual);
  t.mock.timers.tick(1500);
  await new Promise<void>(resolve => realSetTimeout(resolve, 15));
  assert.deepEqual(hits, ["plain", "empty", "short", "expired", "plain", "plain"]);
});

test("automatic quota skips permanent outcomes and backs off failures while manual refresh still runs", { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T00:00:00Z") });
  const statuses = new Map<string, number | "invalid-json">(), hits: string[] = [];
  const requests = new EventEmitter();
  let planCalls = 0, supported = false;
  const origin = await http(t, (req, res) => {
    if (req.method === "POST") {
      res.setHeader("anthropic-ratelimit-unified-5h-utilization", "0.5");
      return json(res, {});
    }
    const id = req.url!.split("/")[1];
    hits.push(id);
    const status = statuses.get(id) ?? 200;
    if (status === 429) res.setHeader("retry-after", "900");
    if (status === "invalid-json") res.end("{malformed");
    else json(res, { limit_remaining: 28 }, status);
    requests.emit("quota");
  });
  const app = await oauth(t, origin, undefined, { id: "fixture-quota", capabilities: { queryQuota: true }, methods: {
    "providerAdapter.planQuotaQuery": () => {
      planCalls++;
      return supported ? { url: origin + "/unsupported/key", method: "GET" } : undefined;
    },
    "providerAdapter.parseQuota": () => ({ state: "ok", unit: "usd", remaining: 28 }),
  } });
  for (const id of ["auth", "retired", "transient", "parse", "unsupported"])
    await app.save(id, openRouter(origin + "/" + id, id === "unsupported" ? { adapter: "fixture-quota" } : {}), { apiKey });
  await app.save("sub", provider(origin, { authMode: "subscription", subscriptionTarget: "first", protocol: subscriptionProtocol }));
  await app.auth("start");
  await app.save("group", group(["sub"], { protocol: subscriptionProtocol }));
  await writeFile(join(app.home, "gateways", "external.json"), JSON.stringify({
    specVersion: "1", entryKind: "external", protocol: "openai-chat", endpoint: origin + "/external",
  }));
  statuses.set("auth", 401);
  statuses.set("retired", 410);
  const ids = ["transient", "parse"];
  const cached = (await quotas(app, [...ids, "auth", "retired", "unsupported"], true)).slice(0, 2);
  hits.length = 0;

  const skipped = await quotas(app, ["auth", "retired", "unsupported", "sub", "group", "external"], true, true);
  assert.ok(!skipped.some(row => row.gatewayId === "external"));
  for (const id of ["auth", "retired", "unsupported", "sub", "group", "transient", "parse"]) await selectUi(app, id);
  await delay(15);
  assert.deepEqual([hits, planCalls], [[], 1]);
  statuses.set("transient", 429);
  statuses.set("parse", "invalid-json");
  const updates: string[] = [];
  app.events.on(quotaTopic, ({ gatewayId }: { gatewayId: string }) => updates.push(gatewayId));
  t.mock.timers.tick(5 * 60_000);
  await listUi(app);
  await waitUntil(t, requests, "quota", () => hits.length >= ids.length);
  await delay(15);
  assert.deepEqual(await quotas(app, ids), cached);
  assert.deepEqual(updates, []);
  for (const [id, wait] of [["parse", 600_000], ["transient", 300_000]] as const) {
    const count = hits.length;
    t.mock.timers.tick(wait - 1);
    await selectUi(app, id);
    await delay(15);
    assert.equal(hits.length, count);
    t.mock.timers.tick(1);
    statuses.delete(id);
    const recovered = nextQuota(app, id, row => row.checkedAt === new Date().toISOString() && row.remaining === 28);
    await selectUi(app, id);
    await recovered;
    assert.deepEqual(hits.slice(count), [id]);
  }
  statuses.set("transient", 503);
  statuses.set("parse", "invalid-json");
  const [stale, broken] = await quotas(app, ids, true);
  assert.deepEqual([stale.remaining, stale.stale, broken.errorKind], [28, true, "parse"]);

  await app.restart();
  const rows = await cacheRows(app);
  assert.deepEqual([rows.transient.snapshot?.remaining, rows.transient.snapshot?.stale, rows.parse], [28, undefined, undefined]);
  for (const [id, state, kind] of [["auth", "unknown", "auth"], ["retired", "unsupported", "retired"], ["unsupported", "unsupported", undefined]]) {
    const { quota } = await selectUi(app, id!);
    assert.deepEqual([quota?.state, quota?.errorKind], [state, kind]);
  }
  await delay(15);
  assert.deepEqual(hits.sort(), ["parse", "parse", "parse", "transient", "transient", "transient"]);
  assert.deepEqual([planCalls, app.calls.filter(call => call.method === "gateway.authorizeSubscription").length], [1, 0]);
  supported = true;
  statuses.set("retired", 200);
  assert.deepEqual((await quotas(app, ["retired", "unsupported"], true)).map(row => row.remaining), [28, 28]);
  statuses.set("auth", 200);
  await app.save("auth", openRouter(origin + "/auth"), { apiKey: "rotated-auth" });
  const recovered = nextQuota(app, "auth", row => row.remaining === 28);
  await selectUi(app, "auth");
  await recovered;
  const { endpoint } = await app.issue(await app.get("sub"));
  await (await post(endpoint)).text();
  await app.restart();
  assert.equal((await cacheRows(app)).sub.headerSnapshot?.windows?.[0]?.usedPercent, 50);
  await app.auth("logout");
  assert.equal((await cacheRows(app)).sub, undefined);
});

test("disposing clears an unrefed inference timer, aborts active requests and wakes the quota queue", { timeout: 5000 }, async t => {
  const requests = new EventEmitter(), started: string[] = [], closed: string[] = [];
  const origin = await http(t, (req, res) => {
    const id = req.url!.split("/")[1];
    if (req.method === "POST") return json(res, {});
    if (id === "saved") return json(res, { limit_remaining: 19 });
    started.push(id);
    res.on("close", () => { closed.push(id); requests.emit("closed"); });
    requests.emit("arrival");
  });
  const app = await setup(t);
  const create = (id: string) => app.save(id, openRouter(origin + "/" + id), { apiKey });
  await create("saved");
  const { endpoint } = await app.issue(await create("timer"));
  const ids = ["a", "b", "c", "d", "e", "f"];
  for (const id of ids) await create(id);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const setTimer = setTimeout;
  t.mock.method(globalThis, "setTimeout", (...args: Parameters<typeof setTimeout>) => {
    const handle = setTimer(...args);
    if (args[1] === 1500) timer = handle;
    return handle;
  });
  const clearTimer = t.mock.method(globalThis, "clearTimeout");
  await (await post(endpoint)).text();
  await turn();
  assert.equal(timer?.hasRef(), false);
  await quotas(app, ["saved"], true);
  const pending = quotas(app, ids, true);
  await waitUntil(t, requests, "arrival", () => started.length === 4);
  const socketsClosed = waitUntil(t, requests, "closed", () => closed.length === 4);
  const [, results] = await Promise.all([app.restart(), pending, socketsClosed]);
  assert.ok(results.every(row => row.remaining === undefined));
  assert.equal(started.length, 4);
  assert.ok(clearTimer.mock.calls.some(call => call.arguments[0] === timer));
  assert.equal((await app.get("saved")).quota?.remaining, 19);
});

test("public quota plans and responses preserve balance thresholds, currencies and reset windows", async () => {
  const parse = (data: unknown) => parseOpenRouterQuota(JSON.stringify({ data }));
  assert.deepEqual(parse({ limit_remaining: 25, limit: 50, effective_budget: { remaining_usd: 0 } }),
    { state: "exhausted", remaining: 0, limit: 50, unit: "usd" });
  assert.deepEqual(parse({ effective_budget: { remaining_usd: 3, limit_usd: 30 } }),
    { state: "low", remaining: 3, limit: 30, unit: "usd" });
  const resetsAt = "2026-12-01T00:00:00Z";
  assert.deepEqual(parse({ limit_remaining: 20, limit: 100, limit_reset: resetsAt }),
    { state: "ok", remaining: 20, limit: 100, unit: "usd", resetsAt });
  assert.equal(parseOpenRouterQuota('{"limit_remaining":1,"limit_reset":"2026-12-01"}').resetsAt, undefined);
  assert.deepEqual(parse({ limit: null, usage: 2.5 }), { state: "ok", unit: "usd", message: "无单 Key 限额（已用 $2.50）" });
  const windows = [{ key: "7d", usedPercent: 85 }, { key: "5h", usedPercent: 85 }];
  assert.deepEqual([classifyQuotaState({ windows }), primaryQuotaWindowKey({ windows })], ["low", "5h"]);
  assert.equal(quotaAlertDedupKey({ scope: "account", scopeId: "acct", level: "low", now: new Date("2026-12-01") }), "account:acct:balance:2026-12-01:low");
  const gw = validateGateway("fixture", provider("https://proxy.test/custom/v1/")) as ProviderGateway;
  assert.deepEqual(await BUILTIN_BY_ID.get("deepseek")!.planQuotaQuery!(gw), { url: "https://proxy.test/custom/user/balance", method: "GET", includeAuth: true });
  assert.equal((await BUILTIN_BY_ID.get("moonshot")!.planQuotaQuery!(gw))?.url, "https://proxy.test/custom/v1/users/me/balance");
  assert.equal(BUILTIN_BY_ID.get("siliconflow")!.info.capabilities.queryQuota, false);
  const balances = [{ currency: "CNY", total_balance: 0 }, { currency: "USD", total_balance: "0.9" }];
  assert.deepEqual(parseDeepSeekQuota(JSON.stringify({ is_available: true, balance_infos: balances })), { state: "low", unit: "usd", remaining: 0.9 });
  assert.deepEqual(parseDeepSeekQuota('{"is_available":false,"balance_infos":[{"currency":"CNY","total_balance":9}]}'),
    { state: "ok", unit: "cny", remaining: 9, message: "上游当前不可用，余额仍有剩余。" });
  for (const [site, unit, state] of [["cn", "cny", "low"], ["ai", "usd", "ok"]])
    assert.deepEqual(parseMoonshotQuota('{"data":{"available_balance":"3"}}', "https://api.moonshot." + site), { state, unit, remaining: 3 });
  const parseHeaders = (input: Record<string, string>, status = 200) => parseQuotaResponseHeaders(new Headers(input), { nowMs: Date.parse(resetsAt), status });
  const parsed = parseHeaders({ "anthropic-ratelimit-unified-5h-utilization": "0.81", "anthropic-ratelimit-unified-5h-reset": "1796086800",
    "anthropic-ratelimit-unified-7d-utilization": "0.4", "anthropic-ratelimit-unified-7d-reset": "2026-12-07T00:00:00Z",
    "x-ratelimit-remaining-tokens": "4", "x-ratelimit-limit-tokens": "20", "x-ratelimit-reset-tokens": "250ms" });
  assert.deepEqual(parsed?.windows?.map(w => [w.key, w.usedPercent, w.resetsAt]), [["5h", 81, "2026-12-01T01:00:00.000Z"],
    ["7d", 40, "2026-12-07T00:00:00.000Z"], ["tpm", 80, "2026-12-01T00:00:00.250Z"]]);
  assert.deepEqual([parsed?.state, parsed?.resetsAt], ["low", "2026-12-01T00:00:00.250Z"]);
  assert.deepEqual([200, 429].map(status => parseHeaders({ "retry-after": "5" }, status)), [undefined, { state: "rate_limited", resetsAt: "2026-12-01T00:00:05.000Z" }]);
  assert.deepEqual(parseHeaders({}, 429), { state: "rate_limited" });
  const limited = parseHeaders({
    "retry-after": "10",
    "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "20s",
    "x-ratelimit-remaining-tokens": "900", "x-ratelimit-reset-tokens": "2m",
  }, 429);
  assert.deepEqual([limited?.state, limited?.resetsAt], ["rate_limited", "2026-12-01T00:00:20.000Z"]);
});

test("OpenCode Go normalizes three inference endpoints and reads official usage windows", async () => {
  const adapter = BUILTIN_BY_ID.get("opencode-go")!;
  for (const [protocol, path] of [["openai-chat", "openai/v1/chat/completions"],
    ["openai-responses", "openai/v1/responses"], ["anthropic-messages", "anthropic/v1/messages"]] as const) {
    const gw = validateGateway("fixture", provider("https://opencode.ai/inference/go/openai/v1", {
      protocol, authMode: "api-key", adapter: "opencode-go",
    })) as ProviderGateway;
    assert.equal(upstreamUrl(gw), "https://opencode.ai/inference/go/" + path);
    assert.equal((await adapter.planQuotaQuery!(gw))?.url, "https://opencode.ai/inference/go/v1/usage");
    assert.ok(usesOpenCodeGoQuota({ ...gw, adapter: "generic-openai" }));
    assert.ok(usesOpenCodeGoQuota({ ...gw, adapter: "generic-openai", authMode: undefined }));
    assert.ok(!usesOpenCodeGoQuota({ ...gw, adapter: "generic-openai", upstreamUrl: "https://other.example/inference/go" }));
  }
  const response = { status: 200, headers: {}, body: JSON.stringify({ usage: {
    rolling: { percent: 1 }, weekly: { remainingPercent: 15 }, monthly: { percent: 100, resetsAt: "2027-01-01T00:00:00Z" },
  } }) };
  const gw = validateGateway("fixture", provider("https://opencode.ai/inference/go/v1")) as ProviderGateway;
  const parsed = await adapter.parseQuota!(gw, response) as import("./quota.js").QuotaValues;
  assert.equal(parsed.state, "exhausted");
  assert.deepEqual(parsed.windows?.map(window => [window.key, window.usedPercent]), [["5h", 1], ["7d", 85], ["30d", 100]]);
});

test("OpenCode Go queries usage with Bearer and preserves subscription windows after inference", async t => {
  const usageHeaders: { auth?: string; apiKey?: string | string[] }[] = [];
  let headerUtilization = "0.10";
  const origin = await http(t, (req, res) => {
    if (req.url === "/inference/go/v1/usage") {
      usageHeaders.push({ auth: req.headers.authorization, apiKey: req.headers["x-api-key"] });
      return json(res, { usage: { rolling: { percent: 85 }, weekly: { percent: 30 }, monthly: { percent: 50 } } });
    }
    res.setHeader("anthropic-ratelimit-unified-5h-utilization", headerUtilization);
    json(res, { choices: [] });
  });
  const app = await setup(t);
  const saved = await app.save("go", provider(origin + "/inference/go/openai/v1", {
    adapter: "opencode-go", authMode: undefined, authHeader: "x-api-key", authPrefix: "",
  }), { apiKey });
  const { endpoint } = await app.issue(saved);
  await quotas(app, ["go"], true);
  assert.deepEqual(usageHeaders, [{ auth: "Bearer " + apiKey, apiKey: undefined }]);
  const response = await post(endpoint);
  await response.text();
  assert.equal(response.status, 200);
  const [snapshot] = await quotas(app, ["go"]);
  assert.equal(snapshot.state, "low");
  assert.deepEqual(snapshot.windows?.map(window => [window.key, window.usedPercent]), [["5h", 85], ["7d", 30], ["30d", 50]]);
  headerUtilization = "1.00";
  await (await post(endpoint)).text();
  const [exhausted] = await quotas(app, ["go"]);
  assert.deepEqual([exhausted.state, exhausted.windows?.find(window => window.key === "5h")?.usedPercent], ["exhausted", 85]);
});

test("queried subscription cycles reset by their declared deadlines", async t => {
  const now = Date.parse("2026-12-01T00:00:00Z");
  const hour = 3_600_000, week = 7 * 24 * hour, month = 30 * 24 * hour;
  const shortReset = new Date(now + hour).toISOString(), weeklyReset = new Date(now + week).toISOString();
  t.mock.timers.enable({ apis: ["Date"], now });
  const origin = await http(t, (_req, res) => json(res, { usage: {
    rolling: { used: 10, limit: 10, resetsAt: shortReset },
    weekly: { percent: 85, resetsAt: weeklyReset },
    monthly: { percent: 25 },
  } }));
  const app = await setup(t);
  await app.save("go", provider(origin + "/inference/go/openai/v1", {
    adapter: "opencode-go", authMode: undefined, authHeader: "x-api-key", authPrefix: "",
  }), { apiKey });
  const [observed] = await quotas(app, ["go"], true);
  assert.equal(observed.state, "exhausted");
  t.mock.timers.tick(hour);
  const projected = (await app.get("go")).quota;
  assert.equal(projected?.state, "low");
  assert.deepEqual(projected?.windows?.[0], {
    key: "5h", windowMinutes: 300, usedPercent: 0, remaining: 10, limit: 10, resetElapsed: true,
  });
  await app.restart();
  const reloaded = (await app.get("go")).quota;
  assert.equal(reloaded?.state, "low");
  assert.deepEqual(reloaded?.windows?.[0], projected?.windows?.[0]);
  t.mock.timers.tick(month - hour);
  const elapsed = (await app.get("go")).quota;
  assert.equal(elapsed?.state, "ok");
  assert.deepEqual(elapsed?.windows?.map(({ key, usedPercent, resetElapsed }) => [key, usedPercent, resetElapsed]),
    [["5h", 0, true], ["7d", 0, true], ["30d", 25, undefined]]);
});

test("a reset query cycle releases the route and permits the next post-inference refresh", { timeout: 5000 }, async t => {
  const start = Date.parse("2026-12-01T00:00:00Z");
  const reset = new Date(start + 1000).toISOString();
  let attempts = 0, inference = 0, status = 200;
  const origin = await http(t, (req, res) => {
    if (req.method === "GET") {
      if (req.url?.startsWith("/zero/")) return json(res, { limit_remaining: 0, limit: 100 });
      attempts++;
      return json(res, { usage: { rolling: attempts === 1 ? { percent: 100, resetsAt: reset } : { percent: 15 } } });
    }
    inference++;
    if (status === 402) return json(res, { error: { message: "Quota exhausted" } }, 402);
    return json(res, {}, status);
  });
  const app = await setup(t);
  const saved = await app.save("go", provider(origin + "/inference/go/openai/v1", { adapter: "opencode-go", authMode: "api-key" }), { apiKey });
  const { endpoint: direct } = await app.issue(saved);
  const { endpoint } = await app.issue(await app.save("team", group(["go"])));
  await app.save("zero", openRouter(origin + "/zero"), { apiKey });
  const { endpoint: emptyTeam } = await app.issue(await app.save("empty-team", group(["zero"])));
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });

  assert.deepEqual((await quotas(app, ["go", "zero"], true)).map(row => row.state), ["exhausted", "exhausted"]);
  const send = async (target: HarnessModelEndpoint = endpoint) => {
    const response = await post(target);
    await response.text();
    await turn();
    return response.status;
  };
  t.mock.timers.tick(999);
  assert.equal((await app.get("go")).health.status, "exhausted");
  t.mock.timers.tick(1);
  const atReset = await app.get("go");
  assert.deepEqual([atReset.quota?.state, atReset.health.status, atReset.quota?.windows?.[0]?.resetElapsed], ["ok", "healthy", true]);
  assert.equal((await app.get("zero")).quota?.remaining, 0);
  assert.equal(await send(emptyTeam), 200);
  assert.equal((await app.get("zero")).health.status, "healthy");
  assert.equal(inference, 1);
  const refreshed = nextQuota(app, "go", row => row.source === "adapter-query" && row.windows?.[0]?.usedPercent === 15);
  assert.equal(await send(), 200);
  assert.equal(inference, 2);
  t.mock.timers.tick(1500);
  await refreshed;
  assert.equal(attempts, 2);

  status = 503;
  for (let i = 0; i < 2; i++) {
    assert.equal(await send(direct), 503);
    assert.equal((await app.get("go")).health.status, "healthy");
  }
  assert.equal(await send(direct), 503);
  assert.equal((await app.get("go")).health.status, "cooldown");
  assert.equal(await send(), 503);
  status = 402;
  assert.equal(await send(direct), 402);
  t.mock.timers.tick(120_000);
  assert.equal((await app.get("go")).health.status, "exhausted");
  assert.equal(await send(), 402);
  status = 200;
  assert.equal(await send(), 200);
  assert.equal((await app.get("go")).health.status, "healthy");
});

test("a periodic block expires independently of upstream cooldown and hard exhaustion", t => {
  const start = Date.parse("2026-12-01T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const health = new HealthTracker();
  for (const id of ["cycle", "outage", "hard"]) health.setPeriodicQuotaExhaustion(id, start + 1000);
  for (let i = 0; i < 2; i++) health.recordFailure("outage", { kind: "upstream_error", retryable: true }, 503);
  assert.equal(health.evaluateRoute("outage").state, "exhausted");
  health.recordFailure("outage", { kind: "upstream_error", retryable: true }, 503);
  health.recordFailure("hard", { kind: "quota_exhausted", retryable: true }, 402);
  assert.equal(health.evaluateRoute("cycle").state, "exhausted");
  t.mock.timers.tick(1000);
  assert.deepEqual(health.evaluateRoute("cycle"), { state: "healthy" });
  assert.deepEqual(health.evaluateRoute("outage"), { state: "cooldown", cooldownUntil: start + 60_000 });
  assert.deepEqual(health.evaluateRoute("hard"), { state: "exhausted" });
  // P0 #02: expired 429 rate-limit count does not trigger transient 5xx cooldown on the 1st 503.
  for (let i = 0; i < 2; i++) {
    health.recordFailure("rl", { kind: "rate_limited", retryable: true, retryAfterMs: 1_000 }, 429);
    t.mock.timers.tick(2_000);
  }
  assert.equal(health.recordFailure("rl", { kind: "upstream_error", retryable: true }, 503).status, "healthy");
  assert.equal(health.recordFailure("rl", { kind: "upstream_error", retryable: true }, 503).status, "healthy");
  assert.equal(health.recordFailure("rl", { kind: "upstream_error", retryable: true }, 503).status, "cooldown");
  // Bull #18: 429 without Retry-After uses max(defaultCooldownMs, quotaResetAtMs).
  const now429 = Date.now();
  assert.equal(health.recordFailure("rl2", { kind: "rate_limited", retryable: true, quotaResetAtMs: now429 + 30_000 }, 429).cooldownUntil, now429 + 60_000);
  assert.equal(health.recordFailure("rl3", { kind: "rate_limited", retryable: true, quotaResetAtMs: now429 + 120_000 }, 429).cooldownUntil, now429 + 120_000);
});

test("W8-06 RPM supplements MiniMax subscription windows only until its reset", async t => {
  const now = Date.UTC(2026, 11, 1);
  t.mock.timers.enable({ apis: ["Date"], now });
  const observe = captureHeaderObserver(t);
  routeFixtureHttps(t, await http(t, (_req, res) => json(res, { model_remains: [
    { model_name: "general", current_interval_remaining_percent: 10, end_time: now + 3_600_000 },
  ] })));
  const app = await setup(t);
  await app.save("mm", provider("https://api.minimaxi.com/v1", { adapter: "minimax", authMode: "api-key" }), { apiKey });
  const [initial] = await quotas(app, ["mm"], true);
  observe("mm", { "x-ratelimit-remaining-requests": "49", "x-ratelimit-limit-requests": "50", "x-ratelimit-reset-requests": "1s" });
  const [merged] = await quotas(app, ["mm"]);
  assert.deepEqual([merged.state, merged.windows?.map(w => w.key)], ["low", ["text-5h", "rpm"]]);
  t.mock.timers.tick(1100);
  assert.deepEqual((await quotas(app, ["mm"]))[0].windows, initial.windows);
  await app.restart();
  assert.deepEqual((await quotas(app, ["mm"]))[0].windows, initial.windows);
});

test("MiniMax quota projection retains video rows without using them to classify text capacity", async t => {
  const now = Date.parse("2026-12-01T00:00:00Z");
  const origin = await http(t, (_req, res) => json(res, { model_remains: [
    { model_name: "general", current_interval_remaining_percent: 35, end_time: now + 1000 },
    { model_name: "video", current_weekly_remaining_percent: 0, weekly_end_time: now + 60_000 },
  ] }));
  const builtin = BUILTIN_BY_ID.get("minimax")!;
  t.mock.method(AdapterRegistry.prototype, "resolveQuota", async () => ({ ...builtin,
    planQuotaQuery: async () => ({ url: origin + "/quota", method: "GET", includeAuth: true }),
  }));
  t.mock.timers.enable({ apis: ["Date"], now });
  const app = await setup(t);
  await app.save("minimax", provider(origin + "/v1", { adapter: "minimax", authMode: "api-key" }), { apiKey });
  assert.equal((await quotas(app, ["minimax"], true))[0].state, "ok");
  t.mock.timers.tick(1000);
  const reset = (await app.get("minimax")).quota;
  assert.equal(reset?.state, "ok");
  assert.deepEqual(reset.windows?.map(({ key, usedPercent, resetElapsed }) => [key, usedPercent, resetElapsed]),
    [["text-5h", 0, true], ["video-7d", 100, undefined]]);
});

test("cached quota includes the regional console URL with a burn rate or an upstream failure", { timeout: 5000 }, async t => {
  const now = Date.parse("2026-12-01T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  let status = 200, remainingPercent = 70;
  routeFixtureHttps(t, await http(t, (_req, res) => json(res, { model_remains: [{
    model_name: "general", current_interval_remaining_percent: remainingPercent, end_time: now + 5 * 3_600_000,
  }] }, status)));
  const app = await setup(t);
  await app.save("minimax", provider("https://api.minimaxi.com/v1", { adapter: "minimax", authMode: "api-key" }), { apiKey });
  const consoleUrl = "https://platform.minimaxi.com/user-center/payment/balance";
  for (const remaining of [70, 55, 40]) {
    remainingPercent = remaining;
    await quotas(app, ["minimax"], true);
    t.mock.timers.tick(15 * 60_000);
  }
  const [burning] = await quotas(app, ["minimax"]);
  assert.deepEqual([burning.burnRate?.percentPerHour, burning.consoleUrl], [60, consoleUrl]);

  for (const [code, state, errorKind] of [
    [402, "exhausted", undefined],
    [401, "unknown", "auth"],
    [410, "unsupported", "retired"],
  ] as const) {
    status = code;
    const [failure] = await quotas(app, ["minimax"], true);
    assert.deepEqual([failure.state, failure.errorKind, failure.consoleUrl], [state, errorKind, consoleUrl]);
  }
});

test("external model and quota adapters stay on origin and receive redacted responses", { timeout: 5000 }, async (t) => {
  const upstream = "http://quota.invalid/v1";
  const proxyUsername = "user", proxyPassword = 'fixture-"pass"';
  const encoded = Buffer.from(proxyUsername + ":" + proxyPassword).toString("base64");
  let hits = 0, invalid = false, target = "http://different.invalid/key";
  const proxy = await http(t, (req, res) => {
    hits++;
    assert.equal(req.headers["proxy-authorization"], "Basic " + encoded);
    res.setHeader("x-echo", [proxyUsername, apiKey, encoded].join(" "));
    res.setHeader("set-cookie", "private-cookie");
    json(res, { user: { balance: 9 }, data: [{ id: "fixture-model" }], echoes: [proxyPassword, apiKey, encoded] });
  });
  const plan = () => ({ url: target, method: "GET" });
  const safeBody = ({ gateway, response }: Record<string, unknown>) => {
    const { headers, body } = response as { headers: Record<string, string>; body: string };
    const payload = JSON.parse(body);
    assert.equal(headers["set-cookie"], undefined);
    const exposed = [JSON.stringify(gateway), ...Object.values(headers), ...payload.echoes].join(" ");
    const credentials = [proxyUsername, proxyPassword, apiKey, encoded];
    assert.ok(credentials.every((value) => !exposed.includes(value)), "Adapter received a stored credential");
    return payload;
  };
  const app = await setup(t, {
    id: "fixture-adapter", capabilities: { listModels: true, queryQuota: true },
    methods: {
      "providerAdapter.planQuotaQuery": plan,
      "providerAdapter.planListModels": plan,
      "providerAdapter.parseModels": (input) => ({ models: safeBody(input).data }),
      "providerAdapter.parseQuota": (input) => ({
        state: "ok", unit: "credits", remaining: safeBody(input).user.balance * (invalid ? -1 : 1),
        message: apiKey + "\n" + proxyUsername,
      }),
    },
  });
  await app.save("external", openRouter(upstream, { adapter: "fixture-adapter", proxy: { mode: "custom", url: proxy } }),
    { apiKey, proxyUsername, proxyPassword });
  const models = () => app.call<GatewayModelListResult>("gateways.listModels", { id: "external" });
  const blocked = [(await models()).errorCode, (await quotas(app, ["external"], true))[0].state, hits];
  assert.deepEqual(blocked, ["ADAPTER_PLAN_ORIGIN_MISMATCH", "unknown", 0]);
  target = upstream + "/key";
  assert.deepEqual((await models()).models.map(({ id }) => id), ["fixture-model"]);
  const [result] = await quotas(app, ["external"], true);
  assert.deepEqual([result.state, result.remaining], ["ok", 9]);
  for (const value of [apiKey, proxyUsername, "\n"]) assert.ok(!result.message?.includes(value));
  invalid = true;
  assert.deepEqual([(await quotas(app, ["external"], true))[0].state, hits], ["unknown", 3]);
});

test("group quota tracks only observed routes, preserves health on failures, and broadcasts exhaustion", { timeout: 5000 }, async (t) => {
  const balances: Record<string, number> = { a: 0, b: 10 };
  let quotaFailure = false, failChat = false;
  const queries: string[] = [], chat: string[] = [];
  const origin = await http(t, (req, res) => {
    const [, id, path] = req.url!.split("/");
    if (path === "key") {
      queries.push(id);
      if (quotaFailure && id === "a") return json(res, { error: { message: "quota unavailable" } }, 503);
      return json(res, { limit_remaining: balances[id] });
    }
    chat.push(id);
    json(res, {}, failChat && id === "a" ? 503 : 200);
  });
  const app = await setup(t);
  for (const id of ["a", "b"]) await app.save(id, openRouter(origin + "/" + id), { apiKey });
  const { endpoint } = await app.issue(await app.save("group", group(["a", "b"])));
  const refreshQuota = (id: string) => quotas(app, [id], true).then(([snapshot]) => snapshot);
  assert.equal((await app.get("group")).quota?.checkedAt, "");
  assert.deepEqual([(await refreshQuota("group")).state, (await app.get("a")).health.status], ["ok", "exhausted"]);
  assert.deepEqual([(await post(endpoint)).status, chat.splice(0)], [200, ["b"]]);
  quotaFailure = true;
  const failed = await refreshQuota("a");
  assert.equal(failed.state, "exhausted");
  assert.deepEqual([failed.stale, failed.errorKind, failed.remaining], [true, "transient", 0]);
  quotaFailure = false;
  balances.a = 10;
  const [peerBefore] = await quotas(app, ["b"]);
  const published = new Map<string, GatewayQuotaSnapshot>();
  app.events.on(quotaTopic, ({ gatewayId, snapshot }) => published.set(gatewayId, snapshot));
  queries.length = 0;
  const recovered = await refreshQuota("a");
  const groupUpdate = published.get("group");
  assert.deepEqual([recovered.state, recovered.remaining, (await app.get("a")).health.status], ["ok", 10, "healthy"]);
  const [peerAfter, groupAfter] = await quotas(app, ["b", "group"]);
  assert.deepEqual(queries, ["a"]);
  assert.deepEqual(peerAfter, peerBefore);
  assert.match(groupUpdate?.message ?? "", /\b2\/2\b/);
  assert.deepEqual(groupUpdate, groupAfter);
  failChat = true;
  for (let i = 0; i < 3; i++) {
    assert.deepEqual([(await post(endpoint)).status, chat.splice(0)], [200, ["a", "a", "a", "a", "b"]]);
  }
  const cooldown = (await app.get("a")).health;
  assert.equal(cooldown.status, "cooldown");
  await refreshQuota("a");
  assert.deepEqual((await app.get("a")).health, cooldown);
  balances.a = balances.b = 0;
  const aggregate = await refreshQuota("group");
  assert.deepEqual([aggregate.state, published.get("group")?.state], ["exhausted", "exhausted"]);
  const checkedAt = (await quotas(app, ["a", "b"])).map((quota) => quota.checkedAt).sort().at(-1);
  assert.ok(checkedAt);
  assert.deepEqual([aggregate.checkedAt, (await app.get("group")).quota?.checkedAt], [checkedAt, checkedAt]);
});

test("gateway subscription changes publish even without a quota observation", { timeout: 5000 }, async t => {
  const scopeId = "work", scope = "gateway", value = { date: "2027-02-28", renewalMode: "once" };
  const app = await setup(t, undefined, { subscriptionAuthorized: () => false,
    handle: (_, method) => method === "quota.subscription.list" ? { items: [{ scope, scopeId, ...value }] } : undefined });
  await app.save(scopeId, provider("https://work.example/v1"));
  const [snapshot] = await quotas(app, [scopeId]);
  assert.deepEqual([snapshot.subscriptionOverride, Date.parse(snapshot.checkedAt), snapshot.state, snapshot.source],
    [value, 0, "unknown", "adapter-query"]);
  const cleared = nextQuota(app, scopeId, row => !row.subscriptionOverride);
  app.events.emit("core.quota.changed", { scope, scopeId, snapshot: null });
  await cleared;
  assert.equal((await quotas(app, [scopeId]))[0].subscriptionOverride, undefined);
});

test("group quota returns one representative route while keeping group state and reset information", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T00:00:00Z") });
  const app = await setup(t);
  for (const id of ["first", "second"]) await app.save(id, provider(`https://${id}.example/v1`), { apiKey });
  await app.save("group", group(["first", "second"]));
  await app.save("single", group(["first"]));
  const routes = new Map<string, GatewayQuotaSnapshot>();
  const getSnapshot = QuotaTracker.prototype.getSnapshot;
  t.mock.method(QuotaTracker.prototype, "getSnapshot", function (this: QuotaTracker, ...args: Parameters<typeof getSnapshot>) {
    return routes.get(args[0].id) ?? getSnapshot.apply(this, args);
  });
  const checkedAt = "2026-12-01T00:00:00.000Z", early = "2026-12-01T01:00:00.000Z", late = "2026-12-01T02:00:00.000Z";
  const setRoutes = (first: Partial<GatewayQuotaSnapshot>, second: Partial<GatewayQuotaSnapshot>) => {
    for (const [id, values] of [["first", first], ["second", second]] as const) {
      routes.set(id, { gatewayId: id, scope: "gateway", scopeId: id, source: "adapter-query", checkedAt, state: "unknown", ...values });
    }
  };
  const read = async (id = "group") => (await quotas(app, [id]))[0];
  const windows = [
    { key: "5h", usedPercent: 20, windowMinutes: 300 }, { key: "7d", usedPercent: 30, windowMinutes: 10080 },
    { key: "30d", usedPercent: 40, windowMinutes: 43200 },
  ];
  const zero = { state: "exhausted", remaining: 0, unit: "usd" } as const;

  await t.test("subscription metadata follows the same representative as the balance", async () => {
    const subscriptionExpiresAt = "2027-02-01T00:00:00.000Z";
    setRoutes({ ...zero, planLabel: "Old" }, quotaValuesSchema.parse({ state: "ok", remaining: 1, planLabel: "Plus", subscriptionExpiresAt }));
    const snapshot = await read();
    assert.deepEqual([snapshot.planLabel, snapshot.subscriptionExpiresAt], ["Plus", subscriptionExpiresAt]);
  });

  await t.test("a healthy route supplies 5h, 7d and 30d windows after the first route exhausts", async () => {
    setRoutes(zero, { state: "ok", windows, bucketsGrouped: false, planLabel: "Fixture", paidCreditsAvailable: true, paidCreditsFallback: false,
      burnRate: { percentPerHour: 5, confidence: "high" }, message: "provider only", consoleUrl: "https://second.example/balance" });
    assert.deepEqual(await read(), { gatewayId: "group", scope: "gateway", scopeId: "group", checkedAt: "", source: "adapter-query",
      activeGatewayId: "second",
      state: "ok", message: "1/2 条路线额度正常（1 条已耗尽）", windows, bucketsGrouped: false, planLabel: "Fixture",
      paidCreditsAvailable: true, paidCreditsFallback: false, burnRate: { percentPerHour: 5, confidence: "high" } });
  });

  await t.test("periodic recovery outranks a hard zero balance and retains the window source", async () => {
    const exhaustedWindows = [{ ...windows[0], usedPercent: 100, resetsAt: late }, { ...windows[1], resetsAt: early }];
    setRoutes({ ...zero, source: "runtime-error" }, { state: "exhausted", windows: exhaustedWindows });
    let quota = await read();
    assert.deepEqual([quota.state, quota.message, quota.resetsAt, quota.windows, quota.source, quota.remaining],
      ["exhausted", "全部 2 条启用路线额度已耗尽", late, exhaustedWindows, "adapter-query", undefined]);
    const earlierWindows = [{ ...windows[2], usedPercent: 100, resetsAt: early }];
    setRoutes({ state: "exhausted", windows: earlierWindows }, { state: "exhausted", windows: exhaustedWindows });
    quota = await read();
    assert.deepEqual([quota.resetsAt, quota.windows], [early, earlierWindows]);
    const elapsed = { state: "exhausted" as const, resetsAt: checkedAt, windows: [{ ...earlierWindows[0], resetsAt: checkedAt }] };
    setRoutes(elapsed, { state: "exhausted", windows: exhaustedWindows });
    quota = await read();
    assert.deepEqual([quota.resetsAt, quota.windows], [late, exhaustedWindows]);
  });

  await t.test("a faster unstructured throttled route still supplies the group reset", async () => {
    setRoutes({ state: "rate_limited", resetsAt: early }, { state: "rate_limited", resetsAt: late, windows });
    const quota = await read();
    assert.deepEqual([quota.state, quota.resetsAt, quota.windows], ["rate_limited", early, windows]);
    setRoutes({ state: "rate_limited", resetsAt: late, windows: [{ ...windows[0], resetsAt: early }] },
      { state: "rate_limited", resetsAt: late, windows });
    assert.deepEqual((await read()).windows, [{ ...windows[0], resetsAt: early }]);
  });

  await t.test("fresh balances win and stale structured balances remain usable", async () => {
    const breakdown = [{ label: "Balance", amount: 1, unit: "cny" }] as const;
    const balance = { state: "low", remaining: 1, limit: 20, unit: "cny", balanceBreakdown: [...breakdown] } satisfies Partial<GatewayQuotaSnapshot>;
    const stale = { state: "low", remaining: 0.5, unit: "usd", stale: true, errorKind: "transient" } as const;
    setRoutes(stale, balance);
    let quota = await read();
    assert.deepEqual([quota.state, quota.remaining, quota.limit, quota.unit, quota.balanceBreakdown, quota.stale, quota.errorKind],
      ["low", 1, 20, "cny", [...breakdown], undefined, undefined]);
    setRoutes(stale, { ...balance, errorKind: "auth" });
    quota = await read();
    assert.deepEqual([quota.remaining, quota.stale, quota.errorKind], [0.5, true, undefined]);
    setRoutes({ ...zero, source: "response-header" }, zero);
    assert.deepEqual([(await read()).remaining, (await read("single")).remaining], [0, 0]);
  });

  await t.test("unknown and unstructured route data keep the group summary without display metrics", async () => {
    setRoutes({ state: "ok" }, { state: "ok", remaining: Infinity });
    assert.deepEqual(await read(), { gatewayId: "group", scope: "gateway", scopeId: "group", checkedAt: "", source: "adapter-query",
      state: "ok", message: "2/2 条路线额度正常" });
    setRoutes({ state: "unknown", windows }, { state: "unsupported", remaining: 0 });
    const quota = await read();
    assert.deepEqual([quota.state, quota.remaining, quota.windows], ["unknown", undefined, undefined]);
  });
});

test("group quota ranks each blocked route by its last active deadline", async t => {
  const clock = Date.parse("2026-12-01T00:00:00Z");
  const reset = (hours: number) => new Date(clock + hours * 3_600_000).toISOString();
  const routes = async (t: TestContext) => {
    t.mock.timers.enable({ apis: ["Date"], now: clock });
    let tracker: QuotaTracker | undefined;
    let catalog: Map<string, Gateway> | undefined;
    const setCatalog = QuotaTracker.prototype.setCatalog;
    t.mock.method(QuotaTracker.prototype, "setCatalog", function (this: QuotaTracker, current: Map<string, Gateway>) {
      tracker = this;
      catalog = current;
      setCatalog.call(this, current);
    });
    const app = await setup(t);
    for (const id of ["first", "second"]) await app.save(id, provider(`https://${id}.example/v1`));
    await app.save("group", group(["first", "second"]));
    await app.save("single", group(["first"]));
    const read = async (id: string) => (await quotas(app, [id]))[0];
    await read("group");
    const first = catalog?.get("first"), second = catalog?.get("second");
    assert.ok(tracker && first && second && isProviderGateway(first) && isProviderGateway(second));
    return { app, tracker, first, second, read };
  };
  const headers = (short: number, long?: number, retryAfter?: string) => new Headers({
    "anthropic-ratelimit-unified-5h-utilization": "1",
    "anthropic-ratelimit-unified-5h-reset": reset(short),
    ...(long !== undefined && {
      "anthropic-ratelimit-unified-7d-utilization": "1",
      "anthropic-ratelimit-unified-7d-reset": reset(long),
    }),
    ...(retryAfter !== undefined && { "retry-after": retryAfter }),
  });

  await t.test("multiple exhausted windows must all reset before a route recovers", async t => {
    const { app, tracker, first, second, read } = await routes(t);
    tracker.observeHeaders(first, headers(1, 6), 200);
    tracker.observeHeaders(second, headers(2), 200);
    const quota = await read("group");
    assert.deepEqual([quota.state, quota.resetsAt, quota.windows?.map(window => window.resetsAt)],
      ["exhausted", reset(2), [reset(2)]]);
    assert.equal((await read("single")).resetsAt, reset(6));
    t.mock.timers.tick(3_600_000);
    assert.deepEqual((await quotas(app, ["first", "second"])).map(row => row.state), ["exhausted", "exhausted"]);
    assert.equal((await read("group")).resetsAt, reset(2));
    t.mock.timers.tick(3_600_000);
    assert.deepEqual((await quotas(app, ["first", "second"])).map(row => row.state), ["exhausted", "ok"]);
  });

  await t.test("Retry-After can make the route with the first reset recover last", async t => {
    const { tracker, first, second, read } = await routes(t);
    tracker.observeHeaders(first, headers(1, undefined, "21600"), 429);
    tracker.observeHeaders(second, headers(2), 429);
    const quota = await read("group");
    assert.deepEqual([quota.state, quota.resetsAt, quota.windows?.map(window => window.resetsAt)],
      ["rate_limited", reset(2), [reset(2)]]);
    assert.equal((await read("single")).resetsAt, reset(6));
    tracker.observeHeaders(second, headers(2), 200);
    const mixed = await read("group");
    assert.deepEqual([mixed.state, mixed.resetsAt, mixed.windows?.map(window => window.resetsAt)],
      ["rate_limited", reset(2), [reset(2)]]);
  });
});

test("gateway quota publishes the provider supplying the group's windows through failover", async t => {
  const observe = captureHeaderObserver(t), app = await setup(t);
  for (const [id, name] of [["a", "Primary"], ["b", "Backup"]]) await app.save(id, provider(`https://${id}.example/v1`, { name }));
  await app.save("group", group(["a", "b"]));
  const events = new Map<string, GatewayQuotaSnapshot>();
  app.events.on(quotaTopic, ({ gatewayId, snapshot }) => events.set(gatewayId, snapshot));
  const source = ({ activeGatewayId, activeGatewayName, windows }: GatewayQuotaSnapshot) =>
    [activeGatewayId, activeGatewayName, windows?.[0].usedPercent];
  observe("a", { "anthropic-ratelimit-unified-5h-utilization": "0.2" });
  observe("b", { "anthropic-ratelimit-unified-5h-utilization": "0.4" });
  assert.deepEqual(source(events.get("group")!), ["a", "Primary", 20]);
  observe("a", { "retry-after": "120" }, 429);
  assert.deepEqual(source(events.get("group")!), ["b", "Backup", 40]);
  const [single, aggregate] = await quotas(app, ["a", "group"]);
  assert.deepEqual([single.activeGatewayId, single.activeGatewayName, single.state], ["a", "Primary", "rate_limited"]);
  assert.deepEqual(aggregate, events.get("group"));
  observe("b", { "retry-after": "120" }, 429);
  const blocked = events.get("group")!;
  assert.deepEqual([blocked.state, blocked.activeGatewayId, blocked.activeGatewayName], ["rate_limited", undefined, undefined]);
});

test("a changed representative window is published as a group quota event", async t => {
  const clock = Date.parse("2026-12-01T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: clock });
  let tracker: QuotaTracker | undefined;
  let catalog: Map<string, Gateway> | undefined;
  const setCatalog = QuotaTracker.prototype.setCatalog;
  t.mock.method(QuotaTracker.prototype, "setCatalog", function (this: QuotaTracker, current: Map<string, Gateway>) {
    tracker = this;
    catalog = current;
    setCatalog.call(this, current);
  });
  const app = await setup(t);
  for (const id of ["first", "second"]) await app.save(id, provider(`https://${id}.example/v1`), { apiKey });
  await app.save("group", group(["first", "second"]));
  await quotas(app, ["group"]);
  const first = catalog?.get("first"), second = catalog?.get("second");
  assert.ok(tracker && first && second && isProviderGateway(first) && isProviderGateway(second));
  const headers = (usage: number) => new Headers({
    "anthropic-ratelimit-unified-5h-utilization": String(usage),
    "anthropic-ratelimit-unified-5h-reset": new Date(clock + 3_600_000).toISOString(),
  });
  const published: GatewayQuotaSnapshot[] = [];
  app.events.on(quotaTopic, ({ gatewayId, snapshot }) => { if (gatewayId === "group" && snapshot.state === "ok") published.push(snapshot); });
  tracker.observeHeaders(first, headers(1), 402);
  tracker.observeHeaders(second, headers(0.2), 200);
  t.mock.timers.tick(10_001);
  tracker.observeHeaders(second, headers(0.3), 200);
  assert.deepEqual(published.map(row => [row.message, row.windows?.[0].usedPercent]), [
    ["1/2 条路线额度正常（1 条已耗尽）", 20], ["1/2 条路线额度正常（1 条已耗尽）", 30],
  ]);
  assert.deepEqual(published.at(-1), (await quotas(app, ["group"]))[0]);
});

test("W8-01 an inference 402 blocks events and full reads despite a prior balance 403, until success", async t => {
  let status = 402;
  const origin = await http(t, (req, res) => json(res, {}, req.method === "GET" ? 403 : status));
  const app = await setup(t);
  const { endpoint } = await app.issue(await app.save("first", openRouter(origin), { apiKey }));
  const [denied] = await quotas(app, ["first"], true);
  assert.deepEqual([denied.state, denied.errorKind], ["unknown", "auth"]);
  const read = async () => (await app.call<GatewayQuotaQueryResult>("gateways.quota.get", {})).snapshots[0];
  const blocked = nextQuota(app, "first", row => row.state === "exhausted");
  assert.equal((await post(endpoint)).status, 402);
  const current = await read();
  assert.deepEqual([current.state, current.source, current.resetsAt, current.errorKind, current.message],
    ["exhausted", "runtime-error", undefined, "auth", denied.message]);
  assert.deepEqual(await blocked, current);
  status = 200;
  const recovered = nextQuota(app, "first", row => row.state !== "exhausted");
  assert.equal((await post(endpoint)).status, 200);
  assert.deepEqual([(await recovered).errorKind, (await read()).state], [undefined, "unknown"]);
});

test("upstream throttling preserves queried balances and expires independently of hard quota failure", async (t) => {
  const start = Date.parse("2026-12-01T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: start });
  let status = 429;
  const origin = await http(t, (req, res) => {
    const [, id, path] = req.url!.split("/");
    if (path === "key") return json(res, { limit_remaining: 42.5 });
    if (id === "first" && (status === 429 || status === 402)) {
      res.setHeader("retry-after", "120");
      res.setHeader("x-ratelimit-remaining-requests", "58");
      res.setHeader("x-ratelimit-limit-requests", "60");
      res.setHeader("x-ratelimit-reset-requests", "1m");
      res.setHeader("x-ratelimit-remaining-tokens", "900");
      res.setHeader("x-ratelimit-reset-tokens", "5s");
    }
    json(res, { error: { message: "Upstream request rejected" } }, status);
  });
  const app = await setup(t);
  const first = await app.issue(await app.save("first", openRouter(origin + "/first"), { apiKey }));
  const second = await app.issue(await app.save("second", openRouter(origin + "/second"), { apiKey }));
  await app.save("group", group(["first", "second"]));
  await quotas(app, ["group"], true);
  const send = async ({ endpoint }: typeof first) => {
    const response = await post(endpoint);
    await response.text();
    return response.status;
  };
  const quota = (id: string) => quotas(app, [id]).then(([snapshot]) => snapshot);
  const consoleUrl = "https://openrouter.ai/settings/credits";
  const published = new Map<string, string>();
  app.events.on(PLUGIN_ID + ".quota.changed", ({ gatewayId, snapshot }) => published.set(gatewayId, snapshot.state));

  assert.equal(await send(first), 429);
  const limited = await quota("first");
  assert.deepEqual([limited.state, limited.remaining, limited.unit, limited.resetsAt, published.get("first")],
    ["rate_limited", 42.5, "usd", "2026-12-01T00:02:00.000Z", "rate_limited"]);
  assert.equal(limited.consoleUrl, consoleUrl);
  assert.match((await quota("group")).message ?? "", /1\/2.*1 条限流中/);
  assert.equal(await send(second), 429);
  assert.equal((await quota("second")).resetsAt, "2026-12-01T00:01:00.000Z");
  const aggregate = await quota("group");
  assert.deepEqual([aggregate.state, aggregate.resetsAt], ["rate_limited", "2026-12-01T00:01:00.000Z"]);

  t.mock.timers.tick(120_001);
  const recovered = await quota("first");
  assert.deepEqual([recovered.state, recovered.remaining, recovered.resetsAt], ["ok", 42.5, undefined]);
  assert.equal((await quota("group")).state, "ok");
  const recoveryEvent = once(app.events, PLUGIN_ID + ".quota.changed");
  status = 200;
  assert.equal(await send(first), 200);
  const [{ gatewayId, snapshot }] = await recoveryEvent;
  assert.deepEqual([gatewayId, snapshot.state, snapshot.remaining], ["first", "ok", 42.5]);

  status = 429;
  assert.equal(await send(first), 429);
  status = 503;
  assert.equal(await send(first), 503);
  assert.deepEqual([(await quota("first")).state, (await app.get("first")).health.lastHttpStatus], ["ok", 503]);

  status = 402;
  assert.equal(await send(first), 402);
  const hardLimit = await quota("first");
  assert.deepEqual([hardLimit.state, hardLimit.remaining, (await app.get("first")).health.lastHttpStatus], ["exhausted", 42.5, 402]);
  assert.equal(hardLimit.consoleUrl, consoleUrl);
  assert.equal(hardLimit.resetsAt, undefined, "W8-01 a 402 must not inherit the RPM reset");
});

test("a successful request that uses the last short-window slot keeps the balance and throttling status", async t => {
  let status = 200;
  const origin = await http(t, (req, res) => {
    if (req.url === "/key") return json(res, { limit_remaining: 42.5 });
    if (status !== 200) return json(res, {}, status);
    res.setHeader("x-ratelimit-remaining-requests", "0");
    res.setHeader("x-ratelimit-limit-requests", "60");
    res.setHeader("x-ratelimit-reset-requests", "30s");
    json(res, {});
  });
  const app = await setup(t);
  const { endpoint } = await app.issue(await app.save("first", openRouter(origin), { apiKey }));
  await app.save("group", group(["first"]));
  await quotas(app, ["group"], true);
  assert.equal((await post(endpoint)).status, 200);
  const [provider, aggregate] = await quotas(app, ["first", "group"]);
  assert.deepEqual([provider.state, provider.remaining, aggregate.state, aggregate.resetsAt],
    ["rate_limited", 42.5, "rate_limited", provider.resetsAt]);
  assert.ok(Date.parse(provider.resetsAt ?? "") > Date.now());
  assert.doesNotMatch(aggregate.message ?? "", /耗尽/);
  status = 503;
  assert.equal((await post(endpoint)).status, 503);
  assert.equal((await app.get("first")).quota?.state, "ok");
});

test("a newer successful model or balance response replaces a cached HTTP 402 without dropping balance", async t => {
  let status = 402, balance = 42.5;
  const origin = await http(t, (req, res) => {
    if (req.url === "/key") return json(res, { limit_remaining: balance });
    res.setHeader("x-ratelimit-remaining-requests", "58");
    res.setHeader("x-ratelimit-limit-requests", "60");
    res.setHeader("x-ratelimit-reset-requests", "1m");
    json(res, {}, status);
  });
  const app = await setup(t);
  const { endpoint } = await app.issue(await app.save("first", openRouter(origin), { apiKey }));
  await app.save("group", group(["first"]));
  await quotas(app, ["group"], true);
  assert.equal((await post(endpoint)).status, 402);
  assert.equal((await app.get("first")).quota?.state, "exhausted");
  status = 200;
  assert.equal((await post(endpoint)).status, 200);
  const [ready, firstGroup] = await quotas(app, ["first", "group"]);
  assert.deepEqual([ready.state, ready.remaining, firstGroup.state], ["ok", 42.5, "ok"]);

  status = 402;
  assert.equal((await post(endpoint)).status, 402);
  balance = 100;
  const [refreshed, secondGroup] = await quotas(app, ["first", "group"], true);
  assert.deepEqual([refreshed.state, refreshed.remaining, secondGroup.state, (await app.get("first")).health.status],
    ["ok", 100, "ok", "healthy"]);
});

test("a mixed exhausted and throttled group uses the same latest provider deadline for routing and quota", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T00:00:00Z") });
  let upstreamCalls = 0, limitedStatus = 429;
  const origin = await http(t, (req, res) => {
    upstreamCalls++;
    if (req.url?.startsWith("/hard/")) return json(res, {}, 402);
    res.setHeader("retry-after", "5");
    res.setHeader("x-ratelimit-remaining-requests", "0");
    res.setHeader("x-ratelimit-reset-requests", "30s");
    res.setHeader("x-ratelimit-remaining-tokens", "900");
    res.setHeader("x-ratelimit-reset-tokens", "45s");
    json(res, {}, limitedStatus);
  });
  const app = await setup(t);
  const hard = await app.issue(await app.save("hard", provider(origin + "/hard")));
  const short = await app.issue(await app.save("short", provider(origin + "/short")));
  const all = await app.issue(await app.save("group", group(["hard", "short"])));
  assert.equal((await post(hard.endpoint)).status, 402);
  assert.equal((await post(short.endpoint)).status, 429);
  const [limited, aggregate] = await quotas(app, ["short", "group"]);
  assert.deepEqual([limited.resetsAt, aggregate.state, aggregate.resetsAt],
    ["2026-12-01T00:00:30.000Z", "rate_limited", "2026-12-01T00:00:30.000Z"]);
  assert.match(aggregate.message ?? "", /1 条限流中.*1 条已耗尽/);
  assert.equal((await app.get("short")).health.cooldownUntil, Date.parse(limited.resetsAt!));
  t.mock.timers.tick(6_000);
  const early = await post(all.endpoint);
  assert.equal(early.status, 402);
  await early.text();
  assert.equal(upstreamCalls, 4);
  t.mock.timers.tick(31_000);
  limitedStatus = 200;
  const recovered = await post(all.endpoint);
  assert.equal(recovered.status, 200);
  await recovered.text();
  assert.equal(upstreamCalls, 5);
});

test("a throttled balance refresh retains the timestamp of the last confirmed balance", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T00:00:00Z") });
  let blockBalanceRefresh = false;
  const origin = await http(t, (req, res) => {
    if (req.url === "/key" && !blockBalanceRefresh) return json(res, { limit_remaining: 42.5 });
    res.setHeader("retry-after", "30");
    json(res, {}, 429);
  });
  const app = await setup(t);
  const { endpoint } = await app.issue(await app.save("first", openRouter(origin), { apiKey }));
  const [balance] = await quotas(app, ["first"], true);
  t.mock.timers.tick(1_000);
  assert.equal((await post(endpoint)).status, 429);
  const [beforeRefresh] = await quotas(app, ["first"]);
  blockBalanceRefresh = true;
  const [refreshed] = await quotas(app, ["first"], true);
  assert.deepEqual([refreshed.state, refreshed.remaining, refreshed.checkedAt, refreshed.resetsAt],
    ["rate_limited", 42.5, balance.checkedAt, beforeRefresh.resetsAt]);
  assert.deepEqual([refreshed.stale, refreshed.errorKind], [true, "transient"]);
});

test("official windows preserve distinct pools and use remaining percentages", () => {
  const now = Date.parse("2026-12-01T00:00:00Z"), reset = now + 3_600_000;
  const values = parseQuotaResponseHeaders(new Headers({
    "x-codex-primary-used-percent": "21.5", "x-codex-primary-window-minutes": "300",
    "x-codex-primary-reset-after-seconds": "3600",
    "x-codex-secondary-used-percent": "81", "x-codex-secondary-window-minutes": "10080",
    "x-codex-secondary-reset-at": String(reset / 1000),
    "x-codex-extra-primary-used-percent": "11",
  }), { nowMs: now, status: 200 });
  assert.deepEqual(values?.windows?.map(window => [window.key, window.usedPercent, window.resetsAt]), [
    ["5h", 21.5, new Date(reset).toISOString()], ["7d", 81, new Date(reset).toISOString()], ["extra-primary", 11, undefined],
  ]);
  const miniMax = parseMiniMaxQuota(JSON.stringify({ model_remains: [
    { model_name: "general", current_interval_remaining_percent: 35, end_time: reset },
    { model_name: "video", current_weekly_remaining_percent: 0, weekly_end_time: reset },
  ] }));
  assert.deepEqual(miniMax.windows?.map(window => [window.key, window.group, window.usedPercent]),
    [["text-5h", "text", 65], ["video-7d", "video", 100]]);
  assert.equal(miniMax.state, "ok");
  assert.equal(parseOpenRouterCredits('{"data":{"total_credits":25,"total_usage":26.5}}'), -1.5);
});

test("Codex response headers preserve the reported window minutes", () => {
  const values = parseQuotaResponseHeaders(new Headers({
    "x-codex-primary-used-percent": "40", "x-codex-primary-window-minutes": "43200",
    "x-codex-secondary-used-percent": "20", "x-codex-secondary-window-minutes": "1440",
    "x-codex-extra-primary-used-percent": "10", "x-codex-extra-primary-window-minutes": "60",
    "x-codex-extra-secondary-used-percent": "25", "x-codex-extra-secondary-window-minutes": "1",
    "x-codex-missing-primary-used-percent": "20",
  }), { status: 200 });
  assert.deepEqual(values?.windows?.map(window => window.windowMinutes), [43200, 1440, 60, 1, undefined]);
});

test("deterministic quota failures replace cached balances and a real success restores freshness", async t => {
  let status = 200, body = '{"limit_remaining":42}';
  const origin = await http(t, (_req, res) => { res.writeHead(status); res.end(body); });
  const app = await setup(t);
  await app.save("account", openRouter(origin), { apiKey });
  const read = () => quotas(app, ["account"], true).then(([snapshot]) => snapshot);
  const good = await read();
  status = 503;
  const stale = await read();
  assert.deepEqual([stale.remaining, stale.checkedAt, stale.stale, stale.errorKind], [42, good.checkedAt, true, "transient"]);
  for (const [code, response, kind] of [[403, "{}", "auth"], [200, "{malformed", "parse"], [410, "{}", "retired"]] as const) {
    status = code; body = response;
    const failure = await read();
    assert.deepEqual([failure.remaining, failure.stale, failure.errorKind], [undefined, undefined, kind]);
  }
  status = 200; body = '{"limit_remaining":17}';
  assert.deepEqual([(await read()).remaining, (await quotas(app, ["account"]))[0].errorKind], [17, undefined]);
});

test("deterministic quota failures preserve prior cached checkedAt instead of forging current time", async t => {
  let status = 200, body = '{"limit_remaining":42}';
  const origin = await http(t, (_req, res) => { res.writeHead(status); res.end(body); });
  const app = await setup(t);
  await app.save("account", openRouter(origin), { apiKey });
  const read = () => quotas(app, ["account"], true).then(([snapshot]) => snapshot);
  const good = await read();
  await new Promise(resolve => setTimeout(resolve, 25));
  for (const [code, response, kind] of [[403, "{}", "auth"], [200, "{malformed", "parse"], [410, "{}", "retired"]] as const) {
    status = code; body = response;
    const failure = await read();
    assert.equal(failure.errorKind, kind);
    assert.equal(failure.checkedAt, good.checkedAt, `${kind} failure must preserve prior checkedAt`);
  }
});

test("management credentials stay independent, roll back and clear on destination changes", async t => {
  const app = await setup(t);
  const official = openRouter("https://openrouter.ai/api/v1"), managementKey = "fixture-management";
  const reveal = () => app.call<{ value: string | null }>("gateways.secret.reveal", { id: "account", kind: "managementKey" }, ui);
  const saved = await app.save("account", official, { apiKey, managementKey });
  assert.equal(saved.managementKeyConfigured, true);
  assert.ok(!JSON.stringify(saved).includes(managementKey));
  assert.equal((await reveal()).value, managementKey);
  app.rejectedCommits.add("account");
  await assert.rejects(app.save("account", official, { managementKey: "fixture-other-management" }), { code: "FAILED_PRECONDITION" });
  assert.equal((await reveal()).value, managementKey);
  app.rejectedCommits.delete("account");
  await app.save("account", openRouter("https://proxy.invalid/v1"), { apiKey });
  assert.equal((await reveal()).value, null);
  assert.ok(![...app.secrets.values()].includes(managementKey));
});

test("old balance and inference responses cannot publish quota after the provider is rebound", async t => {
  const seen = new EventEmitter(), release = new EventEmitter();
  const old = await http(t, (req, res) => {
    const balance = req.method === "GET";
    seen.emit(balance ? "balance" : "model");
    release.once("old", () => {
      if (balance) return json(res, { limit_remaining: 0 });
      res.setHeader("x-codex-primary-used-percent", "99");
      json(res, {}, 402);
    });
  });
  const fresh = await http(t, (_req, res) => json(res, { limit_remaining: 40 }));
  const app = await setup(t);
  try {
    const { endpoint } = await app.issue(await app.save("account", openRouter(old), { apiKey }));
    const ready = Promise.all([once(seen, "balance"), once(seen, "model")]);
    assert.equal((await selectUi(app, "account")).quota?.remaining, undefined);
    const oldQuota = quotas(app, ["account"], true);
    const oldRequest = post(endpoint);
    await ready;
    await app.save("account", openRouter(fresh), { apiKey });
    assert.equal((await quotas(app, ["account"], true))[0].remaining, 40);
    release.emit("old");
    assert.equal((await oldRequest).status, 402);
    assert.equal((await oldQuota)[0].remaining, 40);
    const account = await app.get("account");
    assert.equal(account.health.status, "healthy");
    assert.equal(account.quota?.windows, undefined);
    await app.restart();
    assert.equal((await app.get("account")).quota?.remaining, 40);
  } finally {
    release.emit("old");
  }
});

test("smart reset ranks the longest eligible window by hour and burn rate stops after recovery", () => {
  const now = Date.parse("2026-12-01T00:00:00Z"), hour = 3_600_000;
  const snap = { gatewayId: "fixture", state: "ok" as const, source: "response-header" as const, checkedAt: new Date(now).toISOString(),
    windows: [{ key: "5h", usedPercent: 20, windowMinutes: 300, resetsAt: new Date(now + hour).toISOString() },
      { key: "7d", usedPercent: 30, windowMinutes: 10080, resetsAt: new Date(now + 2.5 * hour).toISOString() }] };
  assert.equal(smartResetRank(snap, now), (now + 2 * hour) / hour);
  assert.equal(smartResetRank({ ...snap, windows: [{ ...snap.windows[1], usedPercent: 90 }] }, now), Infinity);
  const history = new BurnRateHistory();
  for (const [elapsed, usedPercent] of [[0, 30], [hour / 4, 45], [hour / 2, 60]])
    history.add([{ ...snap.windows[1], usedPercent }], now + elapsed);
  assert.equal(history.predict(now + hour / 2)?.confidence, "high");
  assert.equal(history.predict(now + hour + 1), undefined);
  history.add([{ ...snap.windows[1], usedPercent: 20 }], now + hour / 2 + 1);
  assert.equal(history.predict(now + hour / 2 + 1), undefined);
});

test("0.3.19-B built-in adapters plan cross-protocol models/quota, dual-region MiniMax, expanded headers and vendor errors", async () => {
  const mk = (adapter: string, upstreamUrl: string, protocol: "openai-chat" | "anthropic-messages" = "anthropic-messages") =>
    validateGateway("fixture", provider(upstreamUrl, { adapter, protocol, authMode: "api-key" })) as ProviderGateway;

  // Cross-protocol /models and balance plans force Bearer on anthropic-messages gateways.
  assert.deepEqual(await BUILTIN_BY_ID.get("deepseek")!.planListModels(mk("deepseek", "https://api.deepseek.com/anthropic")),
    { url: "https://api.deepseek.com/v1/models", method: "GET", includeAuth: true, authScheme: "bearer" });
  const bearerModelsHeaders = upstreamHeaders(mk("openrouter", "https://openrouter.ai/api"), "sk-test", {}, false, undefined, true, "bearer");
  assert.deepEqual([bearerModelsHeaders.get("authorization"), bearerModelsHeaders.get("anthropic-version")], ["Bearer sk-test", null]);
  assert.deepEqual(await BUILTIN_BY_ID.get("deepseek")!.planQuotaQuery!(mk("deepseek", "https://api.deepseek.com/anthropic")),
    { url: "https://api.deepseek.com/user/balance", method: "GET", includeAuth: true, authScheme: "bearer" });
  assert.equal((await BUILTIN_BY_ID.get("openrouter")!.planQuotaQuery!(mk("openrouter", "https://openrouter.ai/api")))?.url,
    "https://openrouter.ai/api/v1/key");
  assert.equal((await BUILTIN_BY_ID.get("dashscope")!.planListModels(mk("dashscope", "https://dashscope.aliyuncs.com/apps/anthropic"))).url,
    "https://dashscope.aliyuncs.com/compatible-mode/v1/models");
  assert.equal((await BUILTIN_BY_ID.get("bigmodel")!.planListModels(mk("bigmodel", "https://api.z.ai/api/anthropic"))).url,
    "https://api.z.ai/api/paas/v4/models");
  assert.equal((await BUILTIN_BY_ID.get("perplexity")!.planListModels(mk("perplexity", "https://api.perplexity.ai", "openai-chat"))).url,
    "https://api.perplexity.ai/v1/models");
  assert.equal((await BUILTIN_BY_ID.get("qianfan")!.planListModels(mk("qianfan", "https://qianfan.baidubce.com/anthropic"))).url,
    "https://qianfan.baidubce.com/v2/models");

  // MiniMax dual-region official quota allowlist & Moonshot cash/voucher breakdown.
  assert.equal((await BUILTIN_BY_ID.get("minimax")!.planQuotaQuery!(mk("minimax", "https://api.minimaxi.com/anthropic")))?.url,
    "https://www.minimaxi.com/v1/token_plan/remains");
  assert.equal((await BUILTIN_BY_ID.get("minimax")!.planQuotaQuery!(mk("minimax", "https://api.minimax.io/v1", "openai-chat")))?.url,
    "https://www.minimax.io/v1/token_plan/remains");
  assert.equal(await BUILTIN_BY_ID.get("minimax")!.planQuotaQuery!(mk("minimax", "https://proxy.example.test/v1", "openai-chat")), undefined);
  assert.equal(parseMiniMaxQuota('{"base_resp":{"status_code":1008,"status_msg":"insufficient balance"}}').state, "exhausted");
  const moonshot = parseMoonshotQuota('{"data":{"available_balance":12.5,"cash_balance":-2.5,"voucher_balance":15}}', "https://api.moonshot.cn/v1");
  assert.deepEqual(moonshot.balanceBreakdown?.map(b => [b.kind, b.amount, b.unit]), [["cash", -2.5, "cny"], ["grant", 15, "cny"]]);
  const stepfun = parseStepFunQuota('{"object":"account","type":"prepaid","balance":42.5,"total_cash_balance":40,"total_voucher_balance":2.5}', "https://api.stepfun.ai/v1");
  assert.deepEqual([stepfun.state, stepfun.unit, stepfun.remaining, stepfun.balanceBreakdown?.length], ["ok", "usd", 42.5, 2]);
  assert.equal((await BUILTIN_BY_ID.get("stepfun")!.planQuotaQuery!(mk("stepfun", "https://api.stepfun.com/v1")))?.url,
    "https://api.stepfun.com/v1/accounts");
  const gemModels = await BUILTIN_BY_ID.get("google-gemini")!.parseModels(mk("google-gemini", "https://generativelanguage.googleapis.com/v1beta/openai", "openai-chat"),
    { status: 200, headers: {}, body: '{"data":[{"id":"models/gemini-2.5-pro","inputTokenLimit":1048576}],"nextPageToken":"tok-2"}' });
  assert.deepEqual(gemModels, { models: [{ id: "gemini-2.5-pro", contextLength: 1048576 }], nextCursor: "tok-2" });
  assert.equal((await BUILTIN_BY_ID.get("google-gemini")!.planListModels(mk("google-gemini", "https://generativelanguage.googleapis.com/v1beta/openai", "openai-chat"), "tok-2")).url,
    "https://generativelanguage.googleapis.com/v1beta/openai/models?pageToken=tok-2");
  assert.deepEqual(BUILTIN_BY_ID.get("mistral")!.info.supportedProtocols, ["openai-chat", "openai-responses"]);
  const miniMaxCounts = parseMiniMaxQuota(JSON.stringify({ model_remains: [
    { model_name: "general", current_interval_total_count: 1000, current_interval_usage_count: 200, end_time: Date.parse("2026-12-01T05:00:00Z") },
  ] }));
  assert.deepEqual([miniMaxCounts.state, miniMaxCounts.windows?.[0]?.usedPercent], ["low", 80]);
  assert.equal((await BUILTIN_BY_ID.get("volcengine-ark")!.planListModels(mk("volcengine-ark", "https://ark.cn-beijing.volces.com/api/coding"))).url,
    "https://ark.cn-beijing.volces.com/api/v3/models");

  // Expanded rate-limit headers: Anthropic split tokens, Mistral period suffix, Cerebras float relative seconds, OpenRouter singular ms.
  const now = Date.parse("2026-12-01T00:00:00.000Z");
  const anthSplit = parseQuotaResponseHeaders(new Headers({
    "anthropic-ratelimit-input-tokens-remaining": "0", "anthropic-ratelimit-input-tokens-limit": "40000",
    "anthropic-ratelimit-input-tokens-reset": "2026-12-01T00:00:30Z",
    "anthropic-ratelimit-output-tokens-remaining": "8000", "anthropic-ratelimit-output-tokens-limit": "8000",
  }), { nowMs: now, status: 200 });
  assert.deepEqual([anthSplit?.state, anthSplit?.windows?.map(w => w.key)], ["rate_limited", ["itpm", "otpm"]]);
  const cerebras = parseQuotaResponseHeaders(new Headers({
    "x-ratelimit-remaining-requests-day": "100", "x-ratelimit-limit-requests-day": "1000",
    "x-ratelimit-reset-requests-day": "3600.5",
    "x-ratelimit-remaining-tokens-minute": "5000", "x-ratelimit-limit-tokens-minute": "60000",
    "x-ratelimit-reset-tokens-minute": "12.5",
  }), { nowMs: now, status: 200 });
  assert.deepEqual(cerebras?.windows?.map(w => [w.key, w.resetsAt]), [
    ["rpd", "2026-12-01T01:00:00.500Z"], ["tpm", "2026-12-01T00:00:12.500Z"],
  ]);
  const openrouter = parseQuotaResponseHeaders(new Headers({
    "x-ratelimit-remaining": "5", "x-ratelimit-limit": "20", "x-ratelimit-reset": String(now + 60_000),
  }), { nowMs: now, status: 200 });
  assert.deepEqual(openrouter?.windows?.map(w => [w.key, w.remaining, w.resetsAt]), [["rpm", 5, "2026-12-01T00:01:00.000Z"]]);

  // Provider-specific error classifications.
  const classify = (id: string, status: number, body: string) =>
    BUILTIN_BY_ID.get(id)!.classifyError(mk(id, "https://example.test/v1", "openai-chat"), status, new Headers(), body);
  assert.equal((await classify("bigmodel", 429, '{"error":{"code":"1113","message":"余额不足"}}')).kind, "quota_exhausted");
  assert.equal((await classify("bigmodel", 429, '{"error":{"code":"1309"}}')).kind, "quota_exhausted");
  assert.equal((await classify("bigmodel", 429, '{"error":{"code":"1308"}}')).kind, "rate_limited");
  assert.equal((await classify("dashscope", 403, '{"code":"Arrearage","message":"Access denied"}')).kind, "quota_exhausted");
  assert.equal((await classify("siliconflow", 403, '{"code":30001,"message":"balance insufficient"}')).kind, "quota_exhausted");
  assert.equal((await classify("minimax", 200, '{"base_resp":{"status_code":1008,"status_msg":"insufficient balance"}}')).kind, "quota_exhausted");
  assert.equal((await classify("minimax", 429, '{"base_resp":{"status_code":2049}}')).kind, "rate_limited");
  assert.equal((await classify("moonshot", 429, '{"error":{"type":"exceeded_current_quota_error"}}')).kind, "quota_exhausted");
  assert.equal((await classify("anthropic", 400, '{"error":{"type":"enforced_spend_limit_reached"}}')).kind, "quota_exhausted");
  assert.equal((await classify("groq", 498, '{"error":{"message":"Flex capacity exceeded"}}')).kind, "upstream_error");
  assert.equal((await classify("volcengine-ark", 403, '{"error":{"code":"AccountOverdueError"}}')).kind, "quota_exhausted");
  assert.equal((await classify("mistral", 429, '{"code":"1300","message":"rate limit"}')).kind, "rate_limited");
  assert.equal((await classify("mistral", 402, '{"code":"2300","type":"billing_wallet_depleted"}')).kind, "quota_exhausted");
  assert.equal((await classify("baichuan", 429, '{"error":{"message":"Insufficient account balance, please recharge"}}')).kind, "quota_exhausted");
  assert.equal((await classify("hunyuan", 401, '{"error":{"Code":"AuthFailure.InvalidAuthorization"}}')).kind, "auth_error");
  assert.equal((await classify("nvidia-nim", 410, '{}')).kind, "client_error");
  assert.equal((await classify("yi-01ai", 410, '{}')).kind, "client_error");
  assert.equal((await classify("ollama", 404, '{}')).kind, "client_error");
  const gemRpm = await classify("google-gemini", 429, JSON.stringify({
    error: { status: "RESOURCE_EXHAUSTED", message: "Quota exceeded", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "18s" }] },
  }));
  assert.deepEqual([gemRpm.kind, gemRpm.retryAfterMs], ["rate_limited", 18_000]);
  const gemDaily = await classify("google-gemini", 429, JSON.stringify({
    error: { status: "RESOURCE_EXHAUSTED", details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerDay" }] }] },
  }));
  assert.equal(gemDaily.kind, "quota_exhausted");
});

test("W19-F9 Gemini project daily quota restores the primary after Retry-After or one day", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const hits: string[] = [];
  const origin = await http(t, (req, res) => {
    hits.push(req.url!.split("/")[1]);
    if (hits.length !== 1) return json(res, { ok: true });
    if (withHeader) res.setHeader("retry-after", "3600");
    json(res, { error: { status: "RESOURCE_EXHAUSTED", details: [
      { "@type": "google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerDay" }] },
    ] } }, 429);
  });
  const app = await setup(t);
  await app.save("gemini", provider(origin + "/gemini", { adapter: "google-gemini" }));
  await app.save("backup", provider(origin + "/backup"));
  const { endpoint } = await app.issue(await app.save("pool", group(["gemini", "backup"])));
  let withHeader = true;
  for (const wait of [3_600_000, 86_400_000]) {
    for (const ms of [0, wait - 1, 1]) {
      t.mock.timers.tick(ms);
      await (await post(endpoint)).json();
    }
    assert.deepEqual(hits.splice(0), ["gemini", "backup", "backup", "gemini"]);
    assert.equal((await app.get("gemini")).health.consecutiveFailures, 0);
    withHeader = false;
  }
});

test("W18-D2-02 Gemini daily quota cools only the outgoing model until a fresh probe", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const hits: string[] = [];
  const origin = await http(t, async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const { model } = JSON.parse(body);
    hits.push(model);
    if (hits.length === 1) return json(res, { error: { status: "RESOURCE_EXHAUSTED", details: [
      { "@type": "google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel" }] },
    ] } }, 429);
    json(res, { model });
  });
  const app = await setup(t);
  await app.save("gemini", provider(origin, { adapter: "google-gemini" }));
  const routes = ["pro", "flash"].map(model => ({ gatewayId: "gemini", model }));
  const { endpoint } = await app.issue(await app.save("pool", group([], { virtualModels: [{ id: "chat", routes }] })));
  for (const ms of [0, 59999, 1]) {
    t.mock.timers.tick(ms);
    assert.equal((await post(endpoint, { model: "chat" })).status, 200);
  }
  assert.deepEqual(hits, ["pro", "flash", "flash", "pro"]);
});

test("M-23 Gemini free-tier RPM cools down and returns the primary to service", async t => {
  const now = Date.parse("2026-12-01T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const hits: string[] = [];
  const origin = await http(t, (req, res) => {
    const route = req.url!.split("/")[1];
    hits.push(route);
    if (hits.length !== 1) return json(res, { route });
    json(res, { error: {
      code: 429, status: "RESOURCE_EXHAUSTED",
      message: "You exceeded your current quota, please check your plan and billing details. Please retry in 7s.",
      details: [
        { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{
          quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests",
          quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier", quotaValue: "10",
        }] },
        { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "2.5s" },
      ],
    } }, 429);
  });
  const app = await setup(t);
  await app.save("gemini", provider(origin + "/gemini", { adapter: "google-gemini" }));
  await app.save("backup", provider(origin + "/backup"));
  const { endpoint } = await app.issue(await app.save("gemini-group", group(["gemini", "backup"])));
  assert.deepEqual(await (await post(endpoint)).json(), { route: "backup" });
  const { health } = await app.get("gemini");
  t.diagnostic(JSON.stringify({ status: health.status, code: health.lastErrorCode, cooldownUntil: health.cooldownUntil }));
  assert.deepEqual([health.status, health.lastErrorCode, health.cooldownUntil], ["cooldown", "GATEWAY_RATE_LIMITED", now + 2_500]);
  t.mock.timers.tick(2_499);
  assert.deepEqual(await (await post(endpoint)).json(), { route: "backup" });
  t.mock.timers.tick(1);
  assert.deepEqual(await (await post(endpoint)).json(), { route: "gemini" });
  assert.deepEqual([hits, (await app.get("gemini")).health.consecutiveFailures], [["gemini", "backup", "backup", "gemini"], 0]);
});

test("M-23 Gemini 429 distinguishes Retry-After, text delays, daily limits and zero limits", async () => {
  const gateway = { id: "gemini", name: "Gemini", upstreamUrl: "https://generativelanguage.googleapis.com/v1beta/openai", protocol: "openai-chat" } as const;
  const adapter = BUILTIN_BY_ID.get("google-gemini")!;
  const summary = "Quota exceeded, please check your plan and billing details.";
  const classify = (message: string, violations: unknown[], headers = {}) => adapter.classifyError(gateway, 429, new Headers(headers),
    JSON.stringify({ error: { message, details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations }] } }));
  const daily = [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel" }];
  assert.equal("modelQuota" in await classify(summary, daily), true);
  assert.equal("modelQuota" in await classify("Billing account closed.", daily), false);
  const mixed = await classify(summary, [{ quotaId: "GenerateRequestsPerDay" }, { quotaId: "GenerateRequestsPerMinutePerProjectPerModel" }]);
  assert.deepEqual([mixed.kind, "modelQuota" in mixed], ["quota_exhausted", false]);
  for (const [message, headers, retryMs] of [
    [`${summary} Please retry in 1250ms.`, {}, 1_250],
    [`${summary} Please retry in 3.4s.`, { "retry-after": "12" }, 12_000],
    [`${summary} Please retry in 0.12s.`, {}, 1_000],
    [`${summary} Please retry in 900s.`, {}, 600_000],
  ] as const) {
    const { kind, retryAfterMs } = await classify(message, [], headers);
    assert.deepEqual([kind, retryAfterMs], ["rate_limited", retryMs]);
  }
  for (const [message, violations] of [
    [summary, [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }]],
    [summary, [{ quotaId: "GenerateTokensPerMonthPerProject" }]],
    [summary, [{ quotaId: "GenerateRequestsPerMinutePerProject-FreeTier", quotaValue: "0" }]],
    [summary, [{ quotaValue: 0 }]],
    [`${summary} Quota limit: 0.`, []],
    ["Billing account closed.", []],
  ] as const) {
    assert.equal((await classify(message, [...violations])).kind, "quota_exhausted");
  }
});

test("M-27 MiniMax HTTP 200 business result maps to the correct response and health", async t => {
  const reply = { choices: [{ message: { role: "assistant", content: "valid" } }] };
  const bodies: Record<string, unknown> = {
    missing: reply,
    zero: { ...reply, base_resp: { status_code: 0 } },
    "string-zero": { ...reply, base_resp: { status_code: "0" } },
    balance: { choices: null, base_resp: { status_code: 1008, status_msg: "insufficient balance" } },
    auth: { choices: null, base_resp: { status_code: 1004, status_msg: "invalid API Key" } },
  };
  const origin = await http(t, (req, res) => json(res, bodies[req.url!.split("/")[1]]));
  const app = await setup(t);
  for (const [id, status, healthStatus, errorCode] of [
    ["missing", 200, "healthy", undefined],
    ["zero", 200, "healthy", undefined],
    ["string-zero", 200, "healthy", undefined],
    ["balance", 402, "exhausted", "GATEWAY_QUOTA_EXHAUSTED"],
    ["auth", 401, "healthy", "GATEWAY_AUTH_ERROR"],
  ] as const) {
    await t.test(id, async sub => {
      const document = provider(origin + "/" + id, { adapter: "minimax", authMode: "api-key" });
      const { endpoint } = await app.issue(await app.save(id, document, { apiKey }));
      const response = await post(endpoint);
      const body = await response.json() as { error?: { message: string; code: string } };
      const { health } = await app.get(id);
      sub.diagnostic(JSON.stringify({ status: response.status, body, health }));
      assert.deepEqual([response.status, health.status, health.lastErrorCode, Boolean(health.lastSuccessAt)],
        [status, healthStatus, errorCode, status === 200]);
      if (status === 200) assert.deepEqual(body, bodies[id]);
      else {
        assert.equal(body.error?.code, errorCode);
        assert.equal(body.error?.message, id === "balance" ? "insufficient balance" : "invalid API Key");
      }
      const probe = await app.call<GatewayTestResult>("gateways.test", { document, id, protocol: "openai-chat" }, ui);
      assert.deepEqual([probe.ok, probe.errorCode, probe.authRejected], [status === 200, errorCode, id === "auth" ? true : undefined]);
    });
  }
});

test("M-27 MiniMax classification maps business codes on the official domain and skips SSE", async () => {
  const gateway = validateGateway("fixture", provider("https://api.minimaxi.com/v1")) as ProviderGateway;
  const response = { status: 200, ok: true, headers: new Headers({ "content-type": "application/json" }),
    body: Readable.from([]), decompressed: false, destroy() {} };
  const classify = miniMaxErrorClassifier(gateway, response, [], () => undefined)!;
  for (const [base_resp, status, code] of [
    [undefined, undefined, undefined],
    [{ status_code: 0 }, undefined, undefined],
    [{ status_code: "0" }, undefined, undefined],
    [{ status_code: 1008 }, 402, "GATEWAY_QUOTA_EXHAUSTED"],
    [{ status_code: 1004 }, 401, "GATEWAY_AUTH_ERROR"],
    [{ status_code: 1039 }, 429, "GATEWAY_RATE_LIMITED"],
    [{ status_code: 1099 }, 502, "GATEWAY_UPSTREAM_HTTP_ERROR"],
    [{ status_code: 2800 }, 400, "GATEWAY_UPSTREAM_HTTP_ERROR"],
  ] as const) {
    const failure = await classify(JSON.stringify({ base_resp }));
    assert.deepEqual([failure?.status, failure?.code], [status, code]);
  }
  response.headers.set("content-type", "text/event-stream");
  assert.equal(miniMaxErrorClassifier(gateway, response, [], () => undefined), undefined);
});

test("M-27 bounded prefix replay preserves bytes and propagates an interrupted read", async () => {
  const upstream = (body: Readable) => ({ status: 200, ok: true, headers: new Headers(),
    body, decompressed: false, destroy: () => body.destroy() });
  const first = Buffer.alloc(40 * 1024, 65), rest = Buffer.alloc(32 * 1024, 66);
  const large = upstream(Readable.from([first, rest]));
  const prefix = await readErrorPrefix(large);
  assert.deepEqual([prefix.text.length, prefix.truncated], [32 * 1024, true]);
  const bytes: Buffer[] = [];
  for await (const chunk of replayUpstreamPrefix(large, prefix).body) bytes.push(chunk);
  assert.deepEqual(Buffer.concat(bytes), Buffer.concat([first, rest]));

  const broken = new PassThrough();
  const interrupted = upstream(broken);
  const reading = readErrorPrefix(interrupted);
  broken.write("partial");
  broken.destroy(new Error("connection lost"));
  const shortPrefix = await reading;
  assert.equal(shortPrefix.interrupted, true);
  await assert.rejects(async () => {
    for await (const chunk of replayUpstreamPrefix(interrupted, shortPrefix).body) assert.ok(chunk);
  }, /connection lost/);
});

test("M-27 MiniMax official domain classification is shared by inference and probe", async t => {
  const hits: string[] = [];
  const origin = await http(t, (req, res) => {
    const route = req.url!.split("/")[1];
    hits.push(route);
    json(res, route === "backup" ? { route } : { base_resp: { status_code: 1008, status_msg: "insufficient balance" } });
  });
  routeFixtureHttps(t, origin);
  const app = await setup(t, {
    id: "custom-minimax", capabilities: { classifyError: true },
    methods: { "providerAdapter.classifyError": () => ({ kind: "client_error", retryable: false, message: "custom rule" }) },
  });
  const document = provider("https://api.minimax.io/native");
  await app.save("minimax", document);
  await app.save("backup", provider(origin + "/backup"));
  const { endpoint } = await app.issue(await app.save("minimax-group", group(["minimax", "backup"])));
  const response = await post(endpoint);
  const body = await response.json();
  const { health } = await app.get("minimax");
  const probe = await app.call<GatewayTestResult>("gateways.test", { document, protocol: "openai-chat" }, ui);
  t.diagnostic(JSON.stringify({ status: response.status, body, hits, health: health.status, probe: probe.errorCode ?? "ok" }));
  assert.deepEqual([response.status, body, hits.splice(0), health.status, probe.ok, probe.errorCode],
    [200, { route: "backup" }, ["native", "backup", "native"], "exhausted", false, "GATEWAY_QUOTA_EXHAUSTED"]);

  const custom = { ...document, adapter: "custom-minimax" };
  const { endpoint: customEndpoint } = await app.issue(await app.save("custom", custom));
  const rejected = await post(customEndpoint);
  assert.equal(rejected.status, 400);
  assert.equal((await rejected.json() as { error: { message: string } }).error.message, "custom rule");
  const customProbe = await app.call<GatewayTestResult>("gateways.test", { document: custom, protocol: "openai-chat" }, ui);
  assert.deepEqual([customProbe.ok, customProbe.errorCode], [false, "GATEWAY_UPSTREAM_HTTP_ERROR"]);
});

test("M-27 MiniMax preserves large success JSON and forwards SSE before a late error frame", { timeout: 5_000 }, async t => {
  const body = { choices: [{ message: { role: "assistant", content: "x".repeat(100_000) } }], base_resp: { status_code: 0 } };
  let endStream!: () => void;
  const origin = await http(t, (req, res) => {
    if (req.url!.startsWith("/large")) return json(res, body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"first"}}]}\n\n');
    endStream = () => res.end('data: {"base_resp":{"status_code":1008}}\n\n');
  });
  const app = await setup(t);
  const launch = (id: string) => app.save(id, provider(origin + "/" + id, { adapter: "minimax" })).then(item => app.issue(item));
  const { endpoint: large } = await launch("large");
  assert.deepEqual(await (await post(large)).json(), body);
  const { endpoint: sse } = await launch("stream");
  const response = await post(sse, { stream: true });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const first = await reader.read();
  assert.match(Buffer.from(first.value!).toString(), /first/);
  endStream();
  let remaining = "";
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) remaining += Buffer.from(chunk.value).toString();
  assert.match(remaining, /1008/);
  const { health } = await app.get("stream");
  assert.deepEqual([health.lastErrorCode, health.lastSuccessAt], ["GATEWAY_UPSTREAM_STREAM_FAILED", undefined]);
});

test("M-27 B-1 classifies MiniMax balance errors from a bounded JSON prefix", async t => {
  const padding = "x".repeat(48 * 1024);
  const balance = { base_resp: { status_code: 1008, status_msg: "insufficient balance" }, padding };
  const incompleteBase = { base_resp: { status_code: "1008", status_msg: padding.repeat(2) } };
  const decoy = {
    metadata: { base_resp: { status_code: 1008 } },
    choices: [{ message: { role: "assistant", content: '正文含 "base_resp":{"status_code":1008}。' + padding } }],
  };
  const lateCode = { padding, base_resp: balance.base_resp };
  const hits: string[] = [];
  const responses: Record<string, unknown> = { backup: { route: "backup" }, partial: incompleteBase, decoy, "late-code": lateCode };
  const origin = await http(t, (req, res) => {
    const route = req.url!.split("/")[1];
    hits.push(route);
    json(res, responses[route] ?? balance);
  });
  const app = await setup(t);
  const document = (route: string) => provider(origin + "/" + route, { adapter: "minimax" });
  const issue = async (route: string) => (await app.issue(await app.save(route, document(route)))).endpoint;

  await t.test("single route returns 402 and marks the provider exhausted", async sub => {
    const response = await post(await issue("single"));
    const body = await response.json() as { error?: { code: string; message: string } };
    const { health } = await app.get("single");
    sub.diagnostic(JSON.stringify({ status: response.status, health: health.status, code: health.lastErrorCode }));
    assert.deepEqual([response.status, body.error?.code, body.error?.message, health.status, health.lastErrorCode],
      [402, "GATEWAY_QUOTA_EXHAUSTED", "insufficient balance", "exhausted", "GATEWAY_QUOTA_EXHAUSTED"]);
  });

  await t.test("model group switches to its backup", async sub => {
    const offset = hits.length;
    await app.save("primary", document("primary"));
    await app.save("backup", provider(origin + "/backup"));
    const { endpoint } = await app.issue(await app.save("balanced-group", group(["primary", "backup"])));
    const response = await post(endpoint);
    const body = await response.json() as { route?: string };
    const { health } = await app.get("primary");
    sub.diagnostic(JSON.stringify({ status: response.status, route: body.route, health: health.status, hits: hits.slice(offset) }));
    assert.deepEqual([response.status, body.route, health.status, hits.slice(offset)], [200, "backup", "exhausted", ["primary", "backup"]]);
  });

  await t.test("probe and inference agree when base_resp itself is truncated", async sub => {
    const probe = await app.call<GatewayTestResult>("gateways.test", { document: document("partial"), protocol: "openai-chat" }, ui);
    const response = await post(await issue("partial"));
    const body = await response.json() as { error?: { code: string } };
    sub.diagnostic(JSON.stringify({ probeStatus: probe.httpStatus, probeOk: probe.ok, probeCode: probe.errorCode,
      inferenceStatus: response.status, inferenceCode: body.error?.code }));
    assert.deepEqual([probe.httpStatus, probe.ok, probe.errorCode, response.status, body.error?.code],
      [200, false, "GATEWAY_QUOTA_EXHAUSTED", 402, "GATEWAY_QUOTA_EXHAUSTED"]);
  });

  await t.test("nested and quoted 1008 fields are ordinary response content", async () => {
    const response = await post(await issue("decoy"));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), decoy);
    const probe = await app.call<GatewayTestResult>("gateways.test", { document: document("decoy"), protocol: "openai-chat" }, ui);
    const { health } = await app.get("decoy");
    assert.deepEqual([probe.ok, probe.errorCode, health.status, health.lastErrorCode], [true, undefined, "healthy", undefined]);
    assert.ok(health.lastSuccessAt);
  });

  await t.test("probe and inference share the business code byte budget", async sub => {
    const probe = await app.call<GatewayTestResult>("gateways.test", { document: document("late-code"), protocol: "openai-chat" }, ui);
    const response = await post(await issue("late-code"));
    sub.diagnostic(JSON.stringify({ probeOk: probe.ok, probeCode: probe.errorCode, inferenceStatus: response.status }));
    assert.deepEqual([probe.ok, probe.errorCode, response.status], [true, undefined, 200]);
    assert.deepEqual(await response.json(), lateCode);
  });
});

test("M-27 R-1 preserves non-MiniMax base_resp metadata in JSON and SSE", async t => {
  const base_resp = { status_code: 1008 };
  const reply = { choices: [{ message: { role: "assistant", content: "valid" } }], base_resp };
  const frame = `data: ${JSON.stringify({ choices: [{ delta: { content: "valid" } }], base_resp })}\n\ndata: [DONE]\n\n`;
  const origin = await http(t, (req, res) => {
    if (req.url!.startsWith("/sse")) res.writeHead(200, { "content-type": "text/event-stream" }).end(frame);
    else json(res, reply);
  });
  const app = await setup(t);
  for (const route of ["json", "sse"]) {
    await t.test(route, async sub => {
      const { endpoint } = await app.issue(await app.save(route, provider(origin + "/" + route)));
      const response = await post(endpoint, { stream: route === "sse" });
      assert.equal(response.status, 200);
      if (route === "sse") assert.equal(await response.text(), frame);
      else assert.deepEqual(await response.json(), reply);
      const { health } = await app.get(route);
      sub.diagnostic(JSON.stringify({ status: response.status, health: health.status, code: health.lastErrorCode }));
      assert.deepEqual([health.status, health.lastErrorCode, Boolean(health.lastSuccessAt)], ["healthy", undefined, true]);
    });
  }
});

test("W5-22 non-MiniMax base_resp metadata cannot complete a Chat stream without a terminal frame", async t => {
  const base_resp = { status_code: 1008 };
  const frame = `data: ${JSON.stringify({ choices: [{ delta: { content: "valid" } }], base_resp })}\n\n`;
  const origin = await http(t, (_req, res) => res.writeHead(200, { "content-type": "text/event-stream" }).end(frame));
  const app = await setup(t);
  const { endpoint } = await app.issue(await app.save("sse", provider(origin + "/sse")));
  const response = await post(endpoint, { stream: true });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), frame);
  const { health } = await app.get("sse");
  assert.deepEqual([health.lastErrorCode, health.consecutiveFailures, Boolean(health.lastSuccessAt)],
    ["GATEWAY_UPSTREAM_STREAM_FAILED", 1, false]);
});

test("W10-25 OpenRouter budget and in-flight errors switch routes until recovery, unlike auth failures", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let status = 403, metadata: object = {};
  const hits: string[] = [];
  const origin = await http(t, (req, res) => {
    const id = req.url!.split("/")[1];
    hits.push(id);
    if (id === "backup" || status === 200) return json(res, { id });
    if (status === 402) res.setHeader("Retry-After", "2");
    json(res, { error: { metadata } }, status);
  });
  const app = await setup(t);
  await app.save("primary", openRouter(origin + "/primary"), { apiKey });
  await app.save("backup", provider(origin + "/backup"));
  const { endpoint } = await app.issue(await app.save("routes", group(["primary", "backup"])));
  for (const [code, limit_source, wait] of [[403, "openrouter_workspace_budget", 3600000], [402, "openrouter_in_flight_budget", 2000]] as const) {
    status = code;
    metadata = { limit_source, ...(code === 403 && { resets_at: new Date(Date.now() + wait).toISOString() }) };
    hits.length = 0;
    assert.equal((await post(endpoint)).status, 200);
    const { health, quota } = await app.get("primary");
    assert.deepEqual([health.lastHttpStatus, health.cooldownUntil], [code, Date.now() + wait]);
    if (code === 402) assert.equal(quota?.state, "rate_limited");
    status = 200;
    t.mock.timers.tick(wait - 1);
    await post(endpoint);
    t.mock.timers.tick(1);
    await post(endpoint);
    assert.deepEqual(hits, ["primary", "backup", "backup", "primary"]);
  }
  status = 403;
  metadata = {};
  assert.equal((await post(endpoint)).status, 403);
});

test("W10-26 periodic limits reopen BigModel and Gitee AI routes", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const health = new HealthTracker();
  for (const [id, status, error, wait] of [["bigmodel", 429, { code: 1310 }, 60000],
    ["gitee-ai", 400, { message: "free API access limit exceeded" }, 3000]] as const) {
    const headers = new Headers(status === 400 ? { "Retry-After": "3" } : {});
    const result = await BUILTIN_BY_ID.get(id)!.classifyError({ id, name: id, protocol: "openai-chat", upstreamUrl: "https://fixture.test" },
      status, headers, JSON.stringify({ error }));
    health.recordFailure(id, result, status);
    assert.deepEqual(health.evaluateRoute(id), { state: "cooldown", cooldownUntil: Date.now() + wait });
    t.mock.timers.tick(wait);
    assert.equal(health.evaluateRoute(id).state, "half-open");
  }
});
