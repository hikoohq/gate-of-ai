import { strict as assert } from "node:assert";
import { chmod, lstat, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { ExternalModelConfig } from "./external-config.js";
import { parseJsonc } from "@hikoo-core/ai-tide-core";
import type { GatewayExportKey, GatewayRuntimeStatus } from "./contract.js";
import { group, http, json, provider, setup, ui } from "./gateway.test.js";

test("Windows external config permits synthesized mode bits and still checks its parent", async t => {
  const app = await setup(t);
  const parent = join(app.home, "codebuddy");
  await mkdir(parent);
  await chmod(parent, 0o777);
  await writeFile(join(parent, "models.json"), JSON.stringify({ models: [{ id: "personal" }] }));
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  const previous = process.env.CODEBUDDY_CONFIG_DIR;
  process.env.CODEBUDDY_CONFIG_DIR = parent;
  t.after(() => {
    Object.defineProperty(process, "platform", descriptor);
    if (previous === undefined) delete process.env.CODEBUDDY_CONFIG_DIR;
    else process.env.CODEBUDDY_CONFIG_DIR = previous;
  });
  const input = { client: "codebuddy" };
  const list = () => app.call("gateways.externalConfig.list", input, ui);
  if (process.platform !== "win32") await assert.rejects(list(), { code: "FAILED_PRECONDITION" });
  Object.defineProperty(process, "platform", { ...descriptor, value: "win32" });
  await list();
  const unsafe = join(app.home, "unsafe-parent");
  await writeFile(unsafe, "not a directory");
  process.env.CODEBUDDY_CONFIG_DIR = unsafe;
  await assert.rejects(list(), { code: "FAILED_PRECONDITION" });
});

test("external configuration resolves persisted keys internally and preserves user models", async t => {
  const app = await setup(t);
  const original = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
    CODEBUDDY_CONFIG_DIR: process.env.CODEBUDDY_CONFIG_DIR, WORKBUDDY_CONFIG_DIR: process.env.WORKBUDDY_CONFIG_DIR };
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  // os.homedir() reads USERPROFILE on Windows and HOME on POSIX.
  process.env.HOME = process.env.USERPROFILE = app.home;
  // Exercise the default WorkBuddy directory even when the test process inherits an override.
  delete process.env.WORKBUDDY_CONFIG_DIR;
  const codebuddy = process.env.CODEBUDDY_CONFIG_DIR = join(app.home, "codebuddy-custom");
  const customDir = join(app.home, ".workbuddy");
  await mkdir(customDir);
  const path = join(customDir, "models.json"), userModel = { id: "personal", apiKey: "user-fixture", extension: 1 };
  const userConfig = { models: [userModel], availableModels: ["personal"], preferences: { keep: true } };
  await writeFile(path, JSON.stringify(userConfig), { mode: 0o644 });
  let routedModel;
  const upstream = await http(t, async (req, res) => {
    let input = "";
    for await (const chunk of req) input += chunk;
    routedModel = JSON.parse(input).model;
    json(res, {});
  });
  const saveEngine = (contextLength: number) => app.save("engine", provider(upstream, {
    models: [{ id: "fixture", contextLength, maxOutputTokens: 16_384 }, { id: "fallback" }],
  }));
  await saveEngine(1_000_000);
  await app.save("team", group(["engine"]));
  const { keyId, groupId, suffix } = await app.call<GatewayExportKey>("gateways.exportKeys.create", { groupId: "team" }, ui);
  const running = await app.call<GatewayRuntimeStatus>("gateway.status");
  if (running.portFallback) {
    const candidate = await app.call<GatewayRuntimeStatus>("gateway.port.set", { port: running.actualPort }, ui);
    assert.equal(candidate.portFallback, false);
  }
  const input = { client: "workbuddy", groupId, keyId, modelId: "fixture", protocol: "openai-chat" };
  type Entry = { id: string; apiKey: string; url: string; maxInputTokens: number; maxOutputTokens: number };
  type Receipt = { action: string; path: string; managedEntries: Array<{ id: string; keyId?: string; keySuffix?: string; maxInputTokens?: number }>; entry: Entry; removed: boolean };
  const external = (method: string, params: object = input) =>
    app.call<Receipt>("gateways.externalConfig." + method, params, ui);
  const preview = await external("preview");
  assert.equal(preview.action, "create");
  assert.equal(preview.path, path);
  assert.equal(preview.entry.id, "fixture");
  assert.equal(preview.entry.apiKey, "••••••••");
  assert.deepEqual([preview.entry.maxInputTokens, preview.entry.maxOutputTokens], [1_000_000, 16_384]);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), userConfig);
  await assert.rejects(app.call("gateways.externalConfig.write", input, { callerKind: "ui", callerId: "fixture.foreign" }), { code: "FORBIDDEN" });
  const [written, updated] = await Promise.all([external("write"), external("write")]);
  assert.deepEqual([written.action, updated.action, updated.managedEntries.map(entry => entry.id)], ["created", "updated", ["fixture"]]);
  for (const receipt of [written, updated, await external("preview"), await external("list", { client: "workbuddy" })]) {
    assert.deepEqual(receipt.managedEntries.map(({ keyId, keySuffix }) => [keyId, keySuffix]), [[keyId, suffix]]);
  }
  const data = JSON.parse(await readFile(path, "utf8"));
  const entry = data.models.find((model: Entry) => model.id === "fixture");
  assert.deepEqual([entry.maxInputTokens, entry.maxOutputTokens], [1_000_000, 16_384]);
  assert.match(entry.apiKey, /^sk-hikoo-g-/);
  assert.equal(JSON.stringify(written).includes(entry.apiKey), false);
  // Windows stat does not report POSIX owner-only permissions.
  if (process.platform !== "win32") assert.equal((await lstat(path)).mode & 0o777, 0o600);
  const response = await fetch(entry.url, { method: "POST", headers: { authorization: "Bearer " + entry.apiKey },
    body: JSON.stringify({ model: entry.id }) });
  assert.equal(response.status, 200);
  assert.equal(routedModel, "fixture");
  assert.deepEqual(data.models[0], userModel);
  data.models[1] = { ...entry, apiKey: "sealed-client-value", maxInputTokens: 128_000, maxOutputTokens: 2_048 };
  await writeFile(path, JSON.stringify(data));
  await saveEngine(256_000);
  const pending = await external("preview");
  assert.deepEqual([pending.entry.maxInputTokens, pending.entry.maxOutputTokens, pending.managedEntries[0].maxInputTokens],
    [256_000, 2_048, 128_000]);
  assert.equal((await external("write")).managedEntries[0].maxInputTokens, 256_000);
  const refreshed: Entry = JSON.parse(await readFile(path, "utf8")).models[1];
  assert.deepEqual([refreshed.apiKey, refreshed.maxInputTokens, refreshed.maxOutputTokens], ["sealed-client-value", 256_000, 2_048]);
  const rotated = await app.call<GatewayExportKey>("gateways.exportKeys.rotate", { groupId, keyId }, ui);
  assert.equal((await external("preview")).managedEntries[0].keySuffix, suffix);
  assert.equal((await external("write")).managedEntries[0].keySuffix, rotated.suffix);
  const replacement: Entry = JSON.parse(await readFile(path, "utf8")).models[1];
  assert.notEqual(replacement.apiKey, entry.apiKey);
  assert.ok(replacement.apiKey.endsWith(rotated.suffix));
  const afterRotate = await fetch(replacement.url, { method: "POST", headers: { authorization: "Bearer " + replacement.apiKey },
    body: JSON.stringify({ model: replacement.id }) });
  assert.equal(afterRotate.status, 200);
  const another = await app.call<GatewayExportKey>("gateways.exportKeys.create", { groupId }, ui);
  assert.equal((await external("preview", { ...input, keyId: another.keyId })).managedEntries[0].keyId, keyId);
  const switched = (await external("write", { ...input, keyId: another.keyId })).managedEntries[0];
  assert.deepEqual([switched.keyId, switched.keySuffix], [another.keyId, another.suffix]);
  await assert.rejects(external("preview", { ...input, modelId: "missing" }), { code: "INVALID_ARGUMENT" });
  assert.equal((await external("preview", { ...input, protocol: "openai-responses" })).entry.url.endsWith("/v1/responses"), true);
  await assert.rejects(external("remove", { client: "workbuddy", modelId: "personal" }), { code: "FAILED_PRECONDITION" });
  const codeInput = { ...input, client: "codebuddy", modelId: "fallback" };
  const codePreview = await external("preview", codeInput);
  assert.equal(codePreview.path, join(codebuddy, "models.json"));
  assert.deepEqual([codePreview.entry.maxInputTokens, codePreview.entry.maxOutputTokens], [128_000, 8_192]);
  await external("write", codeInput);
  const fallback: Entry = JSON.parse(await readFile(codePreview.path, "utf8")).models[0];
  assert.deepEqual([fallback.maxInputTokens, fallback.maxOutputTokens], [128_000, 8_192]);
  await app.call("gateways.exportKeys.revoke", { keyId, groupId }, ui);
  await assert.rejects(external("write"), { code: "INVALID_ARGUMENT" });
  await app.call("gateways.delete", { id: groupId }, ui);
  const managed = await external("list", { client: "workbuddy" });
  assert.deepEqual(managed.managedEntries.map(entry => entry.id), ["fixture"]);
  assert.equal(JSON.stringify(managed).includes(entry.apiKey), false);
  const selector = { client: "workbuddy", modelId: "fixture" };
  assert.equal((await external("remove", selector)).removed, true);
  assert.equal((await external("remove", selector)).removed, false);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), userConfig);
  const other = join(app.home, ".workbuddy-ai");
  await mkdir(other);
  await symlink(path, join(other, "models.json"));
  await assert.rejects(external("list", { client: "workbuddy-ai" }), { code: "FAILED_PRECONDITION" });
});

