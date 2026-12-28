import {
  ENCRYPTED_PROXY_PROTOCOLS,
  OFFICIAL_MARKET_CATEGORIES,
  PROXY_NODE_DIRECT,
  PROXY_NODE_PROTOCOLS,
  PROXY_NODE_SYSTEM,
  SANDBOX_EGRESS_MODES,
  STANDARD_PROXY_PROTOCOLS,
  isEncryptedProxyProtocol,
  type EgressPreset,
  type EncryptedProxyProtocol,
  type NetworkRoutingConfig,
  type SandboxEgressMode,
  type ProxyImportCommitParams,
  type ProxyImportCommitResult,
  type ProxyImportPreviewItem,
  type ProxyImportPreviewResult,
  type ProxyImportSkipped,
  type ProxyKernelInstallParams,
  type ProxyKernelSource,
  type ProxyKernelState,
  type ProxyKernelStatus,
  type ProxyNode,
  type ProxyNodeProbeResult,
  type ProxyNodeProtocol,
  type ProxyNodeSecret,
  type ProxyNodeXrayOptions,
  type StandardProxyProtocol,
  type VendorRouteRule,
  type XraySecurityMode,
  type XrayTransportNetwork,
} from "@hikoo-core/ai-law-contracts";
import type { GatewayVirtualModel } from "@hikoo-core/ai-scroll-spec";
import { resolveEgressRoute } from "@hikoo-core/ai-scroll-spec/egress-route";
import { gt, type GateMessageKey } from "./i18n.js";

type ProxyImportCommitItem = ProxyImportCommitParams["items"][number];

export {
  ENCRYPTED_PROXY_PROTOCOLS,
  OFFICIAL_MARKET_CATEGORIES,
  PROXY_NODE_DIRECT,
  PROXY_NODE_PROTOCOLS,
  PROXY_NODE_SYSTEM,
  SANDBOX_EGRESS_MODES,
  STANDARD_PROXY_PROTOCOLS,
  isEncryptedProxyProtocol,
  type EgressPreset,
  type EncryptedProxyProtocol,
  type GatewayVirtualModel,
  type NetworkRoutingConfig,
  type SandboxEgressMode,
  type ProxyImportCommitItem,
  type ProxyImportCommitResult,
  type ProxyImportPreviewItem,
  type ProxyImportPreviewResult,
  type ProxyImportSkipped,
  type ProxyKernelInstallParams,
  type ProxyKernelSource,
  type ProxyKernelState,
  type ProxyKernelStatus,
  type ProxyNode,
  type ProxyNodeProbeResult,
  type ProxyNodeProtocol,
  type ProxyNodeSecret,
  type ProxyNodeXrayOptions,
  type StandardProxyProtocol,
  type VendorRouteRule,
  type XraySecurityMode,
  type XrayTransportNetwork,
};

export interface RevealNodeSecretResult {
  configured: boolean;
  username: string | null;
  password: string | null;
  uuid?: string | null;
}

const EGRESS_PRESET_KEYS: Readonly<Record<string, GateMessageKey>> = {
  ollama: "gate.preset.ollama",
  "generic-openai": "gate.preset.genericOpenai",
  "channel-telegram": "gate.preset.telegram",
  "channel-whatsapp": "gate.preset.whatsapp",
  "channel-line": "gate.preset.line",
  "channel-lark": "gate.preset.lark",
  "channel-wechat": "gate.preset.wechat",
};

export function localizeEgressPresetLabel(categoryId: string, fallbackLabel: string): string {
  return Object.hasOwn(EGRESS_PRESET_KEYS, categoryId) ? gt(EGRESS_PRESET_KEYS[categoryId]) : fallbackLabel;
}

export const EMPTY_NETWORK_ROUTING: NetworkRoutingConfig = {
  specVersion: "1",
  nodes: [],
  rules: [],
  defaultNodeId: PROXY_NODE_SYSTEM,
  harnessLockdown: false,
  defaultEgressMode: "proxy-routed",
};

export function resolveEffectiveDefaultEgressMode(
  routing: Pick<NetworkRoutingConfig, "defaultEgressMode" | "harnessLockdown">,
): SandboxEgressMode {
  if (routing.defaultEgressMode && (SANDBOX_EGRESS_MODES as readonly string[]).includes(routing.defaultEgressMode)) {
    return routing.defaultEgressMode;
  }
  return routing.harnessLockdown ? "proxy-only" : "proxy-routed";
}

