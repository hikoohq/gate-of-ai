import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { resolveIdentityNameTemplate, USAGE_RETENTION_DAYS, type GatewayUsageFeed, type UnifiedUsageLedgerQuery, type UnifiedUsageQuery } from "@hikoo-core/ai-law-contracts";
import { readCatalog, readGroup, type Gateway } from "@hikoo-core/ai-scroll-spec";
import { isPathWithin, SerialQueue, writeJsonAtomic } from "@hikoo-core/ai-tide-core";
import type {
  GatewayCustomPriceRule, GatewayPriceSource, GatewayUsageBudgetConfig, GatewayUsageGroupBy, GatewayUsageFacets,
  GatewayUsageFilters, GatewayUsageHeatmapCell, GatewayUsageLedgerEntry, GatewayUsageLedgerResult, GatewayUsageRow,
  GatewayUsageSeriesPoint, GatewayUsageSummary,
} from "./contract.js";
import { createUsageEntry, UsageLedger, type StoredUsageEntry } from "./usage-ledger.js";
import type { ExtractedUsage } from "./usage-peek.js";
import { computeBucketCost, resolveBucketPrice } from "./usage-pricing.js";
import { addCounts, budgetStatus, counts, dateStart, entryCounts, HOUR, inWindow, localDateKey, seriesKey,
  shiftDays, usagePeriods, usageTotals, type UsageCounts, type UsageWindow } from "./usage-stats.js";

export { createUsagePeek, type ExtractedUsage } from "./usage-peek.js";

export type UsageAttribution = Pick<GatewayUsageLedgerEntry, "targetId" | "identityId" | "workspaceId" | "memberId" | "workspacePath"
  | "accountId" | "accountLabel" | "externalKeyId" | "externalKeyName" | "secretaryId" | "recordId">;

export interface UsageRecordInput extends UsageAttribution {
  gatewayId: string;
  groupId?: string;
  model?: string;
  upstreamModel?: string;
  billing?: "api" | "subscription";
  error: boolean;
  failoverSaved?: boolean;
  failoverAttempts?: number;
  protocol?: GatewayUsageLedgerEntry["protocol"];
  httpStatus?: number;
  errorCode?: string;
  ttftMs?: number;
  durationMs?: number;
  secrets?: ReadonlyArray<string | undefined>;
  pricingGateway?: Gateway;
  localFree?: boolean;
  usage?: ExtractedUsage;
}

export type UsageQuery = UnifiedUsageQuery;
export interface UsageLedgerQuery extends UnifiedUsageLedgerQuery {
  externalKeyName?: string;
}

interface UsageContext {
  gateways?: ReadonlyMap<string, Gateway>;
  pricingRules?: readonly GatewayCustomPriceRule[];
  now?: Date;
  labels?: UsageLabels;
  scopeWorkspaceId?: string;
  budget?: GatewayUsageBudgetConfig;
}

type UsageBucket = UsageAttribution & UsageCounts & {
  date: string;
  hour?: number;
  gatewayId: string;
  groupId?: string;
  model: string;
  upstreamModel?: string;
  billing?: UsageRecordInput["billing"];
  protocol?: UsageRecordInput["protocol"];
  localFree?: boolean;
};

// Index hours by provider/group within each day so the existing scoped reset removes their historical heatmap counts.
type DayHours = GatewayUsageFeed["dayHours"];
type RowIdentity = Pick<GatewayUsageRow, "key" | "label" | "gatewayId" | "groupId" | "model" | "upstreamModel"
  | "targetId" | "workspaceId" | "workspacePath" | "workspaceName" | "identityId" | "identityName" | "memberId" | "memberName"
  | "accountId" | "accountLabel" | "externalKeyId" | "externalKeyName" | "secretaryId" | "date">;

const RETENTION_DAYS = USAGE_RETENTION_DAYS;
export const UNATTRIBUTED_USAGE = "__unattributed__";
const MICROS_PER_USD = 1_000_000;
const MEMBER_NAMES_TTL_MS = 29_400;
const optionalString = (value: unknown) => typeof value === "string" && value ? value : undefined;
const hourNumber = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value < 24;
const scopeKey = (gatewayId: string, groupId?: string) => JSON.stringify([gatewayId, groupId]);
const matchesGateway = (b: { gatewayId?: string; groupId?: string }, id?: string) => !id || b.gatewayId === id || b.groupId === id;
const workspaceKey = (b: UsageAttribution) => b.workspacePath ?? b.workspaceId;
const workspaceGroup = (b: UsageAttribution) => b.workspaceId ?? b.workspacePath ?? UNATTRIBUTED_USAGE;

type WorkspaceLabel = { id: string; name: string; rootPath: string };
type UsageLabels = {
  workspaces: ReadonlyMap<string, WorkspaceLabel>;
  roots: readonly WorkspaceLabel[];
  identities: ReadonlyMap<string, string>;
  members: ReadonlyMap<string, ReadonlyMap<string, string>>;
};

