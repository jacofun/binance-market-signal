import assert from "node:assert/strict";
import test from "node:test";
import { reconcileClosedTrade } from "../build/trade-reconciliation.js";

const start = 1795885097000;
const intent = { analysisId: "9e7f7e98-4634-4044-88f0-a6b4cb76c73d", clientId: "mse" + "a".repeat(30),
  kind: "limit", side: "SHORT", quantity: "0.009", stop: "59767.4", target: "59208.8", openingUntil: start + 15000 };
const base = { commission: "0.02", commissionAsset: "USDT", realizedPnl: "0", positionSide: "SHORT" };
const entry = { ...base, id: "11", orderId: "10", side: "SELL", price: "59556.2", quantity: "0.009", time: start };
const partial = { ...base, id: "12", orderId: "20", side: "BUY", price: "59300", quantity: "0.004", time: start + 10000, realizedPnl: "1.0248" };
const exit = { ...base, id: "13", orderId: "30", side: "BUY", price: "59200", quantity: "0.005", time: start + 20000, realizedPnl: "1.781" };
const run = (rows, overrides = {}, prior) => reconcileClosedTrade(intent, start + 60000, {
  query: async () => ({ state: "accepted", orderId: "10", executedQty: "0.009" }),
  protectionOrderId: async (_side, leg) => leg === "target" ? "30" : undefined,
  tradeFills: async (from, through) => {
    assert.ok(from < start && through >= start + 20000);
    return rows;
  },
  fundingFlows: async () => [],
  ...overrides,
}, async () => null, prior);

test("a split short exit reconciles manual and protective fills using exchange PnL", async () => {
  const { settlement, evidence } = await run([entry, partial, exit, exit], {}, { entryReference: 59560, targetFinished: true });
  assert.equal(settlement.exitType, "mixed");
  assert.equal(settlement.grossRealizedPnlUsdt, 2.8058);
  assert.equal(settlement.netRealizedPnlUsdt, 2.7458);
  assert.ok(Math.abs(settlement.initialRiskUsdt - 1.9008) < 1e-8);
  assert.equal(settlement.holdingDurationMs, 20000);
  assert.ok(Math.abs(settlement.entrySlippagePrice - 3.8) < 1e-8);
  assert.equal(settlement.exitSlippagePrice, null);
  assert.equal(evidence.exits.length, 2);
});

test("external adds, incomplete exits and missing known protection order IDs remain unverified", async () => {
  await assert.rejects(run([entry, { ...partial, side: "SELL" }, exit]), { code: "ambiguous_exit_fills" });
  await assert.rejects(run([entry, partial]), { code: "exit_fills_unverified" });
  await assert.rejects(run([entry, partial, exit], { protectionOrderId: async () => undefined }, { targetFinished: true }),
    { code: "exit_order_unverified" });
});

test("foreign-asset fees and overlapping opposite positions keep affected net figures unknown", async () => {
  const { settlement } = await run([entry, partial, { ...exit, commissionAsset: "BNB" },
    { ...partial, id: "14", orderId: "50", positionSide: "LONG" }],
  { fundingFlows: async () => assert.fail("funding cannot be safely assigned") });
  assert.equal(settlement.netRealizedPnlUsdt, null);
  assert.equal(settlement.netR, null);
  assert.equal(settlement.fundingUsdt, null);
  assert.equal(settlement.netWithFundingUsdt, null);
  assert.equal(settlement.finalStatus, null);
  assert.deepEqual(settlement.commission, [{ asset: "USDT", amount: 0.04 }, { asset: "BNB", amount: 0.02 }]);
});
