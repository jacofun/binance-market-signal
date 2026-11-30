import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import { AUTO_ANALYSIS_TRIGGER, reserveAutoAnalysisSlot } from "../build/auto-analysis.js";
import { INTERVAL_MS } from "../build/market.js";
import { makeServer } from "../build/server.js";
import { jwt, klines, NOW } from "./fixtures.mjs";

const period = INTERVAL_MS["5m"];
const storage = "/private/market-signal-auto-analysis/v1/BTCUSDT/slots";
const legacy = "/private/market-signal-scanner/v1/BTCUSDT";
const archive = "/private/.trading/owner/market-signals";
const tradeLogs = `${archive}/records/trade-results/v1`;
const reconcileQueue = "/private/market-signal-orders/v1/demo/reconciliation-v1/queue/";
const archiveRecord = key => key.startsWith(`${archive}/records/`) && !key.startsWith(tradeLogs);
const demoHost = "demo-fapi.binance.com";
const frozenFixture = JSON.parse(readFileSync(new URL("./fixtures/swing-tcn-btcusdt.json", import.meta.url), "utf8"));
const scanId = "f33b92e5-7ade-471a-b3c4-d638b5e1b542";
const legacyAnalysisId = "e547a3bc-f391-422e-a5e4-45082bff7f83";

function candles(interval, at, state) {
  return klines(INTERVAL_MS[interval], at).map((row, i) => {
    const close = 10000 + (i - 199) * 0.5;
    const high = interval === "1h" && i === 185 && !state.noOrder ? 10140 : close + 39;
    const low = interval === "1h" && i === 195 ? 9995 : close - 1;
    const highVolume = interval === "5m" && !state.noTrigger || interval === "15m" && state.noTrigger;
    const volume = i === 199 && highVolume ? 20 : 10;
    [row[1], row[2], row[3], row[4], row[5]] = [close - 0.5, high, low, close, volume].map(String);
    return row;
  });
}