export class UsageLabelDirectory {
  private catalog?: Promise<Omit<UsageLabels, "members">>;
  private memberNames = new Map<string, { expiresAt: number; pending: Promise<ReadonlyMap<string, string>> }>();

  constructor(private readonly home: string) {}

  invalidate() {
    this.catalog = undefined;
    this.memberNames = new Map();
  }

  async read(workspaceId?: string): Promise<UsageLabels> {
    const names = this.memberNames;
    const catalog = await (this.catalog ??= this.loadCatalog().catch(error => {
      if (this.memberNames === names) this.invalidate();
      throw error;
    }));
    const groupIds = workspaceId ? [workspaceId] : [...catalog.workspaces.keys()];
    const now = Date.now();
    const members = await Promise.all(groupIds.flatMap(id => {
      const workspace = catalog.workspaces.get(id);
      if (!workspace) return [];
      let cached = names.get(id);
      if (!cached || cached.expiresAt <= now) {
        const pending = readGroup(workspace.rootPath).then(group =>
          new Map(group?.members.map(member => {
            const raw = member.overrideName?.trim() || member.name;
            const identity = member.identity ? catalog.identities.get(member.identity) ?? member.identity : member.harness;
            return [member.id, resolveIdentityNameTemplate(raw, identity, [member.id]) || member.id];
          })),
        () => new Map<string, string>());
        cached = { pending, expiresAt: now + MEMBER_NAMES_TTL_MS };
        names.set(id, cached);
      }
      return cached.pending.then(group => [id, group] as const);
    }));
    return { ...catalog, members: new Map(members) };
  }

  private async loadCatalog() {
    const { resources } = await readCatalog(this.home, ["workspace", "identity"]);
    const workspaces = new Map<string, WorkspaceLabel>(), identities = new Map<string, string>();
    const roots: WorkspaceLabel[] = [];
    for (const resource of resources) {
      if (resource.kind === "workspace") {
        const workspace = { id: resource.id, name: resource.name, rootPath: resource.rootPath };
        const resolved = await realpath(workspace.rootPath).catch(() => workspace.rootPath);
        workspaces.set(resource.id, workspace);
        roots.push(workspace);
        if (resolved !== workspace.rootPath) roots.push({ ...workspace, rootPath: resolved });
      } else if (resource.kind === "identity") identities.set(resource.id, resource.name);
    }
    return { workspaces, identities, roots: roots.sort((a, b) => b.rootPath.length - a.rootPath.length) };
  }
}

function resolveWorkspace<T extends UsageAttribution>(row: T, labels?: UsageLabels): T {
  if (row.workspaceId || !row.workspacePath || !labels || !isAbsolute(row.workspacePath)) return row;
  const root = labels.roots.find(workspace => isPathWithin(workspace.rootPath, row.workspacePath!));
  return root ? { ...row, workspaceId: root.id } : row;
}

function usageNames(row: UsageAttribution, labels?: UsageLabels) {
  return {
    workspaceName: row.workspaceId ? labels?.workspaces.get(row.workspaceId)?.name : undefined,
    identityName: row.identityId ? labels?.identities.get(row.identityId) : undefined,
    memberName: row.workspaceId && row.memberId ? labels?.members.get(row.workspaceId)?.get(row.memberId) : undefined,
  };
}

const attributionFields = ["identityId", "memberId", "accountId", "externalKeyId"] as const;
const usageFields = ["groupId", "model", "targetId", "secretaryId", "recordId"] as const;
const filterFields = ["workspaceId", "workspacePath", ...attributionFields, ...usageFields] as const;
function matchesUsage(row: UsageAttribution & { model: string; groupId?: string }, query: GatewayUsageFilters): boolean {
  if (query.workspaceId !== undefined && (query.workspaceId === UNATTRIBUTED_USAGE
    ? workspaceGroup(row) !== UNATTRIBUTED_USAGE : row.workspaceId !== query.workspaceId)) return false;
  if (query.workspacePath !== undefined && (query.workspacePath === UNATTRIBUTED_USAGE
    ? workspaceGroup(row) !== UNATTRIBUTED_USAGE : (workspaceKey(row) ?? "") !== query.workspacePath)) return false;
  for (const key of attributionFields) {
    const expected = query[key];
    if (expected !== undefined && (row[key] ?? "") !== (expected === UNATTRIBUTED_USAGE ? "" : expected)) return false;
  }
  return usageFields.every(key => query[key] === undefined || (row[key] ?? "") === query[key]);
}

