import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { normalizeModelFamilyBucket } from "@hikoo-core/ai-law-contracts";
import { GATEWAY_PROTOCOL_ORDER, type GatewayProtocol, type ProviderGateway } from "@hikoo-core/ai-scroll-spec";
import { readJsonFile, SerialQueue, writeJsonAtomic, z } from "@hikoo-core/ai-tide-core";
import { OPENCODE_SESSION_HEADER, usesOpenCodeGoQuota } from "./contract.js";

const RESPONSE_LINK_LIMIT = 500;
const RENEWAL_FLUSH_MS = 1_000;
const SHORT_TTL_MS = 300_000;
const LONG_TTL_MS = 3_600_000;

const bindingSchema = z.object({
  gatewayId: z.string(),
  lastTurnAtMs: z.number(),
  cacheTtlMs: z.union([z.literal(SHORT_TTL_MS), z.literal(LONG_TTL_MS)]),
  protocol: z.enum(GATEWAY_PROTOCOL_ORDER),
});
const responseLinkSchema = z.object({
  gatewayId: z.string(),
  logicalModel: z.string().optional(),
  upstreamModel: z.string().optional(),
  affinityKey: z.string(),
  bridged: z.boolean(),
  destination: z.string().optional(),
  scope: z.string().optional(),
});
const fileSchema = z.object({
  specVersion: z.literal("1"),
  sessions: z.record(z.string(), bindingSchema),
  responses: z.record(z.string(), responseLinkSchema),
  rrCursors: z.record(z.string(), z.number().int().nonnegative()).default({}),
});

export type SessionBinding = z.infer<typeof bindingSchema>;
export type ResponseLink = z.infer<typeof responseLinkSchema>;
export interface ResponseChain {
  parent?: string;
  findParent(): ResponseLink | undefined;
  remember(responseId: string, link: Omit<ResponseLink, "scope" | "logicalModel">): void;
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export const groupAffinityKey = (groupId: string, key: string) => `${groupId}\0${key}`;
export const sessionKey = (model: string | undefined, value: string) => hash(JSON.stringify([model, "session", value]));
export const responseKey = (model: string | undefined, id: string) => hash(JSON.stringify([model, "response", id]));
export const RESPONSE_CONTEXT_UNAVAILABLE = "GATEWAY_RESPONSE_CONTEXT_UNAVAILABLE";
export const responseContextMessage = "该回应没有可续接的供应商上下文，请提交完整对话。";

export class SessionAffinityStore {
  private readonly sessions = new Map<string, SessionBinding>();
  private readonly responses = new Map<string, ResponseLink>();
  private readonly cursors = new Map<string, number>();
  private readonly writes = new SerialQueue();
  private renewalTimer?: NodeJS.Timeout;
  private dirty = false;

  constructor(private readonly file: string, private readonly onError: () => void) {}

  async load(): Promise<void> {
    try {
      const raw = await readJsonFile(this.file);
      if (raw === undefined) return;
      const { sessions, responses, rrCursors } = fileSchema.parse(raw);
      const now = Date.now();
      for (const [key, binding] of Object.entries(sessions)) {
        if (now < binding.lastTurnAtMs + binding.cacheTtlMs) this.sessions.set(key, binding);
      }
      for (const [key, link] of Object.entries(responses).slice(-RESPONSE_LINK_LIMIT)) this.responses.set(key, link);
      for (const [key, cursor] of Object.entries(rrCursors)) this.cursors.set(key, cursor);
    } catch {
      this.onError();
    }
  }

  hotBinding(groupId: string, key: string | undefined, now = Date.now()): SessionBinding | undefined {
    const binding = key === undefined ? undefined : this.sessions.get(groupAffinityKey(groupId, key));
    return binding && now < binding.lastTurnAtMs + binding.cacheTtlMs ? binding : undefined;
  }

  bind(
    groupId: string, key: string, alias: string | undefined, expected: SessionBinding | undefined,
    next: SessionBinding, cursorKey?: string,
  ): void {
    const fullKey = groupAffinityKey(groupId, key);
    const current = this.hotBinding(groupId, key, next.lastTurnAtMs);
    if (current && current !== expected) return;

    const renewed = current?.gatewayId === next.gatewayId && current.protocol === next.protocol;
    const pinChanged = !renewed || current.cacheTtlMs !== next.cacheTtlMs;
    const binding = renewed ? Object.assign(current, next) : next;
    const aliasKey = alias !== undefined && alias !== key ? groupAffinityKey(groupId, alias) : undefined;
    const aliasChanged = aliasKey !== undefined && this.sessions.get(aliasKey) !== binding;
    this.sessions.set(fullKey, binding);
    if (aliasKey !== undefined) this.sessions.set(aliasKey, binding);
    if (!renewed) {
      for (const [id, entry] of this.sessions) {
        if (entry !== binding && next.lastTurnAtMs >= entry.lastTurnAtMs + entry.cacheTtlMs) this.sessions.delete(id);
      }
    }
    // A hot binding can keep its route while only the last-turn timestamp needs flushing.
    if (cursorKey !== undefined) this.advanceCursor(cursorKey);
    else this.changed(pinChanged || aliasChanged);
  }

  cursor(key: string): number {
    return this.cursors.get(key) ?? 0;
  }

  advanceCursor(key: string): void {
    this.cursors.set(key, (this.cursor(key) + 1) % 1_000_000);
    this.changed(true);
  }

