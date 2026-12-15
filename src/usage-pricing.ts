import { randomUUID } from "node:crypto";
import { open, rename, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { invalidArgument } from "@hikoo-core/ai-law-contracts";
import { isProviderGateway, type Gateway } from "@hikoo-core/ai-scroll-spec";
import { parseWithSchema, readJsonValidated, SerialQueue, hikooIdSchema, writeJsonAtomic, z } from "@hikoo-core/ai-tide-core";
import type {
  GatewayCustomPriceRule, GatewayDefaultPricePreset, GatewayModelPrice, GatewayPriceSource, GatewayPricingConfig,
  GatewayPricingResponse, GatewayUsageFilters, GatewayUsageGroupBy, GatewayUsageReportFormat, GatewayUsageReportResult,
  GatewayUsageSummary, GatewayUsageTotals,
} from "./contract.js";
import type { UsageRecordInput } from "./usage.js";

const makePrice = (inputPerM: number, outputPerM: number, cacheReadPerM: number, cacheWritePerM = inputPerM): GatewayModelPrice =>
  ({ inputPerM, outputPerM, cacheReadPerM, cacheWritePerM });

const preset = (pattern: string, label: string, price: GatewayModelPrice): GatewayDefaultPricePreset =>
  ({ pattern, label, ...price });

// Standard text reference prices. Claude uses 5-minute cache writes and Gemini uses the base context tier.
export const DEFAULT_MODEL_PRICES = [
  preset("gpt-5-nano", "GPT-5 nano", makePrice(0.05, 0.4, 0.005)),
  preset("gpt-5-mini", "GPT-5 mini", makePrice(0.25, 2, 0.025)),
  preset("gpt-5", "GPT-5", makePrice(1.25, 10, 0.125)),
  preset("gpt-4.1-nano", "GPT-4.1 nano", makePrice(0.1, 0.4, 0.025)),
  preset("gpt-4.1-mini", "GPT-4.1 mini", makePrice(0.4, 1.6, 0.1)),
  preset("gpt-4.1", "GPT-4.1", makePrice(2, 8, 0.5)),
  preset("gpt-4o-mini", "GPT-4o mini", makePrice(0.15, 0.6, 0.075)),
  preset("gpt-4o", "GPT-4o", makePrice(2.5, 10, 1.25)),
  preset("o4-mini", "o4-mini", makePrice(1.1, 4.4, 0.275)),
  preset("o3", "o3", makePrice(2, 8, 0.5)),
  preset("claude-opus-4", "Claude Opus 4", makePrice(15, 75, 1.5, 18.75)),
  preset("claude-sonnet-4", "Claude Sonnet 4", makePrice(3, 15, 0.3, 3.75)),
  preset("claude-haiku-4", "Claude Haiku 4.5", makePrice(1, 5, 0.1, 1.25)),
  preset("claude-3-5-sonnet", "Claude 3.5 Sonnet", makePrice(3, 15, 0.3, 3.75)),
  preset("claude-3-5-haiku", "Claude 3.5 Haiku", makePrice(0.8, 4, 0.08, 1)),
  preset("gemini-2.5-pro", "Gemini 2.5 Pro", makePrice(1.25, 10, 0.125)),
  preset("gemini-2.5-flash", "Gemini 2.5 Flash", makePrice(0.3, 2.5, 0.03)),
  preset("gemini-3", "Gemini 3 (Pro reference)", makePrice(2, 12, 0.2)),
  // The legacy chat and reasoner aliases use the Flash off-peak reference.
  preset("deepseek-chat", "DeepSeek Chat", makePrice(0.15, 0.6, 0.003)),
  preset("deepseek-reasoner", "DeepSeek Reasoner", makePrice(0.15, 0.6, 0.003)),
];

const zeroPrice = makePrice(0, 0, 0);
const loopbackHosts = new Set(["127.0.0.1", "localhost", "[::1]"]);

function defaultPrice(model?: string): GatewayDefaultPricePreset | undefined {
  const name = model?.replace(/^[^/]+\//, "");
  if (!name) return;
  return DEFAULT_MODEL_PRICES.find(({ pattern }) => name === pattern ||
    [pattern + "-", pattern + ".", pattern + "@"].some(prefix => name.startsWith(prefix)));
}

export function resolveBucketPrice(
  bucket: Pick<UsageRecordInput, "gatewayId" | "upstreamModel" | "billing"> & { model: string },
  rules: readonly GatewayCustomPriceRule[],
  gateway?: Gateway,
): { price: GatewayModelPrice | null; priceSource: Exclude<GatewayPriceSource, "mixed"> } {
  if (bucket.billing === "subscription") {
    return { price: null, priceSource: "subscription" };
  }
  const { gatewayId } = bucket;
  const model = bucket.model.trim().toLowerCase();
  const upstreamModel = bucket.upstreamModel?.trim().toLowerCase();
  const find = (id?: string, name?: string) => rules.find(rule =>
    rule.gatewayId === id && (rule.model?.trim().toLowerCase() || undefined) === name);
  const custom = (model ? find(gatewayId, model) : undefined)
    ?? (upstreamModel ? find(gatewayId, upstreamModel) : undefined)
    ?? find(gatewayId)
    ?? (model ? find(undefined, model) : undefined)
    ?? (upstreamModel ? find(undefined, upstreamModel) : undefined);
  if (custom) return { price: custom, priceSource: "custom" };
  if (gateway && isProviderGateway(gateway) && (gateway.adapter === "ollama" ||
      (gateway.authMode === "none" && loopbackHosts.has(new URL(gateway.upstreamUrl).hostname)))) {
    return { price: zeroPrice, priceSource: "ollama-free" };
  }
  const price = defaultPrice(model) ?? defaultPrice(upstreamModel);
  return { price: price ?? null, priceSource: price ? "default" : "unpriced" };
}

export function computeBucketCost(
  bucket: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; hasCacheRead?: boolean },
  price: GatewayModelPrice,
): { estimatedCostUsd: number; cacheSavedUsd: number | null } {
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, hasCacheRead } = bucket;
  const uncachedInput = Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens);
  return {
    estimatedCostUsd: (uncachedInput * price.inputPerM + cacheReadTokens * price.cacheReadPerM
      + cacheWriteTokens * price.cacheWritePerM + outputTokens * price.outputPerM) / 1e6,
    cacheSavedUsd: hasCacheRead ? cacheReadTokens * Math.max(0, price.inputPerM - price.cacheReadPerM) / 1e6 : null,
  };
}

