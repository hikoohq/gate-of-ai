import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { registerErrorRefs, type ErrorRegistryEntry } from "@hikoo-core/ai-law-contracts";
import { SessionAffinityStore } from "./session-affinity.js";

test("a failed atomic write can be retried and clearing a provider drops only its bindings and response links", async t => {
  const root = await mkdtemp(join(tmpdir(), "gate-affinity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "session-affinity.json");
  await mkdir(file);
  let failed!: () => void;
  const error = new Promise<void>(resolve => { failed = resolve; });
  const store = new SessionAffinityStore(file, failed);
  const binding = { gatewayId: "a", lastTurnAtMs: Date.now(), cacheTtlMs: 300_000, protocol: "openai-chat" } as const;
  store.bind("pool", "first", undefined, undefined, binding);
  await error;
  assert.equal(store.hotBinding("pool", "first")?.gatewayId, "a");
  await rmdir(file);
  await store.flush();
  const first = JSON.parse(await readFile(file, "utf8"));
  assert.equal(first.sessions["pool\0first"].gatewayId, "a");

  store.bind("pool", "other", undefined, undefined, { ...binding, gatewayId: "b" });
  store.linkResponse("pool", "response-a", { gatewayId: "a", affinityKey: "first", bridged: false });
  store.linkResponse("pool", "response-b", { gatewayId: "b", affinityKey: "other", bridged: false });
  await store.clearGateway("a");
  const restarted = new SessionAffinityStore(file, () => assert.fail("expected valid persisted bindings"));
  await restarted.load();
  assert.equal(restarted.hotBinding("pool", "first"), undefined);
  assert.equal(restarted.hotBinding("pool", "other")?.gatewayId, "b");
  assert.equal(restarted.response("pool", "response-a"), undefined);
  assert.equal(restarted.response("pool", "response-b")?.gatewayId, "b");
});

test("the Responses hard-line error can register alongside Core's reference", async () => {
  const hardLine: ErrorRegistryEntry = {
    code: "GATEWAY_HARD_THRESHOLD_REQUIRES_FULL_CONTEXT",
    ref: "GW-1212",
    categories: ["FAILED_PRECONDITION"],
    retryable: true,
  };
  registerErrorRefs([hardLine]);
  await import("./plugin.js");
  const gateErrors = await import("./error-registry.js");
  assert.deepEqual("CORE_HARD_THRESHOLD_ERROR" in gateErrors && gateErrors.CORE_HARD_THRESHOLD_ERROR, hardLine);
  assert.equal(gateErrors.PLUGIN_ERROR_REGISTRY.find(entry => entry.code === "GATEWAY_LEASE_MODEL_LOCKED")?.ref, "GT-1290");
});
