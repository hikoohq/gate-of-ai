import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  effectiveGatewayAuth, GATEWAY_PROTOCOL_ORDER, resolveProviderProtocolEndpoints, type GatewayProtocol, type ProviderGateway,
} from "@hikoo-core/ai-scroll-spec";
import { SerialQueue, writeJsonAtomic } from "@hikoo-core/ai-tide-core";
import { openCodeGoBaseUrl, OPENCODE_GO_ADAPTER, type GatewayCachedModels } from "./contract.js";

export type ModelsCacheFile = Record<string, GatewayCachedModels>;
type ModelsByProtocol = Partial<Record<GatewayProtocol, GatewayCachedModels>>;

export function resolveModelCaches(gateway: ProviderGateway, cached: ModelsByProtocol): ModelsByProtocol {
  if (!Object.keys(cached).length) return cached;
  const endpoints = resolveProviderProtocolEndpoints(gateway).map(({ protocol, upstreamUrl, headers }) => {
    const entry = cached[protocol];
    return {
      protocol,
      entry: !gateway.adapter || entry?.adapterId === gateway.adapter ? entry : undefined,
      // Go's adapter fetches the same catalog URL from each protocol base at a given site.
      source: gateway.adapter === OPENCODE_GO_ADAPTER ? {
        url: openCodeGoBaseUrl(upstreamUrl),
        auth: effectiveGatewayAuth({ ...gateway, protocol }),
        headers: Object.fromEntries(Object.entries(headers ?? {}).map(([name, value]) => [name.toLowerCase(), value])),
      } : undefined,
    };
  });
  const models: ModelsByProtocol = {};
  for (const target of endpoints) {
    let newest = target.entry;
    if (target.source) {
      for (const { entry, source } of endpoints) {
        if (entry && (!newest || entry.fetchedAt > newest.fetchedAt) && isDeepStrictEqual(source, target.source)) newest = entry;
      }
    }
    if (newest) models[target.protocol] = newest;
  }
  return models;
}

export class ModelsCacheStore {
  private readonly file: string;
  private readonly queue = new SerialQueue();

  constructor(cacheDir: string) {
    this.file = join(cacheDir, "models-cache.json");
  }

  async readAll(): Promise<ModelsCacheFile> {
    const map = Object.create(null) as ModelsCacheFile;
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8")) as unknown;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
          const v = value as Partial<GatewayCachedModels> | null;
          if (v && typeof v === "object" && typeof v.fetchedAt === "string" && typeof v.adapterId === "string" && Array.isArray(v.models)) {
            map[key] = v as GatewayCachedModels;
          }
        }
      }
    } catch { /* Cache is optional and regenerable. */ }
    return map;
  }

  pickByProtocol(cache: ModelsCacheFile, id: string, primaryProtocol: GatewayProtocol): ModelsByProtocol {
    const models: ModelsByProtocol = {};
    for (const protocol of GATEWAY_PROTOCOL_ORDER) {
      const entry = cache[`${id}:${protocol}`] ?? (protocol === primaryProtocol && Object.hasOwn(cache, id) ? cache[id] : undefined);
      if (entry) models[protocol] = entry;
    }
    return models;
  }

  write(id: string, entry: GatewayCachedModels | undefined, protocol?: GatewayProtocol): Promise<void> {
    return this.queue.run(async () => {
      const current = await this.readAll();
      if (entry) {
        current[protocol ? `${id}:${protocol}` : id] = entry;
      } else {
        const keys = Object.keys(current).filter(key => key === id || key.startsWith(id + ":"));
        if (!keys.length) return;
        for (const key of keys) delete current[key];
      }
      await writeJsonAtomic(this.file, current);
    });
  }
}
