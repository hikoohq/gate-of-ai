import * as assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { GatewayUsageFeed } from "@hikoo-core/ai-law-contracts";
import { validateGateway } from "@hikoo-core/ai-scroll-spec";
import { PLUGIN_ID, type GatewayPricingResponse, type GatewayRuntimeStatus, type GatewayUsageReportResult,
  type GatewayUsageBudgetConfig, type GatewayUsageLedgerResult, type GatewayUsageSummary } from "./contract.js";
import { apiKey, group, http, json, post, provider, setup, ui } from "./gateway.test.js";
import { formatUsageReport, PricingStore, resolveBucketPrice } from "./usage-pricing.js";
import { UsageStore } from "./usage.js";
import { parseUsageObject } from "./usage-peek.js";
import { oauth, protocol } from "./test/subscription-fixture.js";

test("OpenAI and an Anthropic JSON bridge charge cache reads and writes once", { timeout: 5000 }, async (t) => {
  for (const [protocol, usage] of [
    ["openai-chat", { prompt_tokens_details: { cache_creation_tokens: 7, cache_write_tokens: 99 } }],
    ["openai-responses", { input_tokens_details: { cache_write_tokens: 7 } }],
  ] as const) assert.equal(parseUsageObject(protocol, usage)?.cacheWriteTokens, 7);
  const origin = await http(t, (req, res) => json(res, req.url?.endsWith("/messages") ? {
    type: "message", content: [{ type: "text", text: "answer" }],
    usage: { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 200, cache_creation_input_tokens: 20 },
  } : { usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 40 } } }));
  const app = await setup(t);
  const mapped = "anthropic/claude-sonnet-4-20250514";
  await app.save("anthropic", provider(origin, { protocol: "anthropic-messages", authMode: "api-key" }), { apiKey });
  const { endpoint: bridge } = await app.issue(await app.save("bridge", group([], {
    virtualModels: [{ id: "assistant", routes: [{ gatewayId: "anthropic", model: mapped }] }],
  })), undefined, "openai-chat");
  const { endpoint: chat } = await app.issue(await app.save("chat", provider(origin, {
    authMode: "api-key", defaultModel: "gpt-5-mini",
  }), { apiKey }));
  for (const endpoint of [bridge, chat])
    await (await post(endpoint, { messages: [{ role: "user", content: "fixture" }] })).json();
  const { rows } = await app.call<GatewayUsageSummary>("gateway.usage.summary");
  assert.deepEqual(rows.map(row => [row.upstreamModel, row.inputTokens, row.estimatedCostUsd, row.cacheSavedUsd]),
    [[mapped, 320, 0.000885, 0.00054], ["gpt-5-mini", 100, 0.000036, 0.000009]]);
});