async function testServer(t, limit, state = { now: NOW + 5000 }, objects = new Map()) {
  const logs = [];
  const marketCalls = [];
  const submissions = [];
  const orders = new Map();
  const protection = new Map();
  let reads5m = 0;
  const analysisFetch = async (input, options) => {
    const url = new URL(input);
    if (url.hostname.endsWith("aliyuncs.com") && url.hostname.startsWith("auto-analysis-test.")) {
      if (url.search === "?versioning") return new Response("<VersioningConfiguration/>");
      const current = objects.get(url.pathname);
      const ossHeaders = { "x-oss-request-id": "mock-oss-id" };
      if (state.rejectQuota && url.pathname.startsWith(storage)) return new Response(null, { status: 503, headers: ossHeaders });
      if (state.rejectArchive && url.pathname.includes("/review-queue/")) return new Response(null, { status: 403, headers: ossHeaders });
      if (state.rejectTradeLogs && url.pathname.startsWith(tradeLogs)) return new Response(null, { status: 403, headers: ossHeaders });
      if (state.rejectReconciliationQueue && url.pathname.startsWith(reconcileQueue)) return new Response(null, { status: 503, headers: ossHeaders });
      if (options.method === "HEAD") return new Response(null, { status: current === undefined ? 404 : 200, headers: ossHeaders });
      if (options.method === "POST") {
        const length = Buffer.byteLength(current ?? "");
        if (Number(url.searchParams.get("position")) !== length) return new Response(null, {
          status: 409, headers: { ...ossHeaders, "x-oss-next-append-position": String(length) },
        });
        objects.set(url.pathname, (current ?? "") + options.body);
        return new Response(null);
      }
      if (options.method === "PUT") {
        const mutable = url.pathname.endsWith("/protection/heartbeat.json") || url.pathname.includes("/entry-waits/v1/failures/");
        if (!mutable) assert.equal(options.headers["x-oss-forbid-overwrite"], "true");
        if (current && !mutable) return new Response(null, { status: 409 });
        objects.set(url.pathname, options.body);
        return new Response(null);
      }
      return current === undefined ? new Response(null, { status: 404, headers: ossHeaders }) : new Response(current);
    }
    marketCalls.push({ host: url.hostname, path: url.pathname, interval: url.searchParams.get("interval"), at: state.now });
    assert.equal(url.hostname, state.autoOrder && state.execution ? demoHost : "fapi.binance.com");
    if (url.pathname.endsWith("/time")) return Response.json({ serverTime: state.now });
    if (url.pathname.endsWith("/exchangeInfo")) return Response.json({ symbols: [{ symbol: "BTCUSDT",
      contractType: "PERPETUAL", filters: [{ filterType: "PRICE_FILTER", tickSize: "0.10" }] }] });
    if (url.pathname.endsWith("/premiumIndex")) {
      if (state.now < (state.markRateLimitUntil ?? 0)) return new Response(null, { status: 429, headers: { "retry-after": "15" } });
      return Response.json({ symbol: "BTCUSDT", markPrice: String(state.mark ?? 10000), indexPrice: "10000", lastFundingRate: "0",
        nextFundingTime: state.now + 3600000, time: state.now });
    }
    if (url.pathname.endsWith("/openInterestHist")) {
      return Response.json([{ symbol: "BTCUSDT", timestamp: state.now - 1000, sumOpenInterest: "100", sumOpenInterestValue: "1000000" }]);
    }
    if (url.pathname.endsWith("/markPriceKlines")) {
      const minute = INTERVAL_MS["1m"];
      const start = Number(url.searchParams.get("startTime"));
      const end = Number(url.searchParams.get("endTime"));
      const mark = state.mark ?? 10000;
      const rows = [];
      for (let at = start; at <= end; at += minute) {
        rows.push([at, String(mark), String(state.markHigh ?? mark), String(state.markLow ?? mark), String(mark), "0", at + minute - 1]);
      }
      if (state.markHistoryGap) rows.shift();
      if (state.markHistoryBadTime && rows[0]) rows[0][6]++;
      return Response.json(rows);
    }
    assert.ok(url.pathname.endsWith("/klines"), url.pathname);
    const interval = url.searchParams.get("interval");
    const endTime = Number(url.searchParams.get("endTime"));
    if (state.frozen) {
      assert.notEqual(interval, "5m");
      assert.equal(url.searchParams.get("limit"), "202");
      const shift = endTime - Math.floor(frozenFixture.signalTime / INTERVAL_MS[interval]) * INTERVAL_MS[interval];
      const rows = frozenFixture.klines[interval].map(row => {
        const updated = row.slice();
        updated[0] += shift;
        updated[6] += shift;
        return updated;
      });
      return Response.json(state.missingPredecessor ? rows.slice(1) : rows);
    }
    const rows = candles(interval, endTime, state);
    if (interval === "5m" && ++reads5m === 1 && state.delayClose) rows.splice(199, 1);
    return Response.json(rows);
  };
  const orderFetch = async (input, options) => {
    const url = new URL(input);
    if (url.search === "?versioning") return new Response("<VersioningConfiguration/>");
    if (url.hostname.endsWith(".aliyuncs.com")) {
      if (url.searchParams.get("list-type") === "2") {
        const prefix = "/" + url.searchParams.get("prefix");
        assert.equal(prefix, reconcileQueue);
        const keys = [...objects.keys()].filter(path => path.startsWith(prefix)).sort().slice(0, Number(url.searchParams.get("max-keys")));
        return new Response("<ListBucketResult>" + keys.map(key => `<Contents><Key>${key.slice(1)}</Key></Contents>`).join("") + "</ListBucketResult>");
      }
      if (options.method === "DELETE") {
        assert.ok(url.pathname.endsWith("/locks/btcusdt.json") || url.pathname.startsWith(reconcileQueue));
        objects.delete(url.pathname);
        return new Response(null, { status: 204 });
      }
      return analysisFetch(input, options);
    }
    assert.equal(url.hostname, demoHost);
    if (url.pathname.endsWith("/userTrades")) {
      assert.equal(options.method, "GET");
      assert.ok(url.searchParams.has("signature"));
      assert.ok(Number(url.searchParams.get("startTime")) < Number(url.searchParams.get("endTime")));
      return Response.json(state.fills ?? []);
    }
    if (url.pathname.endsWith("/income")) {
      assert.equal(options.method, "GET");
      assert.equal(url.searchParams.get("incomeType"), "FUNDING_FEE");
      return Response.json(state.funding ?? []);
    }
    if (url.pathname.endsWith("/exchangeInfo")) {
      const lot = { minQty: "0.001", maxQty: "20", stepSize: "0.001" };
      return Response.json({ symbols: [{ symbol: "BTCUSDT", baseAsset: "BTC", quoteAsset: "USDT", status: "TRADING",
        contractType: "PERPETUAL", orderTypes: ["LIMIT", "STOP_MARKET", "TAKE_PROFIT_MARKET"], timeInForce: ["IOC"],
        filters: [{ filterType: "PRICE_FILTER", minPrice: "1", maxPrice: "1000000", tickSize: "0.1" },
          { filterType: "LOT_SIZE", ...lot }, { filterType: "MARKET_LOT_SIZE", ...lot },
          { filterType: "MIN_NOTIONAL", notional: "5" }, { filterType: "PERCENT_PRICE", multiplierUp: "1.1", multiplierDown: "0.9" }] }] });
    }
    if (url.pathname.endsWith("/premiumIndex")) return Response.json({ symbol: "BTCUSDT", markPrice: String(state.mark ?? 10000), time: state.now });
    if (url.pathname.endsWith("/bookTicker")) return Response.json({ symbol: "BTCUSDT", bidPrice: state.bidPrice ?? "9999.9", bidQty: "1",
      askPrice: state.askPrice ?? "10000.1", askQty: "1", time: state.now });
    if (url.pathname.endsWith("/dual")) return Response.json({ dualSidePosition: true });
    if (url.pathname.endsWith("/positionRisk")) return Response.json([...orders.values()].filter(order => !state.closed && Number(order.executedQty) > 0)
      .map(order => ({ symbol: "BTCUSDT", positionSide: order.positionSide,
        positionAmt: order.positionSide === "LONG" ? order.executedQty : "-" + order.executedQty })));
    if (url.pathname.endsWith("/openOrders") || url.pathname.endsWith("/openAlgoOrders")) return Response.json([]);
    const algo = url.pathname.endsWith("/algoOrder");
    assert.ok(algo || url.pathname.endsWith("/order"));
    if (options.method === "POST") {
      const params = Object.fromEntries(new URLSearchParams(options.body));
      submissions.push(params);
      if (algo) {
        const event = { symbol: "BTCUSDT", algoId: 52, clientAlgoId: params.clientAlgoId, algoStatus: "NEW", orderType: params.type,
          positionSide: params.positionSide, side: params.side, workingType: params.workingType,
          closePosition: params.closePosition === "true", triggerPrice: params.triggerPrice };
        protection.set(params.clientAlgoId, event);
        return Response.json(event);
      }
      assert.ok([...objects.keys()].some(path => path.startsWith(archive + "/index/")));
      assert.ok([...objects.keys()].some(path => path.endsWith("/intent.json")));
      const entry = { symbol: "BTCUSDT", orderId: 45, clientOrderId: params.newClientOrderId, status: state.entryStatus ?? "FILLED",
        positionSide: params.positionSide, side: params.side, executedQty: state.entryQty ?? "0.001", avgPrice: params.price, updateTime: state.now };
      orders.set(params.newClientOrderId, entry);
      return state.unknownEntry ? Response.json({ code: -1007 }, { status: 503 }) : Response.json(entry);
    }
    if (url.searchParams.get("orderId") === "62" && state.closed) return Response.json({ symbol: "BTCUSDT", orderId: 62,
      positionSide: "LONG", side: "SELL", status: "FILLED", executedQty: state.exitQty ?? "0.001", avgPrice: "10150.1", updateTime: state.closed });
    const row = algo ? protection.get(url.searchParams.get("clientAlgoId")) : orders.get(url.searchParams.get("origClientOrderId"));
    if (row && options.method === "DELETE") row.algoStatus = "CANCELED";
    return row ? Response.json(row) : Response.json({ code: -2013 }, { status: 400 });
  };
  const server = makeServer({
    env: { OSS_BUCKET: "auto-analysis-test", OSS_REGION: "cn-hangzhou", ACCESS_KEY_ID: "test-oss-id",
      ACCESS_KEY_SECRET: "test-oss-secret-key", SIGNAL_AUTO_ANALYSIS_DAILY_LIMIT: limit,
      // A legacy manual-model setting must not select the timer engine.
      USE_DETERMINISTIC_MODELS: "false", MARKET_DATA_MODE: "websocket",
      SIGNAL_AUTO_ORDER_EXECUTE: state.autoOrder ? "true" : undefined,
      SIGNAL_ORDER_EXECUTE: state.execution ? "true" : undefined,
      SIGNAL_ORDER_MODE: "demo", BINANCE_BASE_URL: `https://${demoHost}`, SIGNAL_ORDER_MAX_RISK_USDT: state.maxRisk,
      BINANCE_API_KEY: "test-binance-apikey", BINANCE_API_SECRET: "test-binance-secret" },
    now: () => state.now, analysisFetch, orderFetch,
    // Legacy fixtures continue to exercise existing waiting plans and reconciliation.
    automaticStrategy: state.frozen ? undefined : "legacy",
    entryRecheckPause: async ms => state.pollPause ? state.pollPause(ms) : false,
    model: async () => assert.fail("timer called the model"),
    logger: { info: line => logs.push(JSON.parse(line)), error: line => logs.push(JSON.parse(line)) },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  async function post(path, body, headers) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
    });
    return { http: response.status, data: await response.json() };
  }
  const timer = (name, time = state.now, headers) => post("/invoke", { triggerName: name, triggerTime: new Date(time).toISOString() },
    { "x-fc-control-path": "/invoke", "x-fc-request-id": "test-trigger", ...headers });
  const invoke = async time => {
    const { http, data } = await timer(AUTO_ANALYSIS_TRIGGER, time);
    assert.equal(http, 200);
    return data;
  };
  const ticket = (scope = "trading:sync") => {
    const iat = Math.floor(state.now / 1000);
    return { "X-JWT-Token": jwt({ iat, exp: iat + 120, scope }) };
  };
  const execution = async (analysis, requestedScanId = analysis.requestId, scope = "trading:sync") =>
    post("/scans", { action: "execution", analysisId: analysis.analysisId, scanId: requestedScanId }, ticket(scope));
  return { state, objects, marketCalls, submissions, logs, post, timer, invoke, ticket, protection, execution,
    recover: () => timer("market-order-protection"),
    recheck: () => timer("market-entry-recheck"),
    decision: id => JSON.parse(objects.get(`${tradeLogs}/decisions/${id}.json`)),
    outcome: (id, phase = "analysis") => JSON.parse(objects.get(`${tradeLogs}/outcomes/${id}/${phase}.json`)),
    saved: id => JSON.parse(objects.get(`${archive}/records/${id}.json`)) };
}

