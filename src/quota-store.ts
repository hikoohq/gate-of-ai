import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  classifyQuotaState, isPeriodicQuotaWindow, isSubscriptionTimestamp, isValidQuotaBucket, quotaWindowSeriesKey, recordQuotaSnapshotSamples, sanitizeQuotaSampleHistory,
} from "@hikoo-core/ai-law-contracts";
import { gatewayDestinationDigest, type ProviderGateway } from "@hikoo-core/ai-scroll-spec";
import { redactLogText, redactSecrets, SerialQueue, hikooIdSchema, writeJsonAtomic, z } from "@hikoo-core/ai-tide-core";
import type { GatewayListItem, GatewayQuotaSnapshot } from "./contract.js";
import { isIsoTimestamp, isWindowActive, SHORT_WINDOW_KEYS } from "./quota-headers.js";

type Secrets = ReadonlyArray<string | undefined>;
const quotaUnit = z.enum(["usd", "cny", "credits", "requests", "tokens", "percent"]);
const quotaAmount = z.number().finite().nonnegative();
const quotaReset = z.string().refine(isIsoTimestamp);
const quotaWindow = z.object({
  key: z.string().trim().min(1),
  status: z.enum(["low", "exhausted"]).optional(),
  usedPercent: quotaAmount.max(100).optional(),
  remaining: quotaAmount.optional(),
  limit: quotaAmount.optional(),
  unit: quotaUnit.optional(),
  resetsAt: quotaReset.optional(),
  group: z.string().regex(/^[a-z0-9-]{1,32}$/).optional(),
  bucket: z.string().refine(isValidQuotaBucket).optional(),
  windowMinutes: z.number().positive().optional(),
});
export const quotaValuesSchema = z.object({
  state: z.enum(["ok", "low", "exhausted", "unknown", "unsupported"]),
  planLabel: z.string().trim().min(1).max(64).optional().catch(undefined),
  subscriptionExpiresAt: z.string().refine(isSubscriptionTimestamp).optional().catch(undefined),
  paidCreditsAvailable: z.literal(true).optional().catch(undefined),
  paidCreditsFallback: z.boolean().optional(),
  spendControlReached: z.boolean().optional(),
  unit: quotaUnit.optional(),
  remaining: quotaAmount.optional(),
  limit: quotaAmount.optional(),
  resetsAt: quotaReset.optional(),
  errorKind: z.enum(["auth", "retired", "parse", "transient"]).optional(),
  balanceBreakdown: z.array(z.object({
    label: z.string().max(64), amount: z.number(), unit: quotaUnit,
    kind: z.enum(["cash", "grant", "credits", "key-limit", "account-credits"]).optional(),
  })).max(8).optional(),
  windows: z.array(quotaWindow).max(16).optional(),
  message: z.string().optional(),
});

const snapshotSchema = quotaValuesSchema.extend({
  source: z.enum(["adapter-query", "response-header"]),
  scope: z.literal("gateway"), scopeId: hikooIdSchema, gatewayId: hikooIdSchema,
  checkedAt: quotaReset,
  consoleUrl: z.string().optional(),
  windows: z.array(quotaWindow).optional(),
  sampleHistory: z.unknown().optional(),
});
const entrySchema = z.object({
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  snapshot: z.unknown().optional(),
  headerSnapshot: z.unknown().optional(),
});
const fileSchema = z.object({ version: z.literal(1), entries: z.record(z.string(), z.unknown()) });

interface QuotaEntry {
  fingerprint: string;
  snapshot?: GatewayQuotaSnapshot;
  headerSnapshot?: GatewayQuotaSnapshot;
}

export function quotaFingerprint(gateway: (ProviderGateway & { diskDigest?: string }) | Pick<GatewayListItem, "diskDigest" | "adapter">): string {
  const digest = gateway.diskDigest ?? gatewayDestinationDigest(gateway as ProviderGateway);
  return createHash("sha256").update(JSON.stringify([digest, gateway.adapter ?? ""])).digest("hex");
}

export function skipsAutomaticQuota(snapshot?: GatewayQuotaSnapshot): boolean {
  return snapshot?.state === "unsupported" || snapshot?.errorKind === "retired" || snapshot?.errorKind === "auth";
}