test("only successful group rescues count, including priority cooldown bypass", { timeout: 5000 }, async (t) => {
  let notifyBackup!: () => void;
  const backupStarted = new Promise<void>(resolve => { notifyBackup = resolve; });
  const origin = await http(t, (req, res) => {
    const route = req.url?.split("/")[1];
    if (route === "waiting") return notifyBackup();
    if (route === "json-error") return json(res, { error: { message: "fixture protocol error" } });
    if (route === "sse-error") return res.writeHead(200, { "content-type": "text/event-stream" })
      .end('data: {"error":{"message":"fixture protocol error"}}\n\n');
    json(res, { id: "resp_" + route }, route === "primary" || route === "failure" ? 503 : 200);
  });
  const app = await setup(t);
  const protocol = "openai-responses";
  for (const id of ["primary", "backup", "fresh", "waiting", "other", "failure"]) {
    const modelFilter = id === "other" ? { defaultModel: "other", models: [{ id: "other" }] } : {};
    await app.save(id, provider(origin + "/" + id, { protocol, ...modelFilter }));
  }
  const endpoint = async (id: string, routes: string[], strategy = "priority") =>
    (await app.issue(await app.save(id, group(routes, { protocol, strategy })))).endpoint;
  const counts = async (gatewayId: string) => (await app.call<GatewayUsageSummary>("gateway.usage.summary", { gatewayId })).totals;
  const priority = await endpoint("priority", ["primary", "backup"]);
  const success = async (target: typeof priority, body = {}) => (await (await post(target, body)).json() as { id: string }).id;
  for (let i = 0; i < 3; i++) assert.equal(await success(priority), "resp_backup");
  assert.equal(await success(priority, { previous_response_id: "resp_backup" }), "resp_backup");
  assert.equal((await counts("priority")).failoverSaves, 3);
  const rotated = await endpoint("rotated", ["fresh", "backup"], "round-robin");
  assert.deepEqual([await success(rotated), await success(rotated)], ["resp_fresh", "resp_backup"]);
  assert.equal((await counts("rotated")).failoverSaves, 0);
  await success(await endpoint("rr-bypass", ["primary", "backup"], "round-robin"));
  assert.equal((await counts("rr-bypass")).failoverSaves, 0);
  assert.equal(await success(await endpoint("filtered", ["other", "backup"]), { model: "fixture" }), "resp_backup");
  assert.equal((await counts("filtered")).failoverSaves, 0);
  await app.call("gateways.resetHealth", { id: "primary" });
  const aborted = await endpoint("aborted", ["primary", "waiting"]);
  const controller = new AbortController();
  const request = fetch(aborted.baseUrl + "/responses", {
    method: "POST", headers: { authorization: "Bearer " + aborted.apiKey }, body: "{}", signal: controller.signal,
  });
  const interrupted = assert.rejects(request, { name: "AbortError" });
  await backupStarted;
  controller.abort();
  await interrupted;
  for (let i = 0; i < 50 && (await app.call<GatewayRuntimeStatus>("gateway.status")).inFlight; i++) await delay(10);
  const abortedTotals = await counts("aborted");
  assert.deepEqual([abortedTotals.requests, abortedTotals.failoverSaves], [1, 0]);
  assert.equal((await post(await endpoint("failed", ["failure"]))).status, 503);
  assert.equal((await counts("failed")).failoverSaves, 0);
  for (const wire of ["json", "sse"]) {
    const id = "chat-" + wire;
    const routes = [id + "-primary", id + "-backup"];
    await app.save(routes[0], provider(origin + "/failure"));
    await app.save(routes[1], provider(origin + "/" + wire + "-error"));
    const { endpoint } = await app.issue(await app.save(id, group(routes)));
    const response = await post(endpoint, { stream: wire === "sse" });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /fixture protocol error/);
    const { requests, errors, failoverSaves } = await counts(id);
    assert.deepEqual([requests, errors, failoverSaves], [1, 1, 0]);
  }
});

const rates = (inputPerM: number) => ({ inputPerM, outputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0 });

