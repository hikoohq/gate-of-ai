import type { GatewayProtocol, ProviderGateway } from "@hikoo-core/ai-scroll-spec";
import type { EgressPreset } from "../contract.js";
import type { ResolvedProviderAdapter } from "./base.js";
import { DeclarativeProviderAdapter } from "./declarative.js";
import { chinaAndLocalProviders } from "./presets/cn-and-local-providers.js";
import { standardProviders } from "./presets/standard-providers.js";
import { AnthropicAdapter } from "./providers/anthropic.js";
import { CloudflareWorkersAiAdapter, CohereAdapter } from "./providers/cloudflare-cohere.js";
import { ChutesAdapter, GiteeAiAdapter, StepFunAdapter } from "./providers/custom-catalog-providers.js";
import { DeepSeekAdapter } from "./providers/deepseek.js";
import { GoogleGeminiAdapter } from "./providers/google-gemini.js";
import { MiniMaxAdapter } from "./providers/minimax.js";
import { MoonshotAdapter } from "./providers/moonshot.js";
import { OpenCodeGoAdapter } from "./providers/opencode-go.js";
import { OpenRouterAdapter } from "./providers/openrouter.js";
import { LiteLlmAdapter, NewApiAdapter } from "./providers/proxy-gateways.js";

const CHANNEL_EGRESS_PRESETS: readonly EgressPreset[] = [
  { categoryId: "channel-telegram", label: "Telegram 渠道", domains: ["api.telegram.org"] },
  { categoryId: "channel-whatsapp", label: "WhatsApp 渠道", domains: ["web.whatsapp.com", "*.whatsapp.net", "*.whatsapp.com"] },
  { categoryId: "channel-line", label: "LINE 渠道", domains: ["api.line.me", "api-data.line.me"] },
  { categoryId: "channel-lark", label: "Lark / 飞书渠道", domains: ["open.feishu.cn", "open.larksuite.com", "*.feishu.cn", "*.larksuite.com"] },
  { categoryId: "channel-wechat", label: "微信渠道", domains: ["ilinkai.weixin.qq.com", "*.weixin.qq.com"] },
];

export const BUILTIN_ADAPTERS: readonly ResolvedProviderAdapter[] = [
  new DeclarativeProviderAdapter(standardProviders.genericOpenai),
  new DeclarativeProviderAdapter(standardProviders.openai),
  new AnthropicAdapter(),
  new OpenRouterAdapter(),
  new DeepSeekAdapter(),
  new DeclarativeProviderAdapter(chinaAndLocalProviders.siliconflow),
  new MoonshotAdapter(),
  new GoogleGeminiAdapter(),
  new DeclarativeProviderAdapter(chinaAndLocalProviders.dashscope),
  new DeclarativeProviderAdapter(chinaAndLocalProviders.bigmodel),
  new DeclarativeProviderAdapter(chinaAndLocalProviders.volcengineArk),
  new MiniMaxAdapter(),
  new OpenCodeGoAdapter(),
  new DeclarativeProviderAdapter(standardProviders.xai),
  new DeclarativeProviderAdapter(standardProviders.groq),
  new DeclarativeProviderAdapter(standardProviders.mistral),
  new DeclarativeProviderAdapter(standardProviders.together),
  new DeclarativeProviderAdapter(standardProviders.fireworks),
  new DeclarativeProviderAdapter(standardProviders.deepinfra),
  new DeclarativeProviderAdapter(standardProviders.cerebras),
  new DeclarativeProviderAdapter(standardProviders.perplexity),
  new DeclarativeProviderAdapter(chinaAndLocalProviders.baichuan),
  new DeclarativeProviderAdapter(chinaAndLocalProviders.hunyuan),
  new StepFunAdapter(),
  new DeclarativeProviderAdapter(chinaAndLocalProviders.yi01ai),
  new DeclarativeProviderAdapter(chinaAndLocalProviders.qianfan),
  new DeclarativeProviderAdapter(chinaAndLocalProviders.nvidiaNim),
  new DeclarativeProviderAdapter(chinaAndLocalProviders.ollama),
  new DeclarativeProviderAdapter(chinaAndLocalProviders.lmstudio),
  new DeclarativeProviderAdapter(chinaAndLocalProviders.vllm),
  new DeclarativeProviderAdapter(standardProviders.azureOpenai),
  new DeclarativeProviderAdapter(standardProviders.awsBedrock),
  new DeclarativeProviderAdapter(standardProviders.googleVertex),
  new CloudflareWorkersAiAdapter(),
  new DeclarativeProviderAdapter(standardProviders.vercelAiGateway),
  new CohereAdapter(),
  new DeclarativeProviderAdapter(standardProviders.huggingface),
  new DeclarativeProviderAdapter(standardProviders.sambanova),
  new DeclarativeProviderAdapter(standardProviders.novita),
  new DeclarativeProviderAdapter(standardProviders.nebius),
  new DeclarativeProviderAdapter(standardProviders.hyperbolic),
  new ChutesAdapter(),
  new DeclarativeProviderAdapter(chinaAndLocalProviders.modelscope),
  new GiteeAiAdapter(),
  new DeclarativeProviderAdapter(chinaAndLocalProviders.infiniAi),
  new DeclarativeProviderAdapter(chinaAndLocalProviders.ppio),
  new NewApiAdapter(),
  new LiteLlmAdapter(),
];

export const BUILTIN_BY_ID = new Map(BUILTIN_ADAPTERS.map(adapter => [adapter.info.id, adapter]));
export const BUILTIN_EGRESS_PRESETS: readonly EgressPreset[] = [
  ...BUILTIN_ADAPTERS.flatMap(({ info }) => info.egress ? [info.egress] : []),
  ...CHANNEL_EGRESS_PRESETS,
];

export function defaultAdapterIdForProtocol(protocol: GatewayProtocol): string {
  return protocol === "anthropic-messages" ? "anthropic" : "generic-openai";
}

export function builtinAdapterFor(gateway: Pick<ProviderGateway, "adapter" | "protocol">): ResolvedProviderAdapter | undefined {
  return BUILTIN_BY_ID.get(gateway.adapter ?? defaultAdapterIdForProtocol(gateway.protocol));
}