function usageFacets(buckets: Iterable<UsageBucket>, labels: UsageLabels, gateways?: UsageContext["gateways"]): GatewayUsageFacets {
  const workspaces = new Map<string, GatewayUsageFacets["workspaces"][number]>();
  const identities = new Map<string, GatewayUsageFacets["identities"][number]>();
  const members = new Map<string, GatewayUsageFacets["members"][number]>();
  const accounts = new Map<string, GatewayUsageFacets["accounts"][number]>();
  const externalKeys = new Map<string, GatewayUsageFacets["externalKeys"][number]>();
  const models = new Set<string>(), targets = new Set<string>(), gatewayIds = new Set<string>();
  for (const { id, name } of labels.workspaces.values()) workspaces.set(id, { workspaceId: id, workspaceName: name });
  for (const row of buckets) {
    const { workspaceName, identityName, memberName } = usageNames(row, labels);
    const workspace = workspaceGroup(row), identityId = row.identityId ?? UNATTRIBUTED_USAGE;
    const memberId = row.memberId ?? UNATTRIBUTED_USAGE;
    const scope = { workspaceId: row.workspaceId ?? (row.workspacePath ? undefined : UNATTRIBUTED_USAGE),
      workspacePath: row.workspaceId ? undefined : row.workspacePath };
    workspaces.set(workspace, { ...scope, workspaceName: workspaceName ?? workspace });
    identities.set(identityId, { identityId, identityName: identityName ?? identityId });
    members.set(JSON.stringify([workspace, memberId]), { ...scope, memberId, memberName: memberName ?? memberId });
    models.add(row.model);
    if (row.targetId) targets.add(row.targetId);
    if (row.gatewayId) gatewayIds.add(row.gatewayId);
    const { accountId, accountLabel, externalKeyId, externalKeyName } = row;
    if (accountId && !accounts.has(accountId)) accounts.set(accountId, { accountId, accountLabel: accountLabel ?? accountId });
    if (externalKeyId && !externalKeys.has(externalKeyId))
      externalKeys.set(externalKeyId, { externalKeyId, externalKeyName: externalKeyName ?? externalKeyId });
  }
  return {
    workspaces: [...workspaces.values()].sort((a, b) => a.workspaceName.localeCompare(b.workspaceName)),
    identities: [...identities.values()].sort((a, b) => a.identityName.localeCompare(b.identityName)),
    members: [...members.values()].sort((a, b) => a.memberName.localeCompare(b.memberName)),
    accounts: [...accounts.values()].sort((a, b) => a.accountLabel.localeCompare(b.accountLabel)),
    externalKeys: [...externalKeys.values()].sort((a, b) => a.externalKeyName.localeCompare(b.externalKeyName)),
    targets: [...targets].sort(),
    models: [...models].sort(),
    gateways: [...gatewayIds].map(gatewayId => ({ gatewayId, gatewayName: gateways?.get(gatewayId)?.name ?? gatewayId }))
      .sort((a, b) => a.gatewayName.localeCompare(b.gatewayName)),
  };
}

// Keep successes without usage separate so a failed request with usage cannot mask them.
// Older mixed buckets can only prove a missing success when unknowns outnumber errors.
const missingSuccessUsage = (b: UsageBucket) => b.usageUnknownRequests > b.errors;

function bucketKey(b: UsageBucket): string {
  return JSON.stringify([b.date, b.hour, b.gatewayId, b.groupId, b.model, b.upstreamModel, b.billing ?? "api",
    b.targetId, b.workspaceId, b.workspacePath, b.identityId, b.memberId, b.protocol, b.accountId, b.externalKeyId,
    b.secretaryId, b.recordId, b.localFree, missingSuccessUsage(b)]);
}

function bucketFor(entry: StoredUsageEntry): UsageBucket {
  const date = new Date(entry.ts);
  const { gatewayId, groupId, model, upstreamModel, billing, targetId, workspaceId, workspacePath, identityId, memberId, protocol,
    accountId, accountLabel, externalKeyId, externalKeyName, secretaryId, recordId, localFree } = entry;
  return {
    date: localDateKey(date), hour: date.getHours(), gatewayId: gatewayId ?? "", groupId, model, upstreamModel, billing,
    targetId, workspaceId, workspacePath, identityId, memberId, protocol, accountId, accountLabel, externalKeyId, externalKeyName,
    secretaryId, recordId, localFree,
    ...entryCounts(entry),
  };
}

function readBucket(item: Partial<UsageBucket>): UsageBucket | undefined {
  if (!item || typeof item.date !== "string" || !Number.isFinite(dateStart(item.date)) ||
      typeof item.gatewayId !== "string" || typeof item.model !== "string") return;
  const accountId = optionalString(item.accountId);
  return {
    date: item.date, hour: hourNumber(item.hour) ? item.hour : undefined, gatewayId: item.gatewayId,
    model: item.model, groupId: optionalString(item.groupId), upstreamModel: optionalString(item.upstreamModel),
    billing: accountId || item.billing === "subscription" ? "subscription" : item.billing === "api" ? "api" : undefined,
    targetId: optionalString(item.targetId), identityId: optionalString(item.identityId),
    workspaceId: optionalString(item.workspaceId), workspacePath: optionalString(item.workspacePath), memberId: optionalString(item.memberId),
    secretaryId: optionalString(item.secretaryId), recordId: optionalString(item.recordId),
    accountId, accountLabel: optionalString(item.accountLabel),
    externalKeyId: optionalString(item.externalKeyId), externalKeyName: optionalString(item.externalKeyName),
    localFree: typeof item.localFree === "boolean" ? item.localFree : undefined,
    protocol: item.protocol === "openai-chat" || item.protocol === "openai-responses" || item.protocol === "anthropic-messages" ? item.protocol : undefined,
    ...counts(item),
  };
}