test("W2-24 ledger, budget, reports and Feed keep the price recorded before gateway deletion and reuse", async t => {
  const app = await setup(t), gatewayId = "pricing-history", model = "qwen3";
  const local = provider("http://127.0.0.1:11434/v1", { defaultModel: model, adapter: "ollama" });
  const remote = provider("https://fixture.example.test/v1", { defaultModel: model, authMode: "api-key" });
  const request = async (document: ReturnType<typeof provider>) => {
    const store = new UsageStore(app.home);
    await store.load();
    store.record({ gatewayId, model, error: false, pricingGateway: validateGateway(gatewayId, document),
      usage: { inputTokens: 1_000_000, outputTokens: 0 } });
    await store.dispose();
    await app.restart();
  };
  const summary = () => app.call<GatewayUsageSummary>("gateway.usage.summary");
  const ledger = () => app.call<GatewayUsageLedgerResult>("gateway.usage.ledger");
  const feed = () => app.call<GatewayUsageFeed>("gateway.usage.feed", {}, { callerKind: "plugin", callerId: "vortex.core" });
  const price = (row: { priceSource?: string; estimatedCostUsd: number | null; unpricedRequests?: number }) =>
    [row.priceSource, row.estimatedCostUsd, row.unpricedRequests];
  await app.save(gatewayId, local);
  await app.call("gateway.usage.budget.save", { dailyUsd: 0.01 }, ui);
  await request(local);
  const checkFree = async (stage: string) => {
    const { totals, rows, budgetStatus } = await summary();
    const [entry] = (await ledger()).entries, { buckets, recentLedger } = await feed();
    const actual = { totals: [totals.estimatedCostUsd, totals.requests], row: price(rows[0]!), ledger: price(entry!),
      buckets: buckets.map(price), detail: recentLedger.map(price), budget: [budgetStatus.todayUsd, budgetStatus.alertLevel] };
    t.diagnostic(`${stage} ${JSON.stringify(actual)}`);
    const free = ["ollama-free", 0, 0];
    assert.deepEqual(actual, { totals: [0, 1], row: free, ledger: free, buckets: [free], detail: [free], budget: [0, "none"] });
    for (const format of ["json", "csv", "markdown"] as const) {
      const { content } = await app.call<GatewayUsageReportResult>("gateway.usage.report", { format }, ui);
      if (format === "json") assert.equal(JSON.parse(content).totals.estimatedCostUsd, 0);
      else if (format === "markdown") assert.match(content, /^- 等效 API 费用（约 USD） 0$/m);
      else {
        const [heading, overall] = content.split("\r\n");
        const column = heading!.split(",").indexOf('"等效 API 费用（约 USD）"');
        assert.equal(overall!.split(",")[column], "0");
      }
    }
    assert.ok([entry!, buckets[0]!, recentLedger[0]!].every(row => !("localFree" in row)));
  };
  await checkFree("before delete");
  await app.restart();
  await app.call("gateways.delete", { id: gatewayId }, ui);
  await app.restart();
  await checkFree("after delete and reload");

  await app.save(gatewayId, remote, { apiKey });
  await checkFree("after recreating same ID as paid");
  await request(remote);
  const paidPrices = (await feed()).buckets.map(price).sort();
  t.diagnostic("same-ID historical buckets " + JSON.stringify(paidPrices));
  assert.deepEqual(paidPrices, [["default", 1.2, 0], ["ollama-free", 0, 0]]);
  await app.save(gatewayId, local);
  await request(local);
  assert.deepEqual((await feed()).buckets.map(price).sort(), paidPrices);

  for (const unitPrice of [0, 2]) {
    await app.call("gateway.pricing.save", { rules: [{ gatewayId, ...rates(unitPrice) }] }, ui);
    const entries = (await ledger()).entries.map(price);
    t.diagnostic(`custom $${unitPrice}/M ${JSON.stringify(entries)}`);
    assert.deepEqual(entries, Array(3).fill(["custom", unitPrice, 0]));
  }
});

test("W2-24 service distinguishes absent usage from a known request without a price", async t => {
  const app = await setup(t);
  const scenarios = [["missing-usage", undefined], ["unknown-model", { inputTokens: 123, outputTokens: 4 }]] as const;
  const store = new UsageStore(app.home);
  for (const [id, usage] of scenarios) store.record({ gatewayId: id, model: id, error: false, usage });
  await store.dispose();
  await app.restart();
  for (const [id, usage] of scenarios) {
    const { totals } = await app.call<GatewayUsageSummary>("gateway.usage.summary", { gatewayId: id });
    const { entries: [row] } = await app.call<GatewayUsageLedgerResult>("gateway.usage.ledger", { gatewayId: id });
    const actual = [totals.totalTokens, totals.usageKnownRequests, totals.usageUnknownRequests, row?.priceSource, row?.estimatedCostUsd, row?.unpricedRequests];
    t.diagnostic(`${id} tokens/known/unknown/source/USD/unpriced ${JSON.stringify(actual)}`);
    assert.deepEqual(actual, usage === undefined ? [null, 0, 1, "unpriced", null, 0] : [127, 1, 0, "unpriced", null, 1]);
  }
});

