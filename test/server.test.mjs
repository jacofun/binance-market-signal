import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { makeServer } from "../build/server.js";
import { runAutoAnalysis } from "../build/auto-analysis.js";
import { makeTradeResultLog } from "../build/trade-result-log.js";
import { env, jwt, liveOrderEnv, memoryStore, NOW, silent, uptrend } from "./fixtures.mjs";

function history(bars = uptrend(220)) {
  return { serverTime: NOW, price: 100_000, priceTime: NOW, bars };
}

function provider(bars) {
  return { async loadHistory() { return history(bars); }, close() {} };
}

async function app(t, options = {}) {
  const server = makeServer({ env, now: () => NOW, logger: silent, provider: provider(), ...options });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const request = (path = "/trade/api/signal/analyze", body = { symbol: "BTCUSDT" }, headers = {}) => fetch(url + path, {
    method: "POST", headers: { "content-type": "application/json", "X-JWT-Token": jwt(), ...headers }, body: JSON.stringify(body),
  });
  return { url, request };
}

test("health and CORS work before business configuration", async t => {
  let calls = 0;
  const { url } = await app(t, { env: {}, provider: { async loadHistory() { calls++; throw new Error("market"); }, close() {} } });
  const health = await fetch(url + "/trade/api/signal/health");
  assert.equal(health.status, 200);
  assert.equal((await health.json()).nodeMajor, Number(process.versions.node.split(".")[0]));
  const preflight = await fetch(url + "/trade/api/signal/analyze", { method: "OPTIONS", headers: {
    Origin: "https://www.yanxiao.me", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "x-jwt-token,content-type",
  } });
  assert.equal(preflight.status, 204);
  const denied = await fetch(url + "/trade/api/signal/analyze", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(denied.status, 401);
  assert.equal(calls, 0);
});

test("analyze returns the locked spot decision and rejects other symbols", async t => {
  const logs = [];
  const { url, request } = await app(t, { logger: { info: line => logs.push(JSON.parse(line)), error: silent.error } });
  const response = await request("/analyze", { symbol: "BTCUSDT", style: "trend" }, { Origin: "https://yanxiao.me" });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.schemaVersion, 5);
  assert.equal(result.venue, "binance-spot");
  assert.equal(result.symbol, "BTCUSDT");
  assert.equal(result.status, "candidate");
  assert.equal(result.opportunity.direction, "long");
  assert.equal(result.opportunity.stopLoss, null);
  assert.deepEqual(result.opportunity.targets, []);
  assert.equal(result.lockedDecision.gateOn, true);
  assert.ok(Math.abs(result.lockedDecision.targetPos - 0.785) < 1e-8);
  assert.ok(result.lockedDecision.executeWeight <= 1);
  assert.equal(result.lockedDecision.fillAt, "2026-12-07T00:01:00.000Z");
  assert.equal(result.model.name, "locked-tight-gate");
  assert.equal(logs.some(log => log.event === "analysis_completed" && log.analysisId === result.analysisId), true);
  assert.equal((await request("/analyze", { symbol: "ETHUSDT" })).status, 400);
  const blocked = await new Promise((resolve, reject) => {
    const target = new URL(url + "/analyze");
    const req = httpRequest({
      hostname: target.hostname, port: target.port, path: target.pathname, method: "POST",
      headers: { "content-type": "application/json", host: "foo.fcapp.run", "x-jwt-token": jwt(), "content-length": Buffer.byteLength(JSON.stringify({ symbol: "BTCUSDT" })) },
    }, response => { response.resume(); resolve(response.statusCode); });
    req.on("error", reject);
    req.end(JSON.stringify({ symbol: "BTCUSDT" }));
  });
  assert.equal(blocked, 403);
});

test("the daily timer rebalances spot once and retired futures timers do nothing", async t => {
  const store = memoryStore();
  const orders = [];
  const exchange = {
    async filters() { return { stepSize: "0.00001", minQty: "0.00001", minNotional: "5", quotePrecision: 2 }; },
    async price() { return 100_000; },
    async balances() { return { btcFree: 0, btcLocked: 0, usdtFree: 10_000, usdtLocked: 0 }; },
    async openOrderCount() { return 0; },
    async findOrder() { return null; },
    async marketBuyQuote(amount, clientId) {
      const order = { status: "FILLED", clientId, executedQty: "0.05", quoteQty: amount };
      orders.push(order);
      return order;
    },
    async marketSell() { throw new Error("unexpected sell"); },
  };
  const { url } = await app(t, { env: { ...env, ...liveOrderEnv }, provider: provider(), orderFetch: async () => { throw new Error("direct order fetch"); } });
  const invoke = body => fetch(url + "/invoke", {
    method: "POST",
    headers: { "content-type": "application/json", "x-fc-request-id": "timer", "x-fc-control-path": "/invoke" },
    body: JSON.stringify(body),
  });
  const retired = await invoke({ triggerName: "market-entry-recheck", triggerTime: new Date(NOW).toISOString() });
  assert.equal(retired.status, 200);
  assert.equal((await retired.json()).status, "retired");
  const ran = await runAutoAnalysis("req-1", NOW, {
    env: { ...env, ...liveOrderEnv }, now: () => NOW, request: async () => { throw new Error("archive"); },
    deadline: NOW + 100_000, acquire: () => () => {}, logger: silent, market: provider(), exchange, store,
  });
  assert.equal(ran.status, "completed");
  assert.equal(ran.asOfDay, "2026-12-06");
  assert.equal(ran.order.status, "submitted");
  assert.equal(ran.order.side, "BUY");
  assert.equal(orders.length, 1);
  const again = await runAutoAnalysis("req-2", NOW, {
    env: { ...env, ...liveOrderEnv }, now: () => NOW, request: async () => { throw new Error("archive"); },
    deadline: NOW + 100_000, acquire: () => () => {}, logger: silent, market: provider(), exchange, store,
  });
  assert.equal(again.order.code, "ALREADY_REBALANCED");
  assert.equal(orders.length, 1);
  const observed = await runAutoAnalysis("req-3", NOW, {
    env, now: () => NOW, request: async () => { throw new Error("archive"); }, deadline: NOW + 100_000,
    acquire: () => () => {}, logger: silent, market: provider(), exchange, store,
  });
  assert.equal(observed.order.code, "ORDER_EXECUTION_DISABLED");
  assert.equal(orders.length, 1);
});

test("a decision archive is skipped when OSS is not configured", async () => {
  let calls = 0;
  const log = makeTradeResultLog({}, () => NOW, async () => { calls++; throw new Error("oss"); }, "request", () => {});
  await log.logDecision({ analysisId: "9e7f7e98-4634-4044-88f0-a6b4cb76c73d" }, "manual");
  assert.equal(calls, 0);
});
