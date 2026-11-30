import { atrSeries } from "./features.js";
import { distanceToZone, effectiveKind } from "./price-zones.js";
import { structureZones, zoneUsable } from "./research.js";
import type { Candle, Frame, Snapshot, Style, TriggerInterval } from "./types.js";

const thresholds = {
  minRvol20: 1.2,
  maxZoneDistanceAtr: 1,
  minAtrPct: 0.05,
  maxAtrPct: 2,
  triggerScore: 80,
  highConfidenceScore: 95,
  reversalPressureAtr: 1,
  reversalConfirmationBars: 3,
};

type Direction = "long" | "short";
type Setup = "continuation" | "reversal";

export interface M1Result {
  triggered: boolean;
  score: number;
  reasons: string[];
  keyFeatures: Record<string, unknown> & {
    asOf: number;
    style: Style;
    lastCloseTime?: number;
    triggerInterval?: TriggerInterval;
    marketState?: "trend" | "range" | "transition";
    setup?: Setup | null;
    direction?: Direction | null;
    zone?: ReturnType<typeof nearestZone>;
    reversalConfirmation?: NonNullable<ReturnType<typeof fiveMinuteReversal>>["confirmation"];
  };
  confidence: "high" | "medium" | "low";
}

function nearestZone(snapshot: Snapshot, price: number, atr14: number, direction: Direction | null, availableAt?: number) {
  if (!direction || !Number.isFinite(atr14) || atr14 <= 0) return null;
  const kind = direction === "long" ? "support" : "resistance";
  const closest = structureZones(snapshot)
    .filter(zone => zoneUsable(zone) && (availableAt === undefined || zone.confirmedAt <= availableAt) && effectiveKind(zone) === kind &&
      (direction === "long" ? price >= zone.lower : price <= zone.upper))
    .map(zone => ({ zone, distanceAtr: distanceToZone(zone, price) / atr14 }))
    .sort((a, b) => a.distanceAtr - b.distanceAtr || a.zone.id.localeCompare(b.zone.id))[0];
  if (!closest) return null;
  const { id, interval, lower, upper } = closest.zone;
  return { id, interval, kind, lower, upper, distanceAtr: closest.distanceAtr };
}

function wickDirection(observations: readonly string[]): Direction | null {
  const lowerRecovery = observations.includes("high_volume_lower_recovery");
  const upperRejection = observations.includes("high_volume_upper_rejection");
  return lowerRecovery === upperRejection ? null : lowerRecovery ? "long" : "short";
}

function fiveMinuteReversal(snapshot: Snapshot, short: Frame, latestDirection: Direction | null) {
  const { triggerFrame, triggerCandles } = snapshot;
  const { reversalConfirmationBars: window, reversalPressureAtr } = thresholds;
  if (!triggerFrame || !triggerCandles || triggerCandles.length < 7 + window ||
    triggerCandles.at(-1)?.closeTime !== triggerFrame.lastCloseTime) return null;
  const bars = triggerCandles.slice(-(7 + window));
  const earlierAtr = bars.at(-1 - window)!.closeTime < short.lastCloseTime ? atrSeries(short.recentCandles) : [];

  for (let i = bars.length - 1; i >= 6; i--) {
    const signal = bars[i]!;
    const evidence = triggerFrame.volumePrice.find(item => item.openTime === signal.openTime);
    const direction = wickDirection(evidence?.observations ?? []);
    if (!direction || (latestDirection && direction !== latestDirection)) continue;

    const atr = signal.closeTime >= short.lastCloseTime ? short.atr14 :
      earlierAtr[short.recentCandles.findLastIndex(bar => bar.closeTime <= signal.closeTime)] ?? short.atr14;
    const long = direction === "long";
    const side = long ? 1 : -1;
    const pressureAtr = Math.max(
      side * (bars[i - 3]!.close - signal.close),
      side * (bars[i - 6]!.close - signal.close),
    ) / atr;
    if (!Number.isFinite(atr) || atr <= 0 || pressureAtr < reversalPressureAtr) continue;
    const zone = nearestZone(snapshot, signal.close, atr, direction, signal.closeTime);
    if (!zone || zone.distanceAtr > thresholds.maxZoneDistanceAtr) continue;

    const reclaim = long ? Math.max(signal.high, bars[i - 1]!.high) : Math.min(signal.low, bars[i - 1]!.low);
    const invalidationPrice = long ? signal.low : signal.high;
    const zoneBoundary = long ? zone.lower : zone.upper;
    let state: "pending" | "invalidated" | "confirmed" | "reclaimed" | "already_confirmed" = "pending";
    let confirmationCloseTime: number | undefined;
    let boundaryBreak: Candle | undefined;
    for (const bar of bars.slice(i + 1)) {
      const extreme = long ? bar.low : bar.high;
      const distanceFromWick = (extreme - invalidationPrice) * side;
      if (distanceFromWick < 0) {
        state = "invalidated";
        break;
      }
      const distanceFromZone = (bar.close - zoneBoundary) * side;
      if (distanceFromZone < 0) {
        state = "invalidated";
        boundaryBreak = bar;
        continue;
      }
      if (distanceFromWick <= 0) continue;
      if (boundaryBreak) {
        const breakExtreme = long ? boundaryBreak.low : boundaryBreak.high;
        const breakOpposite = long ? boundaryBreak.high : boundaryBreak.low;
        if (distanceFromZone === 0 || (extreme - breakExtreme) * side <= 0 ||
          (bar.close - breakOpposite) * side <= 0) continue;
      } else if ((bar.close - reclaim) * side <= 0) continue;
      confirmationCloseTime = bar.closeTime;
      state = bar !== bars.at(-1) ? "already_confirmed" : boundaryBreak ? "reclaimed" : "confirmed";
      break;
    }
    return { direction, confirmation: { state, signalRvol20: evidence?.volumeRatio20 ?? null,
      signalCloseTime: signal.closeTime, pressureAtr, reclaim, invalidationPrice, confirmationCloseTime,
      ...(boundaryBreak ? { zoneId: zone.id, zoneBoundary, boundaryBreakCloseTime: boundaryBreak.closeTime,
        recoveryReference: long ? boundaryBreak.high : boundaryBreak.low } : {}) } };
  }
  return null;
}