test("W2-24 a proxied Ollama request stays free after deleting the live gateway", async t => {
  const origin = await http(t, (_, res) => json(res, { id: "ollama-fixture", model: "qwen3", choices: [],
    usage: { prompt_tokens: 1_000_000, completion_tokens: 0 } }));
  const app = await setup(t), id = "local-ollama";
  await app.call("gateway.usage.budget.save", { dailyUsd: 0.01 }, ui);
  const { endpoint } = await app.issue(await app.save(id, provider(origin, { adapter: "ollama", defaultModel: "qwen3" })));
  const response = await post(endpoint, { model: "qwen3", messages: [{ role: "user", content: "fixture" }] });
  const body = await response.text();
  assert.equal(response.status, 200, body);
  await app.restart();
  await app.call("gateways.delete", { id }, ui);
  const { totals, budgetStatus } = await app.call<GatewayUsageSummary>("gateway.usage.summary", { gatewayId: id });
  const { entries: [entry] } = await app.call<GatewayUsageLedgerResult>("gateway.usage.ledger", { gatewayId: id });
  const actual = [totals.requests, totals.totalTokens, entry?.priceSource, entry?.estimatedCostUsd, budgetStatus.todayUsd, budgetStatus.alertLevel];
  t.diagnostic("proxied Ollama after restart and deletion " + JSON.stringify(actual));
  assert.deepEqual(actual, [1, 1_000_000, "ollama-free", 0, 0, "none"]);
});

test("W18-D2-03 ledger, summary and budget price a fallback by its actual model", async t => {
  const store = new UsageStore((await setup(t)).home);
  const bucket = { gatewayId: "backup", groupId: "pool", model: "gpt-5-mini" };
  store.record({ ...bucket, upstreamModel: "gpt-5", error: false, usage: { inputTokens: 1_000_000, outputTokens: 0 } });
  await store.dispose();
  const { totals, budgetStatus } = store.summary();
  assert.deepEqual([store.queryLedger().entries[0].estimatedCostUsd, totals.estimatedCostUsd, budgetStatus.todayUsd], [1.25, 1.25, 1.25]);
  assert.equal(resolveBucketPrice({ ...bucket, upstreamModel: "unknown" }, []).price?.inputPerM, 0.25);
});

test("price precedence, mapped buckets, and all three aggregation axes agree", async (t) => {
  const { home } = await setup(t);
  const bucket = { gatewayId: "remote", model: "alias", groupId: "pool", upstreamModel: "anthropic/claude-sonnet-4",
    error: false, usage: { inputTokens: 1_000_000, outputTokens: 0 } };
  const local = validateGateway("local", provider("http://[::1]:11434"));
  const rules = [{ gatewayId: "remote", model: "ALIAS" }, { gatewayId: "remote", model: bucket.upstreamModel },
    { gatewayId: "remote" }, { model: "alias" }, { model: bucket.upstreamModel }]
    .map((rule, i) => ({ ...rule, id: String(i), ...rates(6 - i) }));
  assert.deepEqual(rules.map((_, i) => resolveBucketPrice(bucket, rules.slice(i)).price?.inputPerM), [6, 5, 4, 3, 2]);
  assert.equal(resolveBucketPrice({ ...bucket, gatewayId: "local" }, rules, local).priceSource, "custom");
  const usage = new UsageStore(home);
  for (const entry of [bucket, { ...bucket, upstreamModel: "openai/gpt-5-nano-2025-08-07" },
    { ...bucket, upstreamModel: undefined }, { ...bucket, usage: undefined },
    { ...bucket, gatewayId: "local", groupId: undefined }]) usage.record(entry);
  await usage.dispose();
  const reopened = new UsageStore(home);
  await reopened.load();
  for (const groupBy of ["provider", "model", "group"] as const) {
    const { totals, rows } = reopened.summary({ groupBy }, { gateways: new Map([["local", local]]) });
    assert.deepEqual([totals.estimatedCostUsd, totals.unpricedRequests, totals.usageUnknownRequests], [3.05, 1, 1]);
    assert.equal(rows.reduce((sum, row) => sum + (row.estimatedCostUsd ?? 0), 0), totals.estimatedCostUsd);
    assert.ok(rows.some(row => row.priceSource === "mixed"));
    if (groupBy === "provider") assert.equal(rows[1].priceSource, "ollama-free");
  }
});

