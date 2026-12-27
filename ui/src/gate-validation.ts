/**
 * Pure UI input parsing and state helpers for gate-of-ai.
 * Backend schemas remain the single validation boundary.
 */

export type BudgetParseResult =
  | { ok: true; value: number | null }
  | { ok: false; reason: "must_be_positive" | "must_be_integer" };

/** Parses optional positive budget text into a JSON number or null (unlimited). */
export function parseOptionalPositiveBudget(
  raw: string,
  opts?: { integer?: boolean },
): BudgetParseResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0) return { ok: false, reason: "must_be_positive" };
  if (opts?.integer && !Number.isSafeInteger(num)) return { ok: false, reason: "must_be_integer" };
  return { ok: true, value: num };
}

export type UnitPriceParseResult =
  | { ok: true; value: number }
  | { ok: false; reason: "invalid" };

/** Parses optional non-negative model unit price text into a JSON number. */
export function parseBoundedUnitPrice(raw: string): UnitPriceParseResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: 0 };
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) return { ok: false, reason: "invalid" };
  return { ok: true, value: num };
}

/** Splits custom routing rules by comma or newline. */
export function parseCustomRoutePatterns(raw: string): string[] {
  return raw.split(/[,，\r\n]+/).map((s) => s.trim()).filter(Boolean);
}

/** Pure read-only usage data source factory for UsagePanel. */
export function createGatewayUsageDataSource<TSummary, TLedger, TQuery extends object>(
  bridge: { invoke<T>(method: string, params?: unknown): Promise<T> } | null,
  unavailableMessage: () => string,
): {
  fetchSummary: (query: TQuery) => Promise<TSummary>;
  fetchLedger: (query: TQuery) => Promise<TLedger>;
} {
  const call = <T>(method: string, query: TQuery): Promise<T> => {
    if (!bridge) return Promise.reject(new Error(unavailableMessage()));
    return bridge.invoke<T>(method, { ...query, source: "gateway" });
  };
  return {
    fetchSummary: (query) => call<TSummary>("gateway.usage.summary", query),
    fetchLedger: (query) => call<TLedger>("gateway.usage.ledger", query),
  };
}

export interface VmDefaultFollowInput {
  virtualModels: ReadonlyArray<{ id: string; exposed?: boolean }>;
  defaultModel: string;
  vmIdx: number;
  nextId?: string;
  trackedDefaultIdx: number | null;
}

export function resolveTrackedDefaultVmIdx(
  virtualModels: ReadonlyArray<{ id: string; exposed?: boolean }>,
  defaultModel: string,
  trackedDefaultIdx: number | null,
): number | null {
  const curDefault = defaultModel.trim();
  if (
    trackedDefaultIdx !== null &&
    trackedDefaultIdx >= 0 &&
    trackedDefaultIdx < virtualModels.length &&
    virtualModels[trackedDefaultIdx].exposed !== false &&
    virtualModels[trackedDefaultIdx].id.trim() === curDefault
  ) {
    return trackedDefaultIdx;
  }
  if (!curDefault) return null;
  const exposedIdx = virtualModels.findIndex(
    (vm) => vm.exposed !== false && vm.id.trim() === curDefault,
  );
  if (exposedIdx >= 0) return exposedIdx;
  const anyIdx = virtualModels.findIndex((vm) => vm.id.trim() === curDefault);
  return anyIdx >= 0 ? anyIdx : null;
}

export function resolveVmDefaultOnEdit(input: VmDefaultFollowInput): {
  shouldFollowDefault: boolean;
  nextDefaultModel: string;
  nextTrackedDefaultIdx: number | null;
} {
  const prevVm = input.virtualModels[input.vmIdx];
  if (input.nextId === undefined || !prevVm) {
    return { shouldFollowDefault: false, nextDefaultModel: input.defaultModel, nextTrackedDefaultIdx: input.trackedDefaultIdx };
  }
  const curDefault = input.defaultModel.trim();
  const prevId = prevVm.id.trim();
  const tracked = resolveTrackedDefaultVmIdx(input.virtualModels, input.defaultModel, input.trackedDefaultIdx);
  const follow =
    tracked === input.vmIdx &&
    ((curDefault !== "" && curDefault === prevId) || (curDefault === "" && prevId === ""));
  return follow
    ? { shouldFollowDefault: true, nextDefaultModel: input.nextId, nextTrackedDefaultIdx: input.vmIdx }
    : { shouldFollowDefault: false, nextDefaultModel: input.defaultModel, nextTrackedDefaultIdx: tracked };
}

export function shiftTrackedIndexOnMove(trackedIdx: number | null, fromIdx: number, toIdx: number): number | null {
  if (trackedIdx === null) return null;
  if (trackedIdx === fromIdx) return toIdx;
  if (trackedIdx === toIdx) return fromIdx;
  return trackedIdx;
}

export function shiftTrackedIndexOnRemove(trackedIdx: number | null, removedIdx: number): number | null {
  if (trackedIdx === null || trackedIdx === removedIdx) return null;
  return trackedIdx > removedIdx ? trackedIdx - 1 : trackedIdx;
}

export function reorderItemsByIndices<T>(
  items: readonly T[],
  orderedIndices: readonly number[],
): { next: T[]; oldToNew: Map<number, number> } | null {
  if (orderedIndices.length !== items.length) return null;
  const seen = new Set<number>();
  const next: T[] = [];
  const oldToNew = new Map<number, number>();
  for (let newIdx = 0; newIdx < orderedIndices.length; newIdx += 1) {
    const oldIdx = orderedIndices[newIdx];
    if (oldIdx < 0 || oldIdx >= items.length || seen.has(oldIdx)) return null;
    seen.add(oldIdx);
    next.push(items[oldIdx]);
    oldToNew.set(oldIdx, newIdx);
  }
  return { next, oldToNew };
}

export function remapPrefixedRecord(
  prev: Record<string, boolean>,
  prefix: string,
  prevLength: number,
  mapOldIndex: (oldIdx: number) => number | null,
): Record<string, boolean> {
  const token = `${prefix}:`;
  const next: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(prev)) {
    if (!k.startsWith(token)) next[k] = v;
  }
  for (let i = 0; i < prevLength; i += 1) {
    const oldKey = `${token}${i}`;
    if (oldKey in prev) {
      const nextIdx = mapOldIndex(i);
      if (nextIdx !== null) next[`${token}${nextIdx}`] = prev[oldKey];
    }
  }
  return next;
}
