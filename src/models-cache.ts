import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import { SerialQueue, writeJsonAtomic } from "@hikoo-core/ai-tide-core";
import type { GatewayCachedModels } from "./contract.js";

type ModelsCacheFile = Record<string, GatewayCachedModels>;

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

  pick(cache: ModelsCacheFile, id: string): GatewayCachedModels | undefined {
    return Object.hasOwn(cache, id) ? cache[id] : undefined;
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
