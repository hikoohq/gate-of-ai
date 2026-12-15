import { isIPv4, isIPv6 } from "node:net";
import {
  invalidArgument,
  isVortexError,
  PROXY_NODE_DIRECT,
  unavailable,
  type NetworkEgressEndpoint,
  type PluginHostBridge,
} from "@hikoo-core/ai-law-contracts";
import {
  checkId,
  normalizeGatewayProxyUrl,
  type ProviderGateway,
} from "@hikoo-core/ai-scroll-spec";
import { z } from "@hikoo-core/ai-tide-core";
import { stripIpv6Brackets, type ProxyAuthCredentials, type ResolvedProxyConfig } from "@hikoo-core/ai-tide-core/net";
import { PLUGIN_ID, type GatewaySecretRevealResult, type ProxyImportPreviewResult } from "./contract.js";
import { dispatchUpstreamRequest, readBoundedBody } from "./transport.js";

const CORE_ID = "vortex.core";
const CORE_CAPABILITY = "hikoo.core";
export const DEFAULT_LISTEN_PORT = 18321;
export const listenPortSchema = z.number().int().min(1024).max(65535);
const SUBSCRIPTION_MAX_BYTES = 1024 * 1024;
const MAX_SUBSCRIPTION_REDIRECTS = 5;
const subscriptionRedirects = new Set([301, 302, 303, 307, 308]);

function restrictedIpv4(first: number, second: number): boolean {
  return first === 0 || first === 10 || first === 127 ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
}

