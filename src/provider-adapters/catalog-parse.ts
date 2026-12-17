import {
  invalidArgument, isProviderUpstreamProtocol,
  type GatewayRemoteModel, type ProviderModelListParseResult,
} from "@hikoo-core/ai-law-contracts";

export function catalogRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function reasoningEfforts(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const efforts = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string" || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(entry)) continue;
    const effort = entry.trim();
    if (effort && effort.length <= 32) efforts.add(effort);
    if (efforts.size === 16) break;
  }
  return efforts.size ? [...efforts] : undefined;
}

export function normalizeRemoteModels(items: unknown[]): GatewayRemoteModel[] {
  const byId = new Map<string, GatewayRemoteModel>();
  for (const raw of items) {
    const row = catalogRecord(raw);
    if (!row) continue;
    const rawId = typeof row.id === "string" ? row.id : typeof row.model === "string" ? row.model : typeof row.name === "string" ? row.name : "";
    const id = rawId.trim();
    if (!id || /[\x00\r\n]/.test(id) || byId.has(id)) continue;
    const nameRaw = typeof row.name === "string" ? row.name : typeof row.display_name === "string" ? row.display_name : undefined;
    const name = nameRaw?.trim() && nameRaw.trim() !== id && !/[\x00\r\n]/.test(nameRaw) ? nameRaw.trim() : undefined;
    const ownedRaw = typeof row.ownedBy === "string" ? row.ownedBy : typeof row.owned_by === "string" ? row.owned_by : undefined;
    const ownedBy = ownedRaw?.trim() && !/[\x00\r\n]/.test(ownedRaw) ? ownedRaw.trim() : undefined;
    const limit = catalogRecord(row.limit);
    const context = [row.contextLength, row.context_length, row.max_context_length, row.max_model_len, row.inputTokenLimit, limit?.context]
      .find((value): value is number => typeof value === "number" && Number.isFinite(value) && Math.round(value) > 0);
    const contextLength = context === undefined ? undefined : Math.round(context);
    const maxOutputTokens = [row.maxOutputTokens, row.max_output_tokens, row.max_completion_tokens, row.max_tokens,
      row.outputTokenLimit, catalogRecord(row.top_provider)?.max_completion_tokens, limit?.output]
      .find((value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0);
    const supportedProtocols = Array.isArray(row.supportedProtocols)
      ? [...new Set(row.supportedProtocols.filter(isProviderUpstreamProtocol))] : undefined;
    const reasoning = catalogRecord(catalogRecord(row.capabilities)?.reasoning);
    const efforts = reasoningEfforts(row.reasoningEfforts) ?? reasoningEfforts(reasoning?.effort);

    byId.set(id, {
      id,
      ...(name ? { name } : {}),
      ...(ownedBy ? { ownedBy } : {}),
      ...(contextLength !== undefined ? { contextLength } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(isProviderUpstreamProtocol(row.recommendedProtocol) ? { recommendedProtocol: row.recommendedProtocol } : {}),
      ...(supportedProtocols?.length ? { supportedProtocols } : {}),
      ...(efforts ? { reasoningEfforts: efforts } : {}),
    });
  }
  return [...byId.values()];
}

export function readOpenAiStyleCatalog(body: string): { rows: unknown[]; metadata?: Record<string, unknown> } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw invalidArgument("上游返回了非 JSON 模型列表响应。");
  }
  if (!parsed || typeof parsed !== "object") throw invalidArgument("上游返回的模型列表格式无效。");
  const metadata = catalogRecord(parsed);
  const rows = Array.isArray(metadata?.data) ? metadata.data : Array.isArray(metadata?.models) ? metadata.models : parsed;
  if (!Array.isArray(rows)) throw invalidArgument("上游响应中未找到模型列表数组（data 或 models）。");
  return { rows, metadata };
}

export function parseOpenAiStyleModels(body: string): ProviderModelListParseResult {
  return { models: normalizeRemoteModels(readOpenAiStyleCatalog(body).rows) };
}

export function parseAnthropicModels(body: string): ProviderModelListParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw invalidArgument("Anthropic 上游返回了非 JSON 模型列表响应。");
  }
  const obj = catalogRecord(parsed);
  if (!obj) throw invalidArgument("Anthropic 模型列表响应格式无效。");
  if (!Array.isArray(obj.data)) throw invalidArgument("Anthropic 模型列表响应缺少 data 数组。");
  const models = normalizeRemoteModels(obj.data);
  const nextCursor = obj.has_more === true && typeof obj.last_id === "string" && obj.last_id.trim()
    ? obj.last_id.trim() : undefined;
  return { models, ...(nextCursor ? { nextCursor } : {}) };
}
