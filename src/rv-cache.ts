import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface RvCache {
  version: 1;
  /** Completed UTC day → sum of squared 1-minute log returns. */
  days: Record<string, number>;
}

export const DEFAULT_RV_CACHE_PATH = "/tmp/binance-market-signal/btcusdt-rv-v1.json";

export function emptyRvCache(): RvCache {
  return { version: 1, days: {} };
}

export function parseRvCache(value: unknown): RvCache | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as { version?: unknown; days?: unknown };
  if (record.version !== 1 || !record.days || typeof record.days !== "object" || Array.isArray(record.days)) return null;
  const days: Record<string, number> = {};
  for (const [day, rv] of Object.entries(record.days)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || typeof rv !== "number" || !Number.isFinite(rv) || rv < 0) return null;
    days[day] = rv;
  }
  return { version: 1, days };
}

export function mergeRvCache(base: RvCache, extra: RvCache): RvCache {
  return { version: 1, days: { ...base.days, ...extra.days } };
}

export async function readRvFile(path: string): Promise<RvCache> {
  try {
    return parseRvCache(JSON.parse(await readFile(path, "utf8"))) ?? emptyRvCache();
  } catch {
    return emptyRvCache();
  }
}

export async function writeRvFile(path: string, cache: RvCache): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(cache));
  await rename(temporary, path);
}
