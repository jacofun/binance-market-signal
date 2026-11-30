import { createHmac } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { analyze } from "./analysis.js";
import { loadConfig, type Env } from "./config.js";
import { AppError, publicError } from "./errors.js";
import { limited } from "./http.js";
import { closedCandleBoundary, INTERVAL_MS, RestMarketDataProvider } from "./market.js";
import { betterEntryQuoteLimit, minimumM2RewardToRisk } from "./m2-order.js";
import { evaluateProposal } from "./model.js";
import { autoOrderBase, digest, loadOrderConfig, object, ORDER_ID } from "./order-auth.js";
import { makeOrderExchange } from "./order-binance.js";
import { makeProtectedExecution } from "./order-execution.js";
import { makeOrderStore } from "./order-oss.js";
import { loadAnalysisArchiveConfig } from "./oss-config.js";
import { hourlyAtr, swingStructureZones } from "./research.js";
import { readAutomaticExecution, type TradeResultLog } from "./trade-result-log.js";
import type { Proposal } from "./types.js";

export const ENTRY_RECHECK_TRIGGER = "market-entry-recheck";
const symbol = "BTCUSDT";
const production = "https://fapi.binance.com";
const waitMs = 15 * INTERVAL_MS["1m"];
const pollMs = 3000;
const discoveryMs = 4 * pollMs;
const scanMs = INTERVAL_MS["5m"];
type Store = ReturnType<typeof makeOrderStore>;
type Analysis = Awaited<ReturnType<typeof analyze>>;
type Wait = { analysisId: string; candleClosedAt: number; createdAt: number; waitUntil: number; base: string;
  account?: string; structure?: "swing"; betterQuoteLimit?: number;
  proposal: Proposal & { entry: NonNullable<Proposal["entry"]>; stopLoss: number; direction: "long" | "short" } };
type FinishReason = "target_touched" | "stop_touched" | "stop_or_target_touched" | "wait_expired" | "structure_invalid" | "execution_disabled";
const prefix = "records/entry-waits/v1";
const jobPath = (candle: number) => `${prefix}/jobs/${candle}.json`;
const outcomePath = (id: string) => `${prefix}/resolutions/${id}.json`;
const failurePath = (id: string) => `${prefix}/failures/${id}.json`;
const makeStore = (env: Env, now: () => number, request: typeof fetch) => makeOrderStore(loadAnalysisArchiveConfig(env), now, request, "SCAN");
const accountBinding = (env: Env) => createHmac("sha256", loadAnalysisArchiveConfig(env).ossSecret)
  .update(env.BINANCE_API_KEY?.trim() ?? "").digest("hex");

export function validateEntryRecheckTimer(input: Record<string, unknown>, now: number) {
  const at = typeof input.triggerTime === "string" ? Date.parse(input.triggerTime) : NaN;
  if (input.triggerName !== ENTRY_RECHECK_TRIGGER || !Number.isFinite(at) || at <= 0 || at > now + 5000 || now - at >= INTERVAL_MS["1m"]) {
    throw new AppError("INVALID_ENTRY_RECHECK_TIMER", "入场复查定时事件已过时或触发时间无效。");
  }
  return at;
}