test("retired timer and untrusted events cannot start analysis", async t => {
  const app = await testServer(t, "1");
  assert.equal((await app.timer("binance-market-scanner")).http, 401);
  assert.equal((await app.timer(AUTO_ANALYSIS_TRIGGER, app.state.now, { "x-fc-control-path": "/http-invoke" })).http, 401);
  assert.equal((await app.timer(AUTO_ANALYSIS_TRIGGER, app.state.now, { Origin: "https://yanxiao.me" })).http, 401);
  assert.equal((await app.timer(AUTO_ANALYSIS_TRIGGER, app.state.now + 6000)).data.error.code, "INVALID_AUTO_ANALYSIS_TIMER");
  assert.equal((await app.timer("market-entry-recheck", app.state.now, { "x-fc-control-path": "/http-invoke" })).http, 401);
  assert.equal((await app.timer("market-entry-recheck", app.state.now - 60000)).data.error.code, "INVALID_ENTRY_RECHECK_TIMER");
  assert.equal((await app.invoke(NOW - period)).status, "stale");
  assert.deepEqual(app.marketCalls, []);
  assert.equal(app.objects.size, 0);
});

test("unset and zero daily limit disable the timer without pulling market data", async t => {
  for (const [limit, status] of [[undefined, "disabled"], ["0", "disabled"], ["bad", "failed"]]) {
    const app = await testServer(t, limit);
    assert.equal((await app.invoke()).status, status);
    assert.deepEqual(app.marketCalls, []);
  }
});

test("the timer uses fresh REST 5m volume evidence alongside the 4h/1h/15m structure", async t => {
  const close = NOW + period;
  const app = await testServer(t, "1", { now: close + 5000, delayClose: true });
  const result = await app.invoke();
  assert.equal(result.status, "completed", JSON.stringify({ result, logs: app.logs }));
  const saved = app.saved(result.analysisId);
  assert.equal(saved.status, "candidate");
  assert.equal(saved.market.source, "rest");
  assert.equal(saved.decisionSource, "deterministic");
  assert.equal(saved.m1Trigger.triggered, true);
  assert.equal(saved.m2Order.direction, "long");
  assert.deepEqual(saved.automaticAnalysis, { triggeredAt: app.state.now, candleClosedAt: close, candleInterval: "5m" });
  assert.equal(saved.market.triggerFrame.lastCloseTime, close - 1);
  assert.equal(saved.market.frames.find(frame => frame.interval === "15m").lastCloseTime, NOW - 1);
  assert.equal(saved.m1Trigger.keyFeatures.triggerInterval, "5m");
  assert.equal(saved.m2Order.keyFeatures.atr1h, saved.market.frames.find(frame => frame.interval === "1h").atr14);
  assert.equal(saved.opportunity.evidence[0].metric, "5m.volumePrice");
  assert.deepEqual(saved.model, { name: "m1-m2", promptVersion: "deterministic-m1-m2-v6-swing-5m", inputTokens: null, outputTokens: null });
  const decision = app.decision(result.analysisId);
  assert.equal(decision.schemaVersion, 1);
  assert.equal(decision.recordType, "decision");
  assert.equal(decision.requestId, result.requestId);
  assert.equal(decision.scanId, result.requestId);
  assert.equal(decision.deterministicVersion, saved.model.promptVersion);
  assert.deepEqual(decision.m1, saved.m1Trigger);
  assert.deepEqual(decision.m2, saved.m2Order);
  assert.equal(decision.snapshot.triggerCandles.length, 200);
  const candle = decision.snapshot.triggerCandles.at(-1);
  assert.equal(candle.openTime, close - period);
  assert.equal(candle.closeTime, close - 1);
  assert.notEqual(candle.open, candle.close);
  assert.equal(candle.close, 10000);
  assert.equal(saved.m1Trigger.keyFeatures.close, candle.close);
  const list = await app.post("/scans", { version: 5 }, app.ticket());
  const row = list.data.records.find(record => record.candleClosedAt === close);
  assert.equal(row.close, candle.close);
  assert.equal(app.outcome(result.analysisId).reason, "auto_execution_disabled");
  assert.deepEqual(app.marketCalls.filter(call => call.interval).map(call => call.interval).sort(), ["15m", "1h", "4h", "5m", "5m"]);
  assert.ok(saved.market.chart.every(frame => frame.candles.length === 200));
  assert.equal([...app.objects.keys()].filter(key => key.includes("/review-queue/")).length, 3);
  assert.ok([...app.objects.keys()].every(key => !key.startsWith(legacy)));
  assert.deepEqual(app.submissions, []);
});

test("M1 runs on each close, no-signal slots do not use quota, and a failed M2 stays a watch", async t => {
  const app = await testServer(t, "1", { now: NOW + 5000, noTrigger: true });
  const idle = await app.invoke();
  assert.equal(idle.status, "no_trigger");
  assert.equal(idle.m1Trigger.triggered, false);
  assert.equal((await app.invoke()).status, "duplicate");
  assert.equal([...app.objects.keys()].filter(archiveRecord).length, 0);
  const misses = [...app.objects.entries()].filter(([key]) => key.startsWith(`${tradeLogs}/decisions/`));
  assert.equal(misses.length, 1);
  assert.equal(JSON.parse(misses[0][1]).slot, "no_trigger");
  app.state.now += period;
  app.state.noTrigger = false;
  app.state.noOrder = true;
  const watch = await app.invoke();
  assert.equal(watch.status, "completed", JSON.stringify({ watch, logs: app.logs }));
  assert.equal(app.saved(watch.analysisId).status, "watch");
  assert.equal(app.saved(watch.analysisId).m2Order, null);
  const reason = app.saved(watch.analysisId).decision.reasons[0];
  assert.equal(reason.code, "m2_no_order");
  assert.match(reason.message, /^M2 未生成方案。.+/);
  assert.equal((await app.post("/scans", { version: 4 }, app.ticket())).data.records[0].decisionReason, reason.message);
  app.state.now += period;
  app.state.noOrder = false;
  const capped = await app.invoke();
  assert.equal(capped.status, "daily_limit");
  assert.equal(capped.m1Trigger.triggered, true);
  app.state.now += period;
  app.state.noTrigger = true;
  assert.equal((await app.invoke()).status, "no_trigger");
  assert.equal([...app.objects.keys()].filter(key => key.startsWith(storage)).length, 1);
});

test("a slot claim is atomic across instances and the limit resets at Beijing midnight", async t => {
  const objects = new Map();
  const first = await testServer(t, "1", { now: NOW + 5000 }, objects);
  const second = await testServer(t, "1", { now: NOW + 5000 }, objects);
  const results = await Promise.all([first.invoke(), second.invoke()]);
  assert.deepEqual(results.map(result => result.status).sort(), ["completed", "duplicate"]);
  assert.equal([...objects.keys()].filter(archiveRecord).length, 1);
  first.state.now = Date.UTC(2026, 10, 18, 16, 0, 5);
  assert.equal((await first.invoke()).status, "completed");
  assert.equal([...objects.keys()].filter(key => key.startsWith(storage)).length, 2);
  assert.equal([...objects.keys()].filter(archiveRecord).length, 2);
});