test("API and subscription billing stay separate through auth changes and reload", async (t) => {
  const { home } = await setup(t);
  const now = new Date(), url = "https://provider.example.test/v1";
  const api = validateGateway("metered", provider(url, { authMode: "api-key" }));
  const sub = validateGateway(api.id, provider(url, { authMode: "subscription", subscriptionTarget: "first" }));
  const entry = { gatewayId: api.id, model: "gpt-5", error: false, usage: { inputTokens: 1_000_000, outputTokens: 0 } };
  const summary = (store: UsageStore, gateway: typeof api) =>
    store.summary({ groupBy: "model" }, { now, gateways: new Map([[gateway.id, gateway]]), budget: { specVersion: "1", dailyUsd: 2 } });
  const legacy = new UsageStore(home);
  legacy.record(entry, now);
  await legacy.dispose();
  const store = new UsageStore(home);
  await store.load();
  assert.equal(summary(store, sub).totals.estimatedCostUsd, 1.25);
  store.record({ ...entry, billing: "subscription" }, now);
  store.record({ ...entry, model: "no-usage", billing: "subscription", usage: undefined }, now);
  assert.equal(resolveBucketPrice({ ...entry, billing: "subscription" }, [{ id: "rule", ...rates(10), gatewayId: api.id }], api).price?.inputPerM, 10);
  await store.dispose();
  const reopened = new UsageStore(home);
  await reopened.load();
  const result = summary(reopened, api);
  assert.deepEqual([result.totals.estimatedCostUsd, result.totals.requests, result.totals.unpricedRequests], [2.5, 3, 0]);
  assert.deepEqual(result.rows.map(row => [row.billing, row.priceSource, row.usageKnownRequests]),
    [["mixed", "default", 2], ["subscription", "unpriced", 0]]);
  assert.deepEqual([result.budgetStatus.todayUsd, result.budgetStatus.todayTokens, result.budgetStatus.alertLevel],
    [1.25, 2_000_000, "none"]);
  for (const format of ["csv", "markdown"] as const) {
    const report = formatUsageReport(result, format);
    assert.match(report, /等效 API 费用/);
    assert.match(report, /2\.5[\s\S]*含订阅折算/);
  }
});

test("text usage exports keep one-decimal ratios and name the secretary and record filters", async t => {
  const { home } = await setup(t), store = new UsageStore(home);
  const filters = { secretaryId: "helper", recordId: "record-2" };
  store.record({ gatewayId: "provider", model: "gpt-5", ...filters, error: false,
    usage: { inputTokens: 130, outputTokens: 3, cacheReadTokens: 75, reasoningTokens: 2 } });
  const summary = store.summary({ ...filters, groupBy: "secretary" });
  assert.deepEqual(summary.rows.map(({ key, secretaryId }) => [key, secretaryId]), [["helper", "helper"]]);
  for (const format of ["markdown", "csv"] as const) {
    const report = formatUsageReport(summary, format, filters);
    assert.match(report, /秘书 helper · 会话记录 record-2/);
    assert.match(report, /57\.7%/);
    assert.match(report, /66\.7%/);
  }
  assert.equal(JSON.parse(formatUsageReport(summary, "json")).totals.cacheHitRate, 75 / 130);
  await store.dispose();
});

