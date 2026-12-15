import type { QuotaMetadata, QuotaWindow } from "@hikoo-core/ai-law-contracts";
import type { GatewayQuotaSnapshot } from "./contract.js";

const hour = 3_600_000;

export function smartResetRank(snapshot: GatewayQuotaSnapshot | undefined, now = Date.now()): number {
  if (!snapshot || snapshot.stale || snapshot.errorKind || snapshot.state === "exhausted" || snapshot.state === "rate_limited") return Infinity;
  const windows = snapshot.windows?.flatMap(({ resetsAt, usedPercent, windowMinutes }) => {
    const at = Date.parse(resetsAt ?? "");
    return at > now && usedPercent !== undefined && windowMinutes !== undefined ? [{ at, usedPercent, windowMinutes }] : [];
  });
  if (!windows?.length || windows.some(window => window.usedPercent >= 90)) return Infinity;
  windows.sort((a, b) => b.windowMinutes - a.windowMinutes || a.at - b.at);
  return Math.floor(windows[0].at / hour);
}

interface Sample { at: number; used: number }
interface WindowHistory { reset: number; points: Sample[] }

export class BurnRateHistory {
  private readonly windows = new Map<string, WindowHistory>();

  add(windows: QuotaWindow[], at: number) {
    const active = new Set<string>();
    for (const { key, resetsAt, usedPercent } of windows) {
      const reset = Date.parse(resetsAt ?? "");
      if (!(reset > at) || usedPercent === undefined) continue;
      active.add(key);
      const previous = this.windows.get(key);
      const last = previous?.points.at(-1);
      if (!previous || previous.reset !== reset || (last && usedPercent < last.used)) {
        this.windows.set(key, { reset, points: [{ at, used: usedPercent }] });
      } else if (last && at > last.at) {
        const earlier = previous.points.at(-2);
        if (earlier && at - earlier.at < 60_000) previous.points.pop();
        previous.points.push({ at, used: usedPercent });
        if (previous.points.length > 121) previous.points.shift();
      }
    }
    for (const key of this.windows.keys()) if (!active.has(key)) this.windows.delete(key);
  }

  predict(now: number): QuotaMetadata["burnRate"] {
    let result: QuotaMetadata["burnRate"], best = Infinity;
    for (const [windowKey, { reset, points }] of this.windows) {
      const last = points.at(-1)!;
      if (points.length < 3 || last.at - points[0].at < hour / 2 || now - last.at > hour / 2 || last.used >= 100) continue;
      const x = points.map(point => (point.at - points[0].at) / hour);
      const meanX = x.reduce((sum, value) => sum + value, 0) / points.length;
      const meanY = points.reduce((sum, point) => sum + point.used, 0) / points.length;
      let xx = 0, xy = 0, yy = 0;
      for (const [i, point] of points.entries()) {
        const dx = x[i] - meanX, dy = point.used - meanY;
        xx += dx * dx;
        xy += dx * dy;
        yy += dy * dy;
      }
      const rate = xy / xx, r2 = xy * xy / (xx * yy);
      const projected = points[0].at + (meanX + (100 - meanY) / rate) * hour;
      if (!(rate > 0 && r2 >= 0.7 && projected > now && projected < reset && projected < best)) continue;
      best = projected;
      result = { windowKey, percentPerHour: rate, projectedExhaustedAt: new Date(projected).toISOString(),
        confidence: r2 >= 0.9 ? "high" : "medium" };
    }
    return result;
  }
}