test("selected scan export verifies decisions, deduplicates IDs and shares a versioned manifest", async t => {
  const app = await testServer(t, "1", { now: NOW + 5000, noTrigger: true });
  const idle = await app.invoke();
  const page = (await app.post("/scans", { version: 5 }, app.ticket())).data;
  const row = page.records.find(row => row.id === idle.requestId);
  const id = row.exportAnalysisId;
  assert.equal(row.status, "no_trigger");
  assert.equal(row.analysisId, undefined);
  assert.equal(app.decision(id).scanId, idle.requestId);
  assert.equal((await app.post("/scans", { version: 4 }, app.ticket())).data.records[0].exportAnalysisId, undefined);
  const exportScans = (input, headers = app.ticket()) => app.post("/scans", { action: "export", ...input }, headers);
  assert.equal((await exportScans({ analysisIds: [id] }, app.ticket("trading:orders:read"))).http, 401);
  assert.equal((await exportScans({ analysisIds: ["../outside"] })).http, 400);
  const { http, data } = await exportScans({ analysisIds: [id, id, legacyAnalysisId] });
  assert.equal(http, 200);
  const { pathname, origin } = new URL(data.url);
  assert.equal(origin, "https://static.yanxiao.me");
  assert.equal(pathname, `${tradeLogs}/exports/${data.exportId}.json`);
  assert.deepEqual(JSON.parse(app.objects.get(pathname)), {
    schemaVersion: 1, exportId: data.exportId, exportedAt: app.state.now, symbol: "BTCUSDT", count: 1, skippedCount: 1, analysisIds: [id],
  });
  const second = await exportScans({ analysisIds: [id] });
  assert.notEqual(second.data.exportId, data.exportId);
  assert.equal(app.submissions.length, 0);
});

test("range export includes intervening Beijing days and skips records without a decision", async t => {
  const day = 24 * 3600000;
  const first = Date.UTC(2026, 10, 18, 15, 55);
  const app = await testServer(t, "1", { now: first + 5000, noTrigger: true });
  await app.invoke();
  app.state.now += day;
  app.state.noTrigger = false;
  await app.invoke();
  app.state.now += period;
  await app.invoke();
  app.state.now += period;
  await app.invoke();
  const ids = [...app.objects.entries()].filter(([key]) => key.startsWith(`${tradeLogs}/decisions/`))
    .map(([key, json]) => ({ key, ...JSON.parse(json) }));
  app.objects.delete(ids[2].key);
  const from = first;
  const to = first + day + period;
  const { http, data } = await app.post("/scans", { action: "export", from, to }, app.ticket());
  assert.equal(http, 200);
  const manifest = JSON.parse(app.objects.get(new URL(data.url).pathname));
  assert.deepEqual(manifest.range, { from, to });
  assert.deepEqual(manifest.analysisIds, ids.slice(0, 2).map(row => row.analysisId));
  assert.equal(manifest.skippedCount, 1);
  assert.equal((await app.post("/scans", { action: "export", from: first - 8 * day, to }, app.ticket())).http, 400);
  assert.equal((await app.post("/scans", { action: "export", from: to, to }, app.ticket())).http, 404);
});

test("corrupt ledger fails closed without appending", async () => {
  const store = { readJsonLines: async () => [{ closedAt: NOW, status: "unknown" }],
    appendJsonLineAt: async () => assert.fail("corrupt ledger was appended") };
  await assert.rejects(reserveAutoAnalysisSlot(store, NOW, 1, true), { code: "AUTO_ANALYSIS_QUOTA_UNCONFIRMED" });
});

test("a validated M2 candidate reaches protected IOC with the same market endpoint", async t => {
  const app = await testServer(t, "2", { now: NOW + 5000, autoOrder: true, execution: true });
  await app.recover();
  const result = await app.invoke();
  assert.equal(result.status, "completed");
  assert.equal(result.order.status, "accepted");
  assert.equal(result.order.protection, "active");
  assert.ok(app.marketCalls.every(call => call.host === demoHost));
  const order = app.saved(result.analysisId).m2Order;
  assert.equal(app.submissions[0].timeInForce, "IOC");
  assert.deepEqual(app.submissions.slice(1).map(item => [item.type, Number(item.triggerPrice)]),
    [["STOP_MARKET", order.stopLoss], ["TAKE_PROFIT_MARKET", order.takeProfits[0].price]]);
  assert.equal((await app.invoke()).status, "duplicate");
  assert.equal(app.submissions.length, 3);
});

function betterBook(state, plan) {
  const limit = plan.keyFeatures.betterQuoteLimit;
  assert.ok(limit < plan.entryRange.min, JSON.stringify(plan));
  state.askPrice = String(limit);
  state.bidPrice = (limit - 0.1).toFixed(1);
  return limit;
}

test("an immediate M2 candidate can submit a better IOC price and archive the exception", async t => {
  const app = await testServer(t, "2", { now: NOW + 5000, autoOrder: true, execution: true });
  const baseline = await app.invoke();
  const plan = app.saved(baseline.analysisId).m2Order;
  assert.equal(baseline.order.code, "ORDER_RECOVERY_NOT_READY");
  const limit = betterBook(app.state, plan);
  app.state.now += period;
  await app.recover();
  const result = await app.invoke();
  assert.equal(result.order.protection, "active");
  assert.equal(app.submissions[0].price, String(limit));
  assert.deepEqual(app.outcome(result.analysisId, "submission").execution.submission.priceImprovement, { mark: "10000", limit });
});

async function waitingSetup(t) {
  const app = await testServer(t, "5", { now: NOW + 5000, autoOrder: true, execution: true });
  const baseline = await app.invoke();
  const plan = app.saved(baseline.analysisId).m2Order;
  assert.equal(baseline.order.code, "ORDER_RECOVERY_NOT_READY");
  app.state.now += period;
  app.state.mark = plan.entryRange.max + 1;
  assert.ok(app.state.mark < plan.takeProfits[0].price);
  await app.recover();
  const waiting = await app.invoke();
  const saved = app.saved(waiting.analysisId);
  assert.equal(saved.status, "watch");
  assert.equal(saved.opportunity.title, "M2 方案等待入场");
  assert.deepEqual(saved.opportunity.entry, plan.entryRange);
  assert.equal(waiting.entryWait.state, "waiting");
  assert.equal(waiting.entryWait.analysisId, waiting.analysisId);
  assert.equal(waiting.entryWait.waitUntil, app.state.now + 15 * 60000);
  assert.deepEqual((await app.execution(waiting)).data.execution, { state: "waiting", waitUntil: waiting.entryWait.waitUntil });
  assert.deepEqual(app.submissions, []);
  return { app, waiting, plan };
}