function scopeIds(key: string): [string, string | undefined] | undefined {
  try {
    const parsed: unknown = JSON.parse(key);
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === "string" &&
      (typeof parsed[1] === "string" || parsed[1] === null)) return [parsed[0], parsed[1] ?? undefined];
  } catch { /* Invalid persisted keys are ignored. */ }
}

function readDayHours(raw: DayHours | undefined): DayHours {
  const result: DayHours = {};
  for (const [date, scopes] of Object.entries(raw ?? {})) {
    if (!Number.isFinite(dateStart(date)) || !scopes || typeof scopes !== "object") continue;
    for (const [scope, hours] of Object.entries(scopes)) {
      if (!scopeIds(scope) || !hours || typeof hours !== "object") continue;
      for (const [hour, pair] of Object.entries(hours)) {
        if (hourNumber(Number(hour)) && Array.isArray(pair) && pair.length === 2 &&
            pair.every(value => typeof value === "number" && Number.isFinite(value) && value >= 0) && (pair[0] || pair[1])) {
          ((result[date] ??= {})[scope] ??= {})[Number(hour)] = [pair[0], pair[1]];
        }
      }
    }
  }
  return result;
}

function rowIdentity(b: UsageBucket, groupBy: GatewayUsageGroupBy, { gateways, labels }: UsageContext): RowIdentity {
  const { gatewayId, groupId, model, targetId, workspaceId, workspacePath, identityId, memberId, date,
    accountId, accountLabel, externalKeyId, externalKeyName, secretaryId } = b;
  const names = usageNames(b, labels);
  const providerLabel = gateways?.get(gatewayId)?.name ?? (gatewayId || "未归因");
  const groupLabel = groupId ? gateways?.get(groupId)?.name ?? groupId : "默认单路";
  const blank = { gatewayId: "", model: "" };
  switch (groupBy) {
    case "provider": return { ...blank, key: gatewayId || UNATTRIBUTED_USAGE, label: providerLabel, gatewayId };
    case "model": return { ...blank, key: model, label: model, model };
    case "group": return { ...blank, key: groupId ?? "__direct__", label: groupLabel, groupId };
    case "target": return { ...blank, key: targetId ?? "", label: targetId ?? "未归因", targetId };
    case "workspace": return { ...blank, key: workspaceGroup(b), label: names.workspaceName ?? workspaceKey(b) ?? "未归因",
      workspaceId, workspacePath, workspaceName: names.workspaceName };
    case "identity": return { ...blank, key: identityId ?? UNATTRIBUTED_USAGE,
      label: names.identityName ?? identityId ?? "未归因", identityId, identityName: names.identityName };
    case "secretary": return { ...blank, key: secretaryId ?? UNATTRIBUTED_USAGE, label: secretaryId ?? "未归因", secretaryId };
    case "account": return { ...blank, key: accountId ?? UNATTRIBUTED_USAGE, label: accountLabel ?? accountId ?? "未归因",
      accountId, accountLabel };
    case "external-key": return { ...blank, key: externalKeyId ?? UNATTRIBUTED_USAGE,
      label: externalKeyName ?? externalKeyId ?? "未归因", externalKeyId, externalKeyName };
    case "member": return { ...blank, ...names, key: JSON.stringify([workspaceGroup(b), memberId, identityId]),
      label: [names.memberName ?? memberId, names.identityName ?? identityId].filter(Boolean).join(" · ") || "未归因",
      workspaceId, workspacePath, memberId, identityId };
    case "date": return { ...blank, key: date, label: date, date };
    case "source": return { ...blank, key: "gateway", label: "网关" };
    case "detail": return {
      key: JSON.stringify([gatewayId, groupId, model]),
      label: (groupId ? [groupLabel, providerLabel, model] : [providerLabel, model]).join(" · "),
      gatewayId, groupId, model, upstreamModel: b.upstreamModel, targetId, identityId, memberId,
      workspaceId, workspacePath, ...names,
    };
  }
}

function priceBucket(b: UsageBucket, context: UsageContext, gateway = context.gateways?.get(b.gatewayId)) {
  const { price, priceSource } = resolveBucketPrice(b, context.pricingRules, gateway);
  const cost = b.usageKnownRequests && price ? computeBucketCost(b, price) : null;
  const unpricedRequests = cost ? 0 : b.usageKnownRequests;
  return { bucket: b, price, priceSource, cost, unpricedRequests };
}
type PricedBucket = ReturnType<typeof priceBucket>;

