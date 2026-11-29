import { AppError, publicError } from "./errors.js";
import { limited } from "./http.js";
import { digest, object, ORDER_ID } from "./order-auth.js";
import type { OrderExchange, PositionSide, TradeFill } from "./order-binance.js";
import { isProtectedIntent, legId, orderPath, type Intent } from "./order-execution.js";
import type { makeOrderStore, OrderStore } from "./order-oss.js";
import { enqueueTradeReconciliation, readReconciliationJob, reconciliationJobPath, reconciliationPrefix,
  reconciliationQueue, retryDelay } from "./trade-reconcile-queue.js";
import { tradeResultPrefix } from "./trade-result-log.js";

export const RECONCILE_TRIGGER = "market-trade-reconcile";
const week = 7 * 24 * 3600000;
const scale = 10n ** 12n;
type Archive = Pick<OrderStore, "read" | "create" | "assertAtomicWrites">;
type Store = ReturnType<typeof makeOrderStore>;
type MarkPath = { from: number; to: number; minutes: number; high: number; low: number };
const validTime = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const pending = (code: string) => new AppError(code, "交易成交证据尚不足以完成对账。", 409);

function units(value: string): bigint {
  const [whole, fraction = ""] = value.replace(/^-/, "").split(".");
  return BigInt(whole! + fraction.padEnd(12, "0")) * (value.startsWith("-") ? -1n : 1n);
}
const decimal = (n: bigint, divisor = scale) => Number(n) / Number(divisor);
const sum = <T>(xs: readonly T[], fn: (x: T) => bigint) => xs.reduce((total, x) => total + fn(x), 0n);
function unique<T extends { id: string }>(rows: T[]) {
  const seen = new Map<string, T>();
  for (const row of rows) {
    const prior = seen.get(row.id);
    if (prior && JSON.stringify(prior) !== JSON.stringify(row)) throw pending("duplicate_exchange_evidence");
    seen.set(row.id, row);
  }
  return [...seen.values()];
}
function tradedEpisode(rows: TradeFill[], entryId: string, entryQty: string, side: PositionSide) {
  const fills = unique(rows).sort((a, b) => a.time - b.time || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  const opens = fills.filter(row => row.orderId === entryId);
  const openingSide = side === "LONG" ? "BUY" : "SELL";
  if (!opens.length || opens.some(row => row.side !== openingSide || row.positionSide !== side) ||
    sum(opens, row => units(row.quantity)) !== units(entryQty)) throw pending("entry_fills_unverified");
  const first = opens[0]!;
  let position = 0n;
  const exits: TradeFill[] = [];
  let opened = 0;
  for (const row of fills.filter(fill => fill.time >= first.time)) {
    if (row.positionSide === "BOTH") throw pending("ambiguous_exit_fills");
    if (row.positionSide !== side) continue;
    if (row.orderId === entryId) {
      position += units(row.quantity);
      opened++;
    } else {
      // A concurrent add or a mixed hedge-mode episode does not identify this trade uniquely.
      if (opened === 0 || row.side === openingSide) throw pending("ambiguous_exit_fills");
      position -= units(row.quantity);
      exits.push(row);
      if (position < 0n) throw pending("ambiguous_exit_fills");
      if (position === 0n) {
        if (opened !== opens.length) throw pending("ambiguous_exit_fills");
        const oppositeSideTraded = fills.some(fill => fill.positionSide !== side && fill.time >= first.time && fill.time <= row.time);
        return { opens, exits, entryTime: first.time, exitTime: row.time, oppositeSideTraded };
      }
    }
  }
  throw pending("exit_fills_unverified");
}

export async function reconcileClosedTrade(intent: Intent, closedAt: number, exchange: Pick<OrderExchange,
  "query" | "protectionOrderId" | "tradeFills" | "fundingFlows">, markPath: (entry: number, exit: number) => Promise<MarkPath | null>,
  prior?: { entryReference: number | null; stopFinished: boolean; targetFinished: boolean }) {
  const order = await exchange.query(intent.kind, intent.clientId);
  const entryId = order.childOrderId ?? order.orderId;
  if (!entryId || !order.executedQty || Number(order.executedQty) <= 0 || units(order.executedQty) > units(intent.quantity)) {
    throw pending("entry_fills_unverified");
  }
  // The execution intent is written before the entry request and openingUntil
  // is set at most 15 seconds ahead. A minute of overlap includes all fills.
  const startTime = intent.openingUntil - 60000;
  if (closedAt < startTime || closedAt - startTime >= week) throw pending("fill_window_unavailable");
  const [fills, stopId, targetId] = await Promise.all([
    exchange.tradeFills(startTime, closedAt),
    exchange.protectionOrderId(intent.side, "stop", intent.stop, legId(intent, "stop")),
    exchange.protectionOrderId(intent.side, "target", intent.target, legId(intent, "target")),
  ]);
  if (fills.some(fill => fill.time < startTime || fill.time > closedAt) || (stopId && stopId === targetId)) throw pending("ambiguous_exit_fills");
  if ((prior?.stopFinished && !stopId) || (prior?.targetFinished && !targetId)) throw pending("exit_order_unverified");
  const { opens, exits, entryTime, exitTime, oppositeSideTraded } = tradedEpisode(fills, entryId, order.executedQty, intent.side);
  const types = new Set(exits.map(fill => fill.orderId === targetId ? "take_profit" : fill.orderId === stopId ? "stop_loss" : "manual_or_external"));
  const exitType = types.size === 1 ? [...types][0]! : "mixed";
  const quantity = units(order.executedQty);
  const average = (rows: TradeFill[]) => decimal(sum(rows, fill => units(fill.quantity) * units(fill.price)), scale * quantity);
  const avgEntryPrice = average(opens), avgExitPrice = average(exits);
  const gross = sum(exits, fill => units(fill.realizedPnl));
  const fees = new Map<string, bigint>();
  for (const row of [...opens, ...exits]) fees.set(row.commissionAsset, (fees.get(row.commissionAsset) ?? 0n) + units(row.commission));
  const commission = [...fees].map(([asset, amount]) => ({ asset, amount: decimal(amount) }));
  const hasForeignFees = commission.some(fee => fee.asset !== "USDT" && fee.amount !== 0);
  const net = hasForeignFees ? null : gross - (fees.get("USDT") ?? 0n);
  const initialRiskUsdt = Math.abs(avgEntryPrice - Number(intent.stop)) * decimal(quantity);
  const [mark, funding] = await Promise.all([
    markPath(entryTime, exitTime).catch(() => null),
    oppositeSideTraded ? Promise.resolve(null) : exchange.fundingFlows(entryTime, exitTime).then(unique).catch(() => null),
  ]);
  // A funding event at the fill boundary cannot reliably be assigned to this trade.
  const fundingUsdt = funding && funding.every(row => row.asset === "USDT" && row.time > entryTime && row.time < exitTime)
    ? sum(funding, row => units(row.amount)) : null;
  const netWithFunding = net !== null && fundingUsdt !== null ? net + fundingUsdt : null;
  const realizedR = (amount: bigint | null) => amount !== null && initialRiskUsdt > 0 ? decimal(amount) / initialRiskUsdt : null;
  const long = intent.side === "LONG";
  const entryReference = prior?.entryReference ?? null;
  const exitReference = exitType === "take_profit" ? Number(intent.target) : exitType === "stop_loss" ? Number(intent.stop) : null;
  const excursions = mark && {
    ...mark, mfePriceDistance: Math.max(0, long ? mark.high - avgEntryPrice : avgEntryPrice - mark.low),
    maePriceDistance: Math.max(0, long ? avgEntryPrice - mark.low : mark.high - avgEntryPrice),
  };
  return {
    settlement: { schemaVersion: 1 as const, recordType: "trade_settlement" as const, analysisId: intent.analysisId, symbol: "BTCUSDT",
      state: "verified" as const, exitType, positionSide: intent.side, quantity: order.executedQty, requestedQuantity: intent.quantity,
      entryTime, exitTime, holdingDurationMs: exitTime - entryTime, avgEntryPrice, avgExitPrice, initialStopPrice: Number(intent.stop),
      entryReferencePrice: entryReference, exitTriggerPrice: exitReference,
      entrySlippagePrice: entryReference === null ? null : (avgEntryPrice - entryReference) * (long ? 1 : -1),
      exitSlippagePrice: exitReference === null ? null : (exitReference - avgExitPrice) * (long ? 1 : -1),
      initialRiskUsdt, grossRealizedPnlUsdt: decimal(gross), commission,
      netRealizedPnlUsdt: net === null ? null : decimal(net), netR: realizedR(net),
      fundingUsdt: fundingUsdt === null ? null : decimal(fundingUsdt),
      netWithFundingUsdt: netWithFunding === null ? null : decimal(netWithFunding), netWithFundingR: realizedR(netWithFunding),
      finalStatus: net === null ? null : net > 0n ? "win" : net < 0n ? "loss" : "breakeven",
      accounting: { commissions: hasForeignFees ? "foreign_asset" : "verified",
        funding: fundingUsdt === null ? "unverified" : "verified", markPrice: mark ? "full_minutes" : "unavailable" },
      markPriceExcursions: excursions },
    evidence: { schemaVersion: 1 as const, analysisId: intent.analysisId, entryOrderId: entryId, stopOrderId: stopId,
      targetOrderId: targetId, opens, exits, funding: fundingUsdt === null ? null : funding },
  };
}

const outcomePath = (id: string, name: string) => `${tradeResultPrefix}/outcomes/${id}/${name}.json`;
function validClosed(value: unknown): value is { state: "closed"; at: number } {
  return object(value) && value.state === "closed" && validTime(value.at);
}

export function validateReconciliationTimer(input: Record<string, unknown>, now: number) {
  const fired = typeof input.triggerTime === "string" ? Date.parse(input.triggerTime) : NaN;
  if (!validTime(fired) || fired > now + 5000 || fired < now - 180000) throw new AppError("INVALID_RECONCILIATION_TIMER", "对账定时事件时间无效。");
}

export async function queueHistoricalReconciliation(store: Store, apiKey: string, input: unknown, now: number) {
  if (!Array.isArray(input) || !input.length || input.length > 20 || !input.every(id => typeof id === "string" && ORDER_ID.test(id))) {
    throw new AppError("INVALID_RECONCILIATION_IDS", "请指定 1–20 个分析编号。");
  }
  await store.assertAtomicWrites();
  const owner = digest("owner");
  return limited([...new Set<string>(input)].map(analysisId => async () => {
    const root = orderPath(owner, analysisId);
    const [intent, closed] = await Promise.all([store.read(`${root}/intent.json`), store.read(`${root}/closed.json`)]);
    if (!isProtectedIntent(intent) || intent.analysisId !== analysisId || intent.owner !== owner ||
      intent.apiKeyHash !== digest(apiKey) || intent.decisionSource !== "deterministic" || !validClosed(closed)) {
      return { analysisId, status: "unavailable" };
    }
    await enqueueTradeReconciliation(store, { analysisId, owner }, now);
    return { analysisId, status: "queued" };
  }), 4);
}

export async function drainTradeReconciliation(options: { store: Store; archive: Archive; apiKey: string; now: () => number;
  exchange: OrderExchange; deadline: number; markPath: Parameters<typeof reconcileClosedTrade>[3];
  report: (event: Record<string, unknown>) => void }) {
  const { store, archive, apiKey, now, exchange, deadline, markPath, report } = options;
  const keys = await store.listKeys(reconciliationQueue, 4);
  if (!keys.length) return { processed: 0 };
  await Promise.all([store.assertAtomicWrites(), archive.assertAtomicWrites()]);
  let processed = 0;
  for (const path of keys) {
    if (deadline - now() < 30000) break;
    if (!/^reconciliation-v1\/queue\/\d{13}-[\da-f-]{36}-[0-5]\.json$/.test(path)) continue;
    if (Number(path.slice(reconciliationQueue.length, reconciliationQueue.length + 13)) > now()) break;
    const job = readReconciliationJob(await store.read(path));
    if (!job || reconciliationJobPath(job) !== path) {
      report({ event: "trade_reconciliation_job_invalid" });
      await store.removeLock(path);
      continue;
    }
    const { analysisId, owner, attempt } = job;
    if (await archive.read(outcomePath(analysisId, "settlement"))) {
      await store.removeLock(path);
      continue;
    }
    try {
      const root = orderPath(owner, analysisId);
      const [intent, closed] = await Promise.all([store.read(`${root}/intent.json`), store.read(`${root}/closed.json`)]);
      if (!isProtectedIntent(intent) || intent.analysisId !== analysisId || intent.owner !== owner ||
        intent.apiKeyHash !== digest(apiKey) || intent.decisionSource !== "deterministic" || !validClosed(closed) || closed.at > now()) {
        throw pending("reconciliation_order_unverified");
      }
      // Store the evidence and summary together before publishing the summary. A retry uses the same pair.
      const auditPath = `${reconciliationPrefix}/evidence/${analysisId}.json`;
      let result = await store.read(auditPath, 512 * 1024);
      if (!result) {
        const receipts = await Promise.all(["submission", "closure", "terminal"].map(name => archive.read(outcomePath(analysisId, name))));
        const executions = receipts.flatMap(receipt => object(receipt) && receipt.analysisId === analysisId && object(receipt.execution)
          && receipt.execution.clientId === intent.clientId ? [receipt.execution] : []);
        const reference = executions.find(receipt => object(receipt.submission))?.submission;
        const entryReference = object(reference) && typeof reference.referencePrice === "string" ? Number(reference.referencePrice) : NaN;
        const calculated = await reconcileClosedTrade(intent, closed.at, exchange, markPath, {
          entryReference: Number.isFinite(entryReference) && entryReference > 0 ? entryReference : null,
          stopFinished: executions.some(receipt => receipt.stopStatus === "FINISHED"),
          targetFinished: executions.some(receipt => receipt.targetStatus === "FINISHED"),
        });
        await store.create(auditPath, calculated);
        result = await store.read(auditPath, 512 * 1024);
      }
      if (!object(result) || !object(result.settlement) || result.settlement.analysisId !== analysisId || result.settlement.state !== "verified") {
        throw pending("reconciliation_evidence_invalid");
      }
      await archive.create(outcomePath(analysisId, "settlement"), { ...result.settlement, recordedAt: now() });
      processed++;
    } catch (error) {
      const { code } = publicError(error);
      const delay = retryDelay(attempt);
      report({ event: "trade_reconciliation_pending", analysisId, code, attempt });
      if (delay !== undefined) {
        const next = { ...job, due: job.due + delay, attempt: attempt + 1 };
        await store.create(reconciliationJobPath(next), next);
      } else {
        await archive.create(outcomePath(analysisId, "settlement-unverified"), {
          schemaVersion: 1, recordType: "trade_settlement", analysisId,
          state: "unverified", reason: code, recordedAt: now(),
        });
      }
    }
    await store.removeLock(path);
  }
  return { processed };
}
