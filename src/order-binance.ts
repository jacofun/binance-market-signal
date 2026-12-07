import { createHmac } from "node:crypto";
import { AppError } from "./errors.js";
import { boundedJson } from "./http.js";
import { object, type OrderConfig } from "./order-auth.js";

const SYMBOL = "BTCUSDT";

export interface SpotFilters {
  stepSize: string;
  minQty: string;
  minNotional: string;
  quotePrecision: number;
}

export interface SpotBalances {
  btcFree: number;
  btcLocked: number;
  usdtFree: number;
  usdtLocked: number;
}

export interface SpotOrderResult {
  status: string;
  clientId: string;
  executedQty: string;
  quoteQty: string;
}

export interface SpotExchange {
  filters(): Promise<SpotFilters>;
  price(): Promise<number>;
  balances(): Promise<SpotBalances>;
  openOrderCount(): Promise<number>;
  findOrder(clientId: string): Promise<SpotOrderResult | null>;
  marketBuyQuote(quoteQty: string, clientId: string): Promise<SpotOrderResult>;
  marketSell(quantity: string, clientId: string): Promise<SpotOrderResult>;
}

const invalid = () => new AppError("ORDER_BINANCE_RESPONSE", "币安返回的现货账户或委托数据不完整。", 502);
const decimalText = (value: unknown, allowZero = false): value is string =>
  typeof value === "string" && /^\d+(\.\d+)?$/.test(value) && (allowZero || Number(value) > 0);

function amount(value: unknown): number {
  if (!decimalText(value, true)) throw invalid();
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw invalid();
  return parsed;
}

