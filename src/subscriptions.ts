import {
  failedPrecondition, type GatewayAuthorizedSubscription, type GatewayAuthStartResult, type GatewayAuthStatus,
  type HarnessAdapter, type PluginHostBridge,
} from "@hikoo-core/ai-law-contracts";
import { isProviderGateway, type Gateway, type ProviderGateway } from "@hikoo-core/ai-scroll-spec";
import type { ResolvedProxyConfig } from "@hikoo-core/ai-tide-core/net";
import type { SubscriptionTargetInfo } from "./contract.js";
import type { SettingsStore } from "./settings.js";

export const CORE_ID = "vortex.core";

export function callGatewayCore<T>(host: PluginHostBridge, method: string, params: Record<string, unknown>): Promise<T> {
  return host.callCapability<T>("hikoo.core", method, params, { pluginId: CORE_ID });
}

function toOAuthProxy(proxy?: ResolvedProxyConfig) {
  if (!proxy?.url || proxy.mode === "direct") return undefined;
  return { mode: proxy.mode, url: proxy.url, ...(proxy.auth ? { auth: proxy.auth } : {}) };
}

function subscriptionBaseUrl(value: string): string | undefined {
  if (!URL.canParse(value)) return;
  const url = new URL(value);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.href.includes("#")) return;
  if (url.protocol === "https:" || (url.protocol === "http:" && loopback)) return url.href.replace(/\/+$/, "");
}

const unsupported = () => failedPrecondition("This gateway subscription target is unavailable.", { code: "SUBSCRIPTION_UNSUPPORTED" });
const destinationMismatch = () => failedPrecondition("Use the subscription target's upstream URL and protocol.", {
  code: "SUBSCRIPTION_DESTINATION_MISMATCH",
});

type HarnessTarget = Pick<HarnessAdapter, "targetId" | "displayName" | "capabilities" | "subscriptionProfile">;
export interface SubscriptionAuthorizationOptions {
  forceRefresh?: boolean;
  proxy?: ResolvedProxyConfig;
}

export class Subscriptions {
  constructor(private readonly host: PluginHostBridge, private readonly settings: SettingsStore) {}

  async listTargets(): Promise<SubscriptionTargetInfo[]> {
    const adapters = await this.host.callCapability<HarnessTarget[]>("harness.runtime", "harness.listAdapters", {})
      .catch(() => []);
    return adapters.flatMap(({ targetId, displayName, capabilities, subscriptionProfile }) => {
      if (capabilities?.subscriptionOAuth !== true || !subscriptionProfile) return [];
      const baseUrl = subscriptionBaseUrl(subscriptionProfile.baseUrl);
      return baseUrl ? [{ targetId, displayName, baseUrl, protocols: [...subscriptionProfile.protocols],
        supportsQuota: subscriptionProfile.supportsQuota }] : [];
    });
  }

  async requireSubscriptionTarget(gateway: ProviderGateway): Promise<void> {
    const target = (await this.listTargets()).find(({ targetId }) => targetId === gateway.subscriptionTarget);
    if (!target) throw unsupported();
    if (gateway.upstreamUrl !== target.baseUrl || !target.protocols.includes(gateway.protocol)) throw destinationMismatch();
  }

  status(gatewayId: string) {
    return callGatewayCore<GatewayAuthStatus>(this.host, "gateway.auth.status", { gatewayId });
  }

  async start(gateway: Gateway): Promise<GatewayAuthStartResult> {
    if (!isProviderGateway(gateway) || gateway.authMode !== "subscription") throw unsupported();
    await this.requireSubscriptionTarget(gateway);
    const proxy = toOAuthProxy(await this.settings.resolveEffectiveProxy(gateway));
    return callGatewayCore(this.host, "gateway.auth.start", { gatewayId: gateway.id, ...(proxy ? { proxy } : {}) });
  }

  cancel(gatewayId: string) {
    return callGatewayCore<{ cancelled: boolean }>(this.host, "gateway.auth.cancel", { gatewayId });
  }

  async logout(gatewayId: string, gateway?: Gateway, resolvedProxy?: ResolvedProxyConfig): Promise<{ loggedOut: true }> {
    const proxy = toOAuthProxy(resolvedProxy ?? (gateway && isProviderGateway(gateway)
      ? await this.settings.resolveEffectiveProxy(gateway).catch(() => undefined) : undefined));
    return callGatewayCore(this.host, "gateway.auth.logout", { gatewayId, ...(proxy ? { proxy } : {}) });
  }

  async authorizeSubscription(gateway: ProviderGateway, options: SubscriptionAuthorizationOptions = {}) {
    const proxy = toOAuthProxy(options.proxy);
    const result = await callGatewayCore<GatewayAuthorizedSubscription>(this.host, "gateway.authorizeSubscription", {
      gatewayId: gateway.id,
      ...(options.forceRefresh === true ? { forceRefresh: true } : {}),
      ...(proxy ? { proxy } : {}),
    });
    if (result.baseUrl !== gateway.upstreamUrl) throw destinationMismatch();
    return result;
  }
}
