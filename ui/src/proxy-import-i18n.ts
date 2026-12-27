import type { ProxyImportSkipReasonCode, ProxyImportSkipped } from "@hikoo-core/ai-law-contracts";
import { gt, type GateMessageKey } from "./i18n.js";
import {
  PROXY_NODE_DIRECT,
  PROXY_NODE_SYSTEM,
  formatProxyHostPort,
  fourPartProtocolValue,
  normalizeDomainPatterns,
  parseFourPartProxyLine,
  resolveEffectiveDefaultEgressMode,
  splitProxyUrlCredentials,
  type FourPartProtocolOption,
  type NetworkRoutingConfig,
  type ProxyNode,
  type ProxyNodeProtocol,
  type ProxyNodeXrayOptions,
} from "./network-types.js";

const SKIP_REASON_KEYS: Readonly<Record<ProxyImportSkipReasonCode, GateMessageKey>> = {
  DOCUMENT_TOO_LARGE: "gate.import.skip.documentTooLarge",
  INVALID_DOCUMENT: "gate.import.skip.invalidDocument",
  NODE_LIMIT_EXCEEDED: "gate.import.skip.nodeLimitExceeded",
  KERNEL_PROTOCOL_UNSUPPORTED: "gate.import.skip.kernelProtocolUnsupported",
  PROTOCOL_UNSUPPORTED: "gate.import.skip.protocolUnsupported",
  SHADOWSOCKS_PLUGIN_UNSUPPORTED: "gate.import.skip.ssPluginUnsupported",
  INVALID_NODE_OPTIONS: "gate.import.skip.invalidNodeOptions",
  INVALID_ENDPOINT_OR_CREDENTIALS: "gate.import.skip.invalidEndpoint",
};

export function formatProxyImportSkipReason(
  skipped: Pick<ProxyImportSkipped, "reasonCode" | "reason">,
): string {
  const code = skipped.reasonCode;
  if (code && Object.hasOwn(SKIP_REASON_KEYS, code)) {
    return gt(SKIP_REASON_KEYS[code]);
  }
  const raw = skipped.reason?.trim() ?? "";
  if (/exceeds 1 MiB/i.test(raw)) return gt("gate.import.skip.documentTooLarge");
  if (/Invalid JSON or YAML/i.test(raw)) return gt("gate.import.skip.invalidDocument");
  if (/limited to 500 nodes/i.test(raw)) return gt("gate.import.skip.nodeLimitExceeded");
  if (/not supported by the built-in Xray-core/i.test(raw)) return gt("gate.import.skip.kernelProtocolUnsupported");
  if (/Unsupported proxy protocol/i.test(raw)) return gt("gate.import.skip.protocolUnsupported");
  if (/SIP003 plugins are not supported/i.test(raw)) return gt("gate.import.skip.ssPluginUnsupported");
  if (/Invalid proxy endpoint or credentials/i.test(raw)) return gt("gate.import.skip.invalidEndpoint");
  return raw || gt("gate.import.skip.invalidEndpoint");
}

export interface NodeEditorDraft {
  editingId: string | null;
  name: string;
  url: string;
  protocol: ProxyNodeProtocol;
  host: string;
  port: string;
  proxyUsername: string;
  proxyPassword: string;
  clearProxyAuth: boolean;
  hasAuth: boolean;
  fourPartDetected: boolean;
  fourPartProtocol: FourPartProtocolOption;
  userTags: string[];
  xray?: ProxyNodeXrayOptions;
}

export const EMPTY_NODE_DRAFT: NodeEditorDraft = {
  editingId: null,
  name: "",
  url: "",
  protocol: "http",
  host: "",
  port: "7890",
  proxyUsername: "",
  proxyPassword: "",
  clearProxyAuth: false,
  hasAuth: false,
  fourPartDetected: false,
  fourPartProtocol: "http",
  userTags: [],
};