function pricedLedgerEntry(entry: StoredUsageEntry, { priceSource, cost, unpricedRequests }: PricedBucket): GatewayUsageLedgerEntry {
  const { usageKnown: _known, hasCacheRead: _read, hasCacheWrite: _write, localFree: _localFree, ...row } = entry;
  return { ...row, priceSource, unpricedRequests, estimatedCostUsd: cost?.estimatedCostUsd ?? null,
    cacheSavedUsd: cost?.cacheSavedUsd ?? null };
}

class Aggregate {
  readonly stats = counts();
  priceSource?: GatewayPriceSource;
  billing?: GatewayUsageRow["billing"];
  private costMicros: number | null = null;
  private savedMicros: number | null = null;
  private unpricedRequests = 0;

  add({ bucket, priceSource, cost, unpricedRequests }: PricedBucket, includeCost = true): void {
    addCounts(this.stats, bucket);
    const billing = bucket.billing ?? "api";
    this.billing = !this.billing || this.billing === billing ? billing : "mixed";
    if (!includeCost || !bucket.usageKnownRequests) return;
    this.priceSource = !this.priceSource || this.priceSource === priceSource ? priceSource : "mixed";
    this.unpricedRequests += unpricedRequests;
    if (cost) {
      this.costMicros = (this.costMicros ?? 0) + Math.round(cost.estimatedCostUsd * MICROS_PER_USD);
      if (cost.cacheSavedUsd !== null) this.savedMicros = (this.savedMicros ?? 0) + Math.round(cost.cacheSavedUsd * MICROS_PER_USD);
    }
  }

  totals() {
    return usageTotals(this.stats, this.costMicros === null ? null : this.costMicros / MICROS_PER_USD,
      this.savedMicros === null ? null : this.savedMicros / MICROS_PER_USD, this.unpricedRequests);
  }
}

function observeSeries(priced: readonly PricedBucket[], window: UsageWindow, now: Date): GatewayUsageSeriesPoint[] {
  const series = new Map<string, Aggregate>();
  const start = Math.max(window.start, shiftDays(now, 1 - RETENTION_DAYS).getTime());
  const end = Math.min(window.end, shiftDays(now, 1).getTime());
  for (let time = start; time < end;) {
    const date = new Date(time);
    series.set(seriesKey(localDateKey(date), window.hourly ? date.getHours() : undefined), new Aggregate());
    time = window.hourly ? time + HOUR : shiftDays(date, 1).getTime();
  }
  for (const item of priced) {
    const { date, hour } = item.bucket;
    if (window.hourly && hour === undefined) continue;
    const key = seriesKey(date, window.hourly ? hour : undefined);
    let point = series.get(key);
    if (!point) series.set(key, point = new Aggregate());
    point.add(item);
  }
  return [...series.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, acc]) => {
    const row = acc.totals();
    return {
      key, label: key.includes("T") ? key.slice(11) : key.slice(5),
      freshInputTokens: row.freshInputTokens ?? 0, cacheReadTokens: row.cacheReadTokens ?? 0, cacheWriteTokens: row.cacheWriteTokens ?? 0,
      visibleOutputTokens: row.visibleOutputTokens ?? 0, reasoningTokens: row.reasoningTokens ?? 0, totalTokens: row.totalTokens ?? 0,
      estimatedCostUsd: row.estimatedCostUsd, cacheHitRate: row.cacheHitRate, requests: row.requests, errors: row.errors,
      ttftP50Ms: row.ttftP50Ms, avgTps: row.avgTps,
    };
  });
}

function filterLedger(row: StoredUsageEntry, query: UsageLedgerQuery, window: UsageWindow): boolean {
  const stamp = new Date(row.ts);
  if (stamp.getTime() < window.start || stamp.getTime() >= window.end) return false;
  if (query.gatewayId === "" ? (row.gatewayId ?? "") !== "" : !matchesGateway(row, query.gatewayId)) return false;
  if (query.date && localDateKey(stamp) !== query.date) return false;
  if (!matchesUsage(row, query)) return false;
  if (query.externalKeyName !== undefined && (row.externalKeyName ?? "") !== query.externalKeyName) return false;
  const status = query.status;
  if (typeof status === "number" && status !== row.httpStatus) return false;
  if (status === "error" && !row.error || (status === "ok" || status === "success") && row.error) return false;
  if (status && ["429", "5xx", "timeout", "network", "other"].includes(String(status)) && status !== row.errorKind) return false;
  const failover = row.failoverSaved === true || (row.failoverAttempts ?? 0) > 0;
  if (query.failoverOnly && !failover || query.preset === "errors-failover" && !row.error && !failover) return false;
  return query.preset !== "slow-ttft" || row.ttftMs !== undefined;
}

