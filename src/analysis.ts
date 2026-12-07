import { randomUUID } from "node:crypto";
import { AppError } from "./errors.js";
import { evaluateLockedTightGate, type LockedDecision } from "./locked-tight-gate.js";
import { DAY_MS, previousUtcDay, utcDay, type HistoryLoad, type MarketDataProvider } from "./market.js";
import { executionWeight } from "./spot-rebalance.js";
import { SOURCE_COMMIT } from "./version.js";

export interface AnalysisResult {
  schemaVersion: 5;
  analysisId: string;
  symbol: "BTCUSDT";
  venue: "binance-spot";
  status: "candidate" | "none" | "watch";
  lockedDecision: LockedDecision & { executeWeight: number; catchUp: boolean };
  decision: {
    modelStatus: "candidate" | "none" | "watch";
    modelDirection: "long" | null;
    modelSummary: string;
    reasons: { code: string; message: string }[];
  };
  opportunity: {
    direction: "long" | null;
    status: "candidate" | "none" | "watch";
    title: string;
    summary: string;
    entry: null;
    stopLoss: null;
    targets: [];
    triggerConditions: string[];
    invalidationConditions: string[];
    evidence: { metric: string; reason: string }[];
    counterarguments: string[];
    rewardRisk: [];
    triggerVerified: false;
    priceReference: "spotLast";
    expiredReasons: string[];
  };
  market: {
    asOf: number;
    asOfDay: string | null;
    lastClose: number | null;
    latestPrice: number;
    source: "rest";
  };
  timing: { requestedAt: number; completedAt: number; totalMs: number; validUntil: number };
  model: { name: "locked-tight-gate"; promptVersion: "tight-and-gate-h1-lo-25"; inputTokens: null; outputTokens: null };
  codeVersion: string;
  notes: string[];
}

export async function analyze(provider: MarketDataProvider, signal: AbortSignal, now: () => number = Date.now): Promise<AnalysisResult> {
  const started = now();
  const history = await provider.loadHistory(signal);
  if (signal.aborted) throw new AppError("REQUEST_TIMEOUT", "请求已取消或超时。", 504);
  return presentAnalysis(history, started, now());
}

export function presentAnalysis(history: HistoryLoad, started: number, completed: number): AnalysisResult {
  const evaluation = evaluateLockedTightGate(history.bars);
  const expectedDay = previousUtcDay(utcDay(history.serverTime));
  const ready = history.bars.at(-1)?.day === expectedDay;
  const warmed = ready && evaluation.decision.reason !== "warmup";
  const targetPos = warmed ? evaluation.decision.targetPos : 0;
  const status = !warmed ? "watch" : targetPos > 0 ? "candidate" : "none";
  const direction = targetPos > 0 ? "long" : null;
  const fillAt = evaluation.decision.fillAt;
  const fillMs = fillAt ? Date.parse(fillAt) : NaN;
  const catchUp = warmed && Number.isFinite(fillMs) && history.serverTime > fillMs + 10 * 60_000;
  const reason = !ready ? { code: "candle_not_ready", message: "最新 UTC 日线尚未收盘，不能用未完成的 K 线调仓。" } :
    evaluation.decision.reason === "warmup" ? { code: "warmup", message: "日线或 1 分钟已实现波动还不够 200 个完整 UTC 日，目标仓位保持为 0。" } :
    targetPos > 0 ? { code: "target", message: "紧门控打开，按 H1_lo_25 目标权重持有 BTC 现货。" } :
    { code: "flat", message: "紧门控关闭或趋势分数为 0，目标权重为 0。" };
  const summary = `${reason.message} 信号权重 ${evaluation.decision.targetPos}，实盘权重上限 1。风险由目标波动和门控管理，不设固定止损或止盈。`;
  const last = history.bars.at(-1);
  return {
    schemaVersion: 5, analysisId: randomUUID(), symbol: "BTCUSDT", venue: "binance-spot", status,
    lockedDecision: {
      ...evaluation.decision,
      targetPos, gateOn: warmed ? evaluation.decision.gateOn : false, h1Pos: warmed ? evaluation.decision.h1Pos : 0,
      s: warmed ? evaluation.decision.s : null, volf: warmed ? evaluation.decision.volf : null,
      moms: warmed ? evaluation.decision.moms : { d14: null, d30: null, d60: null },
      ret60: warmed ? evaluation.decision.ret60 : null, aboveMa200: warmed ? evaluation.decision.aboveMa200 : false,
      reason: !warmed ? "warmup" : targetPos > 0 ? "ok" : "flat",
      executeWeight: executionWeight(targetPos), catchUp,
    },
    decision: { modelStatus: status, modelDirection: direction, modelSummary: summary, reasons: [reason] },
    opportunity: {
      direction, status, title: direction ? "BTC 现货目标权重" : warmed ? "空仓" : "等待完整日线",
      summary, entry: null, stopLoss: null, targets: [], triggerConditions: [], invalidationConditions: [],
      evidence: [{ metric: "locked-tight-gate", reason: summary }],
      counterarguments: ["样本外统计不是实盘收益承诺。"],
      rewardRisk: [], triggerVerified: false, priceReference: "spotLast", expiredReasons: [],
    },
    market: {
      asOf: history.serverTime, asOfDay: last?.day ?? null, lastClose: last?.close ?? null,
      latestPrice: history.price, source: "rest",
    },
    timing: {
      requestedAt: started, completedAt: completed, totalMs: completed - started,
      validUntil: Number.isFinite(fillMs) ? fillMs + DAY_MS : completed,
    },
    model: { name: "locked-tight-gate", promptVersion: "tight-and-gate-h1-lo-25", inputTokens: null, outputTokens: null },
    codeVersion: SOURCE_COMMIT,
    notes: [
      "自动策略是锁定的纯价格日频规则 Tight AND gate + H1_lo_25，交易 Binance BTCUSDT 现货。",
      "00:01 UTC 用前一日收盘之前已经可知的特征决定权重。不使用杠杆、资金费、成交量过滤或固定止盈止损。",
    ],
  };
}