async function readWait(store: Store, candle: number): Promise<Wait | null> {
  const value = await store.read(jobPath(candle), 16 * 1024);
  if (value === null) return null;
  if (!object(value) || value.schemaVersion !== 1 || typeof value.analysisId !== "string" || !ORDER_ID.test(value.analysisId) ||
    value.candleClosedAt !== candle || typeof value.createdAt !== "number" || !Number.isSafeInteger(value.createdAt) ||
    value.createdAt < candle || value.createdAt - candle >= scanMs || value.waitUntil !== value.createdAt + waitMs ||
    typeof value.base !== "string" || ![production, "https://demo-fapi.binance.com", "https://testnet.binancefuture.com"].includes(value.base) ||
    !object(value.proposal) || !object(value.proposal.entry) || !object(value.proposal.research) ||
    (value.proposal.direction !== "long" && value.proposal.direction !== "short") ||
    typeof value.proposal.research.entryZoneId !== "string" || typeof value.proposal.research.stopZoneId !== "string" ||
    !Array.isArray(value.proposal.targets) || !object(value.proposal.targets[0]) ||
    ![value.proposal.entry.min, value.proposal.entry.max, value.proposal.stopLoss, value.proposal.targets[0].price]
      .every(x => typeof x === "number" && Number.isFinite(x) && x > 0)) {
    throw new AppError("ENTRY_WAIT_RECORD_INVALID", "等待入场记录无效。", 503);
  }
  const wait = value as unknown as Wait;
  const { entry, stopLoss, direction, targets } = wait.proposal;
  const { betterQuoteLimit } = wait;
  const long = direction === "long";
  const target = targets[0]!.price;
  const validImprovement = betterQuoteLimit === undefined || Number.isFinite(betterQuoteLimit) && (long ?
    stopLoss < betterQuoteLimit && betterQuoteLimit < entry.min : entry.max < betterQuoteLimit && betterQuoteLimit < stopLoss);
  if (!validImprovement || entry.min > entry.max || (long ? stopLoss >= entry.min || target <= entry.max :
    target >= entry.min || stopLoss <= entry.max)) {
    throw new AppError("ENTRY_WAIT_RECORD_INVALID", "等待入场记录的价位关系无效。", 503);
  }
  return wait;
}

function recentWaits(store: Store, candle: number, count: number, skipCurrent = 0) {
  return limited(Array.from({ length: count }, (_, i) => () => readWait(store, candle - (count - i - 1 + skipCurrent) * scanMs)), 4);
}

export async function retainEntryWait(store: Store, env: Env, now: () => number, result: Analysis, candleClosedAt: number, orderBase?: string) {
  const { entry, stopLoss, direction, ...details } = result.opportunity;
  const { rewardRisk: _rr, triggerVerified: _verified, priceReference: _reference, expiredReasons: _expired, ...proposal } = details;
  if (!result.m2Order || !entry || !stopLoss || !direction || (result.status !== "candidate" &&
    !(result.status === "watch" && result.decision.reasons.some(reason => reason.code === "quote_outside_entry")))) return null;
  const base = orderBase ?? production;
  const earlier = await recentWaits(store, candleClosedAt, 3, 1);
  const matching = earlier.find(wait => wait && wait.waitUntil > now() && wait.base === base && wait.proposal.direction === direction &&
    wait.proposal.research.entryZoneId === proposal.research.entryZoneId);
  if (matching) return { state: "existing" as const, waitUntil: matching.waitUntil, analysisId: matching.analysisId };
  if (result.status !== "watch") return null;
  const createdAt = result.timing.completedAt;
  const account = orderBase && env.BINANCE_API_KEY?.trim() ? accountBinding(env) : undefined;
  const betterQuoteLimit = result.m2Order.keyFeatures.betterQuoteLimit;
  const wait = { schemaVersion: 1, analysisId: result.analysisId, candleClosedAt, createdAt, waitUntil: createdAt + waitMs, base, structure: "swing",
    account, betterQuoteLimit, proposal: { ...proposal, status: "candidate", entry, stopLoss, direction } };
  if (!await store.create(jobPath(candleClosedAt), wait)) throw new AppError("ENTRY_WAIT_EXISTS", "该收盘时段已有等待方案。", 409);
  return { state: "waiting" as const, waitUntil: wait.waitUntil, analysisId: wait.analysisId };
}

