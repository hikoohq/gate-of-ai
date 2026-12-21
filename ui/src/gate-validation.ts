/**
 * Pure frontend validation helpers for gate-of-ai UI.
 * Kept DOM-free so unit tests can exercise every rule under Node.
 */

export const MAX_BUDGET_USD = 1_000_000_000;
export const MAX_BUDGET_TOKENS = 1_000_000_000_000_000;
export const MAX_MODEL_UNIT_PRICE = 10_000;

export const GATEWAY_TIMEOUT_MIN_MS = 5_000;
export const GATEWAY_TIMEOUT_MAX_MS = 600_000;
export const FAILOVER_COOLDOWN_MIN_MS = 5_000;
export const FAILOVER_COOLDOWN_MAX_MS = 600_000;
export const FAILOVER_MAX_ATTEMPTS_MIN = 1;
export const FAILOVER_MAX_ATTEMPTS_MAX = 10;
export const HTTP_STATUS_MIN = 400;
export const HTTP_STATUS_MAX = 599;

export type BudgetParseResult =
  | { ok: true; value: number | null }
  | { ok: false; reason: "must_be_positive" | "must_be_integer" | "exceeds_max"; max?: number };

/** Strict > 0 bounded optional budget validator (#29). Empty string -> null (unlimited). */
export function parseOptionalPositiveBudget(
  raw: string,
  opts?: { integer?: boolean },
): BudgetParseResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0) {
    return { ok: false, reason: "must_be_positive" };
  }
  if (opts?.integer && !Number.isSafeInteger(num)) {
    return { ok: false, reason: num > MAX_BUDGET_TOKENS ? "exceeds_max" : "must_be_integer", max: MAX_BUDGET_TOKENS };
  }
  const max = opts?.integer ? MAX_BUDGET_TOKENS : MAX_BUDGET_USD;
  if (num > max) {
    return { ok: false, reason: "exceeds_max", max };
  }
  return { ok: true, value: num };
}

export type UnitPriceParseResult =
  | { ok: true; value: number }
  | { ok: false; reason: "invalid" | "exceeds_max"; max?: number };

/** Bounded model unit price validator: 0 <= price <= 10,000 USD / 1M tokens (#69). */
export function parseBoundedUnitPrice(raw: string): UnitPriceParseResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: 0 };
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) {
    return { ok: false, reason: "invalid" };
  }
  if (num > MAX_MODEL_UNIT_PRICE) {
    return { ok: false, reason: "exceeds_max", max: MAX_MODEL_UNIT_PRICE };
  }
  return { ok: true, value: num };
}

export type IntRangeResult = "ok" | "invalid";

export function validateOptionalIntRange(raw: string, min: number, max: number): IntRangeResult {
  const trimmed = raw.trim();
  if (!trimmed) return "ok";
  if (!/^-?\d+$/.test(trimmed)) return "invalid";
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < min || num > max) return "invalid";
  return "ok";
}

export interface RetryableStatusesCheck {
  valid: boolean;
  invalidTokens: string[];
  disallowedCodes: number[];
  validCodes: number[];
}

/** Validate comma/whitespace-separated HTTP status codes 400..599 for failover.retryableStatuses (#63). */
export function validateRetryableStatusesInput(
  raw: string,
  nonRetryable: ReadonlySet<number>,
): RetryableStatusesCheck {
  const trimmed = raw.trim();
  if (!trimmed) return { valid: true, invalidTokens: [], disallowedCodes: [], validCodes: [] };
  const parts = trimmed.split(/[\s,，]+/).filter(Boolean);
  const invalidTokens: string[] = [];
  const disallowedCodes: number[] = [];
  const validCodes: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) {
      invalidTokens.push(part);
      continue;
    }
    const code = Number(part);
    if (!Number.isSafeInteger(code) || code < HTTP_STATUS_MIN || code > HTTP_STATUS_MAX) {
      invalidTokens.push(part);
      continue;
    }
    if (nonRetryable.has(code)) {
      if (!disallowedCodes.includes(code)) disallowedCodes.push(code);
      continue;
    }
    if (!validCodes.includes(code)) validCodes.push(code);
  }
  return {
    valid: invalidTokens.length === 0 && disallowedCodes.length === 0 && validCodes.length > 0,
    invalidTokens,
    disallowedCodes,
    validCodes,
  };
}

function isValidIpv4(value: string): boolean {
  const parts = value.split(".");
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return false;
    const n = Number(part);
    if (n < 0 || n > 255) return false;
  }
  return true;
}

/**
 * Unified host check aligned with `@hikoo-core/ai-scroll-spec/src/network.ts` (#77/#103):
 * - All-numeric dotted strings must pass strict IPv4 (rejects `999.1.2.3`, `012.2.3.4`)
 * - All other hosts validate via ASCII/IDN DNS labels with a non-numeric TLD label
 */