test("out-of-range M2 waits and a later quote enters through protected IOC only once", async t => {
  const { app, waiting, plan } = await waitingSetup(t);
  assert.equal((await app.recheck()).data.results[0].result, "waiting");
  app.state.now += 60000;
  app.state.mark = 10000;
  app.state.entryQty = String(Math.floor(1 / ((10000.1 - plan.stopLoss) * 0.001)) * 0.001);
  await app.recover();
  await Promise.all([app.recheck(), app.recheck()]);
  assert.equal(app.submissions.length, 3, JSON.stringify(app.logs.slice(-8)));
  assert.equal(app.submissions[0].timeInForce, "IOC");
  assert.equal(Number(app.submissions[0].quantity), Number(app.state.entryQty));
  assert.deepEqual(app.submissions.slice(1).map(item => [item.type, Number(item.triggerPrice)]),
    [["STOP_MARKET", plan.stopLoss], ["TAKE_PROFIT_MARKET", plan.takeProfits[0].price]]);
  assert.equal((await app.execution(waiting)).data.execution.state, "filled");
  assert.equal((await app.recheck()).data.results[0].result, "resolved");
  assert.equal([...app.objects.keys()].filter(key => key.startsWith(`${tradeLogs}/decisions/`)).length, 2);
});

test("a waiting plan only uses better quotes if its stored plan and current structure allow them", async t => {
  const { app, waiting, plan } = await waitingSetup(t);
  app.state.now += 60000;
  betterBook(app.state, plan);
  app.state.mark = 10000;
  await app.recover();
  const jobKey = `${archive}/records/entry-waits/v1/jobs/${waiting.candleClosedAt}.json`;
  const job = JSON.parse(app.objects.get(jobKey));
  const limit = job.betterQuoteLimit;
  assert.ok(limit < plan.entryRange.min);

  // Existing jobs created before this change keep their original quote boundary.
  app.objects.set(jobKey, JSON.stringify({ ...job, betterQuoteLimit: undefined }));
  assert.equal((await app.recheck()).data.results[0].result, "ORDER_RULE_CHANGED");
  assert.deepEqual(app.submissions, []);

  app.objects.set(jobKey, JSON.stringify(job));
  assert.equal((await app.recheck()).data.results[0].result, "accepted");
  assert.equal(app.submissions[0].price, app.state.askPrice);
  assert.deepEqual(app.outcome(waiting.analysisId, "submission").execution.submission.priceImprovement, { mark: "10000", limit });
});

test("one timer invocation samples every three seconds and can capture a later in-range quote", async t => {
  const { app, waiting, plan } = await waitingSetup(t);
  app.state.now += 10000;
  const first = app.state.now;
  const markCalls = app.marketCalls.length;
  const delays = [];
  app.state.pollPause = ms => {
    delays.push(ms);
    app.state.now += ms;
    if (delays.length === 3) app.state.mark = 10000;
    return true;
  };
  app.state.entryQty = String(Math.floor(1 / ((10000.1 - plan.stopLoss) * 0.001)) * 0.001);
  assert.equal((await app.recheck()).data.results[0].result, "accepted");
  const calls = app.marketCalls.slice(markCalls);
  assert.deepEqual(calls.filter(x => x.path.endsWith("/premiumIndex")).map(x => x.at),
    [first, first + 3000, first + 6000, first + 9000, first + 9000]);
  assert.equal(calls.filter(x => x.path.endsWith("/markPriceKlines")).length, 3);
  assert.equal(app.submissions.filter(x => x.timeInForce === "IOC").length, 1);
  assert.equal((await app.execution(waiting)).data.execution.state, "filled");
});

test("a polling invocation hands off to the next scheduled minute without submitting out-of-range", async t => {
  const { app } = await waitingSetup(t);
  const scheduledAt = app.state.now + 10_000;
  app.state.now = scheduledAt + 2000; // Delayed FC delivery.
  const first = app.state.now;
  const start = app.marketCalls.length;
  app.state.pollPause = ms => { app.state.now += ms; return true; };
  assert.equal((await app.timer("market-entry-recheck", scheduledAt)).data.results[0].result, "waiting");
  assert.deepEqual(app.marketCalls.slice(start).filter(x => x.path.endsWith("/premiumIndex")).map(x => x.at),
    Array.from({ length: 20 }, (_, i) => first + i * 3000));
  assert.ok(app.state.now < scheduledAt + 60000);
  assert.deepEqual(app.submissions, []);
});

test("fast samples back off after a rate limit before resuming", async t => {
  const { app } = await waitingSetup(t);
  const first = app.state.now;
  const start = app.marketCalls.length;
  app.state.markRateLimitUntil = first + 15000;
  app.state.pollPause = ms => { app.state.now += ms; return true; };
  assert.equal((await app.recheck()).data.results[0].result, "waiting");
  const marks = app.marketCalls.slice(start).filter(x => x.path.endsWith("/premiumIndex")).map(x => x.at);
  assert.deepEqual(marks.slice(0, 3), [first, first + 15000, first + 18000]);
  assert.deepEqual(app.submissions, []);
});

test("an idle invocation can pick up a new wait added after a five-minute close", async t => {
  const app = await testServer(t, "5", { now: NOW + 5000, autoOrder: true, execution: true });
  const baseline = await app.invoke();
  const plan = app.saved(baseline.analysisId).m2Order;
  const close = NOW + period;
  app.state.now = close - 15000;
  app.state.mark = plan.entryRange.max + 1;
  const start = app.marketCalls.length;
  let queued;
  app.state.pollPause = async ms => {
    app.state.now += ms;
    if (!queued && app.state.now >= close + 5000) queued = await app.invoke();
    return true;
  };
  const result = await app.recheck();
  assert.equal(queued.entryWait.state, "waiting");
  assert.deepEqual(result.data.results, [{ analysisId: queued.analysisId, result: "waiting" }]);
  const marks = app.marketCalls.slice(start).filter(x => x.path.endsWith("/premiumIndex")).map(x => x.at);
  assert.ok(marks.every(at => at >= close + 5000));
  assert.ok(marks.includes(close + 12000));
  assert.deepEqual(app.submissions, []);
});

test("a new five-minute signal for the same zone does not replace or bypass the pending plan", async t => {
  const { app, waiting } = await waitingSetup(t);
  app.state.now += period;
  app.state.mark = 10000;
  await app.recover();
  const repeated = await app.invoke();
  assert.deepEqual(repeated.entryWait, { ...waiting.entryWait, state: "existing" });
  assert.equal((await app.execution(repeated)).data.execution.reasonCode, "ENTRY_WAIT_DUPLICATE");
  assert.equal((await app.execution(waiting)).data.execution.state, "waiting");
  assert.deepEqual(app.submissions, []);
});

test("touching the original stop or target before reentry closes the plan", async t => {
  for (const [reason, field, oldPrice] of [["target_touched", "markHigh", plan => plan.takeProfits[0].price],
    ["stop_touched", "markLow", plan => plan.stopLoss]]) {
    const { app, waiting, plan } = await waitingSetup(t);
    app.state.now += 60000;
    app.state.mark = 10000;
    app.state[field] = oldPrice(plan);
    assert.equal((await app.recheck()).data.results[0].result, reason);
    assert.deepEqual((await app.execution(waiting)).data.execution,
      { state: "invalidated", reasonCode: reason, waitUntil: waiting.entryWait.waitUntil });
    assert.equal(app.outcome(waiting.analysisId, "entry-wait").finalStatus, "not_executed");
    assert.deepEqual(app.submissions, []);
  }
});

