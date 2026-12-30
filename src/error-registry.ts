import type { ErrorRegistryEntry } from "@hikoo-core/ai-law-contracts";

// The pinned contracts may predate the Core registration. Register the same entry at activation.
export const CORE_HARD_THRESHOLD_ERROR: ErrorRegistryEntry = {
  code: "GATEWAY_HARD_THRESHOLD_REQUIRES_FULL_CONTEXT",
  ref: "GW-1212",
  categories: ["FAILED_PRECONDITION"],
  retryable: true,
};

export const PLUGIN_ERROR_REGISTRY: readonly ErrorRegistryEntry[] = [
  { code: "ADAPTER_PLAN_FORBIDDEN_HEADER", ref: "GT-1007", categories: ["FORBIDDEN"], retryable: false },
  { code: "ADAPTER_PLAN_INVALID_URL", ref: "GT-1017", categories: ["FORBIDDEN"], retryable: false },
  { code: "ADAPTER_PLAN_ORIGIN_MISMATCH", ref: "GT-1027", categories: ["FORBIDDEN"], retryable: false },
  { code: "EXTERNAL_CONFIG_CHANGED", ref: "GT-1032", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "EXTERNAL_MODEL_CONFLICT", ref: "GT-1044", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "GATEWAY_CONFLICT", ref: "GT-1287", categories: ["CONFLICT"], retryable: false },
  { code: "GATEWAY_EXPORT_KEYS_IN_USE", ref: "GT-1058", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "GATEWAY_GROUP_INVALID", ref: "GT-1068", categories: ["INVALID_ARGUMENT"], retryable: false },
  { code: "GATEWAY_GROUP_NO_READY_ROUTE", ref: "GT-1079", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "GATEWAY_IN_USE", ref: "GT-1082", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "GATEWAY_PROTOCOL_IN_USE", ref: "GT-1097", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "GATEWAY_SUBSCRIPTION_REQUIRED", ref: "GT-1107", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "MERGE_API_KEY_MISMATCH", ref: "GT-1116", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "MERGE_AUTH_HEADER_CONFLICT", ref: "GT-1128", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "MERGE_AUTH_MODE_CONFLICT", ref: "GT-1139", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "MERGE_GROUP_ROUTE_CONFLICT", ref: "GT-1140", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "MERGE_IDENTITY_MODEL_AMBIGUOUS", ref: "GT-1157", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "MERGE_INVALID_SOURCES", ref: "GT-1164", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "MERGE_MANAGEMENT_KEY_CONFLICT", ref: "GT-1178", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "MERGE_ORIGIN_CONFLICT", ref: "GT-1182", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "MERGE_PROTOCOL_CONFLICT", ref: "GT-1197", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "MERGE_PROVIDER_CONFIG_CONFLICT", ref: "GT-1208", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "MERGE_PROXY_CONFLICT", ref: "GT-1211", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "MERGE_REFERENCE_INVALID", ref: "GT-1229", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "MERGE_ROLLBACK_INCOMPLETE", ref: "GT-1231", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "MERGE_SOURCE_DELETE_INCOMPLETE", ref: "GT-1240", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "MERGE_TAG_CONFLICT", ref: "GT-1252", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "PORT_IN_USE", ref: "GT-1264", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "PROTOCOL_MISMATCH", ref: "GT-1276", categories: ["INVALID_ARGUMENT"], retryable: false },
  { code: "GATEWAY_LEASE_MODEL_LOCKED", ref: "GT-1290", categories: ["INVALID_ARGUMENT"], retryable: false },
];