export function normalizeDomainPatterns(patterns?: readonly string[]): string[] {
  if (!patterns || patterns.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of patterns) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export function formatProxyHostPort(host: string, port: number): string {
  const displayHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `${displayHost}:${port}`;
}

export function formatProxyNodeAddress(node: Pick<ProxyNode, "protocol" | "host" | "port">): string {
  const hostPort = formatProxyHostPort(node.host, node.port);
  return isEncryptedProxyProtocol(node.protocol) ? hostPort : `${node.protocol}://${hostPort}`;
}

export function formatProxyProtocolBadge(node: Pick<ProxyNode, "protocol" | "xray">): string | null {
  if (!isEncryptedProxyProtocol(node.protocol)) return null;
  const security = node.xray?.security;
  if (node.protocol === "vless") {
    if (security === "reality") return "VLESS · Reality";
    if (security === "tls") return "VLESS · TLS";
    return "VLESS";
  }
  if (node.protocol === "vmess") {
    return security === "tls" ? "VMess · TLS" : "VMess";
  }
  if (node.protocol === "trojan") {
    return security === "reality" ? "Trojan · Reality" : "Trojan";
  }
  return "SS";
}

export function formatProxyXraySummary(node: Pick<ProxyNode, "protocol" | "xray">): string {
  if (!isEncryptedProxyProtocol(node.protocol)) return "";
  const x = node.xray;
  if (!x) return "";
  const parts: string[] = [];
  if (x.network) parts.push(x.network);
  if (x.cipher) parts.push(x.cipher);
  if (x.flow) parts.push(x.flow);
  if (x.sni) parts.push(`SNI ${x.sni}`);
  else if (x.hostHeader) parts.push(x.hostHeader);
  if (x.serviceName) parts.push(`grpc:${x.serviceName}`);
  else if (x.path) parts.push(x.path);
  return parts.join(" · ");
}

export function formatProxyNodeSelectLabel(node: ProxyNode): string {
  const badge = formatProxyProtocolBadge(node);
  return badge
    ? `${node.name} (${badge} · ${formatProxyHostPort(node.host, node.port)})`
    : `${node.name} (${formatProxyNodeAddress(node)})`;
}

export function proxyNodeLabel(nodeId: string, nodes: readonly ProxyNode[]): string {
  if (nodeId === PROXY_NODE_DIRECT) return gt("gate.net.direct");
  if (nodeId === PROXY_NODE_SYSTEM) return gt("gate.net.system");
  const found = nodes.find((n) => n.id === nodeId);
  return found ? formatProxyNodeSelectLabel(found) : nodeId;
}

export type FourPartProtocolOption = "http" | "socks5";
export type FourPartStoredProtocol = "http" | "socks5h";

/**
 * Maps the four-part protocol option to the stored proxy protocol.
 * SOCKS5 uses remote DNS (`socks5h`), matching `parseProxyImport` in vortex-of-ai.
 */
export function fourPartProtocolValue(option: FourPartProtocolOption): FourPartStoredProtocol {
  return option === "socks5" ? "socks5h" : "http";
}

/** Maps a stored proxy protocol back to the four-part option (legacy `socks5` stays editable as SOCKS5). */
export function fourPartProtocolOption(protocol: ProxyNodeProtocol | string): FourPartProtocolOption {
  return protocol === "socks5" || protocol === "socks5h" ? "socks5" : "http";
}

export interface ParsedFourPartProxy {
  protocol: "http" | "socks5";
  host: string;
  port: number;
  username: string;
  password: string;
  cleanUrl: string;
}

export function parseFourPartProxyLine(
  raw: string,
  defaultProtocol: "http" | "socks5" = "http",
): ParsedFourPartProxy | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1f\x7f\s]/.test(trimmed) || trimmed.includes("://")) return null;
  const match =
    /^\[([^\]]+)\]:(\d{1,5}):([^:]*):(.+)$/.exec(trimmed) ??
    /^([^:\s/\\@#?]+):(\d{1,5}):([^:]*):(.+)$/.exec(trimmed);
  if (!match) return null;
  const [, rawHost, rawPort, username, password] = match;
  if (!username && !password) return null;
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (new TextEncoder().encode(username).length > 255 || new TextEncoder().encode(password).length > 255) {
    return null;
  }
  const host = rawHost.replace(/^\[([^\]]+)\]$/, "$1").trim();
  if (!host || /[\s@/?#\\]/.test(host)) return null;
  return {
    protocol: defaultProtocol,
    host,
    port,
    username,
    password,
    cleanUrl: `${defaultProtocol}://${formatProxyHostPort(host, port)}`,
  };
}

export function resolvePastedInputValue(
  currentValue: string,
  pastedText: string,
  selectionStart?: number | null,
  selectionEnd?: number | null,
): string {
  const start =
    typeof selectionStart === "number" && Number.isFinite(selectionStart)
      ? Math.max(0, Math.min(selectionStart, currentValue.length))
      : currentValue.length;
  const end =
    typeof selectionEnd === "number" && Number.isFinite(selectionEnd)
      ? Math.max(start, Math.min(selectionEnd, currentValue.length))
      : currentValue.length;
  return currentValue.slice(0, start) + pastedText + currentValue.slice(end);
}

export function splitProxyUrlCredentials(
  raw: string,
  defaultFourPartProtocol: "http" | "socks5" = "http",
): {
  cleanUrl: string;
  protocol?: StandardProxyProtocol;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  fourPart?: boolean;
} | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const fourPart = parseFourPartProxyLine(trimmed, defaultFourPartProtocol);
  if (fourPart) {
    return { ...fourPart, fourPart: true };
  }
  try {
    const u = new URL(trimmed);
    const proto = u.protocol.replace(/:$/, "").toLowerCase();
    if (proto !== "http" && proto !== "https" && proto !== "socks5" && proto !== "socks5h") return null;
    if (!u.hostname) return null;
    const defaultPort = proto === "https" ? 443 : proto === "http" ? 80 : 1080;
    const port = u.port ? Number(u.port) : defaultPort;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    const host = u.hostname.replace(/^\[([^\]]+)\]$/, "$1");
    const cleanUrl = `${proto}://${formatProxyHostPort(host, port)}`;
    const username = u.username ? decodeURIComponent(u.username) : undefined;
    const password = u.password ? decodeURIComponent(u.password) : undefined;
    return { cleanUrl, protocol: proto, host, port, username, password };
  } catch {
    return null;
  }
}