export function cleanText(text: string, secrets: Secrets = []): string {
  return redactLogText(redactSecrets(text, secrets))
    .replace(/\bsk-(?:proj-|ant-|or-v1-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]")
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").trim();
}

export function safeQuotaWindows(windows: GatewayQuotaSnapshot["windows"], secrets?: Secrets): GatewayQuotaSnapshot["windows"] {
  return windows?.filter(({ key, bucket, group }) =>
    cleanText(key, secrets) === key && (!bucket || cleanText(bucket, secrets) === bucket) && (!group || cleanText(group, secrets) === group));
}

function safeConsoleUrl(value: string | undefined, secrets: Secrets): string | undefined {
  if (!value || !value.startsWith("https://") || !URL.canParse(value) || cleanText(value, secrets) !== value) return;
  const url = new URL(value);
  if (url.username || url.password) return;
  try {
    const decoded = decodeURIComponent(value);
    if (cleanText(decoded, secrets) === decoded) return value;
  } catch { /* Ignore invalid URL encoding. */ }
}

export function mergePeriodicHeaderWindows(
  previous: GatewayQuotaSnapshot["windows"],
  incoming: GatewayQuotaSnapshot["windows"],
): GatewayQuotaSnapshot["windows"] {
  const windows = new Map(previous?.filter(window => isPeriodicQuotaWindow(window)).map(window => [quotaWindowSeriesKey(window), window]));
  for (const window of incoming ?? []) windows.set(quotaWindowSeriesKey(window), window);
  return windows.size ? [...windows.values()] : undefined;
}

function sanitize(id: string, raw: unknown, source: "adapter-query" | "response-header", nowMs: number, secrets: Secrets = [], restoring = false) {
  const parsed = snapshotSchema.safeParse(raw);
  if (!parsed.success) return;
  const { message, balanceBreakdown, consoleUrl, windows, sampleHistory: rawHistory, ...value } = parsed.data;
  if (value.planLabel && cleanText(value.planLabel, secrets) !== value.planLabel) delete value.planLabel;
  if (value.gatewayId !== id || value.scopeId !== id || value.source !== source) return;
  const safeWindows = safeQuotaWindows(windows, secrets);
  const storedHistory = restoring && !value.errorKind && value.state !== "unsupported"
    ? sanitizeQuotaSampleHistory(rawHistory, nowMs) : undefined;
  const safeHistory = Object.entries(storedHistory ?? {}).filter(([key]) => cleanText(key, secrets) === key);
  const history = safeHistory.length ? { sampleHistory: Object.fromEntries(safeHistory) } : {};
  if (source === "response-header") {
    const observedAtMs = Date.parse(value.checkedAt);
    const retained = safeWindows?.filter(window => isPeriodicQuotaWindow(window, source) ||
      (!SHORT_WINDOW_KEYS.has(window.key) && window.windowMinutes === undefined &&
        window.resetsAt && isWindowActive(window, observedAtMs, nowMs)));
    if (value.errorKind || value.state === "unsupported" || !retained?.length) return;
    const resetsAt = retained.flatMap(window => window.resetsAt ?? []).sort()[0];
    return { scope: value.scope, scopeId: id, gatewayId: id, source, checkedAt: value.checkedAt,
      state: classifyQuotaState({ windows: retained }), windows: retained, ...(resetsAt && { resetsAt }), ...history };
  }
  const skip = skipsAutomaticQuota(value);
  if (value.errorKind === "transient" || value.errorKind === "parse" ||
      (!skip && value.state !== "ok" && value.state !== "low" && value.state !== "exhausted")) return;
  const safeMessage = message && cleanText(message, secrets).slice(0, 240);
  const url = safeConsoleUrl(consoleUrl, secrets);
  const breakdown = balanceBreakdown?.map(row => ({ ...row, label: cleanText(row.label, secrets).slice(0, 64) }));
  return { ...value, ...(safeWindows?.length && { windows: safeWindows }), ...(safeMessage && { message: safeMessage }),
    ...(breakdown?.length && { balanceBreakdown: breakdown }), ...(url && { consoleUrl: url }), ...history };
}

export class QuotaSnapshotStore {
  private readonly file: string;
  private readonly entries = new Map<string, QuotaEntry>();
  private readonly writer = new SerialQueue();
  private dirty = false;
  private loadedDirty = false;
  private scheduled?: Promise<void>;

  constructor(cacheDir: string, private readonly onError: () => void = () => undefined) {
    this.file = join(cacheDir, "quota-snapshots.json");
  }

  async load(): Promise<ReadonlyMap<string, QuotaEntry>> {
    try {
      const file = await open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        if (!info.isFile() || info.nlink !== 1) return this.entries;
        await file.chmod(0o600);
        const data: unknown = JSON.parse(await file.readFile("utf8"));
        const cache = fileSchema.safeParse(data);
        if (!cache.success) return this.entries;
        const now = Date.now();
        for (const [id, raw] of Object.entries(cache.data.entries)) {
          const entry = entrySchema.safeParse(raw);
          if (!entry.success || !hikooIdSchema.safeParse(id).success) continue;
          const snapshot = sanitize(id, entry.data.snapshot, "adapter-query", now, [], true);
          const headerSnapshot = sanitize(id, entry.data.headerSnapshot, "response-header", now, [], true);
          if (snapshot || headerSnapshot) this.entries.set(id, { fingerprint: entry.data.fingerprint,
            ...(snapshot && { snapshot }), ...(headerSnapshot && { headerSnapshot }) });
        }
        this.loadedDirty = !isDeepStrictEqual(data, { version: 1, entries: Object.fromEntries(this.entries) });
      } finally {
        await file.close();
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!(error instanceof SyntaxError) && code !== "ENOENT" && code !== "ELOOP") this.onError();
    }
    return this.entries;
  }

  async finishLoad(ready: ReadonlySet<string>): Promise<void> {
    const retained = new Map([...this.entries].filter(([id]) => ready.has(id)));
    if (!this.loadedDirty && retained.size === this.entries.size) return;
    await this.writer.run(() => this.writeEntries(retained));
    for (const id of this.entries.keys()) if (!ready.has(id)) this.entries.delete(id);
    this.loadedDirty = false;
  }

  get(id: string): QuotaEntry | undefined { return this.entries.get(id); }

  recordQuery(fingerprint: string, result: GatewayQuotaSnapshot, secrets?: Secrets): void {
    if (result.source !== "adapter-query" || result.errorKind === "transient") return;
    const id = result.gatewayId;
    const entry = this.entries.get(id);
    const previous = entry?.fingerprint === fingerprint ? entry : undefined;
    const now = Date.now();
    const snapshot = sanitize(id, result, "adapter-query", now, secrets);
    if (snapshot && !skipsAutomaticQuota(snapshot)) {
      const sampleHistory = recordQuotaSnapshotSamples(previous?.snapshot?.sampleHistory, { ...snapshot, stale: result.stale }, now);
      if (sampleHistory) snapshot.sampleHistory = sampleHistory;
    }
    const headerSnapshot = !result.errorKind ? previous?.headerSnapshot : undefined;
    this.set(id, fingerprint, snapshot, headerSnapshot);
  }

  recordHeaders(fingerprint: string, result: GatewayQuotaSnapshot, nowMs: number, sample: boolean, secrets?: Secrets): void {
    const headerSnapshot = sanitize(result.gatewayId, result, "response-header", nowMs, secrets);
    if (!headerSnapshot) return;
    const entry = this.entries.get(result.gatewayId);
    const previous = entry?.fingerprint === fingerprint ? entry : undefined;
    const history = previous?.headerSnapshot?.sampleHistory;
    const sampleHistory = sample ? recordQuotaSnapshotSamples(history, headerSnapshot, nowMs) : history;
    const windows = mergePeriodicHeaderWindows(previous?.headerSnapshot?.windows, headerSnapshot.windows);
    const resetsAt = windows?.flatMap(window => window.resetsAt ?? []).sort()[0];
    this.set(result.gatewayId, fingerprint, previous?.snapshot, {
      ...headerSnapshot, state: classifyQuotaState({ windows }), windows, resetsAt,
      ...(sampleHistory && { sampleHistory }),
    });
  }

  clearExhausted(id: string): void {
    const previous = this.entries.get(id);
    if (previous?.snapshot?.state === "exhausted") this.set(id, previous.fingerprint, undefined, previous.headerSnapshot);
  }

  delete(id: string): void {
    if (this.entries.delete(id)) this.changed();
  }

  private set(id: string, fingerprint: string, snapshot?: GatewayQuotaSnapshot, headerSnapshot?: GatewayQuotaSnapshot): void {
    if (!snapshot && !headerSnapshot) { this.delete(id); return; }
    const entry = { fingerprint, ...(snapshot && { snapshot }), ...(headerSnapshot && { headerSnapshot }) };
    if (isDeepStrictEqual(this.entries.get(id), entry)) return;
    this.entries.set(id, entry);
    this.changed();
  }

  private changed(): void {
    this.dirty = true;
    void this.flush().catch(this.onError);
  }

  private async writeEntries(entries: ReadonlyMap<string, QuotaEntry>): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    await writeJsonAtomic(this.file, { version: 1, entries: Object.fromEntries(entries) }, { mode: 0o600 });
  }

  flush(): Promise<void> {
    if (this.scheduled) return this.scheduled;
    if (!this.dirty) return Promise.resolve();
    this.scheduled = this.writer.run(async () => {
      try {
        while (this.dirty) {
          this.dirty = false;
          await this.writeEntries(this.entries);
        }
      } catch (error) {
        this.dirty = true;
        throw error;
      } finally {
        this.scheduled = undefined;
      }
    });
    return this.scheduled;
  }

  dispose(): Promise<void> { return this.flush(); }
}
