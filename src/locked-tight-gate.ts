// Locked price-only rule: Tight AND gate + H1_lo_25.
// Parameters are fixed. Do not read them from the environment.
//
// Causality: a feature row t is known at 00:01 UTC on calendar day t and reads
// only daily closes and realized variances with index < t (through the prior
// UTC close). The position in that row is the one to hold from that 00:01.

export const TARGET_VOL = 0.25;
export const DEADBAND = 0.15;
/** Research floor inside the deadband threshold: db * max(|cur|, 0.25). */
export const DEADBAND_FLOOR = 0.25;
export const LEVERAGE_CAP = 1.5;
export const LOOKBACKS = [14, 30, 60] as const;
export const MA_WINDOW = 200;
export const MA_MIN_PERIODS = 100;
export const HAR_SHORT = 5;
export const HAR_LONG = 22;
export const ANNUALIZATION_DAYS = 365;
export const PUBLISH_MIN_DAYS = 200;

export interface DailyBar {
  /** UTC calendar day of this close, YYYY-MM-DD. */
  day: string;
  close: number;
  /** Sum of squared 1-minute log returns inside this UTC day, or null if unknown. */
  rv: number | null;
}

export interface FeatureRow {
  /** Feature day t. Null on the row that has no prior close. */
  day: string | null;
  ret14: number | null;
  ret30: number | null;
  ret60: number | null;
  mom14: number | null;
  mom30: number | null;
  mom60: number | null;
  volf: number | null;
  ma200: number | null;
  closePrev: number | null;
  aboveMa200: boolean;
  gateOn: boolean;
  s: number | null;
  /** Ungated H1 raw weight before the first deadband. Null while inputs are missing. */
  rawH1: number | null;
}

export interface LockedDecision {
  /** Signal weight after both deadbands. Zero when the rule is not publishable. */
  targetPos: number;
  gateOn: boolean;
  h1Pos: number;
  s: number | null;
  volf: number | null;
  moms: { d14: number | null; d30: number | null; d60: number | null };
  ret60: number | null;
  aboveMa200: boolean;
  /** Last UTC close that entered the feature row. */
  asOfDay: string | null;
  /** Intended rebalance instant: 00:01 UTC on the feature day. */
  fillAt: string | null;
  reason: "ok" | "flat" | "warmup";
}

export interface LockedEvaluation {
  decision: LockedDecision;
  /** Index t is the feature row known at the open of day t. Length is bars.length + 1. */
  rows: FeatureRow[];
  h1Pos: number[];
  tightPos: number[];
}

const DAY_MS = 86_400_000;

export function sign(value: number): number {
  if (value > 0) return 1;
  if (value < 0) return -1;
  return 0;
}

export function longOnlyScore(mom14: number, mom30: number, mom60: number): number {
  return Math.max((mom14 + mom30 + mom60) / 3, 0);
}

export function tightGateOn(mom60: number, aboveMa200: boolean): boolean {
  return mom60 > 0 && aboveMa200;
}

/** Hold `cur` unless the proposal clears `db * max(|cur|, 0.25)`. */
export function deadband(values: readonly (number | null)[], db = DEADBAND): number[] {
  let cur = 0;
  const out: number[] = [];
  for (const value of values) {
    if (value !== null && Number.isFinite(value) &&
      Math.abs(value - cur) > db * Math.max(Math.abs(cur), DEADBAND_FLOOR)) {
      cur = value;
    }
    out.push(cur);
  }
  return out;
}

export function applyTightGate(h1Pos: readonly number[], gateOn: readonly boolean[]): number[] {
  return h1Pos.map((position, index) => gateOn[index] ? position : 0);
}

function rollingMean(values: readonly number[], index: number, window: number, minPeriods: number): number | null {
  if (index < 0) return null;
  const start = Math.max(0, index - window + 1);
  const count = index - start + 1;
  if (count < minPeriods) return null;
  let sum = 0;
  for (let i = start; i <= index; i++) sum += values[i]!;
  return sum / count;
}

function logReturn(closes: readonly number[], end: number, lag: number): number | null {
  const start = end - lag;
  if (start < 0) return null;
  const later = closes[end]!;
  const earlier = closes[start]!;
  if (!(later > 0) || !(earlier > 0)) return null;
  return Math.log(later) - Math.log(earlier);
}

function harRaw(rv: readonly number[], index: number): number | null {
  const short = rollingMean(rv, index, HAR_SHORT, HAR_SHORT);
  const long = rollingMean(rv, index, HAR_LONG, HAR_LONG);
  if (short === null || long === null) return null;
  return (rv[index]! + short + long) / 3;
}

function nextDay(day: string): string | null {
  const start = Date.parse(`${day}T00:00:00.000Z`);
  if (!Number.isFinite(start)) return null;
  return new Date(start + DAY_MS).toISOString().slice(0, 10);
}