export function getErrorDetailCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const record = err as { details?: { code?: unknown }; cause?: { details?: { code?: unknown } } };
  if (typeof record.details?.code === "string") return record.details.code;
  if (typeof record.cause?.details?.code === "string") return record.cause.details.code;
  return undefined;
}

export type EgressPreviewMatch =
  | { status: "unknown" }
  | {
      status: "matched";
      nodeId: string;
      reason: "loopback" | "rule" | "default";
      ruleId?: string;
      ruleLabel?: string;
    };

/**
 * Resolves the egress route preview for a provider upstream URL using the single
 * shared matcher from `@hikoo-core/ai-scroll-spec/egress-route`.
 * Empty, malformed, or non-HTTP(S) upstreams return `{ status: "unknown" }`
 * instead of pretending to match a rule or fallback.
 */
export function resolveEgressPreview(
  upstreamUrl: string | undefined,
  routing: NetworkRoutingConfig,
): EgressPreviewMatch {
  const raw = (upstreamUrl ?? "").trim();
  if (!raw) return { status: "unknown" };
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { status: "unknown" };
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    return { status: "unknown" };
  }
  const route = resolveEgressRoute(parsed.href, routing);
  return {
    status: "matched",
    nodeId: route.nodeId,
    reason: route.reason,
    ...(route.ruleId ? { ruleId: route.ruleId } : {}),
    ...(route.ruleLabel ? { ruleLabel: route.ruleLabel } : {}),
  };
}

export function egressPreviewRuleText(
  preview: Extract<EgressPreviewMatch, { status: "matched" }>,
): string | undefined {
  if (preview.reason === "loopback") return gt("gate.net.loopback");
  if (preview.reason === "rule") {
    return preview.ruleId
      ? localizeEgressPresetLabel(preview.ruleId, preview.ruleLabel || preview.ruleId)
      : preview.ruleLabel;
  }
  return undefined;
}

export function isProxyNodeDisabled(nodeId: string | undefined, nodes: readonly ProxyNode[]): boolean {
  if (!nodeId || nodeId === PROXY_NODE_DIRECT || nodeId === PROXY_NODE_SYSTEM) return false;
  return nodes.find((n) => n.id === nodeId)?.enabled === false;
}

