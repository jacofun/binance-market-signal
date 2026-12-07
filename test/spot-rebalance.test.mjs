import test from "node:test";
import assert from "node:assert/strict";
import { executionWeight, floorToStep, rebalanceToTarget } from "../build/spot-rebalance.js";
import { memoryStore } from "./fixtures.mjs";

const filters = { stepSize: "0.00001", minQty: "0.00001", minNotional: "5", quotePrecision: 2 };

function exchange(balances, orders = []) {
  return {
    orders,
    async filters() { return filters; },
    async price() { return 100_000; },
    async balances() { return balances; },
    async openOrderCount() { return balances.btcLocked || balances.usdtLocked ? 1 : 0; },
    async findOrder(clientId) { return orders.find(order => order.clientId === clientId) ?? null; },
    async marketBuyQuote(amount, clientId) {
      const order = { status: "FILLED", clientId, executedQty: String(Number(amount) / 100_000), quoteQty: amount };
      orders.push(order);
      return order;
    },
    async marketSell(amount, clientId) {
      const order = { status: "FILLED", clientId, executedQty: amount, quoteQty: String(Number(amount) * 100_000) };
      orders.push(order);
      return order;
    },
  };
}

test("execution weight is long-only and cannot exceed one on unlevered spot", () => {
  assert.equal(executionWeight(0.785), 0.785);
  assert.equal(executionWeight(1.5), 1);
  assert.equal(executionWeight(0), 0);
  assert.equal(executionWeight(-0.2), 0);
  assert.equal(floorToStep(0.123456, "0.00001"), "0.12345");
  assert.equal(floorToStep(1.239, "0.01"), "1.23");
});

test("rebalance buys the equity delta once per decision day and clips leverage", async () => {
  const store = memoryStore();
  const account = exchange({ btcFree: 0, btcLocked: 0, usdtFree: 10_000, usdtLocked: 0 });
  const first = await rebalanceToTarget({ exchange: account, store, targetPos: 1.2, asOfDay: "2026-12-06", now: 1 });
  assert.equal(first.status, "submitted");
  assert.equal(first.side, "BUY");
  assert.equal(first.executeWeight, 1);
  assert.equal(first.amount, "10000.00");
  assert.equal(account.orders.length, 1);
  assert.equal(store.files.has("locks/btcusdt.json"), false);
  const second = await rebalanceToTarget({ exchange: account, store, targetPos: 1.2, asOfDay: "2026-12-06", now: 2 });
  assert.equal(second.code, "ALREADY_REBALANCED");
  assert.equal(account.orders.length, 1);
});

test("a flat target sells BTC and a busy or dust account does not send an order", async () => {
  const selling = exchange({ btcFree: 0.2, btcLocked: 0, usdtFree: 0, usdtLocked: 0 });
  const sold = await rebalanceToTarget({ exchange: selling, store: memoryStore(), targetPos: 0, asOfDay: "2026-12-06", now: 1 });
  assert.equal(sold.side, "SELL");
  assert.equal(sold.amount, "0.20000");
  const busy = await rebalanceToTarget({
    exchange: exchange({ btcFree: 0.2, btcLocked: 0.01, usdtFree: 0, usdtLocked: 0 }),
    store: memoryStore(), targetPos: 0, asOfDay: "2026-12-06", now: 1,
  });
  assert.equal(busy.code, "ORDER_ACCOUNT_BUSY");
  assert.equal(busy.status, "skipped");
  const dust = await rebalanceToTarget({
    exchange: exchange({ btcFree: 0, btcLocked: 0, usdtFree: 10_000, usdtLocked: 0 }),
    store: memoryStore(), targetPos: 0.0001, asOfDay: "2026-12-06", now: 1,
  });
  assert.equal(dust.status, "aligned");
  assert.equal(dust.code, "WITHIN_MIN_NOTIONAL");
});