test("missing or malformed mark history records explicit diagnostics without allowing entry", async t => {
  const { app, waiting } = await waitingSetup(t);
  app.state.now += 60000;
  app.state.mark = 10000;
  app.state.markHistoryGap = true;
  const check = await app.recheck();
  assert.equal(check.http, 200);
  assert.equal(check.data.results[0].result, "INVALID_MARKET_DATA");
  assert.deepEqual((await app.execution(waiting)).data.execution, { state: "waiting",
    reasonCode: check.data.results[0].result, waitUntil: waiting.entryWait.waitUntil });
  const failure = () => JSON.parse(app.objects.get(`${archive}/records/entry-waits/v1/failures/${waiting.analysisId}.json`));
  assert.equal(failure().marketEndpoint, "/fapi/v1/markPriceKlines");
  assert.equal(failure().markPriceHistory.reason, "row_count");
  assert.equal(failure().markPriceHistory.actualCount, failure().markPriceHistory.expectedCount - 1);
  assert.ok(app.logs.some(x => x.event === "market_entry_recheck_failed" && x.analysisId === waiting.analysisId));
  app.state.now += 60000;
  app.state.markHistoryGap = false;
  app.state.markHistoryBadTime = true;
  assert.equal((await app.recheck()).data.results[0].result, "INVALID_MARKET_DATA");
  assert.equal(failure().markPriceHistory.reason, "row_time");
  assert.equal(failure().markPriceHistory.rowIndex, 0);
  app.state.now = waiting.entryWait.waitUntil;
  app.state.markHistoryBadTime = false;
  assert.equal((await app.recheck()).data.results[0].result, "wait_expired");
  assert.equal((await app.execution(waiting)).data.execution.reasonCode, "wait_expired");
  assert.equal(app.outcome(waiting.analysisId, "entry-wait").finalStatus, "expired");
  assert.deepEqual(app.submissions, []);
});

test("waiting entry cannot bypass the final order and quote rules", async t => {
  const { app, waiting, plan } = await waitingSetup(t);
  app.state.now += 60000;
  app.state.mark = 10000;
  app.state.askPrice = String(plan.entryRange.max + 1);
  await app.recover();
  assert.equal((await app.recheck()).data.results[0].result, "ORDER_RULE_CHANGED");
  assert.deepEqual((await app.execution(waiting)).data.execution, {
    state: "waiting", reasonCode: "ORDER_RULE_CHANGED", waitUntil: waiting.entryWait.waitUntil,
  });
  assert.deepEqual(app.submissions, []);
});

test("the original target zone must still be valid at reentry", async t => {
  const { app, waiting } = await waitingSetup(t);
  app.state.now += 60000;
  app.state.mark = 10000;
  app.state.noOrder = true;
  await app.recover();
  assert.equal((await app.recheck()).data.results[0].result, "structure_invalid");
  assert.equal((await app.execution(waiting)).data.execution.reasonCode, "structure_invalid");
  assert.deepEqual(app.submissions, []);
});

test("trade results join IOC submission to a reconciled protective fill", async t => {
  const app = await testServer(t, "1", { now: NOW + 5000, autoOrder: true, execution: true });
  await app.recover();
  const { analysisId, order } = await app.invoke();
  const submission = app.outcome(analysisId, "submission");
  assert.equal(submission.finalStatus, null);
  assert.equal(submission.execution.clientId, order.clientId);
  assert.equal(submission.execution.mode, "demo");
  assert.equal(submission.execution.submission.timeInForce, "IOC");
  const target = [...app.protection.values()].find(leg => leg.orderType === "TAKE_PROFIT_MARKET");
  Object.assign(target, { algoStatus: "FINISHED", actualOrderId: "62" });
  app.state.closed = app.state.now + 30000;
  app.state.rejectReconciliationQueue = true;
  app.state.now += 60000;
  assert.equal((await app.recover()).data.protection.state, "closed");
  const terminal = app.outcome(analysisId, "terminal");
  assert.equal(terminal.schemaVersion, 1);
  assert.equal(terminal.analysisId, analysisId);
  assert.equal(terminal.finalStatus, "win");
  assert.equal(terminal.grossRealizedPnlUsdt, 0.15);
  assert.equal(terminal.exitPrice, 10150.1);
  assert.equal(terminal.exitTime, app.state.closed);
  assert.equal(terminal.holdingDurationMs, 30000);
  assert.equal(terminal.exits[0].orderId, "62");
  assert.ok(terminal.rMultiple > 0);
  assert.ok(app.logs.some(event => event.event === "trade_reconciliation_enqueue_failed"));
  assert.ok([...app.objects.keys()].every(path => !path.endsWith("/locks/btcusdt.json")));
});

test("the isolated timer retries, backfills and publishes a complete trade without submitting orders", async t => {
  const app = await testServer(t, "1", { now: NOW + 5000, autoOrder: true, execution: true, entryQty: "0.003", exitQty: "0.003" });
  await app.recover();
  const entryTime = app.state.now;
  const run = await app.invoke();
  const target = [...app.protection.values()].find(leg => leg.orderType === "TAKE_PROFIT_MARKET");
  Object.assign(target, { algoStatus: "FINISHED", actualOrderId: "62" });
  app.state.closed = entryTime + 4 * 60000;
  app.state.now += 5 * 60000;
  await app.recover();
  assert.ok([...app.objects.keys()].every(path => !path.endsWith("/locks/btcusdt.json")));
  const status = async () => (await app.execution(run)).data.execution.settlement;
  assert.equal((await status()).state, "pending");
  // An older trade has no queue record until a RAM invocation registers it.
  for (const key of app.objects.keys()) if (key.startsWith(reconcileQueue)) app.objects.delete(key);
  const backfill = { action: "reconcile-trade-results", analysisIds: [run.analysisId] };
  const fcHeaders = { "x-fc-control-path": "/invoke", "x-fc-request-id": "test-trigger" };
  assert.equal((await app.post("/invoke", backfill)).http, 404);
  const queued = await app.post("/invoke", backfill, fcHeaders);
  assert.deepEqual(queued.data.records, [{ analysisId: run.analysisId, status: "queued" }]);
  app.state.now += 2 * 60000;
  assert.equal((await app.timer("market-trade-reconcile", app.state.now - 181000)).http, 400);
  assert.equal((await app.timer("market-trade-reconcile")).data.processed, 0);
  assert.equal((await status()).state, "pending");
  const row = { symbol: "BTCUSDT", positionSide: "LONG", realizedPnl: "0", commissionAsset: "USDT" };
  app.state.fills = [
    { ...row, id: 7, orderId: 45, side: "BUY", qty: "0.003", price: "10000.1", time: entryTime, commission: "0.02" },
    { ...row, id: 8, orderId: 62, side: "SELL", qty: "0.001", price: "10150.1", time: app.state.closed - 12000, commission: "0.01", realizedPnl: "0.15" },
    { ...row, id: 9, orderId: 62, side: "SELL", qty: "0.002", price: "10140.1", time: app.state.closed, commission: "0.03", realizedPnl: "0.28" },
  ];
  app.state.funding = [{ symbol: "BTCUSDT", incomeType: "FUNDING_FEE", tranId: 7, time: entryTime + 60000, income: "-0.01", asset: "USDT" }];
  app.state.markHigh = 10150;
  app.state.markLow = 9980;
  app.state.now += 5 * 60000;
  assert.equal((await app.timer("market-trade-reconcile")).data.processed, 1);
  const saved = app.outcome(run.analysisId, "settlement");
  assert.equal(saved.state, "verified");
  assert.equal(saved.grossRealizedPnlUsdt, 0.43);
  assert.equal(saved.netRealizedPnlUsdt, 0.37);
  assert.equal(saved.netWithFundingUsdt, 0.36);
  assert.equal(saved.exitType, "take_profit");
  assert.equal(saved.holdingDurationMs, 4 * 60000);
  assert.equal(saved.markPriceExcursions.minutes, 3);
  assert.equal(saved.entryOrderId, undefined);
  assert.equal((await status()).state, "verified");
  const auditKey = [...app.objects.keys()].find(key => key.includes("/reconciliation-v1/evidence/"));
  assert.deepEqual(JSON.parse(app.objects.get(auditKey)).evidence.exits.map(row => row.id), ["8", "9"]);
  assert.equal((await app.timer("market-trade-reconcile")).data.processed, 0);
  assert.ok([...app.objects.keys()].every(path => !path.startsWith(reconcileQueue)));
  assert.equal(app.submissions.length, 3);
});

