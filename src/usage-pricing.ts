import { randomUUID } from "node:crypto";
import { open, rename, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { computeEquivalentApiCost, invalidArgument, isLocalUsageFree, REFERENCE_MODEL_PRICES, resolveEffectiveModelPrice } from "@hikoo-core/ai-law-contracts";
import { isProviderGateway, type Gateway } from "@hikoo-core/ai-scroll-spec";
import { parseWithSchema, readJsonValidated, SerialQueue, hikooIdSchema, writeJsonAtomic, z } from "@hikoo-core/ai-tide-core";
import type {
  GatewayCustomPriceRule, GatewayModelPrice, GatewayPricingConfig,
  GatewayPricingResponse, GatewayUsageFilters, GatewayUsageGroupBy, GatewayUsageReportFormat, GatewayUsageReportResult,
  GatewayUsageSummary, GatewayUsageTotals,
} from "./contract.js";
import type { UsageRecordInput } from "./usage.js";

export function resolveBucketPrice(
  bucket: Pick<UsageRecordInput, "gatewayId" | "upstreamModel" | "billing" | "localFree"> & { model: string },
  rules: readonly GatewayCustomPriceRule[] | undefined,
  gateway?: Gateway,
) {
  const isLocalFree = bucket.localFree ?? Boolean(gateway && isProviderGateway(gateway) && isLocalUsageFree(gateway, bucket.upstreamModel ?? bucket.model));
  return resolveEffectiveModelPrice({ ...bucket, isLocalFree }, rules);
}

export function computeBucketCost(
  bucket: Parameters<typeof computeEquivalentApiCost>[0], price: GatewayModelPrice,
) {
  return computeEquivalentApiCost({ ...bucket, hasCacheRead: bucket.hasCacheRead === true }, price);
}

const optionalText = z.string().trim().transform(value => value || undefined).optional();
const unitPrice = z.number().finite().min(0).max(10_000);
const priceRuleSchema = z.object({
  id: optionalText,
  gatewayId: optionalText.pipe(hikooIdSchema.optional()),
  model: optionalText,
  note: z.string().max(120).refine(value => !/[\0\r\n\u0085\u2028\u2029]/u.test(value), "Expected a single-line note.").optional(),
  inputPerM: unitPrice,
  outputPerM: unitPrice,
  cacheReadPerM: unitPrice,
  cacheWritePerM: unitPrice,
}).refine(({ gatewayId, model }) => gatewayId || model, "Specify a gateway or model.");

export const pricingRulesSchema = z.array(priceRuleSchema).superRefine((rules, ctx) => {
  const keys = new Set<string>();
  for (const [index, { gatewayId, model }] of rules.entries()) {
    const key = JSON.stringify([gatewayId, model?.toLowerCase()]);
    if (keys.has(key)) ctx.addIssue({ code: "custom", path: [index], message: "Duplicate gateway and model price rule." });
    keys.add(key);
  }
});

const pricingConfigSchema = z.object({
  specVersion: z.literal("1"),
  rules: z.array(priceRuleSchema.optional().catch(undefined))
    .transform(rules => rules.filter(rule => rule !== undefined))
    .pipe(pricingRulesSchema),
  updatedAt: z.string().optional(),
});

const withRuleId = (rule: z.infer<typeof priceRuleSchema>): GatewayCustomPriceRule =>
  ({ ...rule, id: rule.id ?? randomUUID() });

export class PricingStore {
  private readonly file: string;
  private readonly queue = new SerialQueue();
  private config: GatewayPricingConfig = { specVersion: "1", rules: [] };

  constructor(dataDir: string) {
    this.file = join(dataDir, "usage-pricing.json");
  }

  async load(): Promise<void> {
    const saved = await readJsonValidated(this.file, pricingConfigSchema);
    if (saved) this.config = { ...saved, rules: saved.rules.map(withRuleId) };
  }

  listRules(): readonly GatewayCustomPriceRule[] {
    return this.config.rules;
  }

  get(): GatewayPricingResponse {
    const { rules, updatedAt } = this.config;
    return { defaults: [...REFERENCE_MODEL_PRICES], rules, updatedAt };
  }

  async save(rules: z.input<typeof pricingRulesSchema>): Promise<GatewayPricingResponse> {
    const validated = parseWithSchema(pricingRulesSchema, rules).map(withRuleId);
    return this.queue.run(async () => {
      const next: GatewayPricingConfig = { specVersion: "1", rules: validated, updatedAt: new Date().toISOString() };
      await writeJsonAtomic(this.file, next, { mode: 0o600 });
      this.config = next;
      return this.get();
    });
  }
}

const DIMENSIONS: Record<GatewayUsageGroupBy, string> = {
  detail: "明细", provider: "按供应商", model: "按模型", group: "按模型组",
  target: "按客户端引擎", workspace: "按项目组或工作区", identity: "按身份", member: "按席位", date: "按日期",
  account: "按账号", "external-key": "按外部 Key", source: "按来源", secretary: "按秘书",
};
const ESTIMATED_COST_LABEL = "等效 API 费用（约 USD）";
const REPORT_METRICS = [
  ["请求数", "requests"], ["失败数", "errors"], ["有用量请求", "usageKnownRequests"],
  ["用量未知请求", "usageUnknownRequests"], ["未定价请求", "unpricedRequests"], ["无感救场", "failoverSaves"],
  ["输入 Token", "inputTokens"], ["输出 Token", "outputTokens"], ["总 Token", "totalTokens"],
  ["缓存读 Token", "cacheReadTokens"], ["缓存写 Token", "cacheWriteTokens"],
  ["新鲜输入 Token", "freshInputTokens"], ["可见输出 Token", "visibleOutputTokens"], ["思考 Token", "reasoningTokens"],
  ["缓存命中率", "cacheHitRate"], ["思考占比", "reasoningRatio"],
  ["TTFT P50 (ms)", "ttftP50Ms"], ["TTFT P95 (ms)", "ttftP95Ms"],
  ["耗时 P50 (ms)", "durationP50Ms"], ["耗时 P95 (ms)", "durationP95Ms"],
  ["平均 TPS", "avgTps"], ["中位 TPS", "medianTps"],
  [ESTIMATED_COST_LABEL, "estimatedCostUsd"], ["缓存读省费 (USD)", "cacheSavedUsd"],
] as const satisfies readonly (readonly [string, keyof GatewayUsageTotals])[];

function csvCell(value: string | number | null): string {
  if (typeof value !== "string") return value === null ? "" : String(value);
  const safe = /^[\t\r]|^\s*[=+@-]/u.test(value) ? "'" + value : value;
  return '"' + safe.replace(/\r\n|\r|\n/g, "\r\n").replace(/"/g, '""') + '"';
}

function markdownCell(value: string | number | null): string {
  return String(value ?? "—").replace(/[\r\n]+/g, " ").replace(/[\\|`*_~[\]<>]/g, "\\$&");
}

export function formatUsageReport(summary: GatewayUsageSummary, format: GatewayUsageReportFormat, filters: GatewayUsageFilters = {}): string {
  const { range, groupBy, gatewayId, fromDate, toDate, totals, budgetStatus, source } = summary;
  const rows = [...summary.rows].sort((a, b) => (b.totalTokens ?? 0) - (a.totalTokens ?? 0) || a.key.localeCompare(b.key));
  if (format === "json") {
    const { facets: _facets, ...report } = summary;
    return JSON.stringify({ ...report, rows }, null, 2) + "\n";
  }
  const filtersLabel = ([
    ["工作区", filters.workspaceId], ["目录", filters.workspacePath], ["身份", filters.identityId],
    ["秘书", filters.secretaryId], ["会话记录", filters.recordId],
    ["席位", filters.memberId], ["模型", filters.model], ["引擎", filters.targetId],
    ["账号", filters.accountId], ["模型组", filters.groupId], ["外部 Key", filters.externalKeyId],
  ] as const).flatMap(([label, value]) => value === undefined ? [] : [label + " " + (value || "未归因")]).join(" · ");
  const header = ["Token 排名", "名称", ...REPORT_METRICS.map(([label]) => label), "定价来源"];
  const metrics = (usage: GatewayUsageTotals) => REPORT_METRICS.map(([, key]) => {
    const value = usage[key];
    return typeof value === "number" && (key === "cacheHitRate" || key === "reasoningRatio") ? (value * 100).toFixed(1) + "%" : value;
  });
  const detail = rows.map((row, i) => [i + 1, row.label, ...metrics(row),
    row.priceSource + (row.billing === "subscription" ? "（订阅折算）" : row.billing === "mixed" ? "（含订阅折算）" : "")]);
  const overall = [null, "合计", ...metrics(totals), null];
  const spent = (value: number, known?: boolean) => known !== false ? value : value ? `已定价 ${value}（总额未知）` : "未知";
  const burnKnown = budgetStatus.dailyBurnUsdKnown !== false;
  const budget = [
    ["今日花费 (USD)", spent(budgetStatus.todayUsd, budgetStatus.todayUsdKnown)], ["每日预算 (USD)", budgetStatus.config.dailyUsd ?? null],
    ["本月花费 (USD)", spent(budgetStatus.monthUsd, budgetStatus.monthUsdKnown)], ["每月预算 (USD)", budgetStatus.config.monthlyUsd ?? null],
    ["今日 Token", budgetStatus.todayTokens], ["每日 Token 预算", budgetStatus.config.dailyTokens ?? null],
    ["本月 Token", budgetStatus.monthTokens], ["每月 Token 预算", budgetStatus.config.monthlyTokens ?? null],
    ["日均烧速 (USD)", burnKnown ? budgetStatus.dailyBurnUsd : "未知"], ["日均烧速 (Token)", budgetStatus.dailyBurnTokens],
    ["月末预测 (USD)", burnKnown && budgetStatus.monthUsdKnown !== false ? budgetStatus.projectedMonthUsd : "未知"], ["月末预测 (Token)", budgetStatus.projectedMonthTokens],
    ["预算状态", budgetStatus.alertLevel],
  ] as const;
  if (format === "csv") {
    const heading = ["范围", "时段", "维度", "开始日期", "结束日期", "数据源", ...header, ...budget.map(([label]) => label)];
    const scope = [gatewayId, filtersLabel].filter(Boolean).join(" · ") || "all";
    const records = [overall, ...detail].map((row, index) => [scope, range, groupBy, fromDate, toDate, source,
      ...row, ...budget.map(([, value]) => index === 0 ? value : null)]);
    return [heading, ...records].map(row => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
  }
  const tableRow = (row: (string | number | null)[]) => "| " + row.map(markdownCell).join(" | ") + " |";
  const scope = [gatewayId && "仅网关 " + gatewayId, filtersLabel].filter(Boolean).join(" · ") || "全部";
  return [
    "# 网关用量报表", "",
    `时段 ${range}（${fromDate} 至 ${toDate}） · ${DIMENSIONS[groupBy]}`,
    `范围 ${markdownCell(scope)} · ${source}`, "",
    `- 请求数 ${totals.requests}`,
    `- 失败数 ${totals.errors}`,
    `- 总 Token ${totals.totalTokens ?? "—"}，缓存读 Token ${totals.cacheReadTokens ?? "—"}`,
    `- 无感救场 ${totals.failoverSaves}`,
    `- ${ESTIMATED_COST_LABEL} ${totals.estimatedCostUsd ?? "—"}`,
    `- 缓存读省费 (USD) ${totals.cacheSavedUsd ?? "—"}`, "",
    ...(totals.unpricedRequests ? [`另有 ${totals.unpricedRequests} 次未定价请求未计入花费。`, ""] : []),
    "## 预算执行", "", ...budget.map(([label, value]) => `- ${label} ${value ?? "—"}`), "",
    "## Token 排行", "",
    tableRow(header), tableRow(header.map(() => "---")), tableRow(overall), ...detail.map(tableRow), "",
  ].join("\n");
}

export async function createUsageReport(
  summary: GatewayUsageSummary, format: GatewayUsageReportFormat, exportDir?: string, filters?: GatewayUsageFilters,
): Promise<GatewayUsageReportResult> {
  const { range, groupBy, gatewayId, fromDate, toDate } = summary;
  const generatedAt = new Date().toISOString();
  const timestamp = generatedAt.slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  const filename = `hikoo-gateway-usage-${range}-${groupBy}-${timestamp}.${format === "markdown" ? "md" : format}`;
  const content = formatUsageReport(summary, format, filters);
  const report = { format, range, groupBy, gatewayId, fromDate, toDate, filename, content, generatedAt };
  if (exportDir === undefined) return report;

  const dir = resolve(exportDir);
  if (!(await stat(dir).catch(() => undefined))?.isDirectory()) {
    throw invalidArgument("Select an existing directory for the usage report.");
  }
  const savedPath = join(dir, filename);
  const tempPath = join(dir, "." + randomUUID() + ".tmp");
  const tempFile = await open(tempPath, "wx", 0o600);
  try {
    try {
      await tempFile.writeFile(content, "utf8");
    } finally {
      await tempFile.close();
    }
    await rename(tempPath, savedPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
  return { ...report, savedPath };
}