export async function readEntryWait(store: Store, candleClosedAt: number, analysisId: string, now: number) {
  const job = await readWait(store, candleClosedAt);
  if (!job || job.analysisId !== analysisId) return { state: "unavailable" as const };
  const update = await store.read(outcomePath(analysisId));
  const waitUntil = job.waitUntil;
  if (object(update) && update.analysisId === analysisId && update.state === "attempt") {
    const order = await readAutomaticExecution(store, analysisId);
    if (order.state !== "unavailable") return { ...order, waitUntil };
    const failure = await store.read(failurePath(analysisId));
    return { state: "unknown" as const, reasonCode: object(failure) && typeof failure.reason === "string" ? failure.reason : "entry_wait_attempted", waitUntil };
  }
  if (object(update) && update.analysisId === analysisId && typeof update.reason === "string") {
    return { state: update.reason === "execution_disabled" ? "blocked" as const : "invalidated" as const, reasonCode: update.reason, waitUntil };
  }
  if (now >= waitUntil) return { state: "invalidated" as const, reasonCode: "wait_expired", waitUntil };
  const failure = await store.read(failurePath(analysisId));
  return { state: "waiting" as const, waitUntil,
    reasonCode: object(failure) && typeof failure.reason === "string" ? failure.reason : undefined };
}

function touchedExit(wait: Wait, high: number, low: number): FinishReason | undefined {
  const { direction, stopLoss, targets } = wait.proposal;
  const target = targets[0]!.price;
  const long = direction === "long";
  const stopHit = long ? low <= stopLoss : high >= stopLoss;
  const targetHit = long ? high >= target : low <= target;
  if (stopHit && targetHit) return "stop_or_target_touched";
  if (stopHit) return "stop_touched";
  if (targetHit) return "target_touched";
}

