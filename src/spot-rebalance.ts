import { createHash } from "node:crypto";
import { AppError } from "./errors.js";
import type { OrderStore } from "./order-oss.js";
import type { SpotExchange, SpotFilters, SpotOrderResult } from "./order-binance.js";

/** Unlevered spot cannot hold more than the whole account in BTC. The signal formula is unchanged. */
export const LIVE_WEIGHT_CAP = 1;

export function executionWeight(targetPos: number): number {
  if (!Number.isFinite(targetPos) || targetPos <= 0) return 0;
  return Math.min(targetPos, LIVE_WEIGHT_CAP);
}

export function floorToStep(value: number, step: string): string {
  if (!(value > 0) || !/^\d+(\.\d+)?$/.test(step) || !(Number(step) > 0)) return "0";
  const scale = step.includes(".") ? step.split(".")[1]!.length : 0;
  const factor = 10 ** scale;
  const stepUnits = Math.round(Number(step) * factor);
  if (!Number.isSafeInteger(stepUnits) || stepUnits <= 0) return "0";
  const units = Math.floor(value * factor + 1e-8);
  if (!Number.isSafeInteger(units) || units <= 0) return "0";
  const floored = Math.floor(units / stepUnits) * stepUnits;
  return (floored / factor).toFixed(scale);
}

export function rebalanceClientId(asOfDay: string, side: "BUY" | "SELL", amount: string): string {
  return `ltg${createHash("sha256").update(`${asOfDay}:${side}:${amount}`).digest("hex").slice(0, 32)}`;
}

export interface RebalanceResult {
  status: "submitted" | "aligned" | "skipped" | "failed";
  code: string;
  executeWeight: number;
  clientId?: string;
  side?: "BUY" | "SELL";
  amount?: string;
  order?: SpotOrderResult;
}

interface PositionState {
  asOfDay: string;
  targetPos: number;
  executeWeight: number;
  status: "pending" | "submitted" | "aligned";
  clientId?: string;
  side?: "BUY" | "SELL";
  amount?: string;
}

const statePath = "position/btcusdt.json";
const lockPath = "locks/btcusdt.json";

function isState(value: unknown): value is PositionState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value as PositionState;
  return typeof state.asOfDay === "string" &&
    (state.status === "pending" || state.status === "submitted" || state.status === "aligned") &&
    typeof state.executeWeight === "number" && typeof state.targetPos === "number";
}

function finished(state: PositionState, code: string): RebalanceResult {
  return {
    status: state.status === "submitted" ? "submitted" : "aligned", code, executeWeight: state.executeWeight,
    clientId: state.clientId, side: state.side, amount: state.amount,
  };
}

export async function rebalanceToTarget(input: {
  exchange: SpotExchange;
  store: Pick<OrderStore, "assertAtomicWrites" | "create" | "write" | "read" | "removeLock">;
  targetPos: number;
  asOfDay: string;
  now: number;
}): Promise<RebalanceResult> {
  const executeWeight = executionWeight(input.targetPos);
  const existing = await input.store.read(statePath);
  if (isState(existing) && existing.asOfDay === input.asOfDay && existing.status !== "pending") {
    return finished(existing, "ALREADY_REBALANCED");
  }
  await input.store.assertAtomicWrites();
  if (!await input.store.create(lockPath, { at: input.now, asOfDay: input.asOfDay })) {
    throw new AppError("ORDER_SUBMISSION_LOCKED", "BTCUSDT 现货再平衡已有进行中的锁。", 409);
  }
  try {
    const again = await input.store.read(statePath);
    if (isState(again) && again.asOfDay === input.asOfDay && again.status !== "pending") return finished(again, "ALREADY_REBALANCED");
    if (isState(again) && again.asOfDay === input.asOfDay && again.status === "pending" &&
      again.clientId && (again.side === "BUY" || again.side === "SELL") && again.amount) {
      return await submit(input, again.side, again.amount, again.clientId, {
        asOfDay: input.asOfDay, targetPos: input.targetPos, executeWeight: again.executeWeight, status: "pending",
        clientId: again.clientId, side: again.side, amount: again.amount,
      });
    }
    const [filters, price, balances, openOrders] = await Promise.all([
      input.exchange.filters(), input.exchange.price(), input.exchange.balances(), input.exchange.openOrderCount(),
    ]);
    if (balances.btcLocked > 0 || balances.usdtLocked > 0 || openOrders > 0) {
      return { status: "skipped", code: "ORDER_ACCOUNT_BUSY", executeWeight };
    }
    const equity = balances.usdtFree + balances.btcFree * price;
    if (!(equity > 0) || !(price > 0)) return { status: "skipped", code: "NO_EQUITY", executeWeight };
    const current = balances.btcFree * price / equity;
    const delta = (executeWeight - current) * equity;
    const planned = planOrder(delta, balances.btcFree, balances.usdtFree, price, filters);
    if (!planned) {
      const state: PositionState = { asOfDay: input.asOfDay, targetPos: input.targetPos, executeWeight, status: "aligned" };
      await input.store.write(statePath, state);
      return { status: "aligned", code: "WITHIN_MIN_NOTIONAL", executeWeight };
    }
    const clientId = rebalanceClientId(input.asOfDay, planned.side, planned.amount);
    const pending: PositionState = {
      asOfDay: input.asOfDay, targetPos: input.targetPos, executeWeight, status: "pending",
      clientId, side: planned.side, amount: planned.amount,
    };
    await input.store.write(statePath, pending);
    return await submit(input, planned.side, planned.amount, clientId, pending);
  } finally {
    await input.store.removeLock(lockPath);
  }
}

async function submit(input: {
  exchange: SpotExchange;
  store: Pick<OrderStore, "write">;
}, side: "BUY" | "SELL", amount: string, clientId: string, pending: PositionState): Promise<RebalanceResult> {
  const found = await input.exchange.findOrder(clientId);
  const order = found ?? (side === "BUY" ?
    await input.exchange.marketBuyQuote(amount, clientId) : await input.exchange.marketSell(amount, clientId));
  const state: PositionState = { ...pending, status: "submitted", clientId, side, amount };
  await input.store.write(statePath, state);
  return {
    status: "submitted", code: found ? "EXISTING_ORDER" : "SUBMITTED", executeWeight: pending.executeWeight,
    clientId, side, amount, order,
  };
}

function planOrder(deltaQuote: number, btcFree: number, usdtFree: number, price: number, filters: SpotFilters):
  { side: "BUY" | "SELL"; amount: string } | null {
  const minNotional = Number(filters.minNotional);
  if (deltaQuote > 0) {
    const quoteStep = (10 ** -filters.quotePrecision).toFixed(filters.quotePrecision);
    const amount = floorToStep(Math.min(deltaQuote, usdtFree), quoteStep);
    if (!(Number(amount) >= minNotional)) return null;
    return { side: "BUY", amount };
  }
  const sell = floorToStep(Math.min(btcFree, -deltaQuote / price), filters.stepSize);
  if (!(Number(sell) >= Number(filters.minQty)) || !(Number(sell) * price >= minNotional)) return null;
  return { side: "SELL", amount: sell };
}
