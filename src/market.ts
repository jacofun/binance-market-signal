import type { Config, Env } from "./config.js";
import { AppError } from "./errors.js";
import { boundedJson, limited } from "./http.js";
import type { DailyBar } from "./locked-tight-gate.js";
import { makeOrderStore } from "./order-oss.js";
import { loadOssConfig } from "./oss-config.js";
import { DEFAULT_RV_CACHE_PATH, emptyRvCache, mergeRvCache, parseRvCache, readRvFile, writeRvFile, type RvCache } from "./rv-cache.js";

export const SYMBOL = "BTCUSDT";
export const SPOT_BASE = "https://api.binance.com";
export const DAY_MS = 86_400_000;
export const MINUTE_MS = 60_000;
const MINUTES_PER_DAY = 1440;
const DAILY_LIMIT = 1000;
const KLINE_LIMIT = 1000;

export interface HistoryLoad {
  serverTime: number;
  price: number;
  priceTime: number;
  bars: DailyBar[];
}

export interface RvCacheStore {
  read(): Promise<RvCache | null>;
  write(cache: RvCache): Promise<void>;
}

export interface MarketDataProvider {
  loadHistory(signal: AbortSignal): Promise<HistoryLoad>;
  close(): void;
}

interface SpotCandle {
  openTime: number;
  close: number;
}

const badData = (path: string) => new AppError("INVALID_MARKET_DATA", "行情缺失、时间不连续或字段无效，本次不生成目标仓位。", 502,
  undefined, undefined, { marketEndpoint: path });

export function utcDay(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}

export function previousUtcDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) - DAY_MS).toISOString().slice(0, 10);
}

export function sumSquaredLogReturns(closes: readonly number[]): number | null {
  if (closes.length < 2) return null;
  let sum = 0;
  for (let index = 1; index < closes.length; index++) {
    const previous = closes[index - 1]!;
    const current = closes[index]!;
    if (!(previous > 0) || !(current > 0)) return null;
    const change = Math.log(current / previous);
    sum += change * change;
  }
  return sum;
}

function numeric(value: unknown): number {
  if (typeof value !== "number" && (typeof value !== "string" || !/^\d+(\.\d+)?$/.test(value))) throw new Error("bad");
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1e18) throw new Error("bad");
  return parsed;
}

function parseKlines(raw: unknown, intervalMs: number, path: string): SpotCandle[] {
  if (!Array.isArray(raw)) throw badData(path);
  return raw.map(row => {
    if (!Array.isArray(row) || row.length < 7) throw badData(path);
    const openTime = row[0];
    const closeTime = row[6];
    if (!Number.isSafeInteger(openTime) || !Number.isSafeInteger(closeTime) || openTime <= 0 ||
      openTime % intervalMs !== 0 || closeTime !== openTime + intervalMs - 1) throw badData(path);
    let close: number;
    try { close = numeric(row[4]); } catch { throw badData(path); }
    return { openTime, close };
  });
}

export class RestMarketDataProvider implements MarketDataProvider {
  constructor(private config: Pick<Config, "binanceTimeoutMs">, private request: typeof fetch = fetch,
    private now: () => number = Date.now, private base = SPOT_BASE,
    private cachePath = DEFAULT_RV_CACHE_PATH, private rvStore?: RvCacheStore) {
    if (new URL(base).origin !== SPOT_BASE) throw new AppError("INVALID_CONFIGURATION", "现货行情只使用 https://api.binance.com。", 503);
  }

