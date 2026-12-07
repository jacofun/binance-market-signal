import test from "node:test";
import assert from "node:assert/strict";
import { applyTightGate, deadband, evaluateLockedTightGate, longOnlyScore, sign, tightGateOn } from "../build/locked-tight-gate.js";
import { uptrend } from "./fixtures.mjs";

test("deadband ignores moves inside the 15% band and uses the 0.25 floor", () => {
  assert.deepEqual(deadband([0.03, 0.0375, 0.04, 0.05, 0.5]), [0, 0, 0.04, 0.04, 0.5]);
  const held = deadband([0.8, 0.9]);
  assert.deepEqual(held, [0.8, 0.8]);
  assert.ok(Math.abs(0.9 - 0.8) < 0.15 * Math.max(0.8, 0.25));
});

test("long-only score clips a negative mean to zero and sign(0) is zero", () => {
  assert.equal(sign(0), 0);
  assert.equal(sign(2), 1);
  assert.equal(sign(-2), -1);
  assert.equal(longOnlyScore(1, 1, 1), 1);
  assert.equal(longOnlyScore(1, 1, -1), 1 / 3);
  assert.equal(longOnlyScore(1, -1, -1), 0);
  assert.equal(longOnlyScore(-1, -1, -1), 0);
});

test("the tight gate is an AND of positive 60-day momentum and the prior close above MA200", () => {
  assert.equal(tightGateOn(1, true), true);
  assert.equal(tightGateOn(1, false), false);
  assert.equal(tightGateOn(0, true), false);
  assert.equal(tightGateOn(-1, true), false);
  assert.equal(tightGateOn(-1, false), false);
});

test("gate is applied to the held H1 weight and the deadband runs again", () => {
  const raw = [0.8, 0.9, 0.9];
  const h1 = deadband(raw);
  assert.deepEqual(h1, [0.8, 0.8, 0.8]);
  const correct = deadband(applyTightGate(h1, [true, false, true]));
  const gatedRawFirst = deadband(applyTightGate(raw, [true, false, true]));
  assert.deepEqual(correct, [0.8, 0, 0.8]);
  assert.deepEqual(gatedRawFirst, [0.8, 0, 0.9]);
  assert.notDeepEqual(correct, gatedRawFirst);
});

test("a fully aligned uptrend sizes near 0.785 after both deadbands", () => {
  const evaluation = evaluateLockedTightGate(uptrend(260));
  const { decision } = evaluation;
  assert.equal(decision.reason, "ok");
  assert.equal(decision.gateOn, true);
  assert.equal(decision.aboveMa200, true);
  assert.deepEqual(decision.moms, { d14: 1, d30: 1, d60: 1 });
  assert.equal(decision.s, 1);
  assert.ok(Math.abs(decision.volf - 0.25 / 0.785) < 1e-9);
  assert.ok(Math.abs(decision.targetPos - 0.785) < 1e-8);
  assert.ok(Math.abs(decision.h1Pos - decision.targetPos) < 1e-12);
  assert.equal(decision.asOfDay, "2026-12-06");
  assert.equal(decision.fillAt, "2026-12-07T00:01:00.000Z");
});

test("features for the open of a day do not use that day's close", () => {
  const bars = uptrend(220);
  const beforeLastClose = evaluateLockedTightGate(bars.slice(0, -1));
  const crashed = bars.map((bar, index) => index === bars.length - 1 ? { ...bar, close: bar.close * 0.5 } : bar);
  const stillIgnoringLastClose = evaluateLockedTightGate(crashed.slice(0, -1));
  assert.equal(stillIgnoringLastClose.decision.targetPos, beforeLastClose.decision.targetPos);
  assert.equal(stillIgnoringLastClose.decision.gateOn, beforeLastClose.decision.gateOn);
  assert.equal(stillIgnoringLastClose.decision.ret60, beforeLastClose.decision.ret60);
  const usingLastClose = evaluateLockedTightGate(bars).decision;
  const usingCrashedClose = evaluateLockedTightGate(crashed).decision;
  assert.equal(usingLastClose.gateOn, true);
  assert.equal(usingCrashedClose.gateOn, false);
  assert.ok(usingCrashedClose.ret60 < 0);
  assert.notEqual(usingCrashedClose.targetPos, usingLastClose.targetPos);
});

test("warmup withholds a target until 200 closes and a complete variance history", () => {
  const short = evaluateLockedTightGate(uptrend(199));
  assert.equal(short.decision.reason, "warmup");
  assert.equal(short.decision.targetPos, 0);
  assert.equal(short.decision.gateOn, false);
  const missingRv = uptrend(220).map((bar, index) => index === 10 ? { ...bar, rv: null } : bar);
  const incomplete = evaluateLockedTightGate(missingRv);
  assert.equal(incomplete.decision.reason, "warmup");
  assert.equal(incomplete.decision.targetPos, 0);
  const gap = uptrend(220);
  gap.splice(20, 1);
  assert.equal(evaluateLockedTightGate(gap).decision.reason, "warmup");
});

test("the AND gate vetoes a positive sleeve when price is still below MA200", () => {
  const start = Date.parse("2024-01-01T00:00:00.000Z");
  const volf = 0.25 / 0.785;
  const rv = (volf * volf) / 365;
  const closes = Array.from({ length: 220 }, (_, index) => index < 141 ? 400 : index < 171 ? 50 : 120);
  const bars = closes.map((close, index) => ({
    day: new Date(start + index * 86_400_000).toISOString().slice(0, 10), close, rv,
  }));
  const evaluation = evaluateLockedTightGate(bars);
  const { decision } = evaluation;
  assert.equal(decision.moms.d60, 1);
  assert.equal(decision.aboveMa200, false);
  assert.equal(decision.gateOn, false);
  assert.equal(decision.s, 1 / 3);
  assert.ok(decision.h1Pos > 0);
  assert.equal(decision.targetPos, 0);
  assert.equal(decision.reason, "flat");
});

test("positive 60-day momentum is required even when price remains above MA200", () => {
  const bars = uptrend(240);
  const last = bars.length - 1;
  const crashed = bars.slice();
  crashed[last] = { ...bars[last], close: bars[last - 60].close * 0.99 };
  const evaluation = evaluateLockedTightGate(crashed);
  const row = evaluation.rows[crashed.length];
  assert.equal(row.mom60, -1);
  assert.equal(row.aboveMa200, true);
  assert.equal(row.gateOn, false);
  assert.equal(evaluation.decision.reason, "flat");
  assert.equal(evaluation.decision.targetPos, 0);
});

test("a negative 60-day trend stays flat even when shorter momentum would have been mixed", () => {
  const bars = uptrend(240).map(bar => ({ ...bar, close: 1 / bar.close }));
  const evaluation = evaluateLockedTightGate(bars);
  assert.equal(evaluation.decision.reason, "flat");
  assert.equal(evaluation.decision.s, 0);
  assert.equal(evaluation.decision.gateOn, false);
  assert.equal(evaluation.decision.targetPos, 0);
});
