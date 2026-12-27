import type { GatewayExportKey } from "../../src/contract.js";

export interface ExportKeysListState {
  readonly keys: readonly GatewayExportKey[];
  readonly loaded: boolean;
  readonly loadError: unknown | null;
}

export type ExportKeysViewMode = "loading" | "load-error" | "empty" | "ready";

export function createInitialExportKeysState(): ExportKeysListState {
  return { keys: [], loaded: false, loadError: null };
}

export function upsertExportKey(
  keys: readonly GatewayExportKey[],
  record: GatewayExportKey,
): GatewayExportKey[] {
  const idx = keys.findIndex((item) => item.keyId === record.keyId);
  if (idx >= 0) {
    return keys.map((item, i) => (i === idx ? record : item));
  }
  return [...keys, record];
}

export function applyExportKeysListSuccess(
  _state: ExportKeysListState,
  keys: readonly GatewayExportKey[],
): ExportKeysListState {
  return { keys: [...keys], loaded: true, loadError: null };
}

export function applyExportKeysListError(
  state: ExportKeysListState,
  error: unknown,
): ExportKeysListState {
  return { ...state, loadError: error };
}

export function applyExportKeyCreated(
  state: ExportKeysListState,
  created: GatewayExportKey,
): ExportKeysListState {
  return { ...state, keys: upsertExportKey(state.keys, created) };
}

export function applyExportKeyUpdated(
  state: ExportKeysListState,
  updated: GatewayExportKey,
): ExportKeysListState {
  return { ...state, keys: upsertExportKey(state.keys, updated) };
}

export function applyExportKeyRevoked(
  state: ExportKeysListState,
  keyId: string,
): ExportKeysListState {
  return { ...state, keys: state.keys.filter((item) => item.keyId !== keyId) };
}

export function resolveExportKeysViewMode(
  state: ExportKeysListState,
  loading: boolean,
): ExportKeysViewMode {
  if (state.keys.length > 0) return "ready";
  if (state.loadError !== null && !state.loaded) return "load-error";
  if (loading && !state.loaded) return "loading";
  return "empty";
}
