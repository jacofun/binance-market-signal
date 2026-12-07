import type { Env } from "./config.js";
import { AppError, exceptionChain } from "./errors.js";
import type { AnalysisResult } from "./analysis.js";
import { ORDER_ID } from "./order-auth.js";
import { makeOrderStore } from "./order-oss.js";
import { loadAnalysisArchiveConfig } from "./oss-config.js";

export const tradeResultPrefix = "records/trade-results/v1";
const schemaVersion = 1;

export function archiveConfigured(env: Env): boolean {
  return Boolean(env.OSS_BUCKET?.trim() || env.OSS_CONTENT_BUCKET?.trim() || env.SIGNAL_ORDER_OSS_BUCKET?.trim() ||
    env.SIGNAL_SCANNER_OSS_BUCKET?.trim());
}

export function makeTradeResultLog(env: Env, now: () => number, request: typeof fetch, requestId: string,
  report: (event: Record<string, unknown>) => void) {
  async function write(recordType: string, analysisId: string, path: string, fields: object) {
    if (!archiveConfigured(env) || !ORDER_ID.test(analysisId)) return;
    try {
      const store = makeOrderStore(loadAnalysisArchiveConfig(env), now, request, "SCAN");
      await store.create(path, { schemaVersion, recordType, analysisId, requestId, recordedAt: now(), ...fields });
    } catch (error) {
      report({ event: "trade_result_log_failed", recordType, analysisId, requestId,
        code: error instanceof AppError ? error.code : "INTERNAL_ERROR",
        configurationField: error instanceof AppError ? error.configurationField : undefined,
        ...(error instanceof AppError ? error.upstream : {}), exception: exceptionChain(error) });
    }
  }
  return {
    async logDecision(result: AnalysisResult, source: "manual" | "automatic") {
      await write("decision", result.analysisId, `${tradeResultPrefix}/decisions/${result.analysisId}.json`, {
        source, symbol: result.symbol, venue: result.venue, status: result.status,
        lockedDecision: result.lockedDecision, decision: result.decision, market: result.market,
        codeVersion: result.codeVersion, model: result.model,
      });
    },
    async logOutcome(analysisId: string, outcome: object) {
      await write("outcome", analysisId, `${tradeResultPrefix}/outcomes/${analysisId}/rebalance.json`, outcome);
    },
  };
}

export type TradeResultLog = ReturnType<typeof makeTradeResultLog>;
