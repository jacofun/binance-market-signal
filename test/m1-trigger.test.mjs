import assert from "node:assert/strict";
import test from "node:test";
import { evaluateM1Trigger } from "../build/m1-trigger.js";
import { NOW, snapshot } from "./fixtures.mjs";

function reversalSnapshot(after = [], short = false) {
  const market = snapshot();
  market.frames[0].trend = "flat";
  for (const zone of market.frames[1].zones) zone.confirmedAt = NOW - 7200000;
  const price = value => short ? 20000 - value : value;
  const approach = [10180, 10170, 10160, 10150, 10140, 10130, 10120, 10110, 10100, 10065, 10010]
    .map(close => [close, close + 10, close - 10]);
  const closes = [...approach, [10000, 10015, 9975], ...after];
  const end = NOW + after.length * 300000;
  const candles = closes.map(([close, high, low], i) => {
    const openTime = end - (closes.length - i) * 300000;
    return { openTime, closeTime: openTime + 299999, close: price(close),
      high: price(short ? low : high), low: price(short ? high : low) };
  });
  const volumePrice = candles.map((bar, i) => ({ openTime: bar.openTime, closeChangePct: i ? bar.close / candles[i - 1].close - 1 : null,
    volumeRatio20: i === approach.length ? 2 : 0.8,
    observations: i === approach.length ? [short ? "high_volume_upper_rejection" : "high_volume_lower_recovery"] : [] }));
  market.triggerCandles = candles;
  market.triggerFrame = { interval: "5m", lastCloseTime: end - 1, close: candles.at(-1).close,
    volumeRatio20: volumePrice.at(-1).volumeRatio20, volumePrice: volumePrice.slice(-5) };
  if (short) market.frames[1].zones[0].kind = "resistance";
  return market;
}

test("a rapid 5m reversal requires a later structural close and fires once on either side", () => {
  for (const short of [false, true]) {
    const pending = evaluateM1Trigger(reversalSnapshot([], short));
    assert.equal(pending.triggered, false);
    assert.ok(pending.score >= 90);
    assert.equal(pending.keyFeatures.reversalConfirmation.state, "pending");
    const wickOnly = [10015, 10035, 9990];
    const confirming = [10030, 10035, 9990];
    assert.equal(evaluateM1Trigger(reversalSnapshot([wickOnly], short)).triggered, false);
    const confirmed = evaluateM1Trigger(reversalSnapshot([wickOnly, confirming], short));
    assert.equal(confirmed.triggered, true);
    assert.equal(confirmed.keyFeatures.direction, short ? "short" : "long");
    assert.equal(confirmed.keyFeatures.reversalConfirmation.signalRvol20, 2);
    assert.equal(confirmed.keyFeatures.reversalConfirmation.state, "confirmed");
    const next = evaluateM1Trigger(reversalSnapshot([wickOnly, confirming, confirming], short));
    assert.equal(next.triggered, false);
    assert.equal(next.keyFeatures.reversalConfirmation.state, "already_confirmed");
  }
});

test("a breach of the original wick extreme or expiry prevents a later entry signal", () => {
  const invalidated = evaluateM1Trigger(reversalSnapshot([[10000, 10015, 9970], [10030, 10035, 9990]]));
  assert.equal(invalidated.triggered, false);
  assert.equal(invalidated.keyFeatures.reversalConfirmation.state, "invalidated");
  const stall = [10015, 10035, 9990];
  const expired = evaluateM1Trigger(reversalSnapshot([stall, stall, stall, [10030, 10035, 9990]]));
  assert.equal(expired.triggered, false);
  assert.equal(expired.keyFeatures.reversalConfirmation, undefined);
});

test("a subsequent 5m close can reclaim a zone without breaking the original signal extreme", () => {
  const breach = [9978, 10002, 9976];
  const insideOnly = [9998, 10010, 9985];
  const lowerLow = [10005, 10010, 9976];
  const recovered = [10005, 10010, 9985];
  for (const short of [false, true]) {
    for (const bars of [[breach], [breach, insideOnly], [breach, lowerLow]]) {
      const pending = evaluateM1Trigger(reversalSnapshot(bars, short));
      assert.equal(pending.triggered, false);
      assert.equal(pending.keyFeatures.reversalConfirmation.state, "invalidated");
    }
    const market = reversalSnapshot([breach, recovered], short);
    const result = evaluateM1Trigger(market);
    assert.equal(result.triggered, true);
    assert.equal(result.keyFeatures.direction, short ? "short" : "long");
    assert.equal(result.keyFeatures.lastCloseTime, market.triggerFrame.lastCloseTime);
    assert.ok(result.reasons.includes("reversal_confirmation_reclaimed"));
    assert.equal(result.keyFeatures.reversalConfirmation.zoneBoundary, short ? 10020 : 9980);
    assert.equal(result.keyFeatures.reversalConfirmation.boundaryBreakCloseTime, market.triggerCandles.at(-2).closeTime);
    const repeated = evaluateM1Trigger(reversalSnapshot([breach, recovered, recovered], short));
    assert.equal(repeated.triggered, false);
    assert.equal(repeated.keyFeatures.reversalConfirmation.state, "already_confirmed");
  }
});

