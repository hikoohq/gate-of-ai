import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { GatewayUsageFeed, HarnessModelEndpoint } from "@hikoo-core/ai-law-contracts";
import type { GatewayUsageLedgerResult, GatewayUsageSummary } from "./contract.js";
import { apiKey, group, http, json, post, provider, setup, ui } from "./gateway.test.js";
import { createUsageEntry, UsageLedger } from "./usage-ledger.js";
import plugin from "./index.js";
import { createUsageReport, formatUsageReport } from "./usage-pricing.js";
import { localDateKey, shiftDays } from "./usage-stats.js";
import { UsageStore } from "./usage.js";
import { oauth, protocol } from "./test/subscription-fixture.js";

test("wire usage splits Anthropic and OpenAI tokens, times generation and attributes a 429 rescue", { timeout: 5000 }, async t => {
  const answer = "private-response-fixture", prompt = "private-prompt-fixture";
  const origin = await http(t, async (req, res) => {
    if (req.url?.startsWith("/limited")) return json(res, { error: { message: "rate limit" } }, 429);
    if (!req.url?.endsWith("/messages")) return json(res, { choices: [{ message: { content: answer } }], usage: {
      prompt_tokens: 80, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 10 },
      completion_tokens_details: { reasoning_tokens: 10 },
    } });
    res.writeHead(200, { "content-type": "text/event-stream" });
    const event = (data: object) => "data: " + JSON.stringify(data) + "\n\n";
    res.write(event({ type: "message_start", message: { usage: { input_tokens: 100, cache_read_input_tokens: 200,
      cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 10 } } } }));
    await delay(10);
    res.write(event({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: answer } }));
    await delay(5);
    res.end(event({ type: "message_delta", usage: { output_tokens: 50, output_tokens_details: { thinking_tokens: 20 } } }));
  });
  const app = await setup(t, undefined, { subscriptionAuthorized: () => false, handle: () => [] });
  const route = (id: string, fields = {}) => app.save(id, provider(origin + "/" + id, { authMode: "api-key", ...fields }), { apiKey });
  await route("anthropic", { protocol: "anthropic-messages" });
  for (const id of ["limited", "backup"]) await route(id);
  await app.save("pool", group(["limited", "backup"], { failover: { retryableStatuses: [429] } }));
  const issue = async (gatewayId: string) => (await app.call<{ endpoint: HarnessModelEndpoint }>("gateway.issueEndpoint", {
    gatewayId, targetId: "claude-code-cli", workspaceId: "project", identityId: "writer", memberId: "lead", workspacePath: "/project/" + apiKey,
  }, { callerKind: "plugin", callerId: "vortex.core" })).endpoint;
  const messages = [{ role: "user", content: prompt }], anth = await issue("anthropic");
  await (await fetch(anth.baseUrl + "/v1/messages", { method: "POST", headers: { "x-api-key": anth.apiKey },
    body: JSON.stringify({ stream: true, messages }) })).text();
  assert.equal((await (await post(await issue("pool"), { messages })).json() as { choices: unknown[] }).choices.length, 1);
  assert.equal((await post(await issue("limited"), { messages })).status, 429);
  await app.call("gateway.usage.budget.save", { dailyTokens: 500 }, ui);
  await assert.rejects(app.call("gateway.usage.summary", { source: "native" }, { callerKind: "plugin", callerId: "fixture.other" }), { code: "FORBIDDEN" });
  const { totals, budgetStatus } = await app.call<GatewayUsageSummary>("gateway.usage.summary");
  assert.deepEqual([budgetStatus.alertLevel, budgetStatus.todayUnpricedRequests, budgetStatus.todayUsdKnown,
    budgetStatus.monthUnpricedRequests, budgetStatus.monthUsdKnown], ["warn", 2, false, 2, false]);
  assert.deepEqual([totals.inputTokens, totals.outputTokens, totals.freshInputTokens, totals.cacheReadTokens,
    totals.cacheWriteTokens, totals.visibleOutputTokens, totals.reasoningTokens], [410, 80, 130, 240, 40, 50, 30]);
  assert.equal(totals.cacheHitRate, 240 / 410);
  assert.deepEqual([totals.errorBreakdown.rateLimit, totals.failoverSaves], [1, 1]);
  const ledger = await app.call<GatewayUsageLedgerResult>("gateway.usage.ledger", { workspacePath: "/project/[REDACTED]", sortBy: "totalTokens" }, ui);
  const { totalMatched, entries: [stream, rescued] } = ledger;
  assert.deepEqual([totalMatched, stream.targetId, stream.identityId, stream.memberId, stream.workspaceId], [3, "claude-code-cli", "writer", "lead", "project"]);
  assert.ok(stream.ttftMs! >= 8 && stream.durationMs! >= stream.ttftMs!);
  assert.equal(stream.tps, 50_000 / Math.max(stream.durationMs! - stream.ttftMs!, 1));
  assert.deepEqual([rescued.totalTokens, rescued.failoverAttempts, rescued.failoverSaved, rescued.ttftMs], [110, 1, true, undefined]);
  const disk = await readFile(join(app.home, "usage-ledger.jsonl"), "utf8");
  for (const privateValue of [apiKey, anth.apiKey, prompt, answer]) assert.ok(!disk.includes(privateValue));
});