export function makeSpotExchange(config: OrderConfig, now: () => number, fetchImpl: typeof fetch = fetch): SpotExchange {
  async function call(path: string, params: Record<string, string> = {}, signed = false, method: "GET" | "POST" = "GET") {
    const query = new URLSearchParams(params);
    const headers: Record<string, string> = {};
    if (signed) {
      query.set("recvWindow", "5000");
      query.set("timestamp", String(now()));
      query.set("signature", createHmac("sha256", config.apiSecret).update(query.toString()).digest("hex"));
      headers["X-MBX-APIKEY"] = config.apiKey;
    }
    if (method === "POST") headers["Content-Type"] = "application/x-www-form-urlencoded";
    let response: Response;
    try {
      response = await fetchImpl(`${config.base}${path}${method !== "POST" && query.size ? `?${query}` : ""}`, {
        method, body: method === "POST" ? query.toString() : undefined, headers,
        signal: AbortSignal.timeout(8000), redirect: "error",
      });
    } catch (cause) {
      throw new AppError("ORDER_BINANCE_UNAVAILABLE", `币安现货接口 ${path} 连接失败。`, 502, undefined, undefined, { cause });
    }
    let data: unknown;
    try {
      data = await boundedJson(response, path.endsWith("/exchangeInfo") ? 4 * 1024 * 1024 : 256 * 1024, "ORDER_BINANCE_RESPONSE");
    } catch (cause) {
      throw new AppError("ORDER_BINANCE_RESPONSE", `币安现货接口 ${path} 响应无法读取。`, 502, undefined,
        { upstreamStatus: response.status }, { cause });
    }
    if (!response.ok || object(data) && typeof data.code === "number" && data.code < 0) {
      const code = object(data) && Number.isSafeInteger(data.code) && Number(data.code) < 0 ? String(data.code) : undefined;
      throw new AppError("ORDER_BINANCE_ERROR", `币安现货接口 ${path} 返回错误。`, 502, undefined,
        { upstreamStatus: response.status, ...(code ? { upstreamCode: code } : {}) });
    }
    return data;
  }

  function hasCode(error: unknown, code: number) {
    const upstream = error instanceof AppError ? error.upstream : undefined;
    return upstream?.upstreamStatus === 400 && upstream.upstreamCode === String(code);
  }

  function readOrder(data: unknown, clientId: string, side: "BUY" | "SELL"): SpotOrderResult {
    if (!object(data) || data.symbol !== SYMBOL || data.clientOrderId !== clientId || data.side !== side || data.type !== "MARKET" ||
      typeof data.status !== "string" || !decimalText(data.executedQty, true) || !decimalText(data.cummulativeQuoteQty, true)) {
      throw invalid();
    }
    return { status: data.status, clientId, executedQty: data.executedQty, quoteQty: data.cummulativeQuoteQty };
  }

  return {
    async filters() {
      const exchange = await call("/api/v3/exchangeInfo", { symbol: SYMBOL });
      if (!object(exchange) || !Array.isArray(exchange.symbols)) throw invalid();
      const symbol: unknown = exchange.symbols.find(item => object(item) && item.symbol === SYMBOL);
      if (!object(symbol) || symbol.status !== "TRADING" || symbol.baseAsset !== "BTC" || symbol.quoteAsset !== "USDT" ||
        !Array.isArray(symbol.filters)) throw invalid();
      const filters = symbol.filters.filter(object);
      const lot = filters.find(filter => filter.filterType === "LOT_SIZE");
      const notional = filters.find(filter => filter.filterType === "NOTIONAL") ??
        filters.find(filter => filter.filterType === "MIN_NOTIONAL");
      const quotePrecision = symbol.quoteAssetPrecision ?? symbol.quotePrecision;
      if (!object(lot) || !decimalText(lot.stepSize) || !decimalText(lot.minQty) || !object(notional) ||
        !decimalText(notional.minNotional) || typeof quotePrecision !== "number" ||
        !Number.isInteger(quotePrecision) || quotePrecision < 0 || quotePrecision > 8) throw invalid();
      return { stepSize: lot.stepSize, minQty: lot.minQty, minNotional: notional.minNotional, quotePrecision };
    },
    async price() {
      const ticker = await call("/api/v3/ticker/price", { symbol: SYMBOL });
      if (!object(ticker) || ticker.symbol !== SYMBOL || !decimalText(ticker.price)) throw invalid();
      return Number(ticker.price);
    },
    async balances() {
      const account = await call("/api/v3/account", {}, true);
      const balances = object(account) ? account.balances : undefined;
      if (!Array.isArray(balances)) throw invalid();
      const rows = balances.filter(object);
      const read = (asset: string) => {
        const row = rows.find(item => item.asset === asset);
        if (!row) return { free: 0, locked: 0 };
        return { free: amount(row.free), locked: amount(row.locked) };
      };
      const btc = read("BTC");
      const usdt = read("USDT");
      return { btcFree: btc.free, btcLocked: btc.locked, usdtFree: usdt.free, usdtLocked: usdt.locked };
    },
    async openOrderCount() {
      const rows = await call("/api/v3/openOrders", { symbol: SYMBOL }, true);
      if (!Array.isArray(rows)) throw invalid();
      return rows.length;
    },
    async findOrder(clientId) {
      try {
        const data = await call("/api/v3/order", { symbol: SYMBOL, origClientOrderId: clientId }, true);
        if (!object(data) || data.clientOrderId !== clientId || (data.side !== "BUY" && data.side !== "SELL")) throw invalid();
        return readOrder(data, clientId, data.side);
      } catch (error) {
        if (hasCode(error, -2013)) return null;
        throw error;
      }
    },
    async marketBuyQuote(quoteQty, clientId) {
      return readOrder(await call("/api/v3/order", {
        symbol: SYMBOL, side: "BUY", type: "MARKET", quoteOrderQty: quoteQty, newClientOrderId: clientId,
      }, true, "POST"), clientId, "BUY");
    },
    async marketSell(quantity, clientId) {
      return readOrder(await call("/api/v3/order", {
        symbol: SYMBOL, side: "SELL", type: "MARKET", quantity, newClientOrderId: clientId,
      }, true, "POST"), clientId, "SELL");
    },
  };
}
