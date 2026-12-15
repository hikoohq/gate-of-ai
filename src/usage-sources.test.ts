import * as assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createWorkspace, writeGroup, writeResource } from "@hikoo-core/ai-scroll-spec";
import type { GatewayScopedUsageSummary, GatewayUsageLedgerResult, GatewayUsageReportResult, GatewayUsageSummary } from "./contract.js";
import { setup, ui } from "./gateway.test.js";
import { UNATTRIBUTED_USAGE, UsageStore } from "./usage.js";

test("gateway summary, ledger and report keep external keys and workspace scope after restart", async t => {
  const now = new Date(), app = await setup(t);
  for (const id of ["empty", "first", "second"]) {
    const rootPath = join(app.home, id);
    await mkdir(rootPath);
    await createWorkspace(app.home, { id, name: "Project " + id, rootPath, repos: [] });
    await writeGroup(rootPath, { name: id, specVersion: "1", rules: "", leadMemberId: "lead",
      members: [{ id: "lead", name: "Team lead {identity}", role: "", identity: "worker" }] });
  }
  await writeResource(app.home, "identity", "worker", { name: "Worker", harness: "local" });
  const history = new UsageStore(app.home);
  const entry = { gatewayId: "gateway", groupId: "pool", targetId: "fixture", workspacePath: join(app.home, "first"),
    memberId: "lead", identityId: "worker", model: "gpt-5", error: false, usage: { inputTokens: 8, outputTokens: 2 } };
  history.record(entry, now);
  history.record({ ...entry, externalKeyId: "first-key", externalKeyName: "Local app" }, now);
  history.record({ ...entry, externalKeyId: "first-key", externalKeyName: "Renamed app" }, now);
  history.record({ ...entry, externalKeyId: "second-key", externalKeyName: "Local app" }, now);
  history.record({ ...entry, workspacePath: join(app.home, "second") }, now);
  await history.dispose();
  await app.restart();

  const query = { source: "all", range: "7d", groupBy: "member", identityId: "worker", model: "gpt-5" };
  const all = await app.call<GatewayUsageSummary>("gateway.usage.summary", query, ui);
  assert.equal(all.source, "gateway");
  assert.deepEqual(all.rows.map(row => [row.workspaceId, row.memberName, row.identityName, row.totalTokens]), [
    ["first", "Team lead Worker", "Worker", 40], ["second", "Team lead Worker", "Worker", 10],
  ]);
  assert.deepEqual(all.facets?.workspaces.map(row => row.workspaceName), ["Project empty", "Project first", "Project second"]);
  assert.deepEqual(all.facets?.targets, ["fixture"]);
  assert.deepEqual(all.facets?.gateways.map(row => row.gatewayId), ["gateway"]);

  const byKey = { ...query, groupBy: "external-key", groupId: "pool", workspaceId: "first" };
  const grouped = await app.call<GatewayUsageSummary>("gateway.usage.summary", byKey, ui);
  assert.deepEqual(Object.fromEntries(grouped.rows.map(row => [row.key, row.totalTokens])), {
    "first-key": 20, "second-key": 10, [UNATTRIBUTED_USAGE]: 10,
  });
  assert.deepEqual(grouped.facets?.externalKeys.map(key => key.externalKeyId).sort(), ["first-key", "second-key"]);
  const drilldown = { ...byKey, externalKeyId: "first-key" };
  const filtered = await app.call<GatewayUsageSummary>("gateway.usage.summary", drilldown, ui);
  assert.equal(filtered.totals.totalTokens, 20);
  assert.equal(filtered.heatmap.reduce((sum, cell) => sum + cell.tokens, 0), 20);
  const ledger = await app.call<GatewayUsageLedgerResult>("gateway.usage.ledger", drilldown, ui);
  assert.deepEqual(ledger.entries.map(row => [row.externalKeyId, row.source]), [["first-key", "gateway"], ["first-key", "gateway"]]);
  const unassigned = await app.call<GatewayUsageLedgerResult>("gateway.usage.ledger", { ...byKey, externalKeyId: UNATTRIBUTED_USAGE }, ui);
  assert.equal(unassigned.totalMatched, 1);
  const report = await app.call<GatewayUsageReportResult>("gateway.usage.report", { ...drilldown, format: "json" }, ui);
  assert.deepEqual([JSON.parse(report.content).totals.totalTokens, "facets" in JSON.parse(report.content)], [20, false]);
  for (const format of ["markdown", "csv"]) {
    assert.match((await app.call<GatewayUsageReportResult>("gateway.usage.report", { ...drilldown, format }, ui)).content,
      /工作区 first · 身份 worker · 模型 gpt-5 · 模型组 pool · 外部 Key first-key/);
  }

  const caller = { callerKind: "plugin", callerId: "hikoo.as-ai-has-written", callerPrivileges: ["groups"] } as const;
  const filter = { ...query, workspaceId: "first" };
  const scoped = await app.call<GatewayScopedUsageSummary>("gateway.usage.summary", filter, caller);
  assert.equal(scoped.totals.totalTokens, 40);
  assert.ok(!("facets" in scoped) && !("budgetStatus" in scoped) && !("nativeMeta" in scoped));
  for (const invalid of [{}, query, { ...filter, workspaceId: "missing" }, { ...filter, workspaceId: "../invalid" }, { ...filter, groupBy: "identity" }])
    await assert.rejects(app.call("gateway.usage.summary", invalid, caller), { code: "FORBIDDEN" });
  const outsider = { callerKind: "plugin", callerId: "fixture.other" } as const;
  for (const invalid of [filter, { groupBy: "external-key" }, { externalKeyId: "first-key" }])
    await assert.rejects(app.call("gateway.usage.summary", invalid, outsider), { code: "FORBIDDEN" });
});