test("gateway usage feed is priced and read-only for Core and host", async t => {
  const hostCalls: string[] = [];
  const app = await setup(t, undefined, undefined, context => {
    const call = context.host.callCapability;
    t.mock.method(context.host, "callCapability", (...args: Parameters<typeof call>) => {
      hostCalls.push(args[1]);
      return call(...args);
    });
    return plugin.activate(context);
  });
  const now = new Date();
  await app.save("metered", provider("https://fixture.invalid/v1", { name: "Metered provider", authMode: "api-key" }), { apiKey });
  const history = new UsageStore(app.home);
  history.record({ gatewayId: "metered", groupId: "pool", model: "gpt-5", error: false, ttftMs: 30,
    usage: { inputTokens: 1_000_000, outputTokens: 0 } }, now);
  await history.dispose();
  await app.restart();
  await app.call("gateway.pricing.save", { rules: [{ gatewayId: "metered", inputPerM: 3, outputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0 }] }, ui);

  const readUsageFiles = () => Promise.all(["usage.json", "usage-ledger.jsonl"].map(file => readFile(join(app.home, file), "utf8")));
  const before = await readUsageFiles();
  hostCalls.length = 0;
  const core = { callerKind: "plugin", callerId: "vortex.core" } as const;
  for (const caller of [ui, { callerKind: "ui", callerId: "vortex.core" },
    { callerKind: "plugin", callerId: "fixture.other", callerPrivileges: ["gateway"] }, { callerKind: "member", callerId: "fixture" }] as const) {
    await assert.rejects(app.call("gateway.usage.feed", {}, caller), { code: "FORBIDDEN" });
  }
  const feed = await app.call<GatewayUsageFeed>("gateway.usage.feed", {}, core);
  assert.deepEqual(await app.call("gateway.usage.feed"), feed);
  assert.deepEqual(feed.gatewayNames, { metered: "Metered provider" });
  assert.equal(feed.earliestGatewayBucketMs, +shiftDays(now, 0));
  assert.equal(feed.updatedAt, now.toISOString());
  assert.deepEqual(feed.dayHours[localDateKey(now)][JSON.stringify(["metered", "pool"])][now.getHours()], [1_000_000, 1]);
  assert.deepEqual(feed.buckets.map(b => [b.source, b.inputTokens, b.priceSource, b.estimatedCostUsd, b.unpricedRequests]),
    [["gateway", 1_000_000, "custom", 3, 0]]);
  assert.deepEqual(Object.values(feed.buckets[0].ttftHist ?? {}), [[1, 30]]);
  assert.deepEqual(feed.recentLedger.map(row => [row.source, row.totalTokens, row.priceSource, row.estimatedCostUsd]),
    [["gateway", 1_000_000, "custom", 3]]);
  assert.deepEqual(hostCalls, []);
  assert.deepEqual(await readUsageFiles(), before);
});

