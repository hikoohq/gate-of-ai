import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import {
  failedPrecondition, forbidden, invalidArgument, isVortexError, notFound, unauthorized, unavailable,
  type HarnessModelEndpoint, type VortexErrorCode,
} from "@hikoo-core/ai-law-contracts";
import {
  collectProviderModels, getGatewayIngressProtocols, isExternalGateway, isGatewayGroup,
  projectProviderEndpoint, resolveProviderModelEndpoint, type GatewayProtocol,
} from "@hikoo-core/ai-scroll-spec";
import { readJsonFile, SerialQueue, writeJsonAtomic } from "@hikoo-core/ai-tide-core";
import { proxyCredentialSecrets } from "@hikoo-core/ai-tide-core/net";
import { redactSecrets } from "./adapter-http.js";
import type { AdapterRegistry } from "./adapters.js";
import { executeRouteAttempt, prepareResponseRoute, SAME_ROUTE_RETRY_DELAY_MS } from "./attempt.js";
import { PLUGIN_ID, type GatewayDiagnosticEntry, type GatewayRuntimeStatus } from "./contract.js";
import { matchesToken, type ExportKeys } from "./export-keys.js";
import type { Gateways } from "./gateways.js";
import { collectGroupModelIds, defaultVirtualModel, deriveGroupProtocol, groupModelLimits, providerModelLimits } from "./groups.js";
import type { HealthTracker } from "./health.js";
import { normalizeThresholdPolicy, thresholdRouteError, type GatewayThresholdPolicy } from "./lease-policy.js";
import { assessRouteQuota } from "./pool-quota.js";
import { ToolHistory } from "./protocol-tool-history.js";
import type { QuotaTracker } from "./quota.js";
import { GatewayRouter } from "./router.js";
import { writeJsonError } from "./router-helpers.js";
import {
  cacheTtl, explicitSession, RESPONSE_CONTEXT_UNAVAILABLE, responseContextMessage, responseKey, responseParent,
  SessionAffinityStore, sessionKey,
} from "./session-affinity.js";
import { DEFAULT_LISTEN_PORT, listenPortSchema, type SettingsStore } from "./settings.js";
import { relayErrorResponse, selectModel, UPSTREAM_UNAVAILABLE } from "./upstream.js";
import type { UsageAttribution, UsageRecordInput, UsageStore } from "./usage.js";

const HOST = "127.0.0.1";
const MAX_REQUEST_BODY_BYTES = 64 * 1024 * 1024;
const portUnavailable = ({ code }: NodeJS.ErrnoException) =>
  code === "EADDRINUSE" || (process.platform === "win32" && code === "EACCES");

class RequestBodyTooLargeError extends Error {
  constructor() {
    super("The request body exceeds the 64 MiB limit.");
    this.name = "RequestBodyTooLargeError";
  }
}
const routes = new Map<string, GatewayProtocol>([
  ["/v1/chat/completions", "openai-chat"], ["/v1/responses", "openai-responses"],
  ["/v1/messages", "anthropic-messages"], ["/messages", "anthropic-messages"],
]);
const localStatus: Partial<Record<VortexErrorCode, number>> = {
  INVALID_ARGUMENT: 400, NOT_FOUND: 404, UNAUTHORIZED: 401, FORBIDDEN: 403, FAILED_PRECONDITION: 403, NOT_SUPPORTED: 501, UNAVAILABLE: 503,
};

interface Lease {
  gatewayId: string;
  protocol: GatewayProtocol;
  token: string;
  attribution: UsageAttribution;
  server: Server;
  lockedModelId?: string;
  sessionAffinityKey?: string;
  thresholdPolicy: GatewayThresholdPolicy;
}