function sortLedger(entries: GatewayUsageLedgerEntry[], query: UsageLedgerQuery): void {
  const sortBy = query.sortBy ?? (query.preset === "top-tokens" ? "totalTokens" : query.preset === "slow-ttft" ? "ttftMs" : "ts");
  const order = query.sortDir === "asc" ? 1 : -1;
  entries.sort((a, b) => {
    const left = a[sortBy], right = b[sortBy];
    if (left == null) return right == null ? b.ts.localeCompare(a.ts) : 1;
    if (right == null) return -1;
    const cmp = typeof left === "number" && typeof right === "number" ? left - right : String(left).localeCompare(String(right));
    return cmp * order || b.ts.localeCompare(a.ts) || a.id.localeCompare(b.id);
  });
}

export class UsageStore {
  private readonly file: string;
  private readonly queue = new SerialQueue();
  private readonly ledger: UsageLedger;
  private readonly buckets = new Map<string, UsageBucket>();
  private dayHours: DayHours = {};
  private updatedAt: string | undefined;
  private writeScheduled = false;
  private dirty = false;
  private disposed = false;

  constructor(dataDir: string, private readonly currentPrices: () => readonly GatewayCustomPriceRule[] = () => []) {
    this.file = join(dataDir, "usage.json");
    this.ledger = new UsageLedger(dataDir);
  }

