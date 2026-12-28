import { randomUUID } from "node:crypto";
import { appendFile, chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isLocalUsageFree, USAGE_RETENTION_DAYS } from "@hikoo-core/ai-law-contracts";
import { isProviderGateway } from "@hikoo-core/ai-scroll-spec";
import { SerialQueue } from "@hikoo-core/ai-tide-core";
import { redactSecrets } from "./adapter-http.js";
import type { GatewayUsageErrorKind, GatewayUsageLedgerEntry } from "./contract.js";
import { hasCoreTokens, nonNegInt, normalizeTokenUsage } from "./usage-peek.js";
import type { UsageRecordInput } from "./usage.js";

const LIMIT = 3_000;

export interface StoredUsageEntry extends GatewayUsageLedgerEntry {
  usageKnown?: true;
  hasCacheRead?: true;
  hasCacheWrite?: true;
  localFree?: boolean;
}

export const entryInputTokens = (entry: GatewayUsageLedgerEntry) =>
  entry.freshInputTokens + entry.cacheReadTokens + entry.cacheWriteTokens;
export const entryOutputTokens = (entry: GatewayUsageLedgerEntry) => entry.visibleOutputTokens + entry.reasoningTokens;

function measured(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function errorKind(status?: number, code?: string): GatewayUsageErrorKind {
  if (status === 429) return "429";
  if (code === "GATEWAY_UPSTREAM_TIMEOUT") return "timeout";
  if (code === "GATEWAY_UPSTREAM_UNAVAILABLE" || code === "PROXY_AUTH_FAILED") return "network";
  return status !== undefined && status >= 500 ? "5xx" : "other";
}

export function createUsageEntry(
  input: Omit<UsageRecordInput, "gatewayId"> & { gatewayId?: string },
  now: Date, id: string = randomUUID(),
): StoredUsageEntry {
  const usage = normalizeTokenUsage(input.usage);
  const known = hasCoreTokens(usage);
  const text = (value: unknown, max = 160) => typeof value === "string"
    ? redactSecrets(value, input.secrets ?? []).trim().slice(0, max) || undefined : undefined;
  const dt = measured(input.durationMs);
  const ttftMs = measured(input.ttftMs);
  const httpStatus = nonNegInt(input.httpStatus);
  const errorCode = text(input.errorCode, 96);
  const billing = input.accountId !== undefined ? "subscription" : input.billing;
  const protocol = input.protocol === "openai-chat" || input.protocol === "openai-responses" || input.protocol === "anthropic-messages"
    ? input.protocol : undefined;
  const gateway = input.pricingGateway;
  const localFree = typeof input.localFree === "boolean" ? input.localFree
    : gateway && isProviderGateway(gateway) ? isLocalUsageFree(gateway, input.upstreamModel ?? input.model) : undefined;
  return {
    id, ts: now.toISOString(), source: "gateway",
    gatewayId: text(input.gatewayId), groupId: text(input.groupId), targetId: text(input.targetId),
    externalKeyId: text(input.externalKeyId), externalKeyName: text(input.externalKeyName),
    accountId: text(input.accountId), accountLabel: text(input.accountLabel),
    identityId: text(input.identityId), workspaceId: text(input.workspaceId), memberId: text(input.memberId),
    secretaryId: text(input.secretaryId), recordId: text(input.recordId, 256),
    workspacePath: text(input.workspacePath, 1024), protocol,
    model: text(input.model) ?? "(unknown)", upstreamModel: text(input.upstreamModel),
    billing: billing === "subscription" || billing === "api" ? billing : undefined,
    ...(localFree !== undefined && { localFree }),
    httpStatus, error: input.error === true, errorKind: input.error ? errorKind(httpStatus, errorCode) : undefined,
    errorCode, failoverAttempts: nonNegInt(input.failoverAttempts) || undefined, failoverSaved: input.failoverSaved || undefined,
    freshInputTokens: known ? usage.freshInputTokens ?? 0 : 0,
    cacheReadTokens: known ? usage.cacheReadTokens ?? 0 : 0,
    cacheWriteTokens: known ? usage.cacheWriteTokens ?? 0 : 0,
    visibleOutputTokens: known ? usage.visibleOutputTokens ?? 0 : 0,
    reasoningTokens: known ? usage.reasoningTokens ?? 0 : 0,
    totalTokens: known ? usage.inputTokens + usage.outputTokens : 0,
    estimatedCostUsd: null, ttftMs, durationMs: dt,
    ...(known && {
      usageKnown: true,
      ...(usage.cacheReadTokens !== undefined && { hasCacheRead: true }),
      ...(usage.cacheWriteTokens !== undefined && { hasCacheWrite: true }),
      ...(dt !== undefined && { tps: usage.outputTokens * 1000 / Math.max(dt - (ttftMs ?? 0), 1) }),
    }),
  };
}

function restoreUsageEntry(value: unknown): StoredUsageEntry | undefined {
  const row = value as StoredUsageEntry | undefined;
  if (!row || row.source !== "gateway" || typeof row.id !== "string" || typeof row.model !== "string" || typeof row.ts !== "string") return;
  const ts = new Date(row.ts);
  if (!Number.isFinite(ts.getTime())) return;
  const entry = createUsageEntry({
    ...row, usage: row.usageKnown === true ? {
      freshInputTokens: nonNegInt(row.freshInputTokens) ?? 0,
      cacheReadTokens: row.hasCacheRead ? nonNegInt(row.cacheReadTokens) : undefined,
      cacheWriteTokens: row.hasCacheWrite ? nonNegInt(row.cacheWriteTokens) : undefined,
      visibleOutputTokens: nonNegInt(row.visibleOutputTokens) ?? 0,
      reasoningTokens: nonNegInt(row.reasoningTokens),
    } : undefined,
  }, ts, row.id.slice(0, 160));
  entry.estimatedCostUsd = measured(row.estimatedCostUsd) ?? null;
  return entry;
}

function readEntry(line: string): StoredUsageEntry | undefined {
  try {
    return restoreUsageEntry(JSON.parse(line));
  } catch { /* A truncated or invalid record is skipped. */ }
}

export class UsageLedger {
  private readonly file: string;
  private readonly queue = new SerialQueue();
  private records: StoredUsageEntry[] = [];
  private pending: StoredUsageEntry[] = [];
  private diskCount = 0;
  private rewrite = false;
  private scheduled = false;

  constructor(dataDir: string) { this.file = join(dataDir, "usage-ledger.jsonl"); }

  async load(): Promise<void> {
    const text = await readFile(this.file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (text === undefined) return;
    await chmod(this.file, 0o600);
    const lines = text.trimEnd().split("\n").filter(Boolean);
    const newest: StoredUsageEntry[] = [];
    let sawInvalid = false;
    for (let i = lines.length - 1; i >= 0 && newest.length < LIMIT; i--) {
      const entry = readEntry(lines[i]);
      if (entry) newest.push(entry);
      else sawInvalid = true;
    }
    this.records = newest.reverse();
    this.diskCount = lines.length;
    if (sawInvalid || this.records.length !== lines.length || text.length > 0 && !text.endsWith("\n")) {
      this.rewrite = true;
    }
    await this.flush();
  }

  entries(): readonly StoredUsageEntry[] { return this.records; }

  record(entry: StoredUsageEntry): void {
    this.records.push(entry);
    if (this.records.length > LIMIT) this.records.shift();
    this.pending.push(entry);
    if (!this.scheduled) {
      this.scheduled = true;
      void this.queue.run(async () => {
        this.scheduled = false;
        await this.flush();
      }).catch(() => undefined);
    }
  }

  async reset(gatewayId?: string): Promise<void> {
    this.records = gatewayId ? this.records.filter(row => row.gatewayId !== gatewayId && row.groupId !== gatewayId) : [];
    this.pending = [];
    this.rewrite = true;
    await this.queue.run(() => this.flush());
  }

  async dispose(): Promise<void> {
    await this.queue.run(() => {
      this.rewrite ||= this.diskCount + this.pending.length > LIMIT;
      return this.flush();
    });
  }

  private async flush(): Promise<void> {
    const now = new Date();
    const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1 - USAGE_RETENTION_DAYS).toISOString();
    const retained = this.records.filter(record => record.ts >= from);
    if (retained.length !== this.records.length) {
      this.records = retained;
      this.rewrite = true;
    }
    if (this.pending.length === 0 && !this.rewrite) return;
    // A full ledger may grow to twice the limit, so that not every further request rewrites the whole file.
    const atomic = this.rewrite || this.diskCount + this.pending.length > LIMIT * 2;
    const batch = atomic ? [...this.records] : this.pending;
    this.pending = [];
    this.rewrite = false;
    const jsonl = batch.map(entry => JSON.stringify(entry) + "\n").join("");
    try {
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      if (atomic) {
        const temp = this.file + "." + randomUUID() + ".tmp";
        try {
          await writeFile(temp, jsonl, { flag: "wx", mode: 0o600 });
          await rename(temp, this.file);
        } finally { await rm(temp, { force: true }); }
      } else await appendFile(this.file, jsonl, { mode: 0o600 });
      this.diskCount = atomic ? batch.length : this.diskCount + batch.length;
    } catch (error) {
      this.rewrite = true;
      throw error;
    }
  }
}
