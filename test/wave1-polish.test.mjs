import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createGatewayUsageDataSource,
  parseBoundedUnitPrice,
  parseCustomRoutePatterns,
  parseOptionalPositiveBudget,
  resolveVmDefaultOnEdit,
  shiftTrackedIndexOnMove,
  shiftTrackedIndexOnRemove,
} from "../ui/src/gate-validation.ts";

describe("gate-of-ai Wave 1 UI behavior", () => {
  it("parses routing rules and numeric form input", () => {
    assert.deepEqual(parseCustomRoutePatterns("chat.example,\n api.example"), ["chat.example", "api.example"]);
    assert.deepEqual(parseOptionalPositiveBudget(" "), { ok: true, value: null });
    assert.deepEqual(parseOptionalPositiveBudget(" 2.5 "), { ok: true, value: 2.5 });
    assert.deepEqual(parseBoundedUnitPrice("0.125"), { ok: true, value: 0.125 });
  });

  it("#18 UsagePanel dataSource uses gateway read RPCs", async () => {
    const calls = [];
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

    assert.equal(calls.filter((c) => c.method === "gateway.usage.summary").length, 4);
    assert.equal(calls.filter((c) => c.method === "gateway.usage.ledger").length, 1);
    assert.equal(calls.every((c) => c.params.source === "gateway"), true);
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
});