  chain(
    groupId: string, parent: string | undefined, model: string | undefined,
    leaseAnchor: string | undefined, explicit: string | undefined, externalKeyId: string | undefined, leaseToken: string,
  ): ResponseChain {
    const session = leaseAnchor ?? explicit;
    const scope = externalKeyId !== undefined ? hash(JSON.stringify(["export", externalKeyId, explicit]))
      : session !== undefined ? hash(JSON.stringify(["session", session])) : hash(JSON.stringify(["lease", leaseToken]));
    const findParent = () => parent === undefined ? undefined : this.response(groupId, parent, scope, model);
    return {
      parent,
      findParent,
      remember: (id, link) => this.linkResponse(groupId, id, {
        ...link, scope, logicalModel: model ?? findParent()?.logicalModel,
      }),
    };
  }

  response(groupId: string, responseId: string, scope?: string, model?: string): ResponseLink | undefined {
    const prefix = groupAffinityKey(groupId, hash(responseId));
    let match: ResponseLink | undefined;
    for (const [key, link] of this.responses) {
      if (key !== prefix && !key.startsWith(prefix + "\0")) continue;
      if (link.scope !== scope || (model !== undefined && link.logicalModel !== model)) continue;
      if (match) return undefined;
      match = link;
    }
    return match;
  }

  linkResponse(groupId: string, responseId: string, link: ResponseLink): void {
    const key = groupAffinityKey(groupId, hash(responseId)) + "\0" +
      hash(JSON.stringify([link.scope, link.logicalModel, link.gatewayId, link.upstreamModel, link.destination, link.bridged]));
    this.responses.set(key, link);
    if (this.responses.size > RESPONSE_LINK_LIMIT) this.responses.delete(this.responses.keys().next().value!);
    this.changed(true);
  }

  async clearGateway(id: string): Promise<void> {
    const prefix = id + "\0";
    for (const entries of [this.sessions, this.responses]) {
      for (const [key, entry] of entries) {
        if (key.startsWith(prefix) || entry.gatewayId === id) {
          entries.delete(key);
          this.dirty = true;
        }
      }
    }
    for (const key of this.cursors.keys()) {
      if (key.startsWith(prefix)) {
        this.cursors.delete(key);
        this.dirty = true;
      }
    }
    await this.flush();
  }

  private changed(immediate: boolean): void {
    this.dirty = true;
    const save = () => { void this.flush().catch(this.onError); };
    if (immediate) save();
    else if (!this.renewalTimer) {
      this.renewalTimer = setTimeout(save, RENEWAL_FLUSH_MS);
      this.renewalTimer.unref();
    }
  }

  flush(): Promise<void> {
    clearTimeout(this.renewalTimer);
    this.renewalTimer = undefined;
    return this.writes.run(async () => {
      if (!this.dirty) return;
      this.dirty = false;
      try {
        await writeJsonAtomic(this.file, {
          specVersion: "1",
          sessions: Object.fromEntries(this.sessions),
          responses: Object.fromEntries(this.responses),
          rrCursors: Object.fromEntries(this.cursors),
        }, { compact: true });
      } catch (error) {
        this.dirty = true;
        throw error;
      }
    });
  }
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function metadataSession(body: Record<string, unknown>): string | undefined {
  const userId = nonEmpty(record(body.metadata)?.user_id);
  if (!userId) return;
  if (userId.startsWith("{")) {
    try { return nonEmpty(record(JSON.parse(userId))?.session_id); } catch { return; }
  }
  return nonEmpty(/(?:^|_)session_(.+)$/.exec(userId)?.[1]);
}

export function explicitSession(req: IncomingMessage, body: Record<string, unknown>): string | undefined {
  return nonEmpty(req.headers[OPENCODE_SESSION_HEADER]) ?? nonEmpty(req.headers["x-hikoo-session"]) ??
    nonEmpty(req.headers["x-claude-code-session-id"]) ?? nonEmpty(body.prompt_cache_key) ?? metadataSession(body);
}

export function externalSessionKey(
  keyId: string, model: string | undefined, body: Record<string, unknown>,
): string {
  const turns = Array.isArray(body.messages) ? body.messages : Array.isArray(body.input) ? body.input : [];
  const system = [];
  let user: unknown = typeof body.input === "string" ? body.input : undefined;
  for (const turn of turns) {
    const message = record(turn);
    if (message?.role === "user") { user = message.content; break; }
    if (message?.role === "system" || message?.role === "developer") system.push(message.content);
  }
  const anchor = JSON.stringify([body.system, body.instructions, system, user]);
  return hash(`${keyId}\0${model ?? ""}\0${anchor}`);
}

export function responseParent(protocol: GatewayProtocol, body: Record<string, unknown>): string | undefined {
  return protocol === "openai-responses" ? nonEmpty(body.previous_response_id) : undefined;
}

export function cacheTtl(
  gateway: ProviderGateway, models: readonly (string | undefined)[], body: Record<string, unknown>,
): SessionBinding["cacheTtlMs"] {
  const families = models.map(normalizeModelFamilyBucket);
  if (gateway.adapter === "google-gemini" || families.includes("gemini")) return SHORT_TTL_MS;
  if (families.includes("openai") || families.includes("deepseek") || usesOpenCodeGoQuota(gateway) ||
      gateway.adapter === "openai" || gateway.adapter === "azure-openai" || gateway.adapter === "deepseek" ||
      ["api.openai.com", "chatgpt.com", "api.deepseek.com"].includes(new URL(gateway.upstreamUrl).hostname)) return LONG_TTL_MS;
  if (gateway.protocol !== "anthropic-messages") return SHORT_TTL_MS;
  const wantsHour = (value: unknown) => record(record(value)?.cache_control)?.ttl === "1h";
  const hasHour = (value: unknown) => Array.isArray(value) && value.some(wantsHour);
  return wantsHour(body) || hasHour(body.system) || hasHour(body.tools) ||
    (Array.isArray(body.messages) && body.messages.some(message => hasHour(record(message)?.content)))
    ? LONG_TTL_MS : SHORT_TTL_MS;
}