function contiguous(bars: readonly DailyBar[]): boolean {
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i]!;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(bar.day) || !(bar.close > 0) || !Number.isFinite(bar.close)) return false;
    if (bar.rv !== null && (!(bar.rv >= 0) || !Number.isFinite(bar.rv))) return false;
    if (i === 0) continue;
    const previous = Date.parse(`${bars[i - 1]!.day}T00:00:00.000Z`);
    const current = Date.parse(`${bar.day}T00:00:00.000Z`);
    if (current - previous !== DAY_MS) return false;
  }
  return true;
}

function emptyDecision(reason: LockedDecision["reason"]): LockedDecision {
  return {
    targetPos: 0, gateOn: false, h1Pos: 0, s: null, volf: null,
    moms: { d14: null, d30: null, d60: null }, ret60: null, aboveMa200: false,
    asOfDay: null, fillAt: null, reason,
  };
}

export function evaluateLockedTightGate(input: readonly DailyBar[]): LockedEvaluation {
  const bars = [...input];
  if (!contiguous(bars)) {
    return { decision: emptyDecision("warmup"), rows: [], h1Pos: [], tightPos: [] };
  }
  const n = bars.length;
  const closes = bars.map(bar => bar.close);
  const rvReady = bars.every(bar => bar.rv !== null);
  const rv = bars.map(bar => bar.rv ?? 0);
  const rows: FeatureRow[] = [];
  for (let t = 0; t <= n; t++) {
    // History available at the open of feature day t is strictly before t.
    const end = t - 1;
    const ret14 = end >= 0 ? logReturn(closes, end, LOOKBACKS[0]) : null;
    const ret30 = end >= 0 ? logReturn(closes, end, LOOKBACKS[1]) : null;
    const ret60 = end >= 0 ? logReturn(closes, end, LOOKBACKS[2]) : null;
    const mom14 = ret14 === null ? null : sign(ret14);
    const mom30 = ret30 === null ? null : sign(ret30);
    const mom60 = ret60 === null ? null : sign(ret60);
    const closePrev = end >= 0 ? closes[end]! : null;
    const ma200 = end >= 0 ? rollingMean(closes, end, MA_WINDOW, MA_MIN_PERIODS) : null;
    const aboveMa200 = closePrev !== null && ma200 !== null && closePrev > ma200;
    const gateOn = mom60 !== null && tightGateOn(mom60, aboveMa200);
    const harIndex = end;
    const har = rvReady && harIndex >= 0 ? harRaw(rv, harIndex) : null;
    const variance = har !== null && har > 0 ? har : null;
    const volf = variance === null ? (har === 0 ? 0 : null) : Math.sqrt(variance * ANNUALIZATION_DAYS);
    const s = mom14 === null || mom30 === null || mom60 === null ? null : longOnlyScore(mom14, mom30, mom60);
    let rawH1: number | null = null;
    if (s !== null) {
      if (s === 0 || volf === null || !(volf > 0) || !Number.isFinite(volf)) rawH1 = 0;
      else rawH1 = s * Math.min(TARGET_VOL / volf, LEVERAGE_CAP);
    }
    const featureDay = end >= 0 ? nextDay(bars[end]!.day) : null;
    rows.push({
      day: featureDay, ret14, ret30, ret60, mom14, mom30, mom60, volf, ma200, closePrev,
      aboveMa200, gateOn, s, rawH1,
    });
  }
  const h1Pos = deadband(rows.map(row => row.rawH1));
  const gated = rows.map((row, index) => row.rawH1 === null ? null : row.gateOn ? h1Pos[index]! : 0);
  const tightPos = deadband(gated);
  const live = rows[n]!;
  const asOfDay = n > 0 ? bars[n - 1]!.day : null;
  const warmed = n >= PUBLISH_MIN_DAYS && rvReady && live.s !== null && live.mom60 !== null && live.rawH1 !== null;
  const targetPos = warmed ? tightPos[n]! : 0;
  const decision: LockedDecision = {
    targetPos, gateOn: warmed ? live.gateOn : false, h1Pos: warmed ? h1Pos[n]! : 0,
    s: warmed ? live.s : null, volf: warmed ? live.volf : null,
    moms: { d14: warmed ? live.mom14 : null, d30: warmed ? live.mom30 : null, d60: warmed ? live.mom60 : null },
    ret60: warmed ? live.ret60 : null, aboveMa200: warmed ? live.aboveMa200 : false,
    asOfDay, fillAt: live.day ? `${live.day}T00:01:00.000Z` : null,
    reason: !warmed ? "warmup" : targetPos > 0 ? "ok" : "flat",
  };
  return { decision, rows, h1Pos, tightPos };
}