test("W2-23 the Gateway Feed preserves the same priced buckets across actual ledger eviction", async t => {
  const app = await setup(t), recordId = "original-turn", groupId = "pool";
  const midnight = shiftDays(new Date(), 0).getTime();
  const store = new UsageStore(app.home);
  const capture = { gatewayId: "primary", groupId, recordId, model: "gpt-5", error: false };
  for (const [offset, providerId, protocol, inputTokens, outputTokens] of [
    [-1100, "primary", "openai-chat", 250_000, 20_000],
    [-300, "primary", "openai-responses", 150_000, 10_000],
    [200, "secondary", "openai-chat", 600_000, 70_000],
  ] as const) store.record({ ...capture, gatewayId: providerId, protocol, usage: { inputTokens, outputTokens } }, new Date(midnight + offset));
  await store.dispose();
  const check = async (stage: string, remaining: number, ledgerSize: number) => {
    await app.restart();
    const { totals } = await app.call<GatewayUsageSummary>("gateway.usage.summary", { range: "7d", recordId });
    const feed = await app.call<GatewayUsageFeed>("gateway.usage.feed");
    const buckets = feed.buckets.filter(row => row.recordId === recordId);
    const actual = [totals.requests, totals.totalTokens, totals.estimatedCostUsd, buckets.length,
      feed.recentLedger.filter(row => row.recordId === recordId).length, feed.recentLedger.length];
    t.diagnostic(`${stage} requests/tokens/USD/buckets/live/original ring size ${JSON.stringify(actual)}`);
    assert.deepEqual(actual, [3, 1_100_000, 2.25, 3, remaining, ledgerSize]);
  };
  await check("before", 3, 3);
  const later = new UsageStore(app.home);
  await later.load();
  for (let i = 0; i < 3001; i++) later.record({ ...capture, recordId: "later-turns", usage: { inputTokens: 1, outputTokens: 0 } },
    new Date(midnight + 1000 + i));
  await later.dispose();
  await check("after", 0, 3000);
});