export function buildEgressNodeSelectOptions(
  nodes: readonly ProxyNode[],
  currentNodeId?: string,
): Array<{ value: string; label: string; disabled?: boolean }> {
  const options: Array<{ value: string; label: string; disabled?: boolean }> = [
    { value: PROXY_NODE_DIRECT, label: gt("gate.net.direct") },
    { value: PROXY_NODE_SYSTEM, label: gt("gate.net.system") },
    ...nodes
      .filter((n) => n.enabled !== false)
      .map((n) => ({
        value: n.id,
        label: formatProxyNodeSelectLabel(n),
      })),
  ];
  if (currentNodeId && currentNodeId !== PROXY_NODE_DIRECT && currentNodeId !== PROXY_NODE_SYSTEM) {
    const current = nodes.find((n) => n.id === currentNodeId);
    if (current && current.enabled === false) {
      options.push({
        value: current.id,
        label: gt("gate.proxyTab.optDisabledNode", { label: formatProxyNodeSelectLabel(current) }),
        disabled: true,
      });
    }
  }
  return options;
}

export function formatDisabledNodeSaveError(err: unknown, nodes: readonly ProxyNode[]): string | null {
  if (!err || typeof err !== "object") return null;
  const rec = err as {
    details?: { nodeId?: unknown };
    cause?: { details?: { nodeId?: unknown } };
  };
  const details = rec.details ?? rec.cause?.details;
  const nodeId = typeof details?.nodeId === "string" && details.nodeId.trim() ? details.nodeId.trim() : undefined;
  if (!nodeId || !isProxyNodeDisabled(nodeId, nodes)) return null;
  const matched = nodes.find((n) => n.id === nodeId);
  return gt("gate.proxyTab.err.disabledNodeSave", { name: matched?.name || nodeId });
}

export type PendingNodeAuthEntry = { username?: string; password?: string; uuid?: string } | null;

/** Canonical signature of a proxy node's connection parameters (excludes cosmetic name/tags). */
export function proxyNodeConnectionSignature(
  node: Pick<ProxyNode, "protocol" | "host" | "port" | "hasAuth" | "enabled" | "xray">,
): string {
  return JSON.stringify([
    node.protocol,
    node.host,
    node.port,
    Boolean(node.hasAuth),
    node.enabled !== false,
    node.xray ?? null,
  ]);
}

/**
 * Shared probeability predicate for both single-node and batch latency probes:
 * a node can only be probed when it exists in `savedNodes`, its connection parameters
 * match the saved configuration, and it has no pending credential update/clear.
 */
export function isProxyNodeProbeable(
  draftNode: ProxyNode,
  savedNodes: readonly ProxyNode[],
  pendingNodeAuth: Readonly<Record<string, PendingNodeAuthEntry>>,
): boolean {
  if (Object.hasOwn(pendingNodeAuth, draftNode.id)) return false;
  const saved = savedNodes.find((n) => n.id === draftNode.id);
  if (!saved) return false;
  return proxyNodeConnectionSignature(draftNode) === proxyNodeConnectionSignature(saved);
}

export type ProbeNodeOutcome = "ok" | "error" | "missing-kernel" | "skipped";

export function filterValidProbeBatchOutcomes(
  entries: readonly { outcome: ProbeNodeOutcome; invalidated: boolean }[],
): Exclude<ProbeNodeOutcome, "skipped">[] {
  return entries
    .filter((entry): entry is { outcome: Exclude<ProbeNodeOutcome, "skipped">; invalidated: false } =>
      !entry.invalidated && entry.outcome !== "skipped",
    )
    .map((entry) => entry.outcome);
}

/**
 * Builds the `NetworkRoutingConfig` payload for `gateway.network.routing.save`,
 * preserving shell-managed `marketMirrorUrl` from the latest loaded server routing
 * when present (and omitting it when absent/cleared).
 */