interface Access {
  gatewayId: string;
  protocol?: GatewayProtocol;
  token: string;
  attribution: UsageAttribution;
  lockedModelId?: string;
  sessionAffinityKey?: string;
  policy?(): GatewayThresholdPolicy;
  active(): boolean;
  used?(): void;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function failure(res: ServerResponse, status: number, code: string, message: string): void {
  json(res, status, { error: { code, message } });
}

async function requestBody(req: IncomingMessage, limit = MAX_REQUEST_BODY_BYTES) {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.byteLength;
    if (totalBytes > limit) {
      chunks.length = 0;
      throw new RequestBodyTooLargeError();
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks, totalBytes).toString("utf8");
  try {
    const body: unknown = JSON.parse(raw);
    if (body && typeof body === "object" && !Array.isArray(body)) return { raw, body: body as Record<string, unknown> };
  } catch {
    // The response should identify the invalid input without echoing it.
  }
  throw invalidArgument("The request body must be a JSON object.");
}

function requestToken(req: IncomingMessage): string | undefined {
  const [authorization = [], apiKeys = []] = [req.headersDistinct.authorization, req.headersDistinct["x-api-key"]];
  const bearer = /^Bearer +(\S+)$/i.exec(authorization[0] ?? "")?.[1];
  const apiKey = apiKeys[0];
  if (authorization.length <= 1 && apiKeys.length <= 1 && (!authorization.length || bearer) &&
      (!apiKeys.length || !authorization.length || apiKey === bearer)) return bearer ?? apiKey;
}

interface LoopbackProbe {
  server: Server;
  modelId: string;
  protocol: GatewayProtocol;
  observed: boolean;
}

export class GatewayProxy {
  private server?: Server;
  private readonly listeners = new Set<Server>();
  private readonly ports = new SerialQueue();
  private readonly leases = new Map<string, Lease>();
  private readonly loopbackProbes = new Map<string, LoopbackProbe>();
  private readonly diagnostics: GatewayDiagnosticEntry[] = [];
  private readonly router: GatewayRouter;
  private readonly affinity: SessionAffinityStore;
  private readonly toolHistory = new ToolHistory();
  private readonly sameRouteRetryDelayMs: number;
  private port = 0;
  private configuredPort = DEFAULT_LISTEN_PORT;
  private inFlight = 0;

  constructor(
    private readonly gateways: Gateways,
    private readonly adapters: AdapterRegistry,
    private readonly health: HealthTracker,
    private readonly settings: SettingsStore,
    private readonly usage: UsageStore,
    private readonly quota: Pick<QuotaTracker,
      "observeHeaders" | "onInferenceSuccess" | "setCatalog" | "smartResetRank" | "peekProviderSnapshot" | "peekRouteQuota">,
    private readonly keys: ExportKeys,
    private readonly portFile: string,
    options?: { sameRouteRetryDelayMs?: number; onAffinityPersistenceError?: () => void },
  ) {
    this.sameRouteRetryDelayMs = options?.sameRouteRetryDelayMs ?? SAME_ROUTE_RETRY_DELAY_MS;
    this.affinity = new SessionAffinityStore(join(dirname(portFile), "session-affinity.json"), options?.onAffinityPersistenceError ?? (() => {}));
    this.router = new GatewayRouter(gateways, adapters, health, usage, quota, this.toolHistory, this.affinity,
      { sameRouteRetryDelayMs: this.sameRouteRetryDelayMs });
  }

  async start(): Promise<void> {
    await this.affinity.load();
    const settings = await readJsonFile<{ listenPort?: number }>(this.portFile);
    this.configuredPort = listenPortSchema.parse(settings?.listenPort ?? DEFAULT_LISTEN_PORT);
    this.server = await this.listen(this.configuredPort).catch((error: NodeJS.ErrnoException) => {
      if (!portUnavailable(error)) throw error;
      return this.listen(0);
    });
    this.port = (this.server.address() as AddressInfo).port;
  }

  private async listen(port: number) {
    const server = createServer((req, res) => { void this.serve(server, req, res); });
    await once(server.listen(port, HOST), "listening");
    this.listeners.add(server);
    server.once("close", () => this.listeners.delete(server));
    return server;
  }

  async setPort(port: number) {
    await this.saveWithPort(port, async () => undefined);
    return this.status();
  }