function isValidHostOrDomain(raw: string): boolean {
  if (!raw || raw.length > 253) return false;
  if (/[\x00-\x20:/\\@?#*]/.test(raw)) return false;
  const trimmed = raw.endsWith(".") ? raw.slice(0, -1) : raw;
  if (!trimmed || trimmed.length > 253) return false;
  if (/^\d+(?:\.\d+)*$/.test(trimmed)) return isValidIpv4(trimmed);
  let ascii = trimmed.toLowerCase();
  if (/[^\x00-\x7f]/.test(ascii)) {
    try {
      ascii = new URL(`http://${ascii}`).hostname;
    } catch {
      return false;
    }
  }
  if (!ascii || ascii.length > 253) return false;
  const labels = ascii.split(".");
  if (/^\d+$/.test(labels[labels.length - 1])) return false;
  for (const label of labels) {
    if (!label || label.length > 63) return false;
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return false;
  }
  return true;
}

/**
 * Shared wildcard-or-host predicate used by both proxy routing rules and local adapter egress domains (#77/#103).
 */
function isValidWildcardOrHost(raw: string, requireDotInWildcard: boolean): boolean {
  const value = raw.trim();
  if (!value || /[\x00-\x20/\\@?#]/.test(value)) return false;
  if (value.startsWith("*.")) {
    const rest = value.slice(2);
    if (!rest || /^\d+(?:\.\d+)*$/.test(rest)) return false;
    if (requireDotInWildcard && !rest.replace(/\.$/, "").includes(".")) return false;
    return isValidHostOrDomain(rest);
  }
  return isValidHostOrDomain(value);
}

/**
 * Mirror `routePatternPreview` from `@hikoo-core/ai-scroll-spec/src/network.ts` (#77/#103):
 * strip query/fragment and `userinfo@` credentials, then clamp to 64 characters.
 */
export function routePatternPreview(pattern: string): string {
  return pattern
    .trim()
    .split(/[?#]/, 1)[0]
    .replace(/^((?:[a-z][a-z\d+.-]*:)?[\\/]+)?[^\\/]*@/i, "$1")
    .slice(0, 64);
}

/** Validate a single proxy route target: hostname, `*.domain`, IPv4, or IPv4 CIDR (#77). */
export function isValidProxyRoutePattern(raw: string): boolean {
  const pattern = raw.trim();
  if (!pattern || /[\x00-\x20\\@?#]/.test(pattern)) return false;
  const cidr = /^([0-9.]+)\/(0|[1-9][0-9]?)$/.exec(pattern);
  if (cidr) {
    return isValidIpv4(cidr[1]) && Number(cidr[2]) <= 32;
  }
  if (pattern.includes("/")) return false;
  return isValidWildcardOrHost(pattern, false);
}

/** Split custom routing rules ONLY by comma or newline — never whitespace (#77). */
export function parseCustomRoutePatterns(raw: string): string[] {
  return raw
    .split(/[,，\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function validateCustomRouteDomains(
  raw: string,
): { ok: true; patterns: string[] } | { ok: false; reason: "empty" | "invalid"; invalidPatterns?: string[] } {
  const patterns = parseCustomRoutePatterns(raw);
  if (patterns.length === 0) return { ok: false, reason: "empty" };
  const invalidPatterns = patterns.filter((p) => !isValidProxyRoutePattern(p)).map((p) => routePatternPreview(p));
  if (invalidPatterns.length > 0) return { ok: false, reason: "invalid", invalidPatterns };
  return { ok: true, patterns };
}

/** Validate local adapter HTTP(S) URLs mirroring gate-of-ai/src/local-adapters.ts (#103). */
export function isValidAdapterHttpUrl(
  raw: string,
  opts?: { httpsOnly?: boolean; allowQuery?: boolean },
): boolean {
  const val = raw.trim();
  if (!val) return true;
  if (/[\x00-\x1f\x7f\\\s]/.test(val)) return false;
  if (!/^https?:\/\//i.test(val)) return false;
  if (!opts?.allowQuery && val.includes("?")) return false;
  if (val.includes("#")) return false;
  try {
    const url = new URL(val);
    if (opts?.httpsOnly && url.protocol !== "https:") return false;
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (url.username || url.password) return false;
    return Boolean(url.hostname);
  } catch {
    return false;
  }
}

/** Validate local adapter relative path mirroring gate-of-ai/src/local-adapters.ts (#103). */
export function isValidAdapterRelativePath(raw: string, opts?: { allowQuery?: boolean }): boolean {
  const val = raw.trim();
  if (!val) return true;
  if (val.length > 256) return false;
  if (!val.startsWith("/") || val.startsWith("//")) return false;
  if (/[\\#\x00-\x1f\x7f\s]/.test(val)) return false;
  if (!opts?.allowQuery && val.includes("?")) return false;
  const pathOnly = val.split("?", 1)[0];
  return !pathOnly.split("/").some((seg) => seg.replace(/%2e/gi, ".") === "..");
}

/** Validate local adapter quota endpoint: relative path or HTTPS URL without credentials/fragment (#103). */
export function isValidAdapterQuotaEndpoint(raw: string): boolean {
  const val = raw.trim();
  if (!val) return false;
  if (val.startsWith("/")) return isValidAdapterRelativePath(val, { allowQuery: true });
  return isValidAdapterHttpUrl(val, { httpsOnly: true, allowQuery: true });
}

const UNSAFE_QUOTA_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

/** Validate local adapter quota JSON path (#103). */
export function isValidAdapterQuotaPath(raw: string): boolean {
  const val = raw.trim();
  if (!val) return true;
  if (!/^[A-Za-z0-9_$-]{1,64}(?:\.[A-Za-z0-9_$-]{1,64}){0,7}$/.test(val)) return false;
  return !val.split(".").some((seg) => UNSAFE_QUOTA_PATH_SEGMENTS.has(seg.toLowerCase()));
}

/** Validate a single local adapter egress domain: hostname, `*.domain` (with dot), or IPv4 (#103). */
export function isValidAdapterEgressDomain(raw: string): boolean {
  return isValidWildcardOrHost(raw, true);
}

/**
 * Pure read-only usage data source factory for UsagePanel (#18).
 * Never invokes host refresh callbacks so UsageDashboard refreshSeq cannot self-loop.
 */
export function createGatewayUsageDataSource<TSummary, TLedger, TQuery extends object>(
  bridge: { invoke<T>(method: string, params?: unknown): Promise<T> } | null,
  unavailableMessage: () => string,
): {
  fetchSummary: (query: TQuery) => Promise<TSummary>;
  fetchLedger: (query: TQuery) => Promise<TLedger>;
} {
  return {
    fetchSummary: async (query) => {
      if (!bridge) throw new Error(unavailableMessage());
      return bridge.invoke<TSummary>("gateway.usage.summary", {
        ...query,
        source: "gateway",
      });
    },
    fetchLedger: async (query) => {
      if (!bridge) throw new Error(unavailableMessage());
      return bridge.invoke<TLedger>("gateway.usage.ledger", {
        ...query,
        source: "gateway",
      });
    },
  };
}

export interface VmDefaultFollowInput {
  virtualModels: ReadonlyArray<{ id: string }>;
  defaultModel: string;
  vmIdx: number;
  nextId?: string;
  trackedDefaultIdx: number | null;
}

/**
 * Keep defaultModel tracking the same virtual-model row across multi-step renames (e.g. "B" -> "" -> "C")
 * without hijacking an explicitly cleared defaultModel (#104).
 */
export function resolveVmDefaultOnEdit(input: VmDefaultFollowInput): {
  shouldFollowDefault: boolean;
  nextDefaultModel: string;
  nextTrackedDefaultIdx: number | null;
} {
  const prevVm = input.virtualModels[input.vmIdx];
  if (input.nextId === undefined || !prevVm) {
    return {
      shouldFollowDefault: false,
      nextDefaultModel: input.defaultModel,
      nextTrackedDefaultIdx: input.trackedDefaultIdx,
    };
  }
  const curDefault = input.defaultModel.trim();
  const prevId = prevVm.id.trim();
  const matchedByValue = curDefault !== "" && curDefault === prevId;
  const matchedByTrackedRow =
    curDefault === "" && prevId === "" && input.trackedDefaultIdx === input.vmIdx;

  if (matchedByValue || matchedByTrackedRow) {
    return {
      shouldFollowDefault: true,
      nextDefaultModel: input.nextId,
      nextTrackedDefaultIdx: input.vmIdx,
    };
  }
  return {
    shouldFollowDefault: false,
    nextDefaultModel: input.defaultModel,
    nextTrackedDefaultIdx: input.trackedDefaultIdx,
  };
}

export function shiftTrackedIndexOnMove(
  trackedIdx: number | null,
  fromIdx: number,
  toIdx: number,
): number | null {
  if (trackedIdx === null) return null;
  if (trackedIdx === fromIdx) return toIdx;
  if (trackedIdx === toIdx) return fromIdx;
  return trackedIdx;
}

export function shiftTrackedIndexOnRemove(
  trackedIdx: number | null,
  removedIdx: number,
): number | null {
  if (trackedIdx === null) return null;
  if (trackedIdx === removedIdx) return null;
  return trackedIdx > removedIdx ? trackedIdx - 1 : trackedIdx;
}