const optionalText = z.string().trim().transform(value => value || undefined).optional();
const unitPrice = z.number().finite().nonnegative();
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
  rules: pricingRulesSchema,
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
    return { defaults: DEFAULT_MODEL_PRICES, rules, updatedAt };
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
  account: "按账号", "external-key": "按外部 Key", source: "按来源",
};
const ESTIMATED_COST_LABEL = "预估花费（API 参考价估算；订阅流量以账单为准） (USD)";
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
    ["席位", filters.memberId], ["模型", filters.model], ["引擎", filters.targetId],
    ["账号", filters.accountId], ["模型组", filters.groupId], ["外部 Key", filters.externalKeyId],
  ] as const).flatMap(([label, value]) => value === undefined ? [] : [label + " " + (value || "未归因")]).join(" · ");
  const header = ["Token 排名", "名称", ...REPORT_METRICS.map(([label]) => label), "定价来源"];
  const metrics = (usage: GatewayUsageTotals) => REPORT_METRICS.map(([, key]) => usage[key]);
  const detail = rows.map((row, i) => [i + 1, row.label, ...metrics(row), row.priceSource === "subscription" ? "订阅计费" : row.priceSource]);
  const overall = [null, "合计", ...metrics(totals), null];
  const budget = [
    ["今日花费 (USD)", budgetStatus.todayUsd], ["每日预算 (USD)", budgetStatus.config.dailyUsd ?? null],
    ["本月花费 (USD)", budgetStatus.monthUsd], ["每月预算 (USD)", budgetStatus.config.monthlyUsd ?? null],
    ["今日 Token", budgetStatus.todayTokens], ["每日 Token 预算", budgetStatus.config.dailyTokens ?? null],
    ["本月 Token", budgetStatus.monthTokens], ["每月 Token 预算", budgetStatus.config.monthlyTokens ?? null],
    ["日均烧速 (USD)", budgetStatus.dailyBurnUsd], ["日均烧速 (Token)", budgetStatus.dailyBurnTokens],
    ["月末预测 (USD)", budgetStatus.projectedMonthUsd], ["月末预测 (Token)", budgetStatus.projectedMonthTokens],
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
