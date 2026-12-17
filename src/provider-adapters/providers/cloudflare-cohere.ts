import { invalidArgument, type ProviderModelListParseResult } from "@hikoo-core/ai-law-contracts";
import { BaseProviderAdapter, builtinAdapterInfo, getRequestPlan, type AdapterGateway, type AdapterHttpResponse, type AdapterRequestPlan } from "../base.js";
import { normalizeRemoteModels, parseOpenAiStyleModels } from "../catalog-parse.js";

function planCohereModels(gateway: AdapterGateway, cursor?: string): AdapterRequestPlan {
  return getRequestPlan(gateway, "/v1/models", { page_size: "100", ...(cursor ? { page_token: cursor } : {}) });
}

function parseCohereModels(_gateway: AdapterGateway, { body }: AdapterHttpResponse): ProviderModelListParseResult {
  const page = JSON.parse(body);
  const { models } = parseOpenAiStyleModels(body);
  const nextCursor = typeof page.next_page_token === "string" ? page.next_page_token.trim() : "";
  return { models, ...(nextCursor ? { nextCursor } : {}) };
}

function planCloudflareModels(gateway: AdapterGateway, cursor?: string): AdapterRequestPlan {
  const prefix = new URL(gateway.upstreamUrl).pathname.replace(/\/v1\/?$/, "");
  return getRequestPlan(gateway, `${prefix}/models/search`, { per_page: "50", page: cursor ?? "1", task: "Text Generation" });
}

function parseCloudflareModels(_gateway: AdapterGateway, { body }: AdapterHttpResponse): ProviderModelListParseResult {
  const page = JSON.parse(body);
  if (page?.success !== true || !Array.isArray(page.result)) {
    throw invalidArgument("Cloudflare 模型列表响应缺少有效的 result 数组。");
  }
  const { page: index, total_pages: totalPages, total_count: totalCount, per_page: perPage } = page.result_info ?? {};
  const hasNext = Number.isSafeInteger(totalPages) ? index < totalPages
    : Number.isSafeInteger(totalCount) && Number.isSafeInteger(perPage) && perPage > 0 && index * perPage < totalCount;
  const nextCursor = Number.isSafeInteger(index) && index >= 1 && hasNext ? String(index + 1) : undefined;
  return { models: normalizeRemoteModels(page.result), ...(nextCursor ? { nextCursor } : {}) };
}

export class CloudflareWorkersAiAdapter extends BaseProviderAdapter {
  constructor() {
    super(builtinAdapterInfo({
      id: "cloudflare-workers-ai",
      name: "Cloudflare Workers AI",
      egressDomains: ["api.cloudflare.com", "dash.cloudflare.com"],
      supportedProtocols: ["openai-chat"],
      quotaMode: "manual-only",
      consoleUrl: "https://dash.cloudflare.com/",
      defaultAuthMode: "api-key",
      defaultAuthHeader: "Authorization",
      defaultAuthPrefix: "Bearer ",
    }));
  }

  override async planListModels(gateway: AdapterGateway, cursor?: string): Promise<AdapterRequestPlan> {
    return planCloudflareModels(gateway, cursor);
  }

  override async parseModels(gateway: AdapterGateway, response: AdapterHttpResponse): Promise<ProviderModelListParseResult> {
    return parseCloudflareModels(gateway, response);
  }
}

export class CohereAdapter extends BaseProviderAdapter {
  constructor() {
    super(builtinAdapterInfo({
      id: "cohere",
      name: "Cohere",
      egressDomains: ["api.cohere.ai", "dashboard.cohere.com"],
      supportedProtocols: ["openai-chat"],
      defaultUpstreamUrl: "https://api.cohere.ai/compatibility/v1",
      quotaMode: "manual-only",
      consoleUrl: "https://dashboard.cohere.com/",
      defaultAuthMode: "api-key",
      defaultAuthHeader: "Authorization",
      defaultAuthPrefix: "Bearer ",
    }));
  }

  override async planListModels(gateway: AdapterGateway, cursor?: string): Promise<AdapterRequestPlan> {
    return planCohereModels(gateway, cursor);
  }

  override async parseModels(gateway: AdapterGateway, response: AdapterHttpResponse): Promise<ProviderModelListParseResult> {
    return parseCohereModels(gateway, response);
  }
}