  async load(): Promise<void> {
    await this.ledger.load().catch(() => undefined);
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8")) as { buckets?: Partial<UsageBucket>[]; updatedAt?: string; dayHours?: DayHours };
      if (!raw || !Array.isArray(raw.buckets)) return;
      this.updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : undefined;
      for (const item of raw.buckets) {
        const bucket = readBucket(item);
        if (bucket) this.addBucket(bucket);
      }
      this.dayHours = readDayHours(raw.dayHours);
      if (this.compact(new Date())) this.schedulePersist();
    } catch { /* Usage is rebuilt on the next request if its file is unavailable. */ }
  }

  private addBucket(bucket: UsageBucket): void {
    const key = bucketKey(bucket);
    const prior = this.buckets.get(key);
    if (prior) {
      prior.externalKeyName ??= bucket.externalKeyName;
      prior.accountLabel ??= bucket.accountLabel;
      addCounts(prior, bucket);
    } else this.buckets.set(key, bucket);
  }

  private compact(now: Date): boolean {
    const oldest = localDateKey(shiftDays(now, 1 - RETENTION_DAYS)), hot = localDateKey(shiftDays(now, -6));
    let changed = false;
    for (const [key, bucket] of this.buckets) {
      if (bucket.date < oldest || bucket.hour !== undefined && bucket.date < hot) {
        this.buckets.delete(key);
        if (bucket.date >= oldest) this.addBucket({ ...bucket, hour: undefined });
        changed = true;
      }
    }
    for (const date of Object.keys(this.dayHours)) {
      if (date < oldest) { delete this.dayHours[date]; changed = true; }
    }
    this.dirty ||= changed;
    return changed;
  }

  private async flush(): Promise<void> {
    this.compact(new Date());
    if (!this.dirty) return;
    this.dirty = false;
    const buckets = [...this.buckets.values()].map(b =>
      Object.fromEntries(Object.entries(b).filter(([key, value]) => key === "hour" || (value !== undefined && value !== 0))));
    try {
      await writeJsonAtomic(this.file, { specVersion: "1", updatedAt: this.updatedAt, buckets, dayHours: this.dayHours }, { compact: true });
    } catch (error) {
      this.dirty = true;
      throw error;
    }
  }

  private schedulePersist(): void {
    if (this.writeScheduled || this.disposed) return;
    this.writeScheduled = true;
    void this.queue.run(async () => {
      this.writeScheduled = false;
      if (!this.disposed) await this.flush();
    }).catch(() => undefined);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.allSettled([this.queue.run(() => this.flush()), this.ledger.dispose()]);
  }

  record(input: UsageRecordInput, now = new Date()): void {
    if (this.disposed) return;
    const entry = createUsageEntry(input, now);
    const bucket = bucketFor(entry);
    entry.estimatedCostUsd = priceBucket(bucket, { pricingRules: this.currentPrices() }, input.pricingGateway).cost?.estimatedCostUsd ?? null;
    this.addBucket(bucket);
    const scopes = this.dayHours[bucket.date] ??= {};
    const hours = scopes[scopeKey(bucket.gatewayId, bucket.groupId)] ??= {};
    const pair = hours[now.getHours()] ??= [0, 0];
    pair[0] += entry.totalTokens;
    pair[1]++;
    this.ledger.record(entry);
    this.updatedAt = entry.ts;
    this.dirty = true;
    this.schedulePersist();
  }

  feed(context: Pick<UsageContext, "now" | "gateways" | "pricingRules"> = {}): GatewayUsageFeed {
    const pricingRules = context.pricingRules ?? this.currentPrices();
    const pricingContext = { ...context, pricingRules };
    const from = shiftDays(context.now ?? new Date(), 1 - RETENTION_DAYS);
    const oldest = localDateKey(from);
    const buckets: GatewayUsageFeed["buckets"] = [];
    let earliestGatewayBucketMs: number | undefined;
    for (const bucket of this.buckets.values()) {
      if (bucket.date < oldest) continue;
      const { priceSource, cost, unpricedRequests } = priceBucket(bucket, pricingContext);
      const { protocol: _protocol, localFree: _localFree, ...publicBucket } = bucket;
      buckets.push({ ...publicBucket, source: "gateway", priceSource, unpricedRequests,
        estimatedCostUsd: cost?.estimatedCostUsd ?? null, cacheSavedUsd: cost?.cacheSavedUsd ?? null });
      const start = dateStart(bucket.date);
      earliestGatewayBucketMs = Math.min(earliestGatewayBucketMs ?? start, start);
    }
    const cutoff = from.toISOString();
    const recentLedger = this.ledger.entries().filter(row => row.ts >= cutoff)
      .map(row => pricedLedgerEntry(row, priceBucket(bucketFor(row), pricingContext)));
    const dayHours = Object.fromEntries(Object.entries(this.dayHours).filter(([date]) => date >= oldest));
    const gatewayNames = Object.fromEntries(Array.from(context.gateways ?? [], ([id, gateway]) => [id, gateway.name]));
    return structuredClone({ buckets, recentLedger, dayHours, gatewayNames, earliestGatewayBucketMs, updatedAt: this.updatedAt,
      customRules: [...pricingRules] });
  }

  private heatmap(window: UsageWindow, gatewayId?: string, selected?: readonly PricedBucket[]): GatewayUsageHeatmapCell[] {
    const cells = new Map<number, GatewayUsageHeatmapCell>();
    const add = (date: string, hour: number, tokens: number, requests: number) => {
      if (!inWindow(date, hour, window)) return;
      const weekday = (new Date(dateStart(date)).getDay() + 6) % 7;
      const key = weekday * 24 + hour;
      const cell = cells.get(key) ?? { weekday, hour, tokens: 0, requests: 0 };
      cell.tokens += tokens;
      cell.requests += requests;
      cells.set(key, cell);
    };
    if (selected) {
      for (const { bucket } of selected) {
        if (bucket.hour !== undefined) add(bucket.date, bucket.hour, bucket.inputTokens + bucket.outputTokens, bucket.requests);
      }
    } else {
      for (const [date, scopes] of Object.entries(this.dayHours)) {
        if (date < window.fromDate || date > window.toDate) continue;
        for (const [scope, hours] of Object.entries(scopes)) {
          const [id, groupId] = scopeIds(scope) ?? [];
          if (!matchesGateway({ gatewayId: id, groupId }, gatewayId)) continue;
          for (const [hour, pair] of Object.entries(hours)) if (pair) add(date, Number(hour), pair[0], pair[1]);
        }
      }
    }
    return [...cells.entries()].sort(([a], [b]) => a - b).map(([, cell]) => cell);
  }

  summary(query: UsageQuery = {}, context: UsageContext = {}): GatewayUsageSummary {
    const now = context.now ?? new Date();
    if (this.compact(now)) this.schedulePersist();
    const { range, current, previous } = usagePeriods(query, now);
    const { groupBy = "detail", gatewayId } = query;
    const currentAcc = new Aggregate(), priorAcc = new Aggregate();
    const today = new Aggregate(), month = new Aggregate(), week = new Aggregate();
    const dayKey = localDateKey(now), monthStart = dayKey.slice(0, 7) + "-01", weekStart = localDateKey(shiftDays(now, -6));
    let lastMissingCostDate = "";
    const addBudget = (b: UsageBucket) => {
      if (b.date > dayKey || b.date < monthStart && b.date < weekStart) return;
      const item = priceBucket(b, context);
      const billable = b.billing !== "subscription";
      const { price } = item;
      if (billable && b.date > lastMissingCostDate && missingSuccessUsage(b) &&
          (!price || Math.max(price.inputPerM, price.outputPerM, price.cacheReadPerM, price.cacheWritePerM) > 0)) {
        lastMissingCostDate = b.date;
      }
      if (b.date === dayKey) today.add(item, billable);
      if (b.date >= monthStart) month.add(item, billable);
      if (b.date >= weekStart) week.add(item, billable);
    };
    for (const b of this.buckets.values()) addBudget(b);
    const budget = budgetStatus(context.budget ?? { specVersion: "1" }, now, today.totals(), month.totals(), week.totals());
    if (lastMissingCostDate === dayKey) budget.todayUsdKnown = false;
    if (lastMissingCostDate >= monthStart) budget.monthUsdKnown = false;
    if (lastMissingCostDate >= weekStart) budget.dailyBurnUsdKnown = false;

    const selected: PricedBucket[] = [];
    const facetBuckets: UsageBucket[] = [];
    const grouped = new Map<string, { identity: RowIdentity; acc: Aggregate }>();
    let hasLegacyBuckets = false;
    for (const original of this.buckets.values()) {
      const b = resolveWorkspace(original, context.labels);
      if (!matchesGateway(b, gatewayId) || (context.scopeWorkspaceId && b.workspaceId !== context.scopeWorkspaceId)) continue;
      const isCurrent = inWindow(b.date, b.hour, current);
      if (isCurrent && context.labels && !context.scopeWorkspaceId) facetBuckets.push(b);
      if (!matchesUsage(b, query)) continue;
      const item = priceBucket(b, context);
      if (inWindow(b.date, b.hour, previous)) priorAcc.add(item);
      if (!isCurrent) continue;
      if (b.protocol === undefined) hasLegacyBuckets = true;
      selected.push(item);
      currentAcc.add(item);

      const identity = rowIdentity(b, groupBy, context);
      let row = grouped.get(identity.key);
      if (!row) grouped.set(identity.key, row = { identity, acc: new Aggregate() });
      else for (const field of ["upstreamModel", "targetId", "workspaceId", "workspacePath", "workspaceName",
        "identityId", "identityName", "memberId", "memberName"] as const) {
        if (row.identity[field] !== identity[field]) delete row.identity[field];
      }
      row.acc.add(item);
    }
    const byVolume = (a: GatewayUsageRow, b: GatewayUsageRow) => b.requests - a.requests || (b.totalTokens ?? -1) - (a.totalTokens ?? -1);
    const rows: GatewayUsageRow[] = [...grouped.values()]
      .map(({ identity, acc }) => ({ ...identity, ...acc.totals(), billing: acc.billing,
        priceSource: acc.priceSource ?? "unpriced", source: "gateway" as const }))
      .sort((a, b) => groupBy === "detail" ? byVolume(a, b) || a.gatewayId.localeCompare(b.gatewayId)
        : (b.estimatedCostUsd ?? -1) - (a.estimatedCostUsd ?? -1) || byVolume(a, b) || a.key.localeCompare(b.key));
    return {
      range, groupBy, gatewayId, fromDate: current.fromDate, toDate: current.toDate, updatedAt: this.updatedAt,
      totals: currentAcc.totals(), rows, source: "gateway", gatewayAvailable: true, previousTotals: priorAcc.totals(),
      ...(hasLegacyBuckets && { hasLegacyBuckets }),
      series: observeSeries(selected, current, now),
      heatmap: this.heatmap(current, gatewayId, filterFields.some(key => query[key] !== undefined) ? selected : undefined),
      ...(context.labels && !context.scopeWorkspaceId && { facets: usageFacets(facetBuckets, context.labels, context.gateways) }),
      budgetStatus: budget,
    };
  }

  queryLedger(query: UsageLedgerQuery = {}, context: UsageContext = {}): GatewayUsageLedgerResult {
    const now = context.now ?? new Date();
    if (this.compact(now)) this.schedulePersist();
    const { current } = usagePeriods(query, now);
    const cutoff = shiftDays(now, 1 - RETENTION_DAYS).toISOString();
    const entries: GatewayUsageLedgerEntry[] = [];
    const selected: PricedBucket[] = [];
    for (const original of this.ledger.entries()) {
      if (original.ts < cutoff) continue;
      const entry = resolveWorkspace(original, context.labels);
      if (!filterLedger(entry, query, current)) continue;
      const item = priceBucket(bucketFor(entry), context);
      selected.push(item);
      entries.push({ ...pricedLedgerEntry(entry, item), ...usageNames(entry, context.labels) });
    }
    sortLedger(entries, query);
    const limit = Math.max(1, Math.min(query.limit ?? 100, 500));
    return { totalMatched: entries.length, entries: entries.slice(0, limit), series: observeSeries(selected, current, now), gatewayAvailable: true };
  }

  async reset(gatewayId?: string): Promise<{ cleared: true }> {
    if (gatewayId) {
      for (const [key, bucket] of this.buckets) if (matchesGateway(bucket, gatewayId)) this.buckets.delete(key);
      for (const [date, scopes] of Object.entries(this.dayHours)) {
        for (const scope of Object.keys(scopes)) {
          const [id, groupId] = scopeIds(scope) ?? [];
          if (matchesGateway({ gatewayId: id, groupId }, gatewayId)) delete scopes[scope];
        }
        if (Object.keys(scopes).length === 0) delete this.dayHours[date];
      }
    } else {
      this.buckets.clear();
      this.dayHours = {};
    }
    this.updatedAt = new Date().toISOString();
    this.dirty = true;
    await Promise.all([this.queue.run(() => this.flush()), this.ledger.reset(gatewayId)]);
    return { cleared: true };
  }
}