test("Direct and group requests record subscription billing at the provider", { timeout: 5000 }, async (t) => {
  const origin = await http(t, (_, res) => json(res, { id: "response-fixture", usage: { input_tokens: 5, output_tokens: 3 } }));
  const app = await oauth(t, origin);
  app.grants.set("metered", "first");
  const sub = await app.save("metered", provider(origin, { authMode: "subscription", subscriptionTarget: "first", protocol }));
  const pool = await app.save("pool", group([sub.id], { protocol }));
  const { rules } = await app.call<GatewayPricingResponse>("gateway.pricing.save", { rules: [{ gatewayId: sub.id, ...rates(10) }] }, ui);
  await app.call("gateway.usage.budget.save", { dailyUsd: 0.000001 }, ui);
  for (const gateway of [sub, pool]) {
    const { endpoint } = await app.issue(gateway);
    const response = await post(endpoint, { input: "fixture" });
    assert.equal(response.status, 200);
    await response.json();
  }
  const { rows, totals, series, budgetStatus } = await app.call<GatewayUsageSummary>("gateway.usage.summary");
  assert.deepEqual(rows.map(row => row.groupId ?? "direct").sort(), ["direct", "pool"]);
  assert.ok(rows.every(row => row.gatewayId === sub.id && row.billing === "subscription" && row.priceSource === "custom"));
  assert.deepEqual([totals.estimatedCostUsd, totals.usageKnownRequests, totals.unpricedRequests], [0.0001, 2, 0]);
  assert.ok(series.filter(point => point.requests).every(point => point.estimatedCostUsd === 0.0001));
  assert.deepEqual([budgetStatus.todayUsd, budgetStatus.monthUsd, budgetStatus.todayUsdKnown, budgetStatus.todayTokens, budgetStatus.alertLevel],
    [0, 0, true, 16, "none"]);
  const ledger = await app.call<GatewayUsageLedgerResult>("gateway.usage.ledger");
  const feed = await app.call<GatewayUsageFeed>("gateway.usage.feed", {}, { callerKind: "plugin", callerId: "vortex.core" });
  assert.deepEqual(feed.customRules, rules);
  for (const records of [ledger.entries, feed.recentLedger, feed.buckets]) {
    assert.deepEqual(records.map(row => [row.billing, row.estimatedCostUsd, row.priceSource, row.unpricedRequests]),
      [["subscription", 0.00005, "custom", 0], ["subscription", 0.00005, "custom", 0]]);
  }
});

test("usage budget enforces positive bounded limits and keeps valid fields from disk", async t => {
  const app = await setup(t);
  const save = (limits: object) => app.call<GatewayUsageBudgetConfig>("gateway.usage.budget.save", limits, ui);
  const get = () => app.call<GatewayUsageBudgetConfig>("gateway.usage.budget.get", {}, ui);
  assert.deepEqual(await get(), { specVersion: "1" });
  const limits = { dailyUsd: 0.000001, monthlyUsd: 1e9, dailyTokens: 1, monthlyTokens: 1e15 };
  const saved = await save(limits);
  const { updatedAt: _updatedAt, ...config } = saved;
  assert.deepEqual(config, { specVersion: "1", ...limits });
  for (const field of ["dailyUsd", "monthlyUsd", "dailyTokens", "monthlyTokens"]) {
    for (const value of [0, -1, 1e30, Infinity]) {
      await assert.rejects(save({ [field]: value }), { code: "INVALID_ARGUMENT" });
    }
  }
  await assert.rejects(save({ dailyTokens: 1.5 }), { code: "INVALID_ARGUMENT" });
  assert.deepEqual(await get(), saved);
  const cleared = await save({ dailyUsd: null, dailyTokens: undefined });
  assert.deepEqual([cleared.dailyUsd, cleared.dailyTokens, cleared.monthlyUsd, cleared.monthlyTokens], [null, undefined, 1e9, 1e15]);
  await writeFile(join(app.home, "usage-budget.json"), JSON.stringify({
    specVersion: "1", dailyUsd: 0, monthlyUsd: 1e9, dailyTokens: null, monthlyTokens: 1e30,
  }));
  await app.restart();
  const legacy = await get();
  assert.deepEqual([legacy.dailyUsd, legacy.monthlyUsd, legacy.dailyTokens, legacy.monthlyTokens], [undefined, 1e9, null, undefined]);
});

test("custom unit prices accept zero and 10000 and ignore over-limit rows from disk", async t => {
  const app = await setup(t);
  const rule = { model: "fixture", ...rates(10_000) };
  const save = (rules: unknown[]) => app.call<GatewayPricingResponse>("gateway.pricing.save", { rules }, ui);
  const saved = await save([rule]);
  assert.deepEqual(saved.rules.map(({ id: _id, ...row }) => row), [rule]);
  for (const field of ["inputPerM", "outputPerM", "cacheReadPerM", "cacheWritePerM"]) {
    for (const value of [-1, 10_001, 1e30, Infinity]) {
      await assert.rejects(save([{ ...rule, [field]: value }]), { code: "INVALID_ARGUMENT" });
    }
  }
  await writeFile(join(app.home, "usage-pricing.json"), JSON.stringify({
    specVersion: "1", rules: [...saved.rules, { ...rule, model: "legacy", inputPerM: 1e30 }],
  }));
  await app.restart();
  assert.deepEqual((await app.call<GatewayPricingResponse>("gateway.pricing.get", {}, ui)).rules, saved.rules);
});