test("aligned closed-bar trends, sufficient volume and support produce a repeatable 100 score", () => {
  const market = snapshot();
  const before = structuredClone(market);
  const result = evaluateM1Trigger(market, "trend");
  assert.equal(result.triggered, true);
  assert.equal(result.score, 100);
  assert.equal(result.confidence, "high");
  assert.deepEqual(result.reasons, ["continuation", "near_zone", "rvol_sufficient", "trends_aligned", "atr_in_range"]);
  assert.equal(result.keyFeatures.direction, "long");
  assert.equal(result.keyFeatures.marketState, "trend");
  assert.equal(result.keyFeatures.zone.id, "entry");
  assert.deepEqual(evaluateM1Trigger(market, "trend"), result);
  assert.deepEqual(market, before);
  market.quote.price = 12000;
  assert.deepEqual(evaluateM1Trigger(market, "trend"), result);
});

test("reversal style can score a countertrend recovery and neutral prefers a matching continuation", () => {
  const market = snapshot();
  for (const frame of market.frames) frame.trend = "down";
  const short = market.frames.find(frame => frame.interval === "15m");
  short.volumePrice[0].closeChangePct = -0.5;
  assert.equal(evaluateM1Trigger(market, "reversal").triggered, false);
  short.volumePrice[0].observations = ["high_volume_down", "high_volume_lower_recovery"];
  const reversal = evaluateM1Trigger(market, "reversal");
  assert.equal(reversal.triggered, true);
  assert.equal(reversal.score, 90);
  assert.equal(reversal.confidence, "medium");
  assert.equal(reversal.keyFeatures.direction, "long");
  assert.equal(reversal.keyFeatures.setup, "reversal");
  assert.equal(evaluateM1Trigger(market).keyFeatures.direction, "short");
  assert.equal(evaluateM1Trigger(market).keyFeatures.setup, "continuation");
  market.frames.find(frame => frame.interval === "1h").trend = "flat";
  assert.equal(evaluateM1Trigger(market).keyFeatures.setup, "reversal");
});

test("zone distance uses 15m ATR and accepts retested support while excluding broken or crossed zones", () => {
  const market = snapshot();
  const hourly = market.frames.find(frame => frame.interval === "1h");
  const [support] = hourly.zones;
  const retested = { ...support, id: "retested", kind: "resistance", status: "retested", lower: 9800, upper: 9900 };
  hourly.zones = [
    { ...support, status: "broken" },
    { ...support, id: "crossed", lower: 10001, upper: 10002 },
    retested,
  ];
  const result = evaluateM1Trigger(market);
  assert.equal(result.triggered, true);
  assert.equal(result.keyFeatures.zone.id, "retested");
  assert.equal(result.keyFeatures.zone.kind, "support");
  assert.equal(result.keyFeatures.zone.distanceAtr, 1);
  retested.upper = 9899;
  assert.equal(evaluateM1Trigger(market).triggered, false);
  assert.ok(evaluateM1Trigger(market).reasons.includes("no_near_zone"));
});

test("weak or unavailable volume, out-of-range ATR and incomplete frames fail the trigger", () => {
  const market = snapshot();
  const short = market.frames.find(frame => frame.interval === "15m");
  short.volumeRatio20 = 1.19;
  assert.equal(evaluateM1Trigger(market).score, 75);
  assert.equal(evaluateM1Trigger(market).triggered, false);
  short.volumeRatio20 = null;
  assert.ok(evaluateM1Trigger(market).reasons.includes("rvol_unavailable"));
  short.volumeRatio20 = 1.2;
  short.atrPct = 2;
  assert.equal(evaluateM1Trigger(market).triggered, true);
  short.atrPct = 2.01;
  const result = evaluateM1Trigger(market);
  assert.equal(result.score, 90);
  assert.equal(result.triggered, false);
  assert.equal(result.confidence, "low");
  assert.ok(result.reasons.includes("atr_out_of_range"));
  market.frames = [short];
  assert.deepEqual(evaluateM1Trigger(market).reasons, ["missing_analysis_frames"]);
});