function restrictedRedirectHost(hostname: string): boolean {
  const host = stripIpv6Brackets(hostname).replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (isIPv4(host)) {
    const [first, second] = host.split(".").map(Number);
    return restrictedIpv4(first, second);
  }
  if (!isIPv6(host)) return false;
  // URL canonicalizes dotted IPv4-mapped literals to their two hexadecimal words.
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(host);
  if (mapped) {
    const address = (parseInt(mapped[1], 16) << 16) | parseInt(mapped[2], 16);
    return restrictedIpv4(address >>> 24, (address >>> 16) & 0xff);
  }
  const first = parseInt(host.split(":")[0], 16);
  return host === "::" || host === "::1" || (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
}

export function resolveSubscriptionRedirect(currentUrl: string, location: string): URL {
  let target: URL;
  try { target = new URL(location, currentUrl); }
  catch { throw unavailable("Invalid proxy subscription redirect URL."); }
  if (target.protocol !== "https:" || target.username || target.password || restrictedRedirectHost(target.hostname)) {
    throw unavailable("Proxy subscription redirects require an HTTPS public destination without credentials.");
  }
  return target;
}

export interface ProviderProxyAuthInput {
  proxyUsername?: string; proxyPassword?: string; clearProxyAuth?: boolean;
  pastedAuth?: ProxyAuthCredentials;
}
export interface DraftProxyOverride extends ProviderProxyAuthInput { id?: string }

export function proxySecretKey(gatewayId: string): string { return `plugins/${PLUGIN_ID}/proxy:${checkId(gatewayId)}`; }

export function splitProxyUrl(raw: string): { url: string; auth?: ProxyAuthCredentials } {
  let url: URL;
  let username: string;
  let password: string;
  try {
    url = new URL(raw.trim());
    username = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
  } catch {
    throw invalidArgument("代理地址或凭据编码无效。");
  }
  if ([username, password].some((value) => /[\x00\r\n]/.test(value) || Buffer.byteLength(value) > 255)) {
    throw invalidArgument("代理凭据须为单行，最多 255 UTF-8 字节。");
  }
  url.username = "";
  url.password = "";
  return {
    url: normalizeGatewayProxyUrl(url.href),
    ...(username || password ? { auth: { username, password } } : {}),
  };
}

function mergeProxyAuth(input: ProviderProxyAuthInput, stored?: ProxyAuthCredentials): ProxyAuthCredentials | undefined {
  const { proxyUsername, proxyPassword, clearProxyAuth, pastedAuth } = input;
  if (clearProxyAuth) {
    if (proxyUsername || proxyPassword || pastedAuth) {
      throw invalidArgument("Choose either new proxy credentials or clearing stored proxy credentials.");
    }
    return;
  }
  const base = pastedAuth ?? stored;
  const username = proxyUsername || base?.username || "";
  const password = proxyPassword || base?.password || "";
  return username || password ? { username, password } : undefined;
}

function sameAuth(left?: ProxyAuthCredentials, right?: ProxyAuthCredentials): boolean {
  return left?.username === right?.username && left?.password === right?.password;
}

function parseVaultAuth(raw?: string): ProxyAuthCredentials | undefined {
  if (!raw) return;
  try {
    const record = JSON.parse(raw) as Partial<ProxyAuthCredentials>;
    const username = typeof record?.username === "string" ? record.username : "";
    const password = typeof record?.password === "string" ? record.password : "";
    return username || password ? { username, password } : undefined;
  } catch {
    return;
  }
}

export class SettingsStore {
  constructor(
    private readonly host: PluginHostBridge,
    private readonly request = dispatchUpstreamRequest,
  ) {}

  private core<T>(method: string, params: Record<string, unknown>): Promise<T> {
    return this.host.callCapability<T>(CORE_CAPABILITY, method, params, { pluginId: CORE_ID });
  }

  private async readOptionalSecret(key: string): Promise<string | undefined> {
    const [entry] = await this.core<Array<{ key: string; configured: boolean }>>("secrets.status", { keys: [key] });
    if (!entry?.configured) return undefined;
    try {
      return await this.core<string>("secrets.readOwn", { key });
    } catch (error) {
      if (isVortexError(error) && error.code === "FAILED_PRECONDITION") return undefined;
      throw error;
    }
  }

  private async setSecret(key: string, value?: string): Promise<void> {
    if (value === undefined) await this.core("secrets.delete", { key });
    else await this.core("secrets.set", { key, value });
  }

  async getProviderProxyAuthMap(ids: readonly string[]): Promise<Map<string, boolean>> {
    const out = new Map<string, boolean>();
    if (ids.length === 0) return out;
    const keys = ids.map((id) => proxySecretKey(id));
    const rows = await this.core<Array<{ key: string; configured: boolean }>>("secrets.status", { keys });
    for (let i = 0; i < ids.length; i++) out.set(ids[i], Boolean(rows[i]?.configured));
    return out;
  }

  async revealProviderProxyAuth(id: string): Promise<GatewaySecretRevealResult> {
    const auth = parseVaultAuth(await this.readOptionalSecret(proxySecretKey(id)));
    return auth
      ? { id, kind: "proxy", configured: true, ...auth }
      : { id, kind: "proxy", configured: false, username: null, password: null };
  }

  async saveProviderProxy<T>(
    id: string,
    input: ProviderProxyAuthInput,
    save: () => Promise<T>,
  ): Promise<{ status: T; proxyAuthConfigured: boolean }> {
    const key = proxySecretKey(id);
    const previous = await this.readOptionalSecret(key);
    const prior = parseVaultAuth(previous);
    const auth = mergeProxyAuth(input, prior);
    const changed = !sameAuth(prior, auth);
    if (changed) await this.setSecret(key, auth ? JSON.stringify(auth) : undefined);
    try {
      return { status: await save(), proxyAuthConfigured: Boolean(auth) };
    } catch (error) {
      if (changed) await this.setSecret(key, previous).catch(() => undefined);
      throw error;
    }
  }

  async forgetProviderProxyAuth(id: string): Promise<void> {
    await this.setSecret(proxySecretKey(id));
  }

  async importNetworkNodes({
    raw,
    url,
    defaultFourPartProtocol,
  }: {
    raw?: string;
    url?: string;
    defaultFourPartProtocol?: "http" | "socks5";
  }): Promise<ProxyImportPreviewResult> {
    let text = raw ?? "";
    if (url !== undefined) {
      let target = URL.canParse(url) ? new URL(url) : undefined;
      if (!target || !["http:", "https:"].includes(target.protocol) || target.username || target.password) {
        throw invalidArgument("Enter a valid HTTP or HTTPS subscription URL.");
      }
      for (let redirects = 0; ; redirects++) {
        const proxy = await this.resolveDefaultProxy(target.href);
        const response = await this.request({ url: target.href, headers: new Headers(), timeoutMs: 15_000, proxy });
        if (subscriptionRedirects.has(response.status)) {
          response.destroy();
          if (redirects >= MAX_SUBSCRIPTION_REDIRECTS) throw unavailable("Too many proxy subscription redirects.");
          const location = response.headers.get("location");
          if (!location) throw unavailable("Proxy subscription redirect is missing a destination.");
          target = resolveSubscriptionRedirect(target.href, location);
          continue;
        }
        if (!response.ok) {
          response.destroy();
          throw unavailable(`Proxy subscription request failed (HTTP ${response.status}).`);
        }
        const body = await readBoundedBody(response, SUBSCRIPTION_MAX_BYTES + 1);
        if (body.truncated) throw invalidArgument("Proxy subscription exceeds 1 MiB.");
        text = body.text;
        break;
      }
    }
    const parse = (value: string) =>
      this.core<ProxyImportPreviewResult>("network.nodes.importParse", {
        raw: value,
        ...(defaultFourPartProtocol ? { defaultFourPartProtocol } : {}),
      });
    const result = await parse(text);
    if (!result.nodes.length) {
      const encoded = text.replace(/\s+/g, "");
      if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(encoded)) {
        const decoded = Buffer.from(encoded.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
        if (decoded.includes("://") || decoded.includes("proxies:") || /(?:^|\n)\S+:\d{1,5}:[^:\r\n]*:.+/.test(decoded)) {
          return parse(decoded);
        }
      }
    }
    return result;
  }

  async resolveEffectiveProxy(
    gateway: ProviderGateway,
    override?: DraftProxyOverride,
  ): Promise<ResolvedProxyConfig> {
    const mode = gateway.proxy?.mode ?? "default";
    if (mode === "direct") return { mode: "direct" };

    if (mode === "custom") {
      const targetUrl = gateway.proxy?.url;
      if (!targetUrl) throw invalidArgument("Custom proxy mode requires a valid proxy URL.");
      const lookupId = override ? override.id : gateway.id;
      const existing = lookupId ? parseVaultAuth(await this.readOptionalSecret(proxySecretKey(lookupId))) : undefined;
      const auth = mergeProxyAuth(override ?? {}, existing);
      return { mode: "custom", url: targetUrl, ...(auth ? { auth } : {}) };
    }

    if (mode === "node") {
      const nodeId = gateway.proxy?.nodeId!;
      if (nodeId === PROXY_NODE_DIRECT) return { mode: "direct" };
      const endpoint = await this.core<NetworkEgressEndpoint>("network.egress.endpoint", { nodeId });
      return endpoint.mode === "direct" ? { mode: "direct" } : { mode: "custom", url: endpoint.url };
    }
    return this.resolveDefaultProxy(gateway.upstreamUrl);
  }

  async resolveDefaultProxy(targetUrl: string): Promise<ResolvedProxyConfig> {
    const { hostname } = new URL(targetUrl);
    if (hostname === "localhost" || hostname === "localhost." || hostname === "[::1]" || (isIPv4(hostname) && hostname.startsWith("127."))) {
      return { mode: "direct" };
    }
    try {
      const endpoint = await this.core<NetworkEgressEndpoint>("network.egress.endpoint", {});
      return endpoint.mode === "direct" ? { mode: "direct" } : { mode: "default", url: endpoint.url };
    } catch (error) {
      if (!isVortexError(error) || error.code !== "NOT_FOUND") throw error;
      return { mode: "direct" };
    }
  }
}