test("own UI pricing and reports validate input and export only escaped statistics", { timeout: 5000 }, async (t) => {
  const app = await setup(t);
  const origin = await http(t, (_, res) => json(res, { usage: { prompt_tokens: 3, completion_tokens: 2 } }));
  const { endpoint } = await app.issue(await app.save("secured", provider(origin, { authMode: "api-key" }), { apiKey }));
  const member = { callerKind: "member", callerId: "fixture", member: { workspaceId: "w", memberId: "m",
    recordId: "r", ownerPluginId: PLUGIN_ID } } as const;
  for (const method of ["gateway.pricing.get", "gateway.pricing.save", "gateway.usage.report"]) {
    await assert.rejects(app.call(method, {}, member), { code: "FORBIDDEN" });
    await assert.rejects(app.call(method, {}, { callerKind: "plugin", callerId: "fixture.other" }), { code: "FORBIDDEN" });
  }
  const rule = { model: "fixture", ...rates(1) };
  const save = (rules: unknown[]) => app.call<GatewayPricingResponse>("gateway.pricing.save", { rules }, ui);
  const saved = await save([rule]);
  await assert.rejects(save([rule, { ...rule, model: " FIXTURE " }]), { code: "INVALID_ARGUMENT" });
  const pricing = new PricingStore(app.home);
  await pricing.load();
  assert.deepEqual(pricing.listRules(), saved.rules);
  const prompt = "fixture-private-prompt";
  for (const model of ['=1,"formula"\nnext', apiKey]) await (await post(endpoint, { model, messages: [{ role: "user", content: prompt }] })).json();
  const report = (format: string, exportDir?: string) =>
    app.call<GatewayUsageReportResult>("gateway.usage.report", { format, exportDir, groupBy: "model" }, ui);
  const csv = await report("csv", app.home);
  assert.match(csv.filename, /^hikoo-gateway-usage-today-model-\d{8}-\d{6}\.csv$/);
  // Windows stat does not report POSIX owner-only permissions.
  if (process.platform !== "win32") assert.equal((await stat(csv.savedPath!)).mode & 0o777, 0o600);
  assert.equal(await readFile(join(app.home, csv.filename), "utf8"), csv.content);
  assert.ok(csv.content.includes('"\'=1,""formula""\r\nnext"'));
  await assert.rejects(report("csv", csv.savedPath), { code: "INVALID_ARGUMENT" });
  const md = await report("markdown");
  assert.match(md.content, /2 次未定价请求/);
  for (const secret of [apiKey, endpoint.apiKey, prompt]) assert.ok(![csv.content, md.content].some(text => text.includes(secret)));
});

test("W10-29 Ollama Cloud and mapped cloud models stay unpriced without a price", async t => {
  const app = await setup(t), store = new UsageStore(app.home);
  await store.load();
  try {
    for (const [id, url, upstreamModel] of [["remote", "https://ollama.com/v1", "unknown"],
      ["mapped", "http://localhost:11434/v1", "unknown:cloud"], ["local", "http://localhost:11434/v1", "unknown"]]) {
      const gateway = validateGateway(id, provider(url, { adapter: "ollama", authMode: id === "remote" ? "api-key" : "none" }));
      store.record({ gatewayId: id, model: "alias", upstreamModel, pricingGateway: gateway,
        usage: { inputTokens: 4, outputTokens: 6 }, error: false });
      const expected = id === "local" ? ["ollama-free", 0, 0] : ["unpriced", null, 1];
      for (const row of [store.summary({ gatewayId: id }).rows[0], store.queryLedger({ gatewayId: id }).entries[0]])
        assert.deepEqual([row.priceSource, row.estimatedCostUsd, row.unpricedRequests], expected, id);
      assert.equal(resolveBucketPrice({ gatewayId: id, model: "alias", upstreamModel }, [], gateway).priceSource, expected[0]);
    }
  } finally { await store.dispose(); }
});