test("gateway leases and exported configs use the model limits of the selected protocol", async t => {
  const app = await setup(t);
  const previous = process.env.WORKBUDDY_CONFIG_DIR;
  process.env.WORKBUDDY_CONFIG_DIR = join(app.home, "workbuddy-fixture");
  t.after(() => {
    if (previous === undefined) delete process.env.WORKBUDDY_CONFIG_DIR;
    else process.env.WORKBUDDY_CONFIG_DIR = previous;
  });
  const wide = { contextLength: 1_000_000, maxOutputTokens: 32_768 };
  const narrow = { contextLength: 256_000, maxOutputTokens: 16_384 };
  const minimum = { contextLength: 192_000, maxOutputTokens: 4_096 };
  const dual = await app.save("dual", provider("https://gateway.example/chat/v1", {
    models: [{ id: "fixture", requestModel: "chat-upstream" }, { id: "both", requestModel: "chat-both", ...narrow },
      { id: "chat-only", ...narrow }],
    endpoints: { "openai-responses": { upstreamUrl: "https://gateway.example/responses/v1",
      models: [{ id: "fixture", requestModel: "responses-upstream", ...wide }, { id: "both", requestModel: "responses-both", ...wide },
        { id: "responses-only", ...wide }] } },
  }));
  await app.save("backup", provider("https://gateway.example/backup/v1", { defaultModel: "both", models: [{ id: "both", ...minimum }] }));
  await app.save("disabled", provider("https://gateway.example/disabled/v1", { defaultModel: "both",
    models: [{ id: "both", contextLength: 32_000, maxOutputTokens: 2_048 }] }));
  const flat = await app.save("team", group([], { routes: [
    { gatewayId: dual.id }, { gatewayId: "backup" }, { gatewayId: "disabled", enabled: false },
  ] }));
  const virtual = await app.save("virtual", group([], { virtualModels: [
    { id: "alias", routes: [{ gatewayId: dual.id, model: "fixture" }] },
    { id: "bridged", routes: [{ gatewayId: dual.id, model: "responses-only" }] },
  ] }));
  const runtime = await app.call<GatewayRuntimeStatus>("gateway.status");
  if (runtime.portFallback) await app.call("gateway.port.set", { port: runtime.actualPort }, ui);

  const cases = [
    [dual, "openai-chat", "fixture", {}], [dual, "openai-responses", "fixture", wide],
    [dual, "openai-chat", "both", narrow], [dual, "openai-responses", "both", wide],
    [dual, "openai-chat", "responses-only", wide], [dual, "openai-responses", "chat-only", narrow],
    [flat, "openai-chat", "fixture", {}], [flat, "openai-responses", "both", minimum],
    [virtual, "openai-chat", "alias", {}], [virtual, "openai-responses", "alias", wide], [virtual, "openai-chat", "bridged", wide],
  ] as const;
  const keys = new Map<string, string>();
  for (const [gateway, protocol, modelId, limits] of cases) {
    const { endpoint } = await app.issue(gateway, undefined, protocol);
    assert.deepEqual(endpoint.models?.find(row => row.id === modelId), { id: modelId, ...limits });
    if (!keys.has(gateway.id)) {
      const { keyId } = await app.call<GatewayExportKey>("gateways.exportKeys.create", { groupId: gateway.id }, ui);
      keys.set(gateway.id, keyId);
    }
    const input = { client: "workbuddy", groupId: gateway.id, keyId: keys.get(gateway.id), modelId, protocol };
    const { entry, path } = await app.call<Awaited<ReturnType<ExternalModelConfig["preview"]>>>("gateways.externalConfig.preview", input, ui);
    const expected = "contextLength" in limits ? [limits.contextLength, limits.maxOutputTokens] : [128_000, 8_192];
    assert.deepEqual([entry.maxInputTokens, entry.maxOutputTokens], expected);
    await app.call("gateways.externalConfig.write", input, ui);
    const [stored] = JSON.parse(await readFile(path, "utf8")).models;
    assert.deepEqual([stored.maxInputTokens, stored.maxOutputTokens], expected);
    await app.call("gateways.externalConfig.remove", { client: input.client, modelId }, ui);
  }
});