  async get(path: string, params: Record<string, string>, signal: AbortSignal): Promise<unknown> {
    const url = new URL(path, this.base);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    let marketHttpStatus: number | undefined;
    try {
      const response = await this.request(url, {
        redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(this.config.binanceTimeoutMs)]),
        headers: { Accept: "application/json" }, cache: "no-store",
      });
      marketHttpStatus = response.status;
      if (response.status === 429 || response.status === 418) {
        const retry = Number(response.headers.get("retry-after"));
        await response.body?.cancel().catch(() => {});
        throw new AppError("BINANCE_RATE_LIMITED", "币安限制请求，请等待后重试。", 503,
          Number.isFinite(retry) && retry > 0 ? Math.min(Math.ceil(retry), 600) : 60, undefined, { marketEndpoint: path, marketHttpStatus });
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new AppError("BINANCE_UNAVAILABLE", "币安现货行情请求失败。", 502, undefined, undefined, { marketEndpoint: path, marketHttpStatus });
      }
      return await boundedJson(response, 2 * 1024 * 1024, "INVALID_MARKET_DATA");
    } catch (error) {
      if (error instanceof AppError) {
        error.marketEndpoint ??= path;
        error.marketHttpStatus ??= marketHttpStatus;
        throw error;
      }
      throw new AppError("BINANCE_TIMEOUT", "币安现货行情请求超时或连接中断。", 504, undefined, undefined, {
        cause: error, marketEndpoint: path, marketHttpStatus,
      });
    }
  }

  async serverTime(signal: AbortSignal): Promise<number> {
    const value = await this.get("/api/v3/time", {}, signal) as { serverTime?: unknown };
    const time = value?.serverTime;
    if (!Number.isSafeInteger(time) || Number(time) <= 0) throw badData("/api/v3/time");
    if (Math.abs(Number(time) - this.now()) > 30_000) throw new AppError("CLOCK_SKEW", "函数与币安服务器时间偏差过大。", 503);
    return Number(time);
  }

  async lastPrice(signal: AbortSignal): Promise<number> {
    const value = await this.get("/api/v3/ticker/price", { symbol: SYMBOL }, signal) as { symbol?: unknown; price?: unknown };
    if (value?.symbol !== SYMBOL) throw badData("/api/v3/ticker/price");
    try { return numeric(value.price); } catch { throw badData("/api/v3/ticker/price"); }
  }

  async dailyBars(serverTime: number, signal: AbortSignal): Promise<DailyBar[]> {
    const path = "/api/v3/klines";
    const rows = parseKlines(await this.get(path, { symbol: SYMBOL, interval: "1d", limit: String(DAILY_LIMIT) }, signal), DAY_MS, path);
    const closed = rows.filter(row => row.openTime + DAY_MS <= serverTime);
    if (closed.length < 2 || closed.some((row, index) => index > 0 && row.openTime !== closed[index - 1]!.openTime + DAY_MS)) {
      throw badData(path);
    }
    return closed.map(row => ({ day: utcDay(row.openTime), close: row.close, rv: null }));
  }

  async loadHistory(signal: AbortSignal): Promise<HistoryLoad> {
    const serverTime = await this.serverTime(signal);
    const [bars, price] = await Promise.all([this.dailyBars(serverTime, signal), this.lastPrice(signal)]);
    const rv = await this.realizedVariance(bars.map(bar => bar.day), signal);
    return {
      serverTime, price, priceTime: serverTime,
      bars: bars.map(bar => ({ ...bar, rv: rv.get(bar.day) ?? null })),
    };
  }

  private async realizedVariance(days: readonly string[], signal: AbortSignal): Promise<Map<string, number>> {
    const fileCache = await readRvFile(this.cachePath);
    let stored = emptyRvCache();
    if (this.rvStore) {
      try { stored = await this.rvStore.read() ?? emptyRvCache(); } catch { stored = emptyRvCache(); }
    }
    const cache = mergeRvCache(fileCache, stored);
    const missing = days.filter(day => cache.days[day] === undefined);
    if (missing.length) {
      const start = Date.parse(`${missing[0]}T00:00:00.000Z`) - MINUTE_MS;
      const end = Date.parse(`${missing[missing.length - 1]}T00:00:00.000Z`) + DAY_MS;
      const closes = new Map<number, number>();
      let slicesDone = 0;
      let writing = Promise.resolve();
      const slices: number[] = [];
      for (let time = start; time < end; time += KLINE_LIMIT * MINUTE_MS) slices.push(time);
      const absorb = () => {
        writing = writing.then(async () => {
          let fresh = false;
          for (const day of missing) {
            if (cache.days[day] !== undefined) continue;
            const variance = varianceForDay(day, closes);
            if (variance === null) continue;
            cache.days[day] = variance;
            fresh = true;
          }
          if (fresh) await this.persist(cache);
        }).catch(() => {});
        return writing;
      };
      await limited(slices.map(slice => async () => {
        const path = "/api/v3/klines";
        const rows = parseKlines(await this.get(path, {
          symbol: SYMBOL, interval: "1m", startTime: String(slice), limit: String(KLINE_LIMIT),
        }, signal), MINUTE_MS, path);
        for (const row of rows) if (row.openTime >= start && row.openTime < end) closes.set(row.openTime, row.close);
        slicesDone++;
        if (slicesDone % 8 === 0) await absorb();
      }), 4);
      await absorb();
    }
    return new Map(days.flatMap(day => cache.days[day] === undefined ? [] : [[day, cache.days[day]!]]));
  }

  private async persist(cache: RvCache) {
    await writeRvFile(this.cachePath, cache).catch(() => {});
    if (!this.rvStore) return;
    await this.rvStore.write(cache).catch(() => {});
  }

  close() {}
}

function varianceForDay(day: string, closes: ReadonlyMap<number, number>): number | null {
  const dayStart = Date.parse(`${day}T00:00:00.000Z`);
  const anchor = closes.get(dayStart - MINUTE_MS);
  if (anchor === undefined) return null;
  const sequence = [anchor];
  for (let minute = 0; minute < MINUTES_PER_DAY; minute++) {
    const close = closes.get(dayStart + minute * MINUTE_MS);
    if (close === undefined) return null;
    sequence.push(close);
  }
  return sumSquaredLogReturns(sequence);
}

export function makeRestMarket(env: Env, config: Pick<Config, "binanceTimeoutMs">, request: typeof fetch,
  now: () => number, cachePath = DEFAULT_RV_CACHE_PATH): RestMarketDataProvider {
  let rvStore: RvCacheStore | undefined;
  try {
    const settings = loadOssConfig(env, "SCAN");
    const store = makeOrderStore({ ...settings, prefix: "private/market-signal-rv/v1" }, now, request, "SCAN");
    rvStore = {
      async read() { return parseRvCache(await store.read("btcusdt.json", 2 * 1024 * 1024)); },
      async write(cache) { await store.write("btcusdt.json", cache); },
    };
  } catch { /* A missing archive bucket still allows /tmp and a direct Binance read. */ }
  return new RestMarketDataProvider(config, request, now, SPOT_BASE, cachePath, rvStore);
}
