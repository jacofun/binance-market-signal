import { presentAnalysis } from "./analysis.js";
import { loadConfig, type Env } from "./config.js";
import { AppError, exceptionChain, publicError } from "./errors.js";
import { makeRestMarket, previousUtcDay, utcDay, type MarketDataProvider } from "./market.js";
import { executionRequested, loadOrderConfig } from "./order-auth.js";
import { makeSpotExchange, type SpotExchange } from "./order-binance.js";
import { makeOrderStore, type OrderStore } from "./order-oss.js";
import { rebalanceToTarget, type RebalanceResult } from "./spot-rebalance.js";
import { makeTradeResultLog } from "./trade-result-log.js";

export const AUTO_ANALYSIS_TRIGGER = "binance-market-analysis";
const RETIRED_TRIGGERS = new Set(["market-entry-recheck", "market-trade-reconcile", "market-order-protection"]);

export function isRetiredTrigger(name: unknown): boolean {
  return typeof name === "string" && RETIRED_TRIGGERS.has(name);
}

export function validateAutoAnalysisTimer(input: Record<string, unknown>, now: number) {
  const time = typeof input.triggerTime === "string" ? Date.parse(input.triggerTime) : NaN;
  if (input.triggerName !== AUTO_ANALYSIS_TRIGGER || !Number.isFinite(time) || time <= 0 || time > now + 5000) {
    throw new AppError("INVALID_AUTO_ANALYSIS_TIMER", "自动分析触发时间无效或超出容许时钟偏差。");
  }
  return time;
}

export async function runAutoAnalysis(requestId: string, triggeredAt: number, options: {
  env: Env;
  now: () => number;
  request: typeof fetch;
  deadline: number;
  acquire: () => (() => void) | undefined;
  logger: Pick<Console, "info" | "error">;
  orderRequest?: typeof fetch;
  market?: MarketDataProvider;
  exchange?: SpotExchange;
  store?: Pick<OrderStore, "assertAtomicWrites" | "create" | "write" | "read" | "removeLock">;
}) {
  const { env, now, request, deadline, acquire, logger } = options;
  const start = now();
  let stage = "market_snapshot";
  let analysisId: string | undefined;
  const tradeResults = makeTradeResultLog(env, now, request, requestId, event => logger.error(JSON.stringify(event)));
  try {
    if (deadline <= now()) return { status: "stale" as const };
    const release = acquire();
    if (!release) return { status: "busy" as const };
    try {
      const config = loadConfig(env);
      const market = options.market ?? makeRestMarket(env, config, request, now);
      const signal = AbortSignal.timeout(Math.max(1, Math.min(config.requestTimeoutMs, deadline - now())));
      const history = await market.loadHistory(signal);
      const result = presentAnalysis(history, start, now());
      analysisId = result.analysisId;
      const asOfDay = previousUtcDay(utcDay(history.serverTime));
      await tradeResults.logDecision(result, "automatic");
      let order: RebalanceResult | { status: "skipped"; code: string } = { status: "skipped", code: "ORDER_EXECUTION_DISABLED" };
      if (executionRequested(env)) {
        stage = "rebalance";
        if (result.lockedDecision.reason === "warmup" || result.status === "watch") {
          order = { status: "skipped", code: result.decision.reasons[0]?.code ?? "warmup" };
        } else {
          const settings = loadOrderConfig(env);
          const store = options.store ?? makeOrderStore(settings, now, options.orderRequest ?? request);
          const exchange = options.exchange ?? makeSpotExchange(settings, now, options.orderRequest ?? request);
          order = await rebalanceToTarget({
            exchange, store, targetPos: result.lockedDecision.targetPos, asOfDay, now: now(),
          });
        }
        await tradeResults.logOutcome(result.analysisId, { asOfDay, ...order });
      }
      logger.info(JSON.stringify({
        event: "market_auto_analysis_completed", requestId, analysisId, symbol: "BTCUSDT", triggeredAt, asOfDay,
        status: result.status, targetPos: result.lockedDecision.targetPos, executeWeight: result.lockedDecision.executeWeight,
        gateOn: result.lockedDecision.gateOn, reason: result.lockedDecision.reason, order: order.status, elapsedMs: now() - start,
      }));
      return { status: "completed" as const, analysisId, asOfDay, lockedDecision: result.lockedDecision, order };
    } finally { release(); }
  } catch (error) {
    const safe = publicError(error);
    const original = error instanceof AppError ? error : undefined;
    logger.error(JSON.stringify({
      event: "market_auto_analysis_failed", requestId, analysisId, stage, code: safe.code, httpStatus: safe.status,
      elapsedMs: now() - start, configurationField: original?.configurationField, marketEndpoint: original?.marketEndpoint,
      marketHttpStatus: original?.marketHttpStatus, ...(original?.upstream ?? {}), exception: exceptionChain(error),
    }));
    if (analysisId) await tradeResults.logOutcome(analysisId, { finalStatus: "not_executed", reason: safe.code });
    return { status: "failed" as const, stage, errorCode: safe.code };
  }
}