test("external configuration preserves a running client's array, multiline comments and encrypted self-rewrite", async t => {
  const app = await setup(t);
  const old = process.env.WORKBUDDY_CONFIG_DIR;
  const root = process.env.WORKBUDDY_CONFIG_DIR = join(app.home, "models-array");
  t.after(() => {
    if (old === undefined) delete process.env.WORKBUDDY_CONFIG_DIR;
    else process.env.WORKBUDDY_CONFIG_DIR = old;
  });
  await mkdir(root);
  const path = join(root, "models.json");
  await writeFile(path, '\uFEFF[\r\n  // personal\r\n  {"id":"keep"} /* user note\r\ncontinued */]\r\n');
  const runtime = await app.call<GatewayRuntimeStatus>("gateway.status");
  const config = new ExternalModelConfig(() => ({ ...runtime, actualPort: runtime.configuredPort, portFallback: false, running: true }),
    async () => true);
  const input = { client: "workbuddy" as const, modelId: "owned", groupId: "fixture", keyId: "fixture-key", protocol: "openai-chat" as const };
  const first = await config.write(input, async () => "fixture-secret");
  assert.equal(first.format, "array");
  assert.equal(first.restartRequired, true);
  assert.equal(first.portConflict?.port, 18488);
  const firstText = await readFile(path, "utf8");
  assert.match(firstText, /^\uFEFF\[\r\n  \/\/ personal/);
  assert.ok(firstText.includes("/* user note\r\ncontinued */"));
  const drift = firstText.replace("fixture-secret", "sealed-by-client").replace(
    '"maxOutputTokens": 8192', '"maxOutputTokens": 1024, "disabled": true');
  await writeFile(path, drift);
  await config.write(input, async () => "fixture-secret");
  assert.equal(await readFile(path, "utf8"), drift);
  await config.write({ ...input, keyId: "rotated" }, async () => "replacement");
  const rows = parseJsonc(await readFile(path, "utf8")) as Array<Record<string, unknown>>;
  assert.deepEqual(rows[0], { id: "keep" });
  assert.deepEqual([rows[1].apiKey, rows[1].maxOutputTokens, rows[1].disabled], ["replacement", 1024, true]);
  for (const invalid of [undefined, -1, "fixture text", { note: "fixture object" }]) {
    await writeFile(path, JSON.stringify([rows[0], { ...rows[1], maxInputTokens: invalid, maxOutputTokens: invalid }]));
    const preview = await config.preview(input, { contextLength: 1_000_000 });
    assert.equal(preview.entry.maxOutputTokens, 8_192);
    assert.equal(preview.entry.maxInputTokens, 1_000_000);
    assert.equal(preview.managedEntries[0].maxInputTokens, undefined);
  }
});
