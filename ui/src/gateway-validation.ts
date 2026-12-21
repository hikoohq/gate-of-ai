import {
  isForbiddenGatewayHeader,
  isForbiddenGatewayTransportHeader,
} from "@hikoo-core/ai-law-contracts";
import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import type { GatewayDraft, GroupRouteValidationError, HeaderRow } from "./gateway-draft.js";
import { gt } from "./i18n.js";

const GATEWAY_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export interface GatewayHeaderValidationIssue {
  scope: "shared" | "endpoint" | "authHeader";
  protocol?: GatewayProtocol;
  rowIndex?: number;
  fieldId: string;
  header: string;
  reason: "forbidden" | "duplicate" | "invalid";
  tabId: "conn" | "routing";
  label: string;
  message: string;
}

export function sharedHeaderFieldId(rowIndex: number): string {
  return `gate-shared-header-key-${rowIndex}`;
}

export function endpointHeaderFieldId(protocol: GatewayProtocol, rowIndex: number): string {
  return `gate-ep-header-key-${protocol}-${rowIndex}`;
}

function checkHeaderRows(params: {
  rows: readonly HeaderRow[];
  scope: "shared" | "endpoint";
  protocol?: GatewayProtocol;
  authHeader?: string;
}): GatewayHeaderValidationIssue[] {
  const { rows, scope, protocol, authHeader } = params;
  const issues: GatewayHeaderValidationIssue[] = [];
  const seen = new Set<string>();
  const tabId = scope === "shared" ? "routing" : "conn";
  const label = gt("gate.headers.valLabel");

  for (let i = 0; i < rows.length; i += 1) {
    const rawKey = rows[i]?.key ?? "";
    const key = rawKey.trim();
    const val = rows[i]?.value ?? "";
    if (!key && !val.trim()) continue;
    const fieldId = scope === "shared" ? sharedHeaderFieldId(i) : endpointHeaderFieldId(protocol!, i);
    if (!key || !GATEWAY_HEADER_NAME_RE.test(key)) {
      issues.push({
        scope,
        ...(protocol ? { protocol } : {}),
        rowIndex: i,
        fieldId,
        header: key || rawKey,
        reason: "invalid",
        tabId,
        label,
        message: gt("gate.headers.errInvalidName", { header: key || rawKey }),
      });
      continue;
    }
    if (isForbiddenGatewayHeader(key, authHeader)) {
      issues.push({
        scope,
        ...(protocol ? { protocol } : {}),
        rowIndex: i,
        fieldId,
        header: key,
        reason: "forbidden",
        tabId,
        label,
        message: gt("gate.headers.errForbidden", { header: key }),
      });
      continue;
    }
    const lower = key.toLowerCase();
    if (seen.has(lower)) {
      issues.push({
        scope,
        ...(protocol ? { protocol } : {}),
        rowIndex: i,
        fieldId,
        header: key,
        reason: "duplicate",
        tabId,
        label,
        message: gt("gate.headers.errDuplicate", { header: key }),
      });
      continue;
    }
    seen.add(lower);
  }
  return issues;
}

export function validateGatewayHeadersForSave(
  draft: Pick<GatewayDraft, "entryKind" | "authMode" | "authHeader" | "headers" | "endpoints" | "protocol">,
): GatewayHeaderValidationIssue[] {
  if (draft.entryKind === "group" || draft.entryKind === "external") return [];
  const issues: GatewayHeaderValidationIssue[] = [];
  const authHeader = draft.authMode === "api-key" ? (draft.authHeader.trim() || undefined) : undefined;
  if (authHeader && (!GATEWAY_HEADER_NAME_RE.test(authHeader) || isForbiddenGatewayTransportHeader(authHeader))) {
    issues.push({
      scope: "authHeader",
      fieldId: "gate-auth-header",
      header: authHeader,
      reason: isForbiddenGatewayTransportHeader(authHeader) ? "forbidden" : "invalid",
      tabId: "conn",
      label: gt("gate.conn.authHeader.label"),
      message: isForbiddenGatewayTransportHeader(authHeader)
        ? gt("gate.headers.errForbidden", { header: authHeader })
        : gt("gate.headers.errInvalidName", { header: authHeader }),
    });
  }
  issues.push(...checkHeaderRows({ rows: draft.headers, scope: "shared", authHeader }));
  if (draft.authMode === "subscription") return issues;
  for (const [proto, ep] of Object.entries(draft.endpoints)) {
    if (!ep) continue;
    const isSerialized = proto === draft.protocol || ep.enabled || Boolean(ep.upstreamUrl.trim());
    if (!isSerialized) continue;
    issues.push(
      ...checkHeaderRows({
        rows: ep.headers,
        scope: "endpoint",
        protocol: proto as GatewayProtocol,
        authHeader,
      }),
    );
  }
  return issues;
}

export function validateDuplicateVirtualModels(
  draft: Pick<GatewayDraft, "entryKind" | "virtualModels">,
): GroupRouteValidationError[] {
  if (draft.entryKind !== "group" || draft.virtualModels.length < 2) return [];
  const firstIndexById = new Map<string, number>();
  const issues: GroupRouteValidationError[] = [];
  for (let i = 0; i < draft.virtualModels.length; i += 1) {
    const modelId = draft.virtualModels[i]?.id.trim() ?? "";
    if (!modelId) continue;
    if (firstIndexById.has(modelId)) {
      issues.push({
        fieldId: `gate-group-vm-id-${i}`,
        label: gt("gate.group.vmIdLabel"),
        message: gt("gate.group.errDuplicateVmId", { id: modelId }),
        virtualModelIndex: i,
      });
    } else {
      firstIndexById.set(modelId, i);
    }
  }
  return issues;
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