test("zero-fill IOC is expired and trade log outages do not block execution", async t => {
  const app = await testServer(t, "2", { now: NOW + 5000, autoOrder: true, execution: true,
    entryStatus: "EXPIRED", entryQty: "0" });
  await app.recover();
  const expired = await app.invoke();
  assert.equal(app.outcome(expired.analysisId, "terminal").finalStatus, "expired");
  const report = (await app.execution(expired)).data.execution;
  assert.equal(report.state, "unfilled");
  assert.equal(report.exchangeStatus, "EXPIRED");
  assert.equal(report.executedQty, "0");
  assert.equal((await app.execution(expired, scanId)).http, 404);
  assert.equal((await app.execution(expired, expired.requestId, "trading:orders:read")).http, 401);
  app.state.now += period;
  app.state.rejectTradeLogs = true;
  app.state.entryStatus = "FILLED";
  app.state.entryQty = "0.001";
  await app.recover();
  const filled = await app.invoke();
  assert.equal(filled.order.protection, "active");
  assert.equal(app.logs.filter(log => log.event === "trade_result_log_failed").length, 2);
});

test("protected execution still enforces recovery, price risk and both order switches", async t => {
  for (const [state, code] of [
    [{ execution: false }, "ORDER_EXECUTION_DISABLED"],
    [{ noHeartbeat: true }, "ORDER_RECOVERY_NOT_READY"],
    [{ maxRisk: "0.01" }, "ORDER_RULE_CHANGED"],
  ]) {
    const app = await testServer(t, "1", { now: NOW + 5000, autoOrder: true, execution: true, ...state });
    if (!state.noHeartbeat) await app.recover();
    const result = await app.invoke();
    assert.equal(result.status, "completed");
    assert.equal(result.order.code, code);
    assert.equal(app.outcome(result.analysisId).finalStatus, "not_executed");
    const report = (await app.execution(result)).data.execution;
    assert.equal(report.state, "blocked");
    assert.equal(report.reasonCode, code);
    if (code === "ORDER_RULE_CHANGED") assert.match(report.message, /风险预算 0\.01 USDT 内没有满足交易所最小数量/);
    assert.deepEqual(app.submissions, []);
  }
});

test("quota and archive write failures prevent automatic submission", async t => {
  for (const [state, stage] of [[{ rejectQuota: true }, "quota"], [{ rejectArchive: true }, "archive"]]) {
    const app = await testServer(t, "1", { now: NOW + 5000, autoOrder: true, execution: true, ...state });
    await app.recover();
    const result = await app.invoke();
    assert.equal(result.status, "failed");
    assert.equal(result.stage, stage);
    assert.deepEqual(app.submissions, []);
  }
});

test("legacy scan rows and linked analyses remain readable to the existing owner API", async t => {
  const app = await testServer(t, "1");
  const legacyRecord = { schemaVersion: 4, analysisId: legacyAnalysisId, requestId: scanId, market: { chart: [] } };
  const hour = Math.floor(NOW / 3600000) * 3600000;
  const pending = { id: scanId, time: NOW, status: "passed", autoAnalysis: { status: "pending" } };
  const outcome = { status: "completed", analysisId: legacyAnalysisId };
  app.objects.set(`${legacy}/runs/${hour}.ndjson`,
    [pending, ...Array.from({ length: 16 }, (_, i) => ({ ...pending, id: `run-${String(i).padStart(2, "0")}`,
      time: NOW - 1000, status: "none", autoAnalysis: undefined }))].map(row => JSON.stringify(row)).join("\n") + "\n");
  app.objects.set(`${legacy}/${NOW}.json`, JSON.stringify({ symbol: "BTCUSDT", slot: NOW, status: "none" }));
  app.objects.set(`${legacy}/auto-analysis/outcomes/${scanId}.json`, JSON.stringify(outcome));
  app.objects.set(`${archive}/records/${legacyAnalysisId}.json`, JSON.stringify({ ...legacyRecord, orderPermit: "private-permit" }));
  const first = (await app.post("/scans", { version: 2 }, app.ticket())).data;
  assert.equal(first.records.length, 16);
  assert.equal(first.records[0].scannedAt, null);
  assert.deepEqual(first.records[1].autoAnalysis, outcome);
  const next = (await app.post("/scans", { version: 2, before: first.next }, app.ticket())).data;
  assert.deepEqual(next.records.map(row => row.id), ["run-01", "run-00"]);
  const query = { action: "analysis", scanId, analysisId: legacyAnalysisId };
  assert.equal((await app.post("/scans", query, app.ticket("trading:orders:read"))).http, 401);
  assert.deepEqual((await app.post("/scans", query, app.ticket())).data.result, legacyRecord);
  assert.equal((await app.post("/scans", { ...query, analysisId: scanId }, app.ticket())).http, 404);
  assert.deepEqual(app.marketCalls, []);
});

test("scan history v4 includes 5m runs and pre-upgrade slots while v3 preserves its 15m contract", async t => {
  const app = await testServer(t, "1", { now: NOW + period + 5000 });
  const oldSlot = NOW - INTERVAL_MS["15m"];
  app.objects.set(`${storage}/2026-11-18.ndjson`, JSON.stringify({ closedAt: oldSlot, status: "no_trigger" }) + "\n");
  const recent = await app.invoke();
  assert.equal(recent.status, "completed");
  const hour = Math.floor(NOW / 3600000) * 3600000;
  const oldScan = { id: scanId, time: NOW + 1000, status: "error" };
  app.objects.set(`${legacy}/runs/${hour}.ndjson`, JSON.stringify(oldScan) + "\n");
  const v2 = (await app.post("/scans", { version: 2 }, app.ticket())).data;
  assert.deepEqual(v2.records, [oldScan]);
  const v3 = (await app.post("/scans", { version: 3 }, app.ticket())).data;
  assert.deepEqual(v3.records.map(row => row.candleClosedAt ?? null), [null, oldSlot]);
  assert.equal(v3.records[1].candleInterval, undefined);
  const query = () => app.post("/scans", { version: 4 }, app.ticket());
  const { http, data } = await query();
  assert.equal(http, 200);
  const [current, old, preUpgrade] = data.records;
  assert.equal(current.kind, "deterministic");
  assert.equal(current.candleInterval, "5m");
  assert.equal(current.candleClosedAt, NOW + period);
  assert.equal(current.status, "triggered");
  assert.equal(current.m1.score, 100);
  assert.equal(current.opportunityStatus, "candidate");
  assert.equal(current.analysisId, recent.analysisId);
  assert.deepEqual(old, oldScan);
  assert.deepEqual(preUpgrade, { kind: "deterministic", symbol: "BTCUSDT", id: `m1-slot-${oldSlot}`,
    time: oldSlot, scannedAt: null, candleClosedAt: oldSlot, candleInterval: "15m", status: "no_trigger" });
  const lookup = { action: "analysis", scanId: current.id, analysisId: current.analysisId };
  assert.equal((await app.post("/scans", lookup, app.ticket())).data.result.analysisId, current.analysisId);
  assert.equal((await app.post("/scans", { ...lookup, scanId }, app.ticket())).http, 404);
  app.objects.delete(`${archive}/records/${current.analysisId}.json`);
  assert.equal((await query()).data.records[0].analysisId, undefined);
});

