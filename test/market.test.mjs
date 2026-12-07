import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RestMarketDataProvider, sumSquaredLogReturns, SPOT_BASE } from "../build/market.js";
import { NOW } from "./fixtures.mjs";

const DAY = 86_400_000;
const MINUTE = 60_000;

test("realized variance is the sum of squared one-minute log returns", () => {
  assert.equal(sumSquaredLogReturns([1, Math.E, Math.E ** 2]), 2);
  assert.equal(sumSquaredLogReturns([100, 100, 100]), 0);
  assert.equal(sumSquaredLogReturns([1]), null);
});

test("spot history uses api.binance.com klines and reuses a completed-day RV cache", async t => {
  const directory = await mkdtemp(join(tmpdir(), "rv-cache-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const today = Math.floor(NOW / DAY) * DAY;
  const days = [today - 2 * DAY, today - DAY];
  let minuteCalls = 0;
  const request = async url => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, SPOT_BASE);
    assert.equal(parsed.pathname.startsWith("/api/v3/"), true);
    assert.equal(parsed.pathname.includes("fapi"), false);
    let data;
    if (parsed.pathname.endsWith("/time")) data = { serverTime: NOW };
    else if (parsed.pathname.endsWith("/ticker/price")) data = { symbol: "BTCUSDT", price: "100000" };
    else if (parsed.searchParams.get("interval") === "1d") {
      data = days.map(open => [open, "100", "101", "99", "100", "1", open + DAY - 1, "0", 0, "0", "0", "0"]);
    } else {
      minuteCalls++;
      const start = Number(parsed.searchParams.get("startTime"));
      const limit = Number(parsed.searchParams.get("limit"));
      data = Array.from({ length: limit }, (_, index) => {
        const open = start + index * MINUTE;
        const close = 100 + (index % 5) * 0.1;
        return [open, close, close, close, close, "1", open + MINUTE - 1, "0", 0, "0", "0", "0"];
      });
    }
    return new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });
  };
  const market = new RestMarketDataProvider({ binanceTimeoutMs: 8000 }, request, () => NOW, SPOT_BASE, join(directory, "rv.json"));
  const first = await market.loadHistory(AbortSignal.timeout(5000));
  assert.equal(first.bars.length, 2);
  assert.equal(first.bars[0].day, "2026-12-05");
  assert.equal(first.bars[1].day, "2026-12-06");
  assert.ok(first.bars.every(bar => bar.rv > 0));
  assert.equal(first.price, 100000);
  const callsAfterFirst = minuteCalls;
  assert.ok(callsAfterFirst > 0);
  const second = await market.loadHistory(AbortSignal.timeout(5000));
  assert.equal(minuteCalls, callsAfterFirst);
  assert.equal(second.bars[1].rv, first.bars[1].rv);
  assert.throws(() => new RestMarketDataProvider({ binanceTimeoutMs: 8000 }, request, () => NOW, "https://fapi.binance.com"),
    { code: "INVALID_CONFIGURATION" });
});