  saveWithPort<T>(port: number, save: () => Promise<T>): Promise<T> {
    return this.ports.run(async () => {
      if (!this.server?.listening) throw unavailable("The local gateway is not listening.");
      if (this.port === port && this.configuredPort === port) return save();
      const previous = this.server;
      const previousSettings = await readJsonFile<unknown>(this.portFile);
      const next = this.port === port ? previous : await this.listen(port).catch((error: NodeJS.ErrnoException) => {
        if (!portUnavailable(error)) throw error;
        throw failedPrecondition(error.code === "EACCES" ? "端口被系统保留，请选择其他端口。" : "端口已被占用。",
          { code: "PORT_IN_USE" });
      });
      try {
        await writeJsonAtomic(this.portFile, { listenPort: port });
        let result: T;
        try {
          result = await save();
        } catch (error) {
          try {
            if (previousSettings === undefined) await rm(this.portFile, { force: true });
            else await writeJsonAtomic(this.portFile, previousSettings);
          } catch {
            throw failedPrecondition("保存路由失败，且无法恢复原监听端口设置。");
          }
          throw error;
        }
        this.server = next;
        this.port = this.configuredPort = port;
        this.drain(previous);
        return result;
      } catch (error) {
        if (next !== previous) next.close();
        throw error;
      }
    });
  }

  private drain(server: Server) {
    if (server !== this.server && server.listening && ![...this.leases.values()].some(lease => lease.server === server)) server.close();
  }

  status(): GatewayRuntimeStatus {
    const portFallback = this.port !== this.configuredPort;
    return {
      running: this.server?.listening ?? false, host: HOST, port: this.port,
      configuredPort: this.configuredPort, actualPort: this.port, portFallback,
      ...(portFallback && { portWarning: { code: "PORT_IN_USE", message: `端口 ${this.configuredPort} 已被占用，当前使用 ${this.port}。` } }),
      activeLeases: this.leases.size, inFlight: this.inFlight,
      diagnostics: this.diagnostics.map((entry) => ({ ...entry })),
    };
  }

  private pushDiagnostic(entry: GatewayDiagnosticEntry): void {
    this.diagnostics.push(entry);
    if (this.diagnostics.length > 50) this.diagnostics.shift();
  }

  issueEndpoint(params: UsageAttribution & {
    gatewayId: string; targetId: string; protocol?: GatewayProtocol; lockedModelId?: string; sessionAffinityKey?: string; thresholdPolicy?: unknown;
  }): Promise<{ leaseId: string; endpoint: HarnessModelEndpoint; executionContext: GatewayThresholdPolicy["mode"] }> {
    const { gatewayId: id, protocol: requestedProtocol, lockedModelId: modelLock, sessionAffinityKey, thresholdPolicy: input, ...attribution } = params;
    return this.gateways.serial(id, async () => {
      const thresholdPolicy = normalizeThresholdPolicy(input);
      const lockedModelId = modelLock?.trim();
      if (lockedModelId === "" || lockedModelId === "*") throw invalidArgument("请选择网关公开的具体模型。");
      const { gateway } = await this.gateways.authorized(id);
      let protocol: GatewayProtocol;
      let models: HarnessModelEndpoint["models"];
      let defaultModelId = gateway.defaultModel;
      if (isGatewayGroup(gateway)) {
        const checked = await this.gateways.validateGroupReadyForIssue(gateway);
        protocol = requestedProtocol ?? deriveGroupProtocol(gateway, checked.byId);
        if (!getGatewayIngressProtocols(gateway).includes(protocol)) throw invalidArgument("The requested gateway protocol is not enabled.");
        if (checked.virtual || checked.models.length > 0) {
          models = checked.models.map(id => ({ id, ...groupModelLimits(gateway, checked.byId, id, protocol) }));
        }
        if (checked.virtual) defaultModelId = defaultVirtualModel(checked.models, defaultModelId);
      } else {
        protocol = requestedProtocol ?? gateway.protocol;
        if (!getGatewayIngressProtocols(gateway).includes(protocol)) throw invalidArgument("The requested gateway protocol is not enabled.");
        defaultModelId = resolveProviderModelEndpoint(gateway, undefined, protocol).endpoint.defaultModel ?? gateway.defaultModel;
        // The proxy keeps public IDs and resolves the upstream request model when routing.
        models = (gateway.endpoints ? collectProviderModels(gateway) : gateway.models)
          ?.map(({ id }) => ({ id, ...providerModelLimits(gateway, id, protocol) }));
      }
      if (lockedModelId !== undefined) {
        let model = models?.find(entry => entry.id === lockedModelId);
        if (!model && !isGatewayGroup(gateway) && collectProviderModels(gateway).some(entry => entry.id === lockedModelId)) {
          model = { id: lockedModelId, ...providerModelLimits(gateway, lockedModelId, protocol) };
        }
        if (!model) throw invalidArgument("所选模型未在此网关中公开。");
        defaultModelId = lockedModelId;
        models = [model];
      }

      const server = this.server;
      if (!server?.listening) throw unavailable("The local gateway is not listening.");

      const leaseId = randomUUID();
      const token = "hikoo-gw-" + randomBytes(24).toString("hex");
      this.leases.set(leaseId, { gatewayId: id, protocol, token, attribution, server, lockedModelId, sessionAffinityKey, thresholdPolicy });
      const version = protocol === "anthropic-messages" ? "" : "/v1";
      return {
        leaseId,
        executionContext: thresholdPolicy.mode,
        endpoint: {
          providerId: PLUGIN_ID,
          protocol,
          baseUrl: `http://${HOST}:${this.port}/g/${id}${version}`,
          apiKey: token,
          defaultModelId,
          ...(models !== undefined ? { models } : {}),
        },
      };
    });
  }