export function evaluateM1Trigger(snapshot: Snapshot, style: string = "neutral"): M1Result {
  const focus: Style = style === "trend" || style === "reversal" ? style : "neutral";
  const [background, hourly, short] = (["4h", "1h", "15m"] as const)
    .map(interval => snapshot.frames.find(frame => frame.interval === interval));
  if (!background || !hourly || !short) {
    return { triggered: false, score: 0, reasons: ["missing_analysis_frames"],
      keyFeatures: { asOf: snapshot.asOf, style: focus }, confidence: "low" };
  }

  const triggerFrame = snapshot.triggerFrame ?? short;
  const triggerInterval = snapshot.triggerFrame?.interval ?? "15m";
  const latest = triggerFrame.volumePrice.at(-1);
  const closeChangePct = latest?.closeChangePct ?? null;
  const observations = latest?.observations ?? [];
  const closeDirection: Direction | null = !closeChangePct ? null : closeChangePct > 0 ? "long" : "short";
  const reversalDirection = wickDirection(observations);
  const marketState = background.trend !== hourly.trend ? "transition" : hourly.trend === "flat" ? "range" : "trend";
  const trendSetup = marketState === "trend" && closeDirection === (hourly.trend === "up" ? "long" : "short");
  const continuation = focus !== "reversal" && trendSetup;
  const reversal = !continuation && focus !== "trend" ? fiveMinuteReversal(snapshot, short, reversalDirection) : null;

  let setup: Setup | null = null;
  if (continuation) setup = "continuation";
  else if (focus !== "trend" && (reversal || reversalDirection)) setup = "reversal";
  const direction = setup === "reversal" || focus === "reversal" ? reversal?.direction ?? reversalDirection : closeDirection;
  const trend = direction === "long" ? "up" : direction === "short" ? "down" : null;
  const trends = { "4h": background.trend, "1h": hourly.trend, "15m": short.trend };
  const alignedFrames = Object.values(trends).filter(value => value === trend).length;

  const zone = nearestZone(snapshot, triggerFrame.close, short.atr14, direction);
  const nearZone = zone !== null && zone.distanceAtr <= thresholds.maxZoneDistanceAtr;
  const rvol20 = triggerFrame.volumeRatio20 ?? null;
  const scoringRvol = reversal?.confirmation.signalRvol20 ?? rvol20;
  const atrPct = Number.isFinite(short.atrPct) ? short.atrPct : null;
  const atrInRange = atrPct !== null && atrPct >= thresholds.minAtrPct && atrPct <= thresholds.maxAtrPct;
  let score = 0;
  const reasons: string[] = [];
  if (setup) score += 30;
  reasons.push(setup ?? "style_setup_missing");
  if (nearZone) score += 25;
  reasons.push(nearZone ? "near_zone" : "no_near_zone");
  if (scoringRvol !== null && scoringRvol >= thresholds.minRvol20) {
    score += 25;
    reasons.push("rvol_sufficient");
  } else reasons.push(scoringRvol === null ? "rvol_unavailable" : "rvol_below_minimum");
  if (alignedFrames === 3) {
    score += 10;
    reasons.push("trends_aligned");
  } else if (alignedFrames === 2) {
    score += 5;
    reasons.push("trends_partially_aligned");
  }
  if (atrInRange) score += 10;
  reasons.push(atrInRange ? "atr_in_range" : atrPct === null ? "atr_unavailable" : "atr_out_of_range");

  if (reversal) reasons.push(`reversal_confirmation_${reversal.confirmation.state}`);
  const confirmation = reversal?.confirmation.state;
  const triggered = setup !== null && nearZone && atrInRange && score >= thresholds.triggerScore &&
    (!confirmation || confirmation === "confirmed" || confirmation === "reclaimed");
  return {
    triggered, score, reasons,
    keyFeatures: { asOf: snapshot.asOf, lastCloseTime: triggerFrame.lastCloseTime, triggerInterval, style: focus, marketState, setup,
      direction, trends, alignedFrames, close: triggerFrame.close, zone, rvol20, atrPct, closeChangePct, observations,
      ...(reversal ? { reversalConfirmation: reversal.confirmation } : {}) },
    confidence: !triggered ? "low" : score >= thresholds.highConfidenceScore ? "high" : "medium",
  };
}
