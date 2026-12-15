import * as assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { failedPrecondition } from "@hikoo-core/ai-law-contracts";
import { isProviderGateway, readResource } from "@hikoo-core/ai-scroll-spec";
import { setup, ui } from "../gateway.test.js";

export const protocol = "openai-responses";
export const initialToken = "fixture-oauth-before-refresh", refreshedToken = "fixture-oauth-after-refresh";

export async function oauth(t: TestContext, baseUrl: string, alternate?: string, adapter?: Parameters<typeof setup>[1]) {
  const grants = new Map<string, string>();
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let expired = false;
  const targets = [["first", baseUrl], ["second", alternate]].filter(([, url]) => url).map(([targetId, url]) => ({
    targetId, displayName: targetId, capabilities: { subscriptionOAuth: true },
    subscriptionProfile: { baseUrl: url + "/", protocols: [protocol], supportsQuota: false },
  }));
  const app = await setup(t, adapter, {
    subscriptionAuthorized: (id) => grants.has(id),
    async handle(capability, method, params) {
      assert.equal(capability, method === "harness.listAdapters" ? "harness.runtime" : "hikoo.core");
      if (method === "harness.listAdapters") return targets;
      calls.push({ method, params });
      const id = String(params.gatewayId);
      switch (method) {
        case "gateway.auth.cancel": return { cancelled: false };
        case "gateway.auth.logout": return { loggedOut: grants.delete(id) };
      }
      const gateway = await readResource(app.home, "gateway", id);
      const target = gateway.kind === "gateway" && isProviderGateway(gateway) && gateway.authMode === "subscription"
        ? targets.find(({ targetId }) => targetId === gateway.subscriptionTarget) : undefined;
      const authorized = target !== undefined && grants.get(id) === target.targetId;
      if (method === "gateway.auth.status") return { supported: !!target, state: !target ? "unsupported" : authorized ? "logged-in" : "logged-out" };
      if (method === "gateway.auth.start") {
        assert.ok(target?.targetId);
        grants.set(id, target.targetId);
        return { flowId: "login-fixture" };
      }
      assert.equal(method, "gateway.authorizeSubscription");
      if (!authorized || (params.forceRefresh && expired)) throw failedPrecondition("Sign in first.", { code: "LOGIN_REQUIRED" });
      return { authorized: true, baseUrl: target.subscriptionProfile.baseUrl.replace(/\/+$/, ""), accessToken: params.forceRefresh ? refreshedToken : initialToken };
    },
  });
  return { ...app, calls, grants, expire: (value: boolean) => { expired = value; },
    auth: <T>(action: string) => app.call<T>("gateways.subscription." + action, { id: "sub" }, ui) };
}
