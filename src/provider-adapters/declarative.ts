import type { ProviderErrorClassification } from "@hikoo-core/ai-law-contracts";
import { extractErrorSummary } from "../adapter-http.js";
import { parseProviderBalance } from "../quota-parsers.js";
import {
  anthropicBase, BaseProviderAdapter, builtinAdapterInfo, planOfficialBalance,
  type AdapterGateway, type BuiltinAdapterSpec, type ConsoleGateway,
} from "./base.js";

interface ErrorRule {
  code?: string | readonly string[] | RegExp;
  type?: string;
  status?: number | readonly number[];
  kind: Exclude<ProviderErrorClassification["kind"], "ok">;
  message: string;
  useUpstreamMessage?: boolean;
}

export interface RegionalConsoleUrl {
  hosts: readonly string[] | RegExp;
  url: string;
}

export interface DeclarativeAdapterSpec extends BuiltinAdapterSpec {
  modelsBase?: { from: RegExp; to: string } | "append-v1" | "append-v1-at-origin";
  balanceQuery?: { origin: string; path: string; field: string; unit: "cny" | "usd"; divisor?: number };
  regionalConsoleUrls?: readonly RegionalConsoleUrl[];
  errorRules?: readonly ErrorRule[];
}

export function regionalConsoleUrl(upstreamUrl: string | undefined, rules: readonly RegionalConsoleUrl[]): string | undefined {
  if (!upstreamUrl || !URL.canParse(upstreamUrl)) return undefined;
  const host = new URL(upstreamUrl).hostname.toLowerCase();
  return rules.find(({ hosts }) => hosts instanceof RegExp ? hosts.test(host) : hosts.includes(host))?.url;
}

export class DeclarativeProviderAdapter extends BaseProviderAdapter {
  constructor(private readonly spec: DeclarativeAdapterSpec) {
    const { modelsBase, balanceQuery, regionalConsoleUrls, errorRules, ...metadata } = spec;
    super(builtinAdapterInfo(metadata, balanceQuery !== undefined));
    if (balanceQuery) {
      const { origin, path, field, unit, divisor } = balanceQuery;
      this.planQuotaQuery = async gateway => planOfficialBalance(gateway, [origin], path);
      this.parseQuota = async (_gateway, { body }) => parseProviderBalance(body, field, unit, divisor);
    }
  }

  override resolveConsoleUrl(gateway: ConsoleGateway): string | undefined {
    return regionalConsoleUrl(gateway.upstreamUrl, this.spec.regionalConsoleUrls ?? []) ?? super.resolveConsoleUrl(gateway);
  }

  protected override resolveModelsBase(upstreamUrl: string, protocol?: AdapterGateway["protocol"]): string {
    const base = super.resolveModelsBase(upstreamUrl);
    const rule = this.spec.modelsBase;
    if (rule === "append-v1") return anthropicBase(base);
    if (rule === "append-v1-at-origin" && URL.canParse(base) && new URL(base).pathname === "/") return anthropicBase(base);
    if (rule && typeof rule === "object") {
      const endpoint = protocol === "anthropic-messages" ? base.replace(/\/anthropic\/v1$/, "/anthropic") : base;
      const modelsBase = endpoint.replace(rule.from, rule.to);
      if (modelsBase !== endpoint) return modelsBase;
    }
    return super.resolveModelsBase(base, protocol);
  }

  override async classifyError(gateway: AdapterGateway, status: number, headers: Headers, bodySnippet: string): Promise<ProviderErrorClassification> {
    const base = await super.classifyError(gateway, status, headers, bodySnippet);
    if (!this.spec.errorRules) return base;
    const { code, type, message } = extractErrorSummary(bodySnippet);
    const rule = this.spec.errorRules.find(candidate => {
      const codes = candidate.code;
      const matchesCode = code !== undefined && (codes instanceof RegExp ? codes.test(code)
        : typeof codes === "string" ? code === codes : codes?.includes(code));
      return matchesCode || candidate.type !== undefined && type === candidate.type
        || (typeof candidate.status === "number" ? candidate.status === status : candidate.status?.includes(status));
    });
    if (!rule) return base;
    const transient = rule.kind === "rate_limited" || rule.kind === "upstream_error";
    return {
      kind: rule.kind,
      retryable: transient || rule.kind === "quota_exhausted",
      ...(transient ? { retryAfterMs: base.retryAfterMs } : {}),
      message: (rule.useUpstreamMessage !== false && message?.slice(0, 240)) || rule.message.replace("{code}", code ?? ""),
    };
  }
}