export async function runEntryRecheck(options: { env: Env; now: () => number; request: typeof fetch; orderRequest: typeof fetch;
  deadline: number; pollUntil: number; pause?: (ms: number) => Promise<boolean>;
  tradeResults: TradeResultLog; report: (event: Record<string, unknown>) => void }) {
  const { env, now, request, orderRequest, deadline, pollUntil, tradeResults, report,
    pause = async ms => { await delay(ms); return true; } } = options;
  const store = makeStore(env, now, request);
  let currentCandle = closedCandleBoundary(now(), "5m");
  const known = new Set<number>();
  const jobs = new Map<string, Wait>();
  const results = new Map<string, string>();
  const providers = new Map<string, RestMarketDataProvider>();
  const checkedPaths = new Map<string, number>();
  const checkedStructures = new Map<string, number>();
  const failures = new Map<string, string>();
  const rateLimitedUntil = new Map<string, number>();
  let atomic: Promise<void> | undefined;

  async function loadWait(wait: Wait | null) {
    if (!wait || known.has(wait.candleClosedAt)) return;
    const resolved = await store.read(outcomePath(wait.analysisId));
    known.add(wait.candleClosedAt);
    if (resolved) results.set(wait.analysisId, "resolved");
    else jobs.set(wait.analysisId, wait);
  }

  function marketFor(base: string) {
    let market = providers.get(base);
    if (!market) {
      const config = loadConfig({ ...env, MARKET_DATA_MODE: "rest", USE_DETERMINISTIC_MODELS: "true" });
      market = new RestMarketDataProvider(config, request, now, base, "5m");
      providers.set(base, market);
    }
    return market;
  }

  async function recordFailure(wait: Wait, failure: AppError) {
    const { code: reason, marketEndpoint, marketHttpStatus, markPriceHistory } = failure;
    const fingerprint = JSON.stringify([reason, marketEndpoint, marketHttpStatus, markPriceHistory?.reason]);
    if (failures.get(wait.analysisId) === fingerprint) return;
    try {
      const details = { analysisId: wait.analysisId, recordedAt: now(), reason, marketEndpoint, marketHttpStatus, markPriceHistory };
      await store.write(failurePath(wait.analysisId), { schemaVersion: 1, ...details });
      failures.set(wait.analysisId, fingerprint);
      report({ event: "market_entry_recheck_failed", ...details });
    } catch (error) {
      report({ event: "market_entry_recheck_failure_unavailable", analysisId: wait.analysisId, code: publicError(error).code });
    }
  }

  async function resolve(wait: Wait, reason?: FinishReason) {
    await (atomic ??= store.assertAtomicWrites().catch(error => { atomic = undefined; throw error; }));
    const created = await store.create(outcomePath(wait.analysisId), { schemaVersion: 1, analysisId: wait.analysisId,
      state: reason ? "closed" : "attempt", waitUntil: wait.waitUntil, recordedAt: now(), reason });
    jobs.delete(wait.analysisId);
    if (created && reason) await tradeResults.logOutcome(wait.analysisId, "entry-wait", {
      finalStatus: reason === "wait_expired" ? "expired" : "not_executed", reason, waitUntil: wait.waitUntil,
    });
    return created;
  }

  async function check(wait: Wait, quoteFor: (base: string) => ReturnType<RestMarketDataProvider["quote"]>) {
    if (now() >= wait.waitUntil) { await resolve(wait, "wait_expired"); return "wait_expired"; }
    const time = deadline - now();
    if (time <= 0) return "budget_exhausted";
    const signal = AbortSignal.timeout(time);
    const market = marketFor(wait.base);
    async function checkPath(mark: number, at: number) {
      if (at < wait.createdAt) throw new AppError("ENTRY_WAIT_STALE_QUOTE", "入场复查报价早于原信号。", 503);
      const { high, low } = await market.markPriceExtremes(symbol, wait.createdAt, at, signal);
      return touchedExit(wait, Math.max(mark, high), Math.min(mark, low));
    }
    const quote = await quoteFor(wait.base);
    const { entry, direction, stopLoss, targets } = wait.proposal;
    const inRange = quote.price >= entry.min && quote.price <= entry.max;
    const markMinute = closedCandleBoundary(quote.time, "1m");
    let hit = touchedExit(wait, quote.price, quote.price);
    if (hit || inRange || checkedPaths.get(wait.analysisId) !== markMinute) {
      hit = await checkPath(quote.price, quote.time);
      checkedPaths.set(wait.analysisId, markMinute);
    }
    if (hit) { await resolve(wait, hit); return hit; }
    const structureInterval = wait.structure === "swing" ? "1h" : "15m";
    const structureClose = closedCandleBoundary(now(), structureInterval);
    const newStructure = structureClose > (checkedStructures.get(wait.analysisId) ?? closedCandleBoundary(wait.createdAt, structureInterval));
    if (!inRange && !newStructure) return "waiting";
    const snapshot = await market.snapshot(symbol, signal);
    const freshZone = snapshot.frames.flatMap(frame => frame.zones).find(zone => zone.id === wait.proposal.research.stopZoneId);
    try {
      const { proposal } = evaluateProposal(wait.proposal, snapshot, false, wait.structure === "swing");
      if (proposal.status !== "candidate" || !freshZone || (direction === "long" ? stopLoss >= freshZone.lower : stopLoss <= freshZone.upper)) {
        await resolve(wait, "structure_invalid"); return "structure_invalid";
      }
    } catch (error) {
      if (!(error instanceof AppError) || !error.validation) throw error;
      await resolve(wait, "structure_invalid"); return "structure_invalid";
    }
    checkedStructures.set(wait.analysisId, structureClose);
    if (!inRange) return "waiting";
    if (!wait.account || autoOrderBase(env) !== wait.base || accountBinding(env) !== wait.account) {
      await resolve(wait, "execution_disabled"); return "execution_disabled";
    }
    const settings = loadOrderConfig(env);
    const execution = makeProtectedExecution(settings, makeOrderStore(settings, now, orderRequest),
      makeOrderExchange(settings, now, orderRequest), now, report, tradeResults);
    const id = wait.analysisId;
    const side = direction === "long" ? 1 : -1;
    const entryZone = wait.betterQuoteLimit === undefined ? undefined :
      swingStructureZones(snapshot).find(zone => zone.id === wait.proposal.research.entryZoneId);
    const freshLimit = entryZone && betterEntryQuoteLimit(direction, entry, stopLoss, entryZone, hourlyAtr(snapshot), snapshot.tickSize);
    const betterQuoteLimit = freshLimit !== undefined && wait.betterQuoteLimit !== undefined ?
      (direction === "long" ? Math.max(freshLimit, wait.betterQuoteLimit) : Math.min(freshLimit, wait.betterQuoteLimit)) : undefined;
    const result = await execution.submitAutomatic({ id, owner: digest("owner"), status: "candidate", direction,
      min: entry.min, max: entry.max, stop: stopLoss, target: targets[0]!.price, mark: quote.price, expiresAt: wait.waitUntil,
      decisionSource: "deterministic", betterQuoteLimit }, deadline, async (latest, option) => {
      const lateHit = await checkPath(Number(latest.mark), latest.markTime);
      if (lateHit) { await resolve(wait, lateHit); throw new AppError(lateHit, "等待方案已触及失效价位。", 409); }
      const price = Number(option.price);
      const risk = (price - stopLoss) * side;
      if (risk <= 0 || (targets[0]!.price - price) * side + 1e-9 < minimumM2RewardToRisk * risk) {
        throw new AppError("ENTRY_WAIT_REWARD_TOO_LOW", "对手价对应的预计盈亏比低于 1.5R。", 409);
      }
      if (Math.min(wait.waitUntil, deadline) - now() <= 5000 || now() - Math.min(latest.markTime, latest.bookTime) > 3000) {
        throw new AppError("ENTRY_WAIT_REQUOTE", "入场复查报价已失效或方案已到期。", 409);
      }
      if (!await resolve(wait)) throw new AppError("ENTRY_WAIT_ALREADY_RESOLVED", "等待方案已有处理记录。", 409);
    });
    return result.state;
  }

  for (const job of await recentWaits(store, currentCandle, 5)) await loadWait(job);
  let nextPoll = now();
  let nextDiscovery = nextPoll + discoveryMs;
  let markRequests = 0;
  // Each event owns one minute of samples. An execution in progress can use
  // the remaining invocation budget. Each invocation uses the same OSS claim.
  while (now() < pollUntil) {
    const candle = closedCandleBoundary(now(), "5m");
    if (candle !== currentCandle) {
      currentCandle = candle;
      nextDiscovery = 0;
    }
    const canDiscover = now() - currentCandle < 3 * INTERVAL_MS["1m"] && !known.has(currentCandle);
    if (canDiscover && now() >= nextDiscovery) {
      await loadWait(await readWait(store, currentCandle));
      nextDiscovery = now() + discoveryMs;
    }
    const quotes = new Map<string, ReturnType<RestMarketDataProvider["quote"]>>();
    const quoteFor = (base: string) => {
      let quote = quotes.get(base);
      if (!quote) {
        quote = marketFor(base).quote(symbol, AbortSignal.timeout(pollMs - 250));
        quotes.set(base, quote);
        markRequests++;
      }
      return quote;
    };
    for (const job of jobs.values()) {
      if (now() < job.waitUntil && now() < (rateLimitedUntil.get(job.base) ?? 0)) continue;
      try { results.set(job.analysisId, await check(job, quoteFor)); }
      catch (error) {
        const failure = publicError(error);
        const { code } = failure;
        if (error instanceof AppError && code === "BINANCE_RATE_LIMITED") {
          rateLimitedUntil.set(job.base, now() + (error.retryAfter ?? 60) * 1000);
        }
        if (code !== "ENTRY_WAIT_ALREADY_RESOLVED") await recordFailure(job, failure);
        results.set(job.analysisId, code);
      }
    }
    const time = now();
    if (!jobs.size && !canDiscover && currentCandle + scanMs >= pollUntil) break;
    // Skip elapsed ticks if an API call or the order validation took longer.
    nextPoll += Math.max(1, Math.floor((time - nextPoll) / pollMs) + 1) * pollMs;
    if (nextPoll >= pollUntil || !await pause(nextPoll - time)) break;
  }
  return { results: [...results].map(([analysisId, result]) => ({ analysisId, result })), markRequests };
}