  updateLeasePolicy(updates: readonly { leaseId: string; thresholdPolicy?: unknown }[]): { updated: string[]; ignored: string[] } {
    const normalized = updates.map(({ leaseId, thresholdPolicy }) => ({ leaseId, policy: normalizeThresholdPolicy(thresholdPolicy) }));
    const updated: string[] = [], ignored: string[] = [];
    for (const { leaseId, policy } of normalized) {
      const lease = this.leases.get(leaseId);
      if (lease) {
        lease.thresholdPolicy = policy;
        updated.push(leaseId);
      } else {
        ignored.push(leaseId);
      }
    }
    return { updated, ignored };
  }

  evaluatePoolEntries(...args: Parameters<GatewayRouter["evaluatePoolEntries"]>) {
    return this.router.evaluatePoolEntries(...args);
  }

  revokeEndpoint(leaseId: string): boolean {
    const lease = this.leases.get(leaseId);
    if (!lease) return false;
    this.leases.delete(leaseId);
    this.drain(lease.server);
    return true;
  }

  revokeGateway(id: string): Promise<void> {
    for (const [leaseId, lease] of this.leases) if (lease.gatewayId === id) this.revokeEndpoint(leaseId);
    return this.router.clearGroupState(id);
  }

  async dispose(): Promise<void> {
    await this.ports.run(async () => {
      this.leases.clear();
      this.loopbackProbes.clear();
      this.server = undefined;
      await Promise.all([...this.listeners].map(server => new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      })));
      await this.affinity.flush();
    });
  }

  registerLoopbackProbe(token: string, { modelId, protocol }: Pick<LoopbackProbe, "modelId" | "protocol">) {
    const server = this.server;
    if (!server?.listening || !/^hikoo-loopback-probe-[a-f0-9]{24}$/.test(token) || this.loopbackProbes.has(token))
      throw failedPrecondition("无法启动本机回环探测。");
    const probe = { server, modelId, protocol, observed: false };
    this.loopbackProbes.set(token, probe);
    return {
      observed: () => this.server === server && server.listening && probe.observed,
      dispose: () => { if (this.loopbackProbes.get(token) === probe) this.loopbackProbes.delete(token); },
    };
  }

  private async observeLoopbackProbe(server: Server, req: IncomingMessage, protocol?: GatewayProtocol): Promise<boolean> {
    if (server !== this.server || req.socket.remoteAddress !== HOST || req.method !== "POST" || !protocol)
      return false;
    const token = requestToken(req);
    if (!token || !/^hikoo-loopback-probe-[a-f0-9]{24}$/.test(token)) return false;
    const candidate = Buffer.from(token);
    for (const [registered, probe] of this.loopbackProbes) {
      if (!matchesToken(candidate, registered) || probe.protocol !== protocol || probe.server !== server) continue;
      const { body } = await requestBody(req, 64 * 1024);
      if (server === this.server && body.model === probe.modelId && this.loopbackProbes.get(registered) === probe) {
        probe.observed = true;
        this.loopbackProbes.delete(registered);
        return true;
      }
      break;
    }
    return false;
  }

  private async authenticate(req: IncomingMessage, server: Server, id?: string): Promise<Access> {
    const token = requestToken(req);
    if (token) {
      const candidate = Buffer.from(token);
      if (id) for (const [leaseId, lease] of this.leases) {
        if (lease.server === server && lease.gatewayId === id && matchesToken(candidate, lease.token))
          return { ...lease, policy: () => lease.thresholdPolicy, active: () => this.leases.has(leaseId) };
      }
      if (server === this.server) {
        const key = await this.keys.authenticate(token);
        if (key && server === this.server && key.active()) {
          if (id && id !== key.groupId) throw forbidden("导出 Key 仅可访问所属模型组。");
          return { gatewayId: key.groupId, token, active: () => server === this.server && key.active(), used: key.used,
            attribution: { externalKeyId: key.keyId, externalKeyName: key.name } };
        }
      }
    }
    throw unauthorized("A valid local gateway token is required.");
  }

  private async models(id: string, access: Access, res: ServerResponse): Promise<void> {
    const gateway = await this.gateways.serial(id, () => this.gateways.read(id));
    if (isExternalGateway(gateway)) throw failedPrecondition("External gateways are used directly by the core.");
    if (access.protocol && !getGatewayIngressProtocols(gateway).includes(access.protocol)) {
      throw invalidArgument("The gateway protocol changed. Open a new endpoint.", { code: "PROTOCOL_MISMATCH" });
    }
    let ids: string[];
    if (isGatewayGroup(gateway)) {
      ids = gateway.virtualModels?.length
        ? collectGroupModelIds(gateway, await this.gateways.readAllGateways())
        : await this.gateways.collectGroupModels(gateway);
    } else {
      ids = collectProviderModels(gateway).map(({ id }) => id);
    }
    if (!access.active()) throw unauthorized("The local gateway token was revoked.");
    access.used?.();
    const lockedModelId = access.lockedModelId;
    json(res, 200, {
      object: "list",
      data: lockedModelId !== undefined ? (ids.includes(lockedModelId) ? [{ id: lockedModelId }] : [])
        : (access.protocol ? ids : [...new Set(ids)].sort()).map(id => ({ id, object: "model", created: 0, owned_by: PLUGIN_ID })),
    });
  }

  private async serve(server: Server, req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.inFlight++;
    const started = performance.now();
    const clientController = new AbortController();
    const onAbort = () => clientController.abort();
    const onClose = () => { if (!res.writableEnded) onAbort(); };
    req.on("aborted", onAbort);
    res.on("close", onClose);
    let diagnostic: GatewayDiagnosticEntry | undefined;
    let activeGatewayId: string | undefined;
    let quotaGeneration: symbol | undefined;
    const quotaCurrent = () => activeGatewayId !== undefined && this.gateways.quotaGeneration(activeGatewayId) === quotaGeneration;
    let activeBilling: UsageRecordInput["billing"];
    let pricingGateway: UsageRecordInput["pricingGateway"];
    let attribution: UsageAttribution | undefined;
    let usageRecorded = false;
    let finishProbe: (() => void) | undefined;
    let probeDiagnostic: GatewayDiagnosticEntry | undefined;
    const secrets: Array<string | undefined> = [];
    const safeModel = (value?: string) => value && redactSecrets(value, secrets) === value ? value : undefined;
    const usageModels = () => {
      const upstreamModel = safeModel(diagnostic?.upstreamModel);
      return { model: safeModel(diagnostic?.logicalModel) ?? upstreamModel, upstreamModel };
    };
    const recordUsage = (gatewayId: string, outcome: Pick<UsageRecordInput, "error" | "errorCode" | "httpStatus" | "usage">) =>
      this.usage.record({ ...attribution, gatewayId, billing: activeBilling, ...usageModels(), ...outcome,
        protocol: diagnostic?.upstreamProtocol ?? diagnostic?.protocol, durationMs: performance.now() - started, secrets, pricingGateway });

    try {
      const url = new URL(req.url ?? "/", `http://${HOST}`);
      const route = /^\/g\/([a-z0-9][a-z0-9-]{0,63})(\/.*)$/.exec(url.pathname);
      const path = route?.[2] ?? url.pathname;
      if (!route && path !== "/v1/models" && !routes.has(path)) throw notFound("Unknown gateway route.");
      const protocol = routes.get(path);
      if (!route && this.loopbackProbes.size && await this.observeLoopbackProbe(server, req, protocol)) {
        failure(res, 401, "UNAUTHORIZED", "This probe credential cannot be used for inference.");
        return;
      }
      const access = await this.authenticate(req, server, route?.[1]), { gatewayId: id } = access;
      secrets.push(access.token);
      attribution = access.attribution;
      if (req.method === "GET" && path === "/v1/models") {
        await this.models(id, access, res);
        return;
      }
      if (req.method !== "POST" || !protocol) throw notFound("Unknown gateway route.");
      if (access.protocol && protocol !== access.protocol) {
        throw invalidArgument("The request route requires a different model protocol.", { code: "PROTOCOL_MISMATCH" });
      }

      let { raw, body } = await requestBody(req);
      const lockedModelId = access.lockedModelId;
      if (lockedModelId !== undefined) {
        const model = body.model;
        const trimmed = typeof model === "string" ? model.trim() : model;
        if (trimmed !== undefined && trimmed !== "" && trimmed !== lockedModelId) {
          throw invalidArgument(`当前网关端点已锁定模型「${lockedModelId}」，不允许调用其他模型。`, { code: "GATEWAY_LEASE_MODEL_LOCKED" });
        }
        if (model !== lockedModelId) {
          body.model = lockedModelId;
          raw = JSON.stringify(body);
        }
      }
      const { gateway: savedGateway, apiKey, proxy, refreshAccessToken, generation } = await this.gateways.serial(id, async () => {
        if (!access.active()) throw unauthorized("The local gateway token was revoked.");
        const authorized = await this.gateways.authorized(id);
        if (!isGatewayGroup(authorized.gateway)) {
          authorized.proxy ??= await this.settings.resolveEffectiveProxy(authorized.gateway);
        }
        return { ...authorized, generation: this.gateways.quotaGeneration(id) };
      });
      if (!access.active()) throw unauthorized("The local gateway token was revoked.");
      clientController.signal.throwIfAborted();
      if (!getGatewayIngressProtocols(savedGateway).includes(protocol)) {
        throw invalidArgument("The gateway protocol changed. Open a new endpoint.", { code: "PROTOCOL_MISMATCH" });
      }
      access.used?.();

      const claimProbe = (logicalModel?: string) => {
        const keyId = access.attribution?.externalKeyId;
        if (!keyId || server !== this.server || req.socket.remoteAddress !== HOST) return;
        const complete = this.keys.claimProbe(started, keyId, protocol, path, safeModel(logicalModel));
        if (!complete) return;
        finishProbe = () => {
          const status = res.headersSent ? res.statusCode : undefined;
          const connected = access.active() && res.writableEnded && !clientController.signal.aborted &&
            status !== undefined && status >= 200 && status < 300 && !!probeDiagnostic && !probeDiagnostic.errorCode;
          complete({ connected, status, errorKind: connected ? "none" : status === 401 || status === 403 ? "auth"
            : status === 404 ? "model" : status === 429 ? "rate_limited" : "upstream" });
        };
      };
      if (isGatewayGroup(savedGateway)) {
        const requested = typeof body.model === "string" ? body.model.trim() : "";
        const { virtualModels, defaultModel } = savedGateway;
        claimProbe(requested || (virtualModels?.length
          ? defaultVirtualModel(virtualModels.filter(model => model.exposed !== false).map(model => model.id), defaultModel)
          : defaultModel));
        await this.router.routeGroupRequest({
          group: savedGateway,
          protocol,
          search: url.search,
          rawBody: raw,
          body,
          req,
          res,
          leaseToken: access.token,
          attribution,
          startedAt: started,
          isLeaseActive: access.active,
          policy: access.policy ?? normalizeThresholdPolicy,
          lockedModelId,
          sessionAffinityKey: access.sessionAffinityKey,
          clientSignal: clientController.signal,
          recordDiagnostic: (entry) => {
            probeDiagnostic = { ...entry, ts: new Date().toISOString(), latencyMs: Math.round(performance.now() - started) };
            this.pushDiagnostic(probeDiagnostic);
          },
        });
        return;
      }

      const requestedModel = typeof body.model === "string" ? body.model : undefined;
      if (lockedModelId !== undefined && !collectProviderModels(savedGateway).some(model => model.id === lockedModelId)) {
        failure(res, 404, "GATEWAY_MODEL_NOT_SUPPORTED", "租约锁定的模型已不在该网关中公开。");
        return;
      }
      const { endpoint } = resolveProviderModelEndpoint(savedGateway, requestedModel, protocol);
      const gateway = projectProviderEndpoint(savedGateway, endpoint.protocol);
      activeGatewayId = id;
      quotaGeneration = generation;
      activeBilling = gateway.authMode === "subscription" ? "subscription" : "api";
      pricingGateway = gateway;
      secrets.push(apiKey, ...proxyCredentialSecrets(proxy));
      const model = body.model === undefined || typeof body.model === "string" ? selectModel(gateway, requestedModel) : undefined;
      claimProbe(model?.logicalModel);
      const previousResponseId = responseParent(protocol, body);
      const explicit = protocol === "openai-responses" ? explicitSession(req, body) : undefined;
      const chain = protocol === "openai-responses"
        ? this.affinity.chain(id, previousResponseId, model?.logicalModel, access.sessionAffinityKey, explicit, undefined, access.token)
        : undefined;
      const responseRoute = prepareResponseRoute(chain, gateway, protocol, url.search, model?.upstreamModel, quotaCurrent);
      const anchor = chain && access.sessionAffinityKey !== undefined ? sessionKey(model?.logicalModel, access.sessionAffinityKey) : undefined;
      const affinityKey = explicit === undefined ? anchor : sessionKey(model?.logicalModel, explicit);
      const binding = this.affinity.hotBinding(id, affinityKey);
      const invalidParent = responseRoute !== undefined && !responseRoute.valid();
      if (invalidParent && (chain?.findParent() || !this.affinity.hotBinding(id, anchor ?? affinityKey))) {
        failure(res, 400, RESPONSE_CONTEXT_UNAVAILABLE, responseContextMessage);
        return;
      }
      const now = Date.now();
      const decision = this.health.evaluateRoute(id, now, model?.upstreamModel);
      const forcedProbe = decision.state !== "healthy";
      const policy = access.policy?.();
      if (policy?.enabled && policy.mode === "enforced") {
        const snapshot = this.quota.peekRouteQuota(savedGateway, now);
        const assessment = snapshot && assessRouteQuota(snapshot, decision, policy, now);
        const previous = assessment?.hardReached ? previousResponseId : undefined;
        if (assessment && (previous || (assessment.thresholdBlocked && !invalidParent))) {
          const { status, code, message, reason } = thresholdRouteError(previous);
          writeJsonError(res, status, code, message, { reason,
            retryAfterSec: assessment.unblockAt === undefined ? undefined : Math.ceil((assessment.unblockAt - now) / 1_000) });
          return;
        }
      }
      if (invalidParent) {
        failure(res, 400, RESPONSE_CONTEXT_UNAVAILABLE, responseContextMessage);
        return;
      }
      const canRemember = () => !clientController.signal.aborted && access.active() && quotaCurrent();
      const rememberResponse = (responseId: string, bridged: boolean) => {
        if (canRemember()) responseRoute?.remember(responseId, bridged, affinityKey ?? responseKey(model?.logicalModel, responseId));
      };
      const recordSingleDiagnostic = (entry: Omit<GatewayDiagnosticEntry, "ts" | "latencyMs">) => {
        diagnostic = { ...entry, ts: new Date().toISOString(), latencyMs: Math.round(performance.now() - started) };
        probeDiagnostic = diagnostic;
      };

      const result = await executeRouteAttempt({
        provider: gateway,
        toolHistory: this.toolHistory,
        sessionScope: access.attribution.externalKeyId ?? access.token,
        savedProvider: savedGateway,
        clientProtocol: protocol,
        search: url.search,
        body,
        rawBody: raw,
        req,
        res,
        clientSignal: clientController.signal,
        isLeaseActive: access.active,
        apiKey,
        proxy,
        refreshAccessToken,
        quotaGeneration: generation,
        quotaCurrent,
        secrets,
        logicalModel: model?.logicalModel,
        upstreamModel: model?.upstreamModel,
        declaredMaxOutputTokens: model?.declaredMaxOutputTokens,
        timeoutMs: gateway.timeoutMs ?? 120_000,
        waitForBody: false,
        forcedProbe,
        sameRouteRetryDelayMs: this.sameRouteRetryDelayMs,
        responseRoute,
        rememberResponseId: responseRoute && (id => rememberResponse(id, false)),
        rememberBridgedResponseId: responseRoute && (id => rememberResponse(id, true)),
        onResponseStart: affinityKey === undefined ? undefined : () => {
          if (canRemember()) this.affinity.bind(id, affinityKey, anchor, binding, {
            gatewayId: id, lastTurnAtMs: Date.now(), protocol,
            cacheTtlMs: cacheTtl(gateway, [model?.logicalModel, model?.upstreamModel], body),
          });
        },
        attribution,
        startedAt: started,
        adapters: this.adapters,
        health: this.health,
        quota: this.quota,
      });

      if (result.kind === "completed" || result.kind === "aborted") {
        recordSingleDiagnostic(result.diagEntry);
        this.usage.record({ ...result.usageOutcome, durationMs: performance.now() - started, secrets });
        usageRecorded = true;
        return;
      }
      if (result.kind === "redirect") {
        recordSingleDiagnostic({ ...result.diagBase, httpStatus: result.httpStatus, errorCode: result.code });
        this.usage.record({ ...result.usageOutcome, durationMs: performance.now() - started, secrets });
        usageRecorded = true;
        failure(res, 502, result.code, result.message);
        return;
      }
      if (result.kind === "http_error") {
        recordSingleDiagnostic({ ...result.diagBase, httpStatus: result.upstream.status, errorCode: result.code });
        try {
          await relayErrorResponse(result.upstream, result.errRead, res, result.responseSecrets, result.clientProtocol);
        } finally {
          this.usage.record({ ...result.usageOutcome, durationMs: performance.now() - started, secrets });
          usageRecorded = true;
        }
        return;
      }
      recordSingleDiagnostic({ ...result.diagBase, httpStatus: result.status, errorCode: result.code });
      if (!(result.kind === "auth_local" && result.skipUsage)) {
        this.usage.record({ ...result.usageOutcome, durationMs: performance.now() - started, secrets });
      }
      usageRecorded = true;
      if (!res.headersSent && !res.destroyed) {
        failure(res, result.status, result.code, redactSecrets(result.message, secrets));
      }
    } catch (error) {
      const aborted = clientController.signal.aborted;
      const tooLarge = error instanceof RequestBodyTooLargeError;
      const local = isVortexError(error) ? error : undefined;
      const status = tooLarge ? 413 : local ? localStatus[local.code] ?? 500 : 502;
      const code = tooLarge
        ? "GATEWAY_REQUEST_TOO_LARGE"
        : local
          ? String(local.details?.code ?? local.code)
          : aborted ? "GATEWAY_CLIENT_DISCONNECTED" : UPSTREAM_UNAVAILABLE;
      if (diagnostic && !diagnostic.errorCode) diagnostic.errorCode = code;
      if (activeGatewayId && !usageRecorded) {
        recordUsage(activeGatewayId, { error: !aborted, errorCode: code, httpStatus: diagnostic?.httpStatus ?? status });
      }
      if (!res.headersSent && !res.destroyed) {
        const message = tooLarge ? error.message : "Unable to complete the upstream request.";
        if (tooLarge) res.setHeader("connection", "close");
        failure(res, status, code, redactSecrets(local?.message ?? message, secrets));
      } else if (!res.writableEnded && !res.destroyed) {
        res.destroy();
      }
    } finally {
      req.off("aborted", onAbort);
      res.off("close", onClose);
      if (diagnostic) {
        diagnostic.logicalModel = safeModel(diagnostic.logicalModel);
        diagnostic.upstreamModel = safeModel(diagnostic.upstreamModel);
        diagnostic.latencyMs = Math.round(performance.now() - started);
        this.pushDiagnostic(diagnostic);
      }
      this.inFlight--;
      finishProbe?.();
    }
  }
}
