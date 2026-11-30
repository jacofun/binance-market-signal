import { AppError } from "./errors.js";
import {
  frozenSwingBranches, frozenSwingHidden, frozenSwingOutput, frozenSwingThreshold, frozenSwingVersion,
} from "./frozen-swing-weights.js";
import { CANDLE_LIMIT, INTERVAL_MS, closedCandleBoundary } from "./market.js";
import { onPriceGrid, tickPriceRange } from "./price-grid.js";
import type { Candle, Frame, Interval, Proposal, Snapshot } from "./types.js";

export { frozenSwingVersion };

const periods = ["15m", "1h", "4h"] as const satisfies readonly Interval[];
type Direction = NonNullable<Proposal["direction"]>;
type SwingReason = "swing_no_pattern" | "swing_below_threshold" | "swing_invalid_prices" | "swing_candidate";
type Swing = { type: "pullback" | "breakout"; direction: Direction; price: number; atr: number };
export interface FrozenSwingDecision {
  signalTime: number;
  signalPrice: number;
  type: Swing["type"] | null;
  direction: Direction | null;
  expectedNetR: number | null;
  targetProbability: number | null;
  threshold: number;
  triggered: boolean;
  reason: SwingReason;
}

function modelFrames(snapshot: Snapshot) {
  return periods.map(interval => {
    const frame = snapshot.frames.find(item => item.interval === interval);
    const prior = snapshot.modelPriorCloses?.[interval];
    if (!frame || frame.recentCandles.length !== CANDLE_LIMIT ||
      frame.lastCloseTime !== closedCandleBoundary(snapshot.asOf, interval) - 1 ||
      typeof prior !== "number" || !Number.isFinite(prior) || prior <= 0) {
      throw new AppError("INVALID_MARKET_DATA", "冻结模型需要每周期连续 200 根已收盘 K 线及前收盘价。", 502);
    }
    return { frame, prior };
  });
}

function findSwing(fifteen: Frame, hour: Frame, fourHours: Frame): Swing | undefined {
  const bars = fifteen.recentCandles;
  const price = bars.at(-1)!.close;
  const atr = hour.atr14;
  const side = Math.sign(fourHours.ema20 - fourHours.ema50);
  if (!(atr > 0) || !side) return;
  const direction = side > 0 ? "long" : "short";
  const box = bars.slice(-17, -1);
  const high = Math.max(...box.map(bar => bar.high));
  const low = Math.min(...box.map(bar => bar.low));
  const breakoutDistance = (price - (side > 0 ? high : low)) * side / atr;
  const pastVolume = bars.slice(-21, -1).reduce((sum, bar) => sum + bar.volume, 0);
  const relativeVolume = pastVolume > 0 ? bars.at(-1)!.volume * 20 / pastVolume : 0;
  if ((high - low) / atr <= 2 && breakoutDistance >= 0.10 && relativeVolume >= 1.25) {
    return { type: "breakout", direction, price, atr };
  }
  if (Math.sign(hour.ema20 - hour.ema50) !== side) return;
  const previous = bars.slice(-5, -1);
  const touched = previous.some(bar => bar.low <= hour.ema20 + 0.25 * atr && bar.high >= hour.ema20 - 0.25 * atr);
  const held = previous.every(bar => (bar.close - hour.ema50) * side > 0);
  const recovered = previous.slice(-2).every(bar => (price - (side > 0 ? bar.high : bar.low)) * side > 0);
  if (touched && held && recovered) return { type: "pullback", direction, price, atr };
}

type Conv = { weight: number[][][]; bias: number[] };
type Linear = { weight: number[][]; bias: number[] };
function conv(rows: number[][], { weight, bias }: Conv, stride: number) {
  const width = weight[0]![0]!.length;
  const output: number[][] = [];
  for (let start = 0; start + width <= rows.length; start += stride) {
    output.push(weight.map((channels, channelOut) => {
      let result = bias[channelOut]!;
      for (const [channel, kernel] of channels.entries()) {
        for (const [offset, w] of kernel.entries()) result += rows[start + offset]![channel]! * w;
      }
      return Math.max(0, result);
    }));
  }
  return output;
}

function linear(input: number[], { weight, bias }: Linear) {
  return weight.map((row, index) => row.reduce((sum, w, i) => sum + w * input[i]!, bias[index]!));
}

function modelRows(candles: Candle[], prior: number) {
  const rows = candles.map(bar => {
    const prices = [bar.open, bar.high, bar.low, bar.close].map(price => Math.fround(100 * Math.log(price / prior)));
    prior = bar.close;
    return [...prices, Math.fround(Math.log1p(bar.volume)),
      Math.fround(bar.volume > 0 ? 2 * bar.takerBuyVolume / bar.volume - 1 : 0)];
  });
  const meanLogVolume = rows.reduce((sum, row) => sum + row[4]!, 0) / rows.length;
  for (const row of rows) row[4] = Math.fround(row[4]! - meanLogVolume);
  return rows;
}