export function toIdSlug(raw: string): string {
  return raw
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

export function allocateUniqueNodeId(
  name: string,
  host: string,
  port: number,
  takenIds: ReadonlySet<string>,
  preferredId?: string,
): string {
  const prefSlug = preferredId ? toIdSlug(preferredId) : "";
  const nameSlug = toIdSlug(name);
  const hostSlug = toIdSlug(host) || "proxy";
  const rawPrefix = prefSlug
    ? prefSlug.slice(0, 44)
    : nameSlug
      ? `${nameSlug}-${hostSlug}-${port}`.slice(0, 48)
      : `${hostSlug}-${port}`.slice(0, 48);
  const prefix = rawPrefix.replace(/^-|-$/g, "") || `node-${port}`;
  let candidate = prefix === PROXY_NODE_DIRECT || prefix === PROXY_NODE_SYSTEM ? `node-${prefix}` : prefix;
  let seq = 2;
  while (takenIds.has(candidate)) {
    const suffix = `-${seq}`;
    candidate = `${prefix.slice(0, Math.max(1, 48 - suffix.length)).replace(/-$/g, "")}${suffix}`;
    seq += 1;
  }
  return candidate;
}

export function normalizeTagList(tags?: readonly string[]): string[] {
  if (!tags || tags.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function sameTagList(a?: readonly string[], b?: readonly string[]): boolean {
  const na = normalizeTagList(a);
  const nb = normalizeTagList(b);
  return na.length === nb.length && na.every((tag, idx) => tag === nb[idx]);
}

export function sameDomainPatternList(a?: readonly string[], b?: readonly string[]): boolean {
  const na = normalizeDomainPatterns(a).map((v) => v.toLowerCase());
  const nb = normalizeDomainPatterns(b).map((v) => v.toLowerCase());
  return na.length === nb.length && na.every((v, idx) => v === nb[idx]);
}

export function sameRoutingEditable(a: NetworkRoutingConfig, b: NetworkRoutingConfig): boolean {
  return (
    a.defaultNodeId === b.defaultNodeId &&
    resolveEffectiveDefaultEgressMode(a) === resolveEffectiveDefaultEgressMode(b) &&
    sameDomainPatternList(a.allowedDomains, b.allowedDomains) &&
    sameDomainPatternList(a.blockedDomains, b.blockedDomains) &&
    JSON.stringify(a.rules) === JSON.stringify(b.rules)
  );
}

export function sameNodes(a: readonly ProxyNode[], b: readonly ProxyNode[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function applyNodeUrlInputChange(prev: NodeEditorDraft, raw: string): NodeEditorDraft {
  const split = splitProxyUrlCredentials(raw, prev.fourPartProtocol);
  if (split && (split.username || split.password)) {
    return {
      ...prev,
      url: raw,
      fourPartDetected: Boolean(split.fourPart),
    };
  }
  const splitProtocol =
    split?.fourPart && split.protocol === "socks5" ? fourPartProtocolValue("socks5") : split?.protocol;
  return {
    ...prev,
    url: raw,
    fourPartDetected: false,
    ...(splitProtocol ? { protocol: splitProtocol } : {}),
    ...(split?.host ? { host: split.host } : {}),
    ...(split?.port ? { port: String(split.port) } : {}),
  };
}

export function commitNodeUrlCredentials(prev: NodeEditorDraft, raw = prev.url): NodeEditorDraft {
  const split = splitProxyUrlCredentials(raw, prev.fourPartProtocol);
  const splitProtocol =
    split?.fourPart && split.protocol === "socks5" ? fourPartProtocolValue("socks5") : split?.protocol;
  if (split && (split.username || split.password)) {
    return {
      ...prev,
      url:
        split.fourPart && splitProtocol && split.host && split.port
          ? `${splitProtocol}://${formatProxyHostPort(split.host, split.port)}`
          : split.cleanUrl,
      protocol: splitProtocol ?? prev.protocol,
      host: split.host ?? prev.host,
      port: split.port ? String(split.port) : prev.port,
      proxyUsername: split.username ?? prev.proxyUsername,
      proxyPassword: split.password ?? prev.proxyPassword,
      clearProxyAuth: false,
      fourPartDetected: Boolean(split.fourPart),
    };
  }
  return raw === prev.url ? prev : applyNodeUrlInputChange(prev, raw);
}

export function applyFourPartProtocolChange(
  prev: NodeEditorDraft,
  nextProto: FourPartProtocolOption,
): NodeEditorDraft {
  const nextProtocol = fourPartProtocolValue(nextProto);
  if (parseFourPartProxyLine(prev.url, nextProto)) {
    return {
      ...prev,
      fourPartProtocol: nextProto,
      protocol: nextProtocol,
    };
  }
  const nextUrl =
    prev.host && prev.port
      ? `${nextProtocol}://${formatProxyHostPort(prev.host, Number(prev.port))}`
      : prev.url.replace(/^(?:https?|socks5h?):\/\//i, `${nextProtocol}://`);
  return {
    ...prev,
    fourPartProtocol: nextProto,
    protocol: nextProtocol,
    url: nextUrl,
  };
}