test("hourly retention, heatmap, budget and exports agree after reopening usage", async t => {
  const { home } = await setup(t), store = new UsageStore(home), now = new Date(), yesterday = shiftDays(now, -1), old = shiftDays(now, -8);
  const entry = { gatewayId: "test", model: "gpt-5", error: false, usage: { inputTokens: 1_000_000, outputTokens: 0 } };
  for (const when of [now, yesterday, old, new Date(old.getTime() + 3_600_000)]) store.record(entry, when);
  await store.dispose();
  assert.match(await readFile(join(home, "usage-ledger.jsonl"), "utf8"), /"estimatedCostUsd":1\.25/);
  const { buckets } = JSON.parse(await readFile(join(home, "usage.json"), "utf8")) as { buckets: { hour?: number; requests: number }[] };
  assert.deepEqual(buckets.filter(bucket => bucket.hour === undefined).map(bucket => bucket.requests), [2]);
  assert.deepEqual([buckets.filter(bucket => bucket.hour !== undefined).length, buckets.some(bucket => bucket.hour === 0)], [2, true]);
  const reloaded = new UsageStore(home);
  await reloaded.load();
  const summary = reloaded.summary({ range: "today" }, { now, budget: { specVersion: "1", dailyUsd: 1.5 } });
  assert.deepEqual([summary.totals.estimatedCostUsd, summary.previousTotals.estimatedCostUsd, summary.budgetStatus.alertLevel], [1.25, 1.25, "warn"]);
  assert.equal(summary.budgetStatus.dailyBurnUsd, 2.5 / 7);
  const range = { range: "custom", fromDate: localDateKey(yesterday), toDate: localDateKey(now) } as const;
  assert.equal(reloaded.summary(range, { now }).totals.requests, 2);
  assert.equal(reloaded.summary({ range: "30d" }, { now }).heatmap.reduce((sum, cell) => sum + cell.requests, 0), 4);
  for (const format of ["markdown", "csv"] as const) assert.match(formatUsageReport(summary, format), /月末预测/);
  const exported = await createUsageReport(summary, "json", home);
  assert.equal(JSON.parse(await readFile(exported.savedPath!, "utf8")).totals.freshInputTokens, 1_000_000);
  const ringDir = join(home, "ring"), ringPath = join(ringDir, "usage-ledger.jsonl"), ring = new UsageLedger(ringDir);
  for (let i = 0; i < 3002; i++) ring.record(createUsageEntry(entry, now, String(i)));
  await ring.dispose();
  // Windows stat does not report POSIX owner-only permissions.
  if (process.platform !== "win32") assert.equal((await stat(ringPath)).mode & 0o777, 0o600);
  assert.equal((await readFile(ringPath, "utf8")).trim().split("\n").length, 3000);
  await writeFile(join(home, "usage.json"), JSON.stringify({ specVersion: "1", buckets: [{
    date: localDateKey(now), gatewayId: "old", model: "gpt-5", requests: 1, usageKnownRequests: 1, inputTokens: 80, outputTokens: 20,
  }] }));
  const legacy = new UsageStore(home);
  await legacy.load();
  const day = legacy.summary({ range: "today" }, { now });
  assert.deepEqual([day.hasLegacyBuckets, day.totals.totalTokens, day.rows[0]?.totalTokens], [true, 100, 100]);
  assert.ok(day.series.every(point => point.key.includes("T") && point.requests === 0));
});

test("a full ledger appends new requests and is trimmed when it closes", async t => {
  const { home } = await setup(t), path = join(home, "usage-ledger.jsonl"), now = new Date();
  const entry = { gatewayId: "test", model: "gpt-5", error: false, usage: { inputTokens: 10, outputTokens: 1 } };
  const ids = async () => (await readFile(path, "utf8")).trim().split("\n").map(line => JSON.parse(line).id as string);
  const full = new UsageLedger(home);
  for (let i = 0; i < 3000; i++) full.record(createUsageEntry(entry, now, String(i)));
  await full.dispose();
  const { ino } = await stat(path), ledger = new UsageLedger(home);
  await ledger.load();
  ledger.record(createUsageEntry(entry, now, "new"));
  while ((await ids()).at(-1) !== "new") await delay(5);
  assert.deepEqual([(await stat(path)).ino, (await ids()).length, ledger.entries().length], [ino, 3001, 3000]);
  await ledger.dispose();
  const kept = await ids();
  assert.deepEqual([kept.length, kept[0], kept.at(-1)], [3000, "1", "new"]);
});

test("W1-5 full usage ledger recovers the latest 3000 valid records and atomically removes a truncated tail", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "hikoo-gateway-ledger-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "Test User", "插件数据");
  await mkdir(home, { recursive: true });
  const path = join(home, "usage-ledger.jsonl"), now = new Date();
  const entry = { gatewayId: "test", model: "test-model", error: false, usage: { inputTokens: 10, outputTokens: 1 } };
  const records = Array.from({ length: 3005 }, (_, i) => createUsageEntry(entry, now, String(i)));
  const lines = records.map(record => JSON.stringify(record));
  await writeFile(path, [...lines, '{"id":"truncated', '{"source":'].join("\n"), { mode: 0o644 });
  const original = await stat(path);

  const ledger = new UsageLedger(home);
  await ledger.load();
  assert.equal(ledger.entries().length, 3000);
  assert.deepEqual(ledger.entries().map(record => record.id), records.slice(-3000).map(record => record.id));
  assert.equal(await readFile(path, "utf8"), lines.slice(-3000).join("\n") + "\n");
  const rewritten = await stat(path);
  assert.notEqual(rewritten.ino, original.ino);
  if (process.platform !== "win32") assert.equal(rewritten.mode & 0o777, 0o600);
  const reopened = new UsageLedger(home);
  await reopened.load();
  assert.deepEqual(reopened.entries(), ledger.entries());
  assert.equal((await stat(path)).ino, rewritten.ino);
});