function score(frames: ReturnType<typeof modelFrames>, direction: Direction) {
  const pooled = frames.flatMap(({ frame, prior }, i) => {
    const [first, second] = frozenSwingBranches[i]!;
    const rows = conv(conv(modelRows(frame.recentCandles, prior), first!, 4), second!, 2);
    const last = rows.at(-1)!;
    const mean = (values: number[][]) => last.map((_, c) => values.reduce((sum, row) => sum + row[c]!, 0) / values.length);
    const max = last.map((_, c) => Math.max(...rows.map(row => row[c]!)));
    return [...last, ...mean(rows.slice(-5)), ...mean(rows), ...max];
  });
  const results = linear(linear(pooled, frozenSwingHidden).map(x => Math.max(0, x)), frozenSwingOutput);
  const side = direction === "long" ? 0 : 1;
  return { expectedNetR: results[side]!, targetProbability: 1 / (1 + Math.exp(-results[2 + side]!)) };
}

function roundProtective(price: number, side: number, tick: number) {
  if (onPriceGrid(price, tick)) {
    const [digits, exponent = "0"] = tick.toString().split("e");
    const decimals = Math.max(0, (digits?.split(".")[1]?.length ?? 0) - Number(exponent));
    if (decimals > 100) return;
    return Number((Math.round(price / tick) * tick).toFixed(decimals));
  }
  return side > 0 ? tickPriceRange(price, price + tick, tick)?.min : tickPriceRange(price - tick, price, tick)?.max;
}

function swingPrices(price: number, atr: number, direction: Direction, tick: number) {
  const side = direction === "long" ? 1 : -1;
  const entry = tickPriceRange(price - 0.20 * atr, price + 0.20 * atr, tick);
  const stopLoss = roundProtective(price - side * 1.5 * atr, -side, tick);
  if (!entry || stopLoss === undefined || stopLoss <= 0) return;
  const target = roundProtective(price + 3 * (price - stopLoss), side, tick);
  if (target === undefined || target <= 0 ||
    !(side > 0 ? stopLoss < entry.min && entry.max < target : target < entry.min && entry.max < stopLoss)) return;
  return { entry, stopLoss, target };
}

export function evaluateFrozenSwing(snapshot: Snapshot): { swing: FrozenSwingDecision; proposal: Proposal } {
  const frames = modelFrames(snapshot);
  const [fifteen, hour, fourHours] = frames;
  const shape = findSwing(fifteen!.frame, hour!.frame, fourHours!.frame);
  const scores = shape && score(frames, shape.direction);
  const prices = shape && scores && scores.expectedNetR >= frozenSwingThreshold ?
    swingPrices(shape.price, shape.atr, shape.direction, snapshot.tickSize) : undefined;
  const triggered = prices !== undefined;
  const reason = !shape ? "swing_no_pattern" : !scores || scores.expectedNetR < frozenSwingThreshold ? "swing_below_threshold" :
    !prices ? "swing_invalid_prices" : "swing_candidate";
  const title = shape?.type === "breakout" ? "箱体突破" : shape?.type === "pullback" ? "顺势回调" : "暂无波段形态";
  const summary = triggered ? title + "已达到冻结模型的净 R 门槛。" :
    reason === "swing_no_pattern" ? "本根 15 分钟收盘线未形成已训练的波段形态。" :
    reason === "swing_below_threshold" ? "该波段的预期净 R 低于冻结门槛。" : "该波段的入场与保护价格无法满足价格步长。";
  const proposal: Proposal = { status: triggered ? "candidate" : "none",
    direction: triggered ? shape!.direction : null, title, summary,
    entry: prices?.entry ?? null, stopLoss: prices?.stopLoss ?? null,
    targets: prices ? [{ price: prices.target, reason: "以信号收盘价和止损价计算的 3R 目标。", zoneId: "atr-target" }] : [],
    triggerConditions: triggered ? ["15 分钟形态和冻结模型评分通过，在信号后的首分钟复核。"] : [],
    invalidationConditions: triggered ? ["报价失效、越过保护价或超过入场期限。"] : [],
    evidence: shape ? [{ metric: "15m.swing", reason: title }] : [], counterarguments: [], validForSeconds: 60,
    research: { marketRegime: shape?.type === "breakout" ? "range" : shape ? "trend" : "transition",
      scenario: shape ? "continuation" : "none", timeframeAnalysis: { "15m": title, "1h": "EMA 与 ATR", "4h": "EMA 方向" },
      entryZoneId: null, stopZoneId: null, riskFactors: [], researchHorizon: 24 },
  };
  return { proposal, swing: { signalTime: closedCandleBoundary(snapshot.asOf, "15m"),
    signalPrice: fifteen!.frame.recentCandles.at(-1)!.close, type: shape?.type ?? null, direction: shape?.direction ?? null,
    expectedNetR: scores?.expectedNetR ?? null, targetProbability: scores?.targetProbability ?? null,
    threshold: frozenSwingThreshold, triggered, reason } };
}

export const frozenSwingEntryWindowMs = INTERVAL_MS["1m"];