export function buildNetworkRoutingSaveConfig(
  draft: NetworkRoutingConfig,
  serverRouting: Pick<NetworkRoutingConfig, "marketMirrorUrl">,
): NetworkRoutingConfig {
  const validNodeIds = new Set<string>([
    PROXY_NODE_DIRECT,
    PROXY_NODE_SYSTEM,
    ...draft.nodes.map((n) => n.id),
  ]);
  const mirrorUrl =
    typeof serverRouting.marketMirrorUrl === "string" && serverRouting.marketMirrorUrl.trim()
      ? serverRouting.marketMirrorUrl.trim()
      : undefined;
  const effectiveEgressMode = resolveEffectiveDefaultEgressMode(draft);
  const allowedDomains = normalizeDomainPatterns(draft.allowedDomains);
  const blockedDomains = normalizeDomainPatterns(draft.blockedDomains);
  return {
    specVersion: "1",
    nodes: draft.nodes,
    rules: draft.rules.map((r) => (validNodeIds.has(r.nodeId) ? r : { ...r, nodeId: PROXY_NODE_SYSTEM })),
    defaultNodeId: validNodeIds.has(draft.defaultNodeId) ? draft.defaultNodeId : PROXY_NODE_SYSTEM,
    harnessLockdown: effectiveEgressMode === "proxy-only",
    defaultEgressMode: effectiveEgressMode,
    ...(allowedDomains.length > 0 ? { allowedDomains } : {}),
    ...(blockedDomains.length > 0 ? { blockedDomains } : {}),
    ...(mirrorUrl !== undefined ? { marketMirrorUrl: mirrorUrl } : {}),
  };
}

/** Normalizes a `gateway.network.routing.save` response while preserving `marketMirrorUrl` and egress policy fields. */
export function normalizeSavedNetworkRouting(savedRaw: NetworkRoutingConfig): NetworkRoutingConfig {
  const mirrorUrl =
    typeof savedRaw.marketMirrorUrl === "string" && savedRaw.marketMirrorUrl.trim()
      ? savedRaw.marketMirrorUrl.trim()
      : undefined;
  const effectiveEgressMode = resolveEffectiveDefaultEgressMode(savedRaw);
  const allowedDomains = normalizeDomainPatterns(savedRaw.allowedDomains);
  const blockedDomains = normalizeDomainPatterns(savedRaw.blockedDomains);
  return {
    specVersion: savedRaw.specVersion ?? "1",
    nodes: savedRaw.nodes,
    rules: savedRaw.rules,
    defaultNodeId: savedRaw.defaultNodeId,
    harnessLockdown: effectiveEgressMode === "proxy-only",
    defaultEgressMode: effectiveEgressMode,
    ...(allowedDomains.length > 0 ? { allowedDomains } : {}),
    ...(blockedDomains.length > 0 ? { blockedDomains } : {}),
    ...(mirrorUrl !== undefined ? { marketMirrorUrl: mirrorUrl } : {}),
  };
}

/**
 * Updates staged `pendingNodeAuth` after confirming the proxy node editor:
 * - `clearProxyAuth: true` -> `null` (explicit Vault secret deletion)
 * - non-empty `newAuth` -> replaces staged secret
 * - neither -> deletes any previously staged entry so saved server state stays unchanged
 */
export function resolveNextPendingNodeAuth(
  prev: Readonly<Record<string, PendingNodeAuthEntry>>,
  input: {
    nodeId: string;
    clearProxyAuth: boolean;
    newAuth?: { username?: string; password?: string; uuid?: string } | null;
  },
): Record<string, PendingNodeAuthEntry> {
  const next: Record<string, PendingNodeAuthEntry> = { ...prev };
  if (input.clearProxyAuth) {
    next[input.nodeId] = null;
  } else if (input.newAuth) {
    next[input.nodeId] = input.newAuth;
  } else {
    delete next[input.nodeId];
  }
  return next;
}

/** Builds a standard proxy node while preserving `existing.enabled` on edits (new nodes default `enabled: true`). */
export function buildEditedStandardProxyNode(input: {
  existing?: ProxyNode;
  id: string;
  name: string;
  protocol: ProxyNodeProtocol;
  host: string;
  port: number;
  hasAuth: boolean;
}): ProxyNode {
  return {
    ...(input.existing ?? {}),
    id: input.id,
    name: input.name,
    protocol: input.protocol,
    host: input.host,
    port: input.port,
    hasAuth: input.hasAuth,
    enabled: input.existing ? input.existing.enabled : true,
  };
}

/**
 * Keeps an open custom-rule editor's egress node aligned when the matching rule row's
 * inline selector changes, so saving the rule never overwrites the newer choice.
 */
export function syncCustomRuleEditorNodeId(input: {
  customRuleOpen: boolean;
  editingRuleId: string | null;
  currentEditorNodeId: string;
  changedRuleId: string;
  nextNodeId: string;
}): string {
  if (input.customRuleOpen && input.editingRuleId === input.changedRuleId) {
    return input.nextNodeId;
  }
  return input.currentEditorNodeId;
}
