import type { ProviderGateway } from "@hikoo-core/ai-scroll-spec";
import { parseDeepSeekQuota } from "../../quota-parsers.js";
import { BaseProviderAdapter, builtinAdapterInfo, bearerOverride, stripSlash, type AdapterGateway, type AdapterHttpResponse, type AdapterRequestPlan } from "../base.js";

export class DeepSeekAdapter extends BaseProviderAdapter {
  constructor() {
    super(builtinAdapterInfo({
      id: "deepseek",
      name: "DeepSeek",
      egressDomains: ["api.deepseek.com", "platform.deepseek.com"],
      supportedProtocols: ["openai-chat", "anthropic-messages"],
      defaultUpstreamUrl: "https://api.deepseek.com/v1",
      protocolUpstreamUrls: {
        "openai-chat": "https://api.deepseek.com/v1",
        "anthropic-messages": "https://api.deepseek.com/anthropic",
      },
      quotaMode: "balance-api",
      consoleUrl: "https://platform.deepseek.com/usage",
      defaultAuthMode: "api-key",
      defaultAuthHeader: "Authorization",
      defaultAuthPrefix: "Bearer ",
    }, true));
  }

  protected override resolveModelsBase(upstreamUrl: string, protocol?: AdapterGateway["protocol"]): string {
    return super.resolveModelsBase(upstreamUrl.replace(/\/anthropic(?:\/v1)?\/?$/, "/v1"), protocol);
  }

  override async planQuotaQuery(gateway: AdapterGateway): Promise<AdapterRequestPlan | undefined> {
    return { url: stripSlash(gateway.upstreamUrl).replace(/\/(?:anthropic(?:\/v1)?|v1)$/, "") + "/user/balance", method: "GET", includeAuth: true, ...bearerOverride(gateway) };
  }

  override async parseQuota(_gateway: AdapterGateway, { body }: AdapterHttpResponse) {
    return parseDeepSeekQuota(body);
  }

  override transformRequestBody(gateway: ProviderGateway, body: Record<string, unknown>, bridged = false) {
    if (gateway.protocol !== "openai-chat") return;
    // The bridge cannot replay reasoning_content on a later tool result.
    const toolTurn = bridged && (Array.isArray(body.tools) && body.tools.length > 0 ||
      Array.isArray(body.messages) && body.messages.some(m => m?.role === "tool" || m?.tool_calls?.length));
    if (!toolTurn && body.max_completion_tokens === undefined) return;
    const { max_completion_tokens, ...request } = body;
    return { ...request, ...(max_completion_tokens !== undefined && { max_tokens: max_completion_tokens }),
      ...(toolTurn && { thinking: { type: "disabled" } }) };
  }
}