test("upgrading within the same day preserves the old 15m slot claim and quota", async t => {
  const app = await testServer(t, "1");
  app.objects.set(`${storage}/2026-11-18.ndjson`, JSON.stringify({ closedAt: NOW, status: "reserved" }) + "\n");
  assert.equal((await app.invoke()).status, "duplicate");
  app.state.now += period;
  assert.equal((await app.invoke()).status, "daily_limit");
});

function frozenState(overrides = {}) {
  const price = frozenFixture.klines["15m"].at(-1)[4];
  return { frozen: true, autoOrder: true, execution: true, maxRisk: "10",
    now: frozenFixture.signalTime + 5000, mark: price,
    bidPrice: (price - 0.1).toFixed(1), askPrice: (price + 0.1).toFixed(1), ...overrides };
}

test("production timer reproduces a held-out TCN signal and submits through the existing IOC and protection mechanism", async t => {
  const app = await testServer(t, "5", frozenState());
  // Recovery heartbeat is required even for the first model-backed order.
  assert.equal((await app.recover()).http, 200);
  const completed = await app.invoke();
  assert.equal(completed.status, "completed");
  assert.equal(completed.order.protection, "active");
  const archived = app.saved(completed.analysisId);
  assert.equal(archived.schemaVersion, 4);
  assert.equal(archived.model.name, "tcn-swing");
  assert.equal(archived.status, "candidate");
  assert.equal(archived.swingDecision.type, "pullback");
  assert.equal(archived.swingDecision.direction, "long");
  assert.equal(archived.swingDecision.threshold, -0.04881670773029327);
  assert.ok(Math.abs(archived.swingDecision.expectedNetR - frozenFixture.expected.expectedNetR) < 1e-6);
  assert.ok(Math.abs(archived.swingDecision.targetProbability - frozenFixture.expected.targetProbability) < 1e-6);
  assert.equal(archived.opportunity.stopLoss, frozenFixture.expected.stop);
  assert.equal(archived.opportunity.targets[0].price, frozenFixture.expected.target);
  assert.equal(archived.timing.validUntil, frozenFixture.signalTime + INTERVAL_MS["1m"]);
  assert.equal(archived.automaticAnalysis.candleInterval, "15m");
  assert.equal(archived.m1Trigger, undefined);
  assert.equal(archived.m2Order, null);
  assert.ok(archived.market.chart.every(frame => frame.candles.length === 200));
  const decision = app.decision(completed.analysisId);
  assert.deepEqual(decision.swingDecision, archived.swingDecision);
  assert.equal(Object.keys(decision.snapshot.modelPriorCloses).length, 3);
  assert.deepEqual(app.submissions.map(p => p.type), ["LIMIT", "STOP_MARKET", "TAKE_PROFIT_MARKET"]);
  assert.equal(app.submissions[0].timeInForce, "IOC");
  assert.equal(app.submissions[1].workingType, "MARK_PRICE");
  assert.equal(app.submissions[2].workingType, "MARK_PRICE");
  assert.equal(Number(app.submissions[1].triggerPrice), frozenFixture.expected.stop);
  assert.equal(Number(app.submissions[2].triggerPrice), frozenFixture.expected.target);
  assert.equal((await app.invoke()).status, "duplicate");
  assert.equal(app.submissions.length, 3);

  const scans = await app.post("/scans", { version: 5 }, app.ticket());
  assert.equal(scans.http, 200);
  const row = scans.data.records.find(record => record.analysisId === completed.analysisId);
  assert.equal(row.candleInterval, "15m");
  assert.deepEqual(row.swingDecision, archived.swingDecision);
  assert.equal(row.exportAnalysisId, completed.analysisId);
});

test("frozen automatic analysis skips other timer boundaries, expires after one minute and requires the prior candle", async t => {
  const app = await testServer(t, "5", frozenState({ autoOrder: false, execution: false }));
  app.state.now = frozenFixture.signalTime + INTERVAL_MS["5m"] + 5000;
  assert.equal((await app.invoke()).status, "off_boundary");
  app.state.now = frozenFixture.signalTime + INTERVAL_MS["1m"];
  assert.equal((await app.invoke(frozenFixture.signalTime + 5000)).status, "stale");
  assert.deepEqual(app.marketCalls, []);
  app.state.now = frozenFixture.signalTime + 5000;
  app.state.missingPredecessor = true;
  const failed = await app.invoke();
  assert.equal(failed.status, "failed");
  assert.equal(failed.errorCode, "INVALID_MARKET_DATA");
  assert.deepEqual(app.submissions, []);
});

test("the frozen signal stays out of the legacy waiting flow when the quote is outside the ATR entry range", async t => {
  const base = frozenState();
  const app = await testServer(t, "5", { ...base, mark: base.mark + 180 });
  const completed = await app.invoke();
  assert.equal(completed.status, "completed");
  assert.equal(completed.order.code, "AUTO_ORDER_NOT_CANDIDATE");
  const saved = app.saved(completed.analysisId);
  assert.equal(saved.status, "watch");
  assert.match(saved.decision.reasons[0].code, /^quote_outside_entry$/);
  assert.deepEqual(app.submissions, []);
  assert.ok(![...app.objects.keys()].some(path => path.includes("/entry-waits/")));
});

test("same-direction swing cooldown is atomic and crosses Beijing midnight even when the first score was below threshold", async () => {
  const objects = new Map();
  const store = {
    readJsonLines: async path => (objects.get(path) ?? "").split("\n").filter(Boolean).map(JSON.parse),
    appendJsonLineAt: async (path, row, position) => {
      const current = objects.get(path) ?? "";
      if (Buffer.byteLength(current) !== position) return Buffer.byteLength(current);
      objects.set(path, current + JSON.stringify(row) + "\n");
      return null;
    },
  };
  const noon = Date.parse("2026-01-01T15:45:00Z");
  const reserve = (time, direction, triggered = true) =>
    reserveAutoAnalysisSlot(store, time, 10, triggered, undefined, "15m", direction);
  assert.equal(await reserve(noon, "long", false), "no_trigger");
  const sameCut = noon + INTERVAL_MS["15m"];
  const concurrent = await Promise.all([reserve(sameCut, "long"), reserve(sameCut, "long")]);
  assert.deepEqual(concurrent.sort(), ["duplicate", "swing_cooldown"]);
  assert.equal(await reserve(noon + 2 * INTERVAL_MS["15m"], "short"), "reserved");
  assert.equal(await reserve(noon + INTERVAL_MS["1h"], "long"), "reserved");
});
