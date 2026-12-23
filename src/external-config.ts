import { lstat, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { failedPrecondition, invalidArgument } from "@hikoo-core/ai-law-contracts";
import { ConfigChangedError, editConfig, isOwnedByCurrentUser, parseJsonc, readConfigFile, runProcess,
  SerialQueue, writeConfigFile, z, type ConfigEdit, type ConfigFileSnapshot } from "@hikoo-core/ai-tide-core";
import type { GatewayRuntimeStatus } from "./contract.js";
import { exportKeyGroup, exportKeyRef } from "./export-keys.js";
import type { GatewayModelLimits } from "./groups.js";

const client = z.enum(["workbuddy", "workbuddy-ai", "codebuddy"]);
const protocol = z.enum(["openai-chat", "openai-responses"]);
const text = z.string().min(1).max(512).refine(value => value.trim() === value && !/\p{Cc}|sk-hikoo-g-/u.test(value));
export const externalConfigList = z.strictObject({ client });
export const externalConfigRemove = externalConfigList.extend({ modelId: text });
export const externalConfigPreview = externalConfigRemove.merge(exportKeyGroup).extend({
  protocol, name: text.optional(), keyId: exportKeyRef.shape.keyId.optional(),
});
export const externalConfigWrite = externalConfigPreview.extend({ keyId: exportKeyRef.shape.keyId });

type Target = z.infer<typeof externalConfigRemove>;
type Selection = z.infer<typeof externalConfigPreview>;
type Protocol = z.infer<typeof protocol>;
type Model = Record<string, unknown>;
interface ModelsDocument {
  [key: string]: unknown;
  models: Model[];
  availableModels?: string[];
}
const endpoints = { "openai-chat": "/v1/chat/completions", "openai-responses": "/v1/responses" } as const;
const directories = { workbuddy: ".workbuddy", "workbuddy-ai": ".workbuddy-ai", codebuddy: ".codebuddy" };
const isRecord = (value: unknown): value is Model => !!value && typeof value === "object" && !Array.isArray(value);
const positiveSafeInteger = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const absent = (error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; };
const configError = () => failedPrecondition("无法安全读取或更新外部客户端的 models.json。请检查文件格式、所有者与权限。");
const conflict = () => failedPrecondition("外部客户端已有同名模型，请改用另一个模型 ID。", { code: "EXTERNAL_MODEL_CONFLICT" });
const workbuddyBundles = { workbuddy: "com.tencent.workbuddy.mac", "workbuddy-ai": "com.workbuddy.workbuddy-ai" };

async function macAppRunning(bundleId: string) {
  if (process.platform !== "darwin") return false;
  const script = 'ObjC.import("AppKit"); $.NSRunningApplication.runningApplicationsWithBundleIdentifier('
    + JSON.stringify(bundleId) + ').count > 0';
  const result = await runProcess("/usr/bin/osascript", ["-l", "JavaScript", "-e", script], { timeoutMs: 1_500 });
  return result.code === 0 && result.stdout.trim() === "true";
}

function managedProtocol(model: Model): Protocol | undefined {
  if ((model.hikooManaged !== true && !(typeof model.id === "string" && model.id.startsWith("hikoo-wanjingtong/"))) ||
      model.vendor !== "openai" || typeof model.url !== "string") return;
  const selection = model.api === "openai-responses" ? "openai-responses" : "openai-chat";
  const url = URL.parse(model.url);
  if (url?.protocol === "http:" && url.hostname === "127.0.0.1" && url.pathname === endpoints[selection] &&
      !url.username && !url.password && !url.search && !url.hash) return selection;
}

function managedEntries(models: Model[]) {
  return models.flatMap(model => {
    const protocol = managedProtocol(model);
    return protocol && typeof model.id === "string" && typeof model.name === "string" &&
      !/sk-hikoo-g-/i.test(model.id + model.name)
      ? [{ id: model.id, name: model.name, protocol, url: model.url as string,
        ...(positiveSafeInteger(model.maxInputTokens) && { maxInputTokens: model.maxInputTokens }),
        ...(typeof model.hikooKeyId === "string" && /^[a-f0-9]{24}$/.test(model.hikooKeyId) && { keyId: model.hikooKeyId }),
        ...(typeof model.hikooKeySuffix === "string" && /^[a-f0-9]{12}$/.test(model.hikooKeySuffix) && { keySuffix: model.hikooKeySuffix }),
      }] : [];
  });
}

function findAction(document: ModelsDocument, id: string) {
  const matching = document.models.filter(model => model.id === id);
  if (!matching.length) return document.availableModels?.includes(id) ? "conflict" : "create";
  return matching.length === 1 && managedProtocol(matching[0]) ? "update" : "conflict";
}

async function safeParent(path: string) {
  const parent = await lstat(dirname(path)).catch(absent);
  if (parent && (!parent.isDirectory() || !isOwnedByCurrentUser(parent)
    || (process.platform !== "win32" && (parent.mode & 0o022)))) throw configError();
}

async function readConfig(path: string) {
  try {
    await safeParent(path);
    const snapshot = await readConfigFile(path, { followSymlinks: false });
    if (snapshot.info && snapshot.info.nlink !== 1) throw configError();
    const source = snapshot.text ?? '{\n  "models": [],\n  "availableModels": []\n}\n';
    const data = parseJsonc(source);
    if (Array.isArray(data) && data.every(isRecord)) {
      const document: ModelsDocument = { models: data };
      return { document, snapshot, source, prefix: [], format: "array" as const };
    }
    if (!isRecord(data) || (data.models !== undefined && (!Array.isArray(data.models) || !data.models.every(isRecord))) ||
        (data.availableModels !== undefined && (!Array.isArray(data.availableModels) || !data.availableModels.every(value => typeof value === "string"))))
      throw configError();
    const document = { ...data, models: (data.models ?? []) as Model[] } as ModelsDocument;
    return { document, snapshot, source, prefix: ["models"], hasModels: Object.hasOwn(data, "models"), format: "object" as const };
  } catch {
    throw configError();
  }
}

function assertSavedModel(raw: string, expected: Model, protocol: Protocol) {
  const data = parseJsonc(raw);
  const rows = Array.isArray(data) ? data : isRecord(data) ? data.models : undefined;
  const matches = Array.isArray(rows) ? rows.filter(row => isRecord(row) && row.id === expected.id) : [];
  const row = matches[0];
  if (matches.length !== 1 || row.vendor !== expected.vendor || row.url !== expected.url
      || row.hikooManaged !== true || managedProtocol(row) !== protocol ||
      row.maxInputTokens !== expected.maxInputTokens ||
      row.hikooKeyId !== expected.hikooKeyId || row.hikooKeySuffix !== expected.hikooKeySuffix) throw configError();
}

async function saveConfig(snapshot: ConfigFileSnapshot, source: string, edits: ConfigEdit[], validate?: (text: string) => void) {
  try {
    await mkdir(dirname(snapshot.path), { recursive: true, mode: 0o700 });
    await safeParent(snapshot.path);
    const text = editConfig(source, "jsonc", edits).text;
    validate?.(text);
    await writeConfigFile(snapshot, text, { mode: 0o600 });
    if (validate) {
      const saved = await readConfigFile(snapshot.path, { followSymlinks: false });
      validate(saved.text ?? "");
    }
  } catch (error) {
    if (error instanceof ConfigChangedError)
      throw failedPrecondition("外部客户端配置已变化，请重新预览。", { code: "EXTERNAL_CONFIG_CHANGED" });
    throw configError();
  }
}

export class ExternalModelConfig {
  private readonly writes = new SerialQueue();

  constructor(private readonly status: () => GatewayRuntimeStatus, private readonly running = macAppRunning) {}

  private path({ client }: z.infer<typeof externalConfigList>) {
    const variable = client === "codebuddy" ? "CODEBUDDY_CONFIG_DIR" : client === "workbuddy" ? "WORKBUDDY_CONFIG_DIR" : undefined;
    const dir = variable && process.env[variable]?.trim();
    if (dir && !isAbsolute(dir)) throw invalidArgument(variable + " 必须是绝对路径。");
    return join(dir || join(homedir(), directories[client]), "models.json");
  }

  private async clientStatus(client: Target["client"]) {
    if (client === "codebuddy") return {};
    const otherClient = client === "workbuddy" ? "workbuddy-ai" : "workbuddy";
    const [running, otherRunning] = await Promise.all([this.running(workbuddyBundles[client]), this.running(workbuddyBundles[otherClient])]);
    return { ...(running && { restartRequired: true }),
      ...(otherRunning && { portConflict: { port: 18488, otherClient, message: "另一地区客户端正在运行，可能占用端口 18488。" } }),
    };
  }

  private entry(input: Selection, limits?: GatewayModelLimits) {
    if (input.client === "codebuddy" && input.protocol !== "openai-chat")
      throw invalidArgument("CodeBuddy 外部配置仅支持 OpenAI Chat。");
    const { configuredPort, actualPort, running, portFallback } = this.status();
    const portReady = running && !portFallback && actualPort === configuredPort;
    const url = `http://127.0.0.1:${configuredPort}${endpoints[input.protocol]}`;
    const entry = {
      id: input.modelId, name: input.name ?? input.modelId, vendor: "openai",
      ...(input.protocol === "openai-responses" && { api: "openai-responses" as const }),
      url, maxInputTokens: limits?.contextLength ?? 128_000, maxOutputTokens: limits?.maxOutputTokens ?? 8_192, supportsToolCall: true,
      ...(input.protocol === "openai-chat" && { supportsImages: true }), hikooManaged: true,
    };
    return { entry, url, portReady };
  }

  async list(input: z.infer<typeof externalConfigList>) {
    const path = this.path(input);
    const { document, format } = await readConfig(path);
    return { path, format, ...await this.clientStatus(input.client), managedEntries: managedEntries(document.models) };
  }

  async preview(input: Selection, limits?: GatewayModelLimits) {
    const path = this.path(input);
    const { entry, url, portReady } = this.entry(input, limits);
    const { document, snapshot, format } = await readConfig(path);
    const action = findAction(document, input.modelId);
    const current = action === "update" ? document.models.find(model => model.id === input.modelId) : undefined;
    const storedOutputLimit = current?.maxOutputTokens;
    return { path, format, ...await this.clientStatus(input.client), exists: Boolean(snapshot.info), url, portReady,
      ...(!portReady && { portWarning: "模型网关未在所配置的端口监听。请检查网关运行状态和端口占用。" }),
      action, entry: { ...entry, ...(positiveSafeInteger(storedOutputLimit) && { maxOutputTokens: storedOutputLimit }), apiKey: "••••••••" },
      managedEntries: managedEntries(document.models) };
  }

  write(input: Selection, secret: () => Promise<string>, limits?: GatewayModelLimits) {
    return this.writes.run(async () => {
      const path = this.path(input), { document, snapshot, source, prefix, format, hasModels } = await readConfig(path);
      const action = findAction(document, input.modelId);
      if (action === "conflict") throw conflict();
      const { entry, portReady, url } = this.entry(input, limits);
      if (!portReady) throw failedPrecondition("模型网关未在所配置的端口监听。请检查网关运行状态和端口占用。");
      const apiKey = await secret();
      const now = this.entry(input, limits);
      if (!now.portReady || now.url !== url)
        throw failedPrecondition("模型网关监听端口已变化，请重新预览。");
      const index = action === "update" ? document.models.findIndex(model => model.id === input.modelId) : document.models.length;
      const current = document.models[index];
      const hikooKeySuffix = apiKey.slice(-12);
      const preserveKey = input.keyId !== undefined && current?.hikooKeyId === input.keyId &&
        current.hikooKeySuffix === hikooKeySuffix && typeof current.apiKey === "string" && !current.apiKey.startsWith("sk-hikoo-g-");
      const fields = { ...entry, hikooKeyId: input.keyId, hikooKeySuffix, apiKey: preserveKey ? current.apiKey : apiKey };
      const edits: ConfigEdit[] = [];
      if (current) {
        const { maxOutputTokens: _maxOutputTokens, ...owned } = fields;
        edits.push(...Object.entries({ api: undefined, ...owned }).map(([key, value]) => ({ path: [...prefix, index, key], value })));
        document.models[index] = { ...current, ...owned };
      } else {
        const needsModels = format === "object" && !hasModels;
        edits.push(needsModels ? { path: prefix, value: [fields] } : { path: [...prefix, index], value: fields });
        document.models.push(fields);
      }
      if (document.availableModels && !document.availableModels.includes(input.modelId)) {
        edits.push({ path: ["availableModels", document.availableModels.length], value: input.modelId });
      }
      await saveConfig(snapshot, source, edits, text => assertSavedModel(text, fields, input.protocol));
      return { path, format, ...await this.clientStatus(input.client), modelId: input.modelId, protocol: input.protocol, url,
        action: action === "update" ? "updated" as const : "created" as const,
        managedEntries: managedEntries(document.models) };
    });
  }

  remove(input: Target) {
    return this.writes.run(async () => {
      const path = this.path(input);
      const { document, snapshot, source, prefix } = await readConfig(path);
      const action = findAction(document, input.modelId);
      if (action === "conflict") throw conflict();
      const removed = action === "update";
      if (removed) {
        const index = document.models.findIndex(model => model.id === input.modelId);
        const edits: ConfigEdit[] = [{ path: [...prefix, index] }];
        document.models.splice(index, 1);
        for (let i = (document.availableModels?.length ?? 0) - 1; i >= 0; i--) {
          if (document.availableModels?.[i] === input.modelId) edits.push({ path: ["availableModels", i] });
        }
        await saveConfig(snapshot, source, edits);
      }
      return { path, modelId: input.modelId, removed, managedEntries: managedEntries(document.models) };
    });
  }
}