test("subscription aggregation measures full duration and streaming still measures TTFT", async t => {
  const body = { id: "subscription-response", usage: { input_tokens: 20, output_tokens: 10 } };
  const delta = { type: "response.output_text.delta", delta: "fixture" }, done = { type: "response.completed", response: body };
  const origin = await http(t, (_, res) => res.writeHead(200, { "content-type": "text/event-stream" })
    .end([delta, done].map(event => "data: " + JSON.stringify(event) + "\n\n").join("")));
  const app = await oauth(t, origin);
  app.grants.set("subscription", "first");
  const { endpoint } = await app.issue(await app.save("subscription", provider(origin, { protocol, authMode: "subscription", subscriptionTarget: "first" })));
  assert.deepEqual(await (await post(endpoint, { stream: false })).json(), body);
  assert.match(await (await post(endpoint, { stream: true })).text(), /response.output_text.delta/);
  const { entries: [stream, aggregated] } = await app.call<GatewayUsageLedgerResult>("gateway.usage.ledger", { sortBy: "ttftMs" }, ui);
  assert.deepEqual([stream.visibleOutputTokens, typeof stream.ttftMs, aggregated.ttftMs], [10, "number", undefined]);
  assert.equal(aggregated.tps, 10_000 / Math.max(aggregated.durationMs!, 1));
});

test("oversized Responses terminal frames record the provider usage in the ledger", async t => {
  const response = { id: "large-response", output: [{ content: [{ text: "x".repeat(320 * 1024) }] }],
    usage: { input_tokens: 18, output_tokens: 12, input_tokens_details: { cached_tokens: 5 },
      output_tokens_details: { reasoning_tokens: 7 } },
    tools: Array.from({ length: 44 }, () => ({ type: "function", name: "fixture", description: "x".repeat(1024),
      parameters: { properties: { usage: { type: "string" } } } })) };
  const frame = "data: " + JSON.stringify({ type: "response.completed", response }) + "\n\n";
  const origin = await http(t, (_, res) => res.writeHead(200, { "content-type": "text/event-stream" }).end(frame));
  const app = await oauth(t, origin);
  app.grants.set("subscription", "first");
  const { endpoint } = await app.issue(await app.save("subscription", provider(origin, { protocol, authMode: "subscription", subscriptionTarget: "first" })));
  const streamed = await post(endpoint, { stream: true });
  assert.equal(streamed.status, 200);
  assert.equal(await streamed.text(), frame);
  const { totalMatched, entries: [entry] } = await app.call<GatewayUsageLedgerResult>("gateway.usage.ledger", {}, ui);
  assert.equal(totalMatched, 1);
  assert.deepEqual([entry.error, entry.totalTokens, entry.cacheReadTokens, entry.freshInputTokens,
    entry.reasoningTokens, entry.visibleOutputTokens], [false, 30, 5, 13, 7, 5]);
});

