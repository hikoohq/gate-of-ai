import * as assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { failedPrecondition } from "@hikoo-core/ai-law-contracts";
import { setup, ui } from "../gateway.test.js";

export const protocol = "openai-responses";
export const initialToken = "fixture-oauth-before-refresh", refreshedToken = "fixture-oauth-after-refresh";

export async function oauth(t: TestContext, baseUrl: string, alternate?: string, adapter?: Parameters<typeof setup>[1]) {
  const grants = new Set<string>();
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let expired = false;
  const targets = [["first", baseUrl], ["second", alternate]].filter(([, url]) => url).map(([targetId, url]) => ({
    targetId, displayName: targetId, capabilities: { subscriptionOAuth: true },
    subscriptionProfile: { baseUrl: url + "/", protocols: [protocol], supportsQuota: false },
  }));
  const app = await setup(t, adapter, {
    subscriptionAuthorized: (id) => grants.has(id),
    handle(capability, method, params) {
      assert.equal(capability, method === "harness.listAdapters" ? "harness.runtime" : "hikoo.core");
      if (method === "harness.listAdapters") return targets;
      calls.push({ method, params });
      const id = String(params.gatewayId);
      switch (method) {
        case "gateway.auth.status": return { supported: true, state: grants.has(id) ? "logged-in" : "logged-out" };
        case "gateway.auth.start":
          grants.add(id);
          return { flowId: "login-fixture" };
        case "gateway.auth.cancel": return { cancelled: false };
        case "gateway.auth.logout": return { loggedOut: grants.delete(id) };
      }
      assert.equal(method, "gateway.authorizeSubscription");
      if (!grants.has(id) || (params.forceRefresh && expired)) throw failedPrecondition("Sign in first.", { code: "LOGIN_REQUIRED" });
      return { authorized: true, baseUrl, accessToken: params.forceRefresh ? refreshedToken : initialToken };
    },
  });
  return { ...app, calls, grants, expire: (value: boolean) => { expired = value; },
    auth: <T>(action: string) => app.call<T>("gateways.subscription." + action, { id: "sub" }, ui) };
}