test("W19-F8 a successful metered Chat stream without usage makes both budgets incomplete", async t => {
  const frame = 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  const origin = await http(t, (_, res) => res.writeHead(200, { "content-type": "text/event-stream" }).end(frame));
  const app = await setup(t);
  const { endpoint } = await app.issue(await app.save("paid", provider(origin, { authMode: "api-key", defaultModel: "gpt-5" }), { apiKey }));
  await app.call("gateway.usage.budget.save", { dailyUsd: 10 }, ui);
  assert.equal(await (await post(endpoint, { stream: true })).text(), frame);
  const summary = await app.call<GatewayUsageSummary>("gateway.usage.summary");
  const { totals, budgetStatus } = summary;
  assert.deepEqual([totals.errors, totals.usageUnknownRequests, totals.unpricedRequests, totals.totalTokens], [0, 1, 0, null]);
  assert.deepEqual([budgetStatus.todayUsdKnown, budgetStatus.monthUsdKnown], [false, false]);
  const markdown = formatUsageReport(summary, "markdown"), [columns, total] = formatUsageReport(summary, "csv").split("\r\n");
  for (const label of ["今日花费", "本月花费", "日均烧速", "月末预测"]) {
    assert.ok(markdown.includes(label + " (USD) 未知"));
    assert.equal(total.split(",")[columns.split(",").indexOf('"' + label + ' (USD)"')], '"未知"');
  }
});

test("unpriced API success without usage makes both budgets incomplete", async t => {
  const store = new UsageStore((await setup(t)).home);
  const request = { gatewayId: "paid", model: "unlisted-model", error: false };
  store.record({ ...request, billing: "subscription" });
  store.record({ ...request, billing: "api", error: true });
  assert.equal(store.summary().budgetStatus.todayUsdKnown, true);
  store.record({ ...request, billing: "api" });
  const { budgetStatus, totals } = store.summary();
  await store.dispose();
  assert.deepEqual([budgetStatus.todayUsdKnown, budgetStatus.monthUsdKnown, totals.unpricedRequests], [false, false, 0]);
});

test("W19-F8 missing usage on failed or free requests does not obscure a known zero", async t => {
  const store = new UsageStore((await setup(t)).home);
  store.record({ gatewayId: "paid", model: "gpt-5", error: true, httpStatus: 429 });
  store.record({ gatewayId: "local", model: "qwen3", error: false, localFree: true });
  const summary = store.summary(), { budgetStatus } = summary;
  await store.dispose();
  assert.deepEqual([budgetStatus.todayUsd, budgetStatus.todayUsdKnown, budgetStatus.monthUsdKnown], [0, true, true]);
  assert.ok(formatUsageReport(summary, "markdown").includes("今日花费 (USD) 0"));
});

test("W5-22 usage-only Chat stream retains counts and records missing terminal as an error", async t => {
  const frame = 'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":3}}\n\n';
  const origin = await http(t, (_, res) => res.writeHead(200, { "content-type": "text/event-stream" }).end(frame));
  const app = await setup(t);
  const { endpoint } = await app.issue(await app.save("native", provider(origin, { authMode: "api-key" }), { apiKey }));
  assert.equal(await (await post(endpoint, { stream: true })).text(), frame);
  const { entries: [entry] } = await app.call<GatewayUsageLedgerResult>("gateway.usage.ledger", {}, ui);
  assert.deepEqual([entry.error, entry.errorCode, entry.totalTokens], [true, "GATEWAY_UPSTREAM_STREAM_FAILED", 8]);
});

test("W5-23 multiline subscription completions charge once per request without cooldown", async t => {
  const frame = 'event: response.completed\r\ndata: {"response":\r\ndata: {"usage":{"input_tokens":5,"output_tokens":3}}}';
  const origin = await http(t, (_, res) => res.writeHead(200, { "content-type": "text/event-stream" }).end(frame));
  const app = await oauth(t, origin);
  app.grants.set("subscription", "first");
  const route = await app.save("subscription", provider(origin, { protocol, authMode: "subscription", subscriptionTarget: "first" }));
  const { endpoint } = await app.issue(route);
  for (let i = 0; i < 3; i++) assert.equal(await (await post(endpoint, { stream: true })).text(), frame);
  const { entries } = await app.call<GatewayUsageLedgerResult>("gateway.usage.ledger", {}, ui);
  assert.deepEqual(entries.map(e => [e.error, e.totalTokens]), [[false, 8], [false, 8], [false, 8]]);
  const { health } = await app.get("subscription");
  assert.deepEqual([health.status, health.consecutiveFailures], ["healthy", 0]);
});
