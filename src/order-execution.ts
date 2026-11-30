import { AppError, exceptionChain } from "./errors.js";
import { digest, object, ORDER_ID, type OrderConfig, type OrderPlan } from "./order-auth.js";
import type { ExchangeOrder, OrderExchange, PositionSide, ProtectionLeg } from "./order-binance.js";
import { assertQuote, DECIMAL, decimalUnits, orderOption, type OrderOption, type Quote, type TradingRules } from "./order-rules.js";
import type { OrderStore } from "./order-oss.js";
import { closedTradeOutcome, type TradeResultLog } from "./trade-result-log.js";
import { enqueueTradeReconciliation } from "./trade-reconcile-queue.js";

const activePath = "locks/btcusdt.json";
const heartbeatPath = "protection/heartbeat.json";
const legs = ["stop", "target"] as const;
const maxProtectionAttempts = 4;
const retryMs = 10000;
const recoverySlotMs = 60000;
const autoProtectionBudgetMs = 20000;
const terminalEntry = new Set(["FILLED", "CANCELED", "CANCELLED", "EXPIRED", "REJECTED", "EXPIRED_IN_MATCH"]);
export const pendingEntryMs = 120000;
const terminalProtection = new Set(["FINISHED", "CANCELED", "CANCELLED", "EXPIRED", "REJECTED"]);
type ProtectionState = "pending" | "active" | "attention" | "closed" | "not_required";

export interface ProtectedDraft {
  plan: OrderPlan; option: OrderOption; quantity: string; expiresAt: number;
}
export type Intent = {
  analysisId: string; owner: string; clientId: string;
  apiKeyHash: string; side: PositionSide; quantity: string; stop: string; target: string; openingUntil: number;
  decisionSource?: "deterministic";
} & ({ version: 2; kind: "market" } | { version: 3; kind: "limit" | "conditional"; entryExpiresAt: number });
export const orderPath = (owner: string, id: string) => `attempts/${owner}/${id}`;
const detailedError = (error: unknown) => ({
  error: exceptionChain(error), ...(error instanceof AppError ? error.upstream : {}),
});
export const supportsExits = (rules: TradingRules) => ["STOP_MARKET", "TAKE_PROFIT_MARKET"].every(kind => rules.kinds.includes(kind));

export function isProtectedIntent(value: unknown): value is Intent {
  return object(value) && (value.version === 2 && value.kind === "market" ||
    value.version === 3 && (value.kind === "limit" || value.kind === "conditional") &&
    typeof value.entryExpiresAt === "number" && Number.isSafeInteger(value.entryExpiresAt) && value.entryExpiresAt > Number(value.openingUntil)) &&
    typeof value.analysisId === "string" && ORDER_ID.test(value.analysisId) &&
    typeof value.owner === "string" && /^[a-f0-9]{64}$/.test(value.owner) &&
    typeof value.clientId === "string" && /^ms[e][a-f0-9]{30}$/.test(value.clientId) &&
    typeof value.apiKeyHash === "string" && /^[a-f0-9]{64}$/.test(value.apiKeyHash) &&
    (value.side === "LONG" || value.side === "SHORT") && [value.quantity, value.stop, value.target].every(
      field => typeof field === "string" && DECIMAL.test(field) && Number(field) > 0) && Number.isSafeInteger(value.openingUntil);
}
const hasFinalFill = (entry: ExchangeOrder) =>
  terminalEntry.has(entry.childStatus ?? entry.exchangeStatus ?? "") && entry.executedQty !== undefined;
export const legId = (intent: Intent, leg: ProtectionLeg) => `ms${leg === "stop" ? "s" : "t"}${intent.clientId.slice(3)}`;

export function makeProtectedExecution(config: OrderConfig, store: OrderStore, exchange: OrderExchange, now: () => number,
  report: (event: Record<string, unknown>) => void, tradeResults?: TradeResultLog) {
  const credentials = digest(config.apiKey);
  const path = (intent: Intent) => orderPath(intent.owner, intent.analysisId);
  const context = (intent: Intent) => ({ analysisId: intent.analysisId, clientId: intent.clientId });
  const knownOrder = (intent: Intent) => store.read(`${path(intent)}/entry.json`) as Promise<ExchangeOrder | null>;
  const protectedStatus = (intent: Intent, state: ProtectionState, stopStatus?: string | null, targetStatus?: string | null) => ({
    state,
    stop: { price: intent.stop, clientId: legId(intent, "stop"), exchangeStatus: stopStatus ?? null },
    target: { price: intent.target, clientId: legId(intent, "target"), exchangeStatus: targetStatus ?? null },
  });
  const result = (intent: Intent, protection: ReturnType<typeof protectedStatus>, entry?: ExchangeOrder | null) => {
    const { orderId: _orderId, ...publicEntry } = entry ?? { state: "unknown" as const };
    return { mode: config.mode, ...context(intent), kind: intent.kind, ...publicEntry, protection,
      ...(intent.version === 3 ? { entryExpiresAt: intent.entryExpiresAt } : {}) };
  };
  async function logExecution(intent: Intent, outcome: ReturnType<typeof result>, phase: "submission" | "recovery",
    submitted?: { issuedAt: number; option: OrderOption }) {
    if (!tradeResults || intent.decisionSource !== "deterministic") return;
    const { protection, executedQty, avgPrice, exchangeStatus, childStatus, exchangeCode, updatedAt } = outcome;
    const execution = { mode: config.mode, clientId: intent.clientId, requestedQty: intent.quantity,
      orderKind: intent.kind, positionSide: intent.side, stopLossPrice: intent.stop, takeProfitPrice: intent.target,
      ...(submitted ? { submission: { issuedAt: submitted.issuedAt, referencePrice: submitted.option.price,
        timeInForce: submitted.option.timeInForce, triggerPrice: submitted.option.triggerPrice,
        priceImprovement: submitted.option.priceImprovement } } : {}),
      entryState: outcome.state, executedQty, avgEntryPrice: avgPrice, exchangeStatus, childStatus, exchangeCode,
      entryUpdatedAt: updatedAt, protection: protection.state, stopStatus: protection.stop.exchangeStatus,
      targetStatus: protection.target.exchangeStatus };
    if (protection.state === "closed") {
      try { await enqueueTradeReconciliation(store, intent, now()); }
      catch (error) { report({ event: "trade_reconciliation_enqueue_failed", ...context(intent), ...detailedError(error) }); }
      let resolved = closedTradeOutcome(outcome, [], intent.side, intent.stop);
      try {
        const exits = await Promise.all(legs.filter(leg => protection[leg].exchangeStatus === "FINISHED").map(async leg => ({
          leg, order: await exchange.query("conditional", legId(intent, leg)),
        })));
        resolved = closedTradeOutcome(outcome, exits, intent.side, intent.stop);
      } catch (error) {
        report({ event: "trade_result_exit_lookup_failed", ...context(intent), ...detailedError(error) });
      }
      await tradeResults.logOutcome(intent.analysisId, resolved.finalStatus ? "terminal" : "closure", { execution, ...resolved });
    } else if (protection.state === "not_required") {
      const state = childStatus ?? exchangeStatus;
      const finalStatus = state === "EXPIRED" || state === "EXPIRED_IN_MATCH" || outcome.reason === "ORDER_DRAFT_EXPIRED" ? "expired" :
        state === "CANCELED" || state === "CANCELLED" ? "cancelled" : "not_executed";
      await tradeResults.logOutcome(intent.analysisId, "terminal", { execution, finalStatus, reason: outcome.reason ?? state });
    } else {
      await tradeResults.logOutcome(intent.analysisId, phase, { execution, finalStatus: null,
        reason: outcome.state === "unknown" ? "entry_unknown" : outcome.reason });
    }
  }
  async function rememberEntry(intent: Intent, entry: ExchangeOrder) {
    if (!hasFinalFill(entry) && entry.state !== "rejected") return;
    try { await store.create(`${path(intent)}/entry.json`, entry); }
    catch (error) { report({ event: "order_entry_receipt_write_failed", ...context(intent), ...detailedError(error) }); }
  }
  async function ready() {
    if (!config.executionEnabled) return false;
    const pulse = await store.read(heartbeatPath);
    return object(pulse) && pulse.apiKeyHash === credentials && Number.isSafeInteger(pulse.at) &&
      Number(pulse.at) <= now() + 3000 && now() - Number(pulse.at) <= 90000;
  }
  async function release(intent: Intent, state: "closed" | "not_required") {
    // Only the process that creates the terminal marker may delete the global lock.
    if (await store.create(`${path(intent)}/closed.json`, { state, at: now() })) await store.removeLock(activePath);
  }
  async function findLeg(intent: Intent, leg: ProtectionLeg) {
    return exchange.findProtection(intent.side, leg, intent[leg], legId(intent, leg));
  }
  async function ensureLeg(intent: Intent, leg: ProtectionLeg, until: number) {
    const current = await findLeg(intent, leg);
    if (current) return current;
    for (let attempt = 0; attempt < maxProtectionAttempts; attempt++) {
      const claimPath = `${path(intent)}/${leg}-${attempt}.json`;
      const claim = await store.read(claimPath);
      if (object(claim) && Number.isSafeInteger(claim.at)) {
        if (now() - Number(claim.at) < retryMs) return null;
        continue;
      }
      if (claim !== null) throw new AppError("ORDER_RECOVERY_STATE", "保护单恢复记录格式无效。", 503);
      // Capture a timestamp before writing the claim. Binance's short recvWindow
      // fences old workers that resume after a newer recovery attempt has started.
      if (now() + 3500 >= until) return null;
      if (attempt > 0) {
        const existing = await findLeg(intent, leg);
        if (existing) return existing;
      }
      const at = now();
      if (at + 3500 >= until || !await store.create(claimPath, { at })) return null;
      if (now() - at >= 3000 || now() + 3500 >= until) return null;
      return exchange.protect(intent.side, leg, intent[leg], legId(intent, leg), at);
    }
    report({ event: "order_protection_attempts_exhausted", ...context(intent), leg });
    return null;
  }
  const closeAttemptPath = (intent: Intent, index: number) => `${path(intent)}/max-hold-close-${index}.json`;
  async function latestCloseAttempt(intent: Intent) {
    // Claims are immutable and consecutive. Locate the last one without
    // listing the bucket or reading every attempt after a lengthy outage.
    let index = 0;
    let claim = await store.read(closeAttemptPath(intent, index));
    if (claim === null) return null;
    let end = 1;
    while (true) {
      const next = await store.read(closeAttemptPath(intent, end));
      if (next === null) break;
      index = end;
      claim = next;
      end *= 2;
    }
    while (end - index > 1) {
      const mid = Math.floor((index + end) / 2);
      const next = await store.read(closeAttemptPath(intent, mid));
      if (next === null) end = mid;
      else { index = mid; claim = next; }
    }
    if (!object(claim) || typeof claim.at !== "number" || !Number.isSafeInteger(claim.at) || claim.at <= 0 ||
      typeof claim.quantity !== "string" || !DECIMAL.test(claim.quantity) || Number(claim.quantity) <= 0) {
      throw new AppError("ORDER_RECOVERY_STATE", "到期平仓恢复记录格式无效。", 503);
    }
    return { index, at: claim.at, quantity: claim.quantity };
  }
  const closeId = (intent: Intent, attempt: number) => `msx${digest(`${intent.clientId}/${attempt}`).slice(0, 30)}`;
  async function closeExpiredPosition(intent: Intent, entry: ExchangeOrder, maxQty: string, until: number) {
    if (now() + 8500 >= until) return;
    const fillPath = `${path(intent)}/first-entry-fill.json`;
    const cached = await store.read(fillPath);
    const orderId = entry.childOrderId ?? entry.orderId;
    const from = intent.openingUntil - recoverySlotMs;
    const firstFill = cached === null && orderId ? await exchange.firstEntryFill(intent.side, orderId, from) :
      object(cached) && cached.orderId === orderId ? cached.at : null;
    if (typeof firstFill !== "number" || !Number.isSafeInteger(firstFill) || firstFill < from || firstFill > now()) {
      throw new AppError("ORDER_FIRST_FILL_UNVERIFIED", "暂无法核实开仓首次成交时间。", 502);
    }
    if (cached === null) await store.create(fillPath, { orderId, at: firstFill });
    const expiresAt = firstFill + config.maxHoldMs;
    if (now() < expiresAt) return;

    const prior = await latestCloseAttempt(intent);
    let remainingLimit = decimalUnits(maxQty);
    if (prior) {
      if (now() - prior.at < retryMs) return;
      const previous = await exchange.findMarketClose(intent.side, prior.quantity, closeId(intent, prior.index));
      if (previous) {
        if (!hasFinalFill(previous)) return;
        // Position risk can lag behind the order query. Wait for it to show
        // the already executed reduction before submitting another close.
        remainingLimit = decimalUnits(prior.quantity) - decimalUnits(previous.executedQty!);
      } else {
        remainingLimit = decimalUnits(prior.quantity);
      }
    }
    if (now() + 8500 >= until) return;
    const quantity = await exchange.position(intent.side, maxQty);
    const remaining = decimalUnits(quantity);
    if (remaining === 0n || remaining > remainingLimit) return;
    const index = prior ? prior.index + 1 : 0;
    const at = now();
    if (at + 4000 >= until || !await store.create(closeAttemptPath(intent, index), { at, quantity })) return;
    // The claim precedes the request and the signed timestamp fences a late
    // worker. A timeout is queried by client ID on the next recovery tick.
    if (now() - at >= 3000 || now() + 4000 >= until) return;
    const closeClientId = closeId(intent, index);
    report({ event: "order_max_hold_close_requested", ...context(intent), closeClientId, firstFill, expiresAt, quantity });
    const close = await exchange.closeMarket(intent.side, quantity, closeClientId, at);
    report({ event: "order_max_hold_close_response", ...context(intent), closeClientId,
      exchangeStatus: close.exchangeStatus, executedQty: close.executedQty });
  }
  async function settle(intent: Intent, entry: ExchangeOrder, openedInRequest: boolean, until: number) {
    const terminal = hasFinalFill(entry);
    if (entry.state === "rejected" || (terminal && Number(entry.executedQty) === 0)) {
      await release(intent, "not_required");
      return result(intent, protectedStatus(intent, "not_required"), entry);
    }
    if (!Number(entry.executedQty)) return result(intent, protectedStatus(intent, "pending"), entry);
    if (Number(entry.executedQty) > Number(intent.quantity)) {
      throw new AppError("ORDER_POSITION_MISMATCH", "币安回报的 BTCUSDT 成交量超出本次开仓计划。", 409);
    }
    const maxQty = entry.executedQty!;
    if (!openedInRequest && Number(await exchange.position(intent.side, maxQty)) === 0) {
      if (!terminal) return result(intent, protectedStatus(intent, "pending"), entry);
      // Do not cancel a sibling while a closing order is triggering, or while
      // the opening request could still be completing on another instance.
      const found = await Promise.all(legs.map(leg => findLeg(intent, leg)));
      if (!found.includes("FINISHED")) {
        const slot = Math.floor(now() / recoverySlotMs);
        if (!await store.read(`${path(intent)}/flat-${slot - 1}.json`)) {
          await store.create(`${path(intent)}/flat-${slot}.json`, { at: now() });
          return result(intent, protectedStatus(intent, "attention", found[0], found[1]), entry);
        }
      }
      if (found.some(status => status !== null && status !== "NEW" && !terminalProtection.has(status))) {
        return result(intent, protectedStatus(intent, "attention", found[0], found[1]), entry);
      }
      const close = await latestCloseAttempt(intent);
      if (close) {
        const order = await exchange.findMarketClose(intent.side, close.quantity, closeId(intent, close.index));
        if (now() - close.at < retryMs || order && !hasFinalFill(order)) {
          return result(intent, protectedStatus(intent, "attention", found[0], found[1]), entry);
        }
      }
      if (now() + 3500 >= until) return result(intent, protectedStatus(intent, "attention"), entry);
      await Promise.all(legs.filter((_, index) => found[index] === "NEW").map(leg => exchange.cancelProtection(legId(intent, leg))));
      const remaining = await Promise.all(legs.map(leg => findLeg(intent, leg)));
      if (remaining.some(status => status !== null && !terminalProtection.has(status))) {
        return result(intent, protectedStatus(intent, "attention", remaining[0], remaining[1]), entry);
      }
      await release(intent, "closed");
      return result(intent, protectedStatus(intent, "closed", remaining[0], remaining[1]), entry);
    }
    let stop: string | null = null;
    let target: string | null = null;
    try {
      stop = await ensureLeg(intent, "stop", until);
      if (stop === "NEW") target = await ensureLeg(intent, "target", until);
    } catch (error) {
      report({ event: "order_protection_incomplete", ...context(intent), leg: stop === "NEW" ? "target" : "stop", ...detailedError(error) });
    }
    const state = stop === "NEW" && target === "NEW" && (intent.kind === "market" || terminal) ? "active" : "attention";
    if (state === "attention") report({ event: "order_protection_requires_attention", ...context(intent), stop, target });
    if (!openedInRequest && terminal) {
      try { await closeExpiredPosition(intent, entry, maxQty, until); }
      catch (error) { report({ event: "order_max_hold_close_failed", ...context(intent), ...detailedError(error) }); }
    }
    return result(intent, protectedStatus(intent, state, stop, target), entry);
  }
  async function reconcileEntry(intent: Intent, entry: ExchangeOrder, until: number) {
    if (intent.version !== 3 || entry.state === "rejected" || hasFinalFill(entry) ||
      (!Number(entry.executedQty) && now() < intent.entryExpiresAt) || now() + 8500 >= until) return entry;
    // Stop releasing new fills after the first observed fill or the waiting deadline.
    // Re-read Binance because a fill can race a cancellation.
    try {
      await exchange.cancelEntry(intent.kind, intent.clientId, entry);
      const checked = await exchange.findEntry(intent.kind, intent.clientId);
      if (checked && (!Number(entry.executedQty) || Number(checked.executedQty) >= Number(entry.executedQty))) return checked;
    } catch (error) {
      report({ event: "order_entry_cancel_unconfirmed", ...context(intent), ...detailedError(error) });
    }
    return entry;
  }
  async function submit(plan: OrderPlan, expiresAt: number, draft?: ProtectedDraft, deadline = Infinity,
    beforeAutomaticEntry?: (quote: Quote, option: OrderOption) => Promise<void>) {
    if (deadline - now() <= autoProtectionBudgetMs + 3000) {
      throw new AppError("AUTO_ORDER_DEADLINE", "扫描调用剩余时间不足以开仓并提交保护单。", 409);
    }
    if (!await ready()) throw new AppError("ORDER_RECOVERY_NOT_READY", "订单保护恢复任务未就绪，暂时禁止开仓。", 503);
    if (expiresAt <= now() || draft && (typeof draft.quantity !== "string" || !DECIMAL.test(draft.quantity) || Number(draft.quantity) <= 0)) {
      throw new AppError("ORDER_DRAFT_EXPIRED", "草稿报价已失效，请刷新。", 409);
    }
    if (await store.read(`${orderPath(plan.owner, plan.id)}/intent.json`)) {
      throw new AppError("ORDER_ALREADY_RESERVED", "本次研究已有委托记录，请查单。", 409);
    }
    const [rules] = await Promise.all([exchange.rules(), exchange.assertFlat(), store.assertAtomicWrites()]);
    const quote = await exchange.quote();
    assertQuote(plan, quote, now());
    const option = orderOption(draft?.option.kind ?? "limit", plan, quote, rules, config, !draft, draft?.quantity);
    if (!supportsExits(rules) || typeof option === "string" ||
      draft && (option.stopLossPrice !== draft.option.stopLossPrice || option.takeProfitPrice !== draft.option.takeProfitPrice)) {
      throw new AppError("ORDER_RULE_CHANGED", typeof option === "string" ? option :
        !supportsExits(rules) ? "交易所当前未开放所需的止损或止盈委托类型。" : "止盈或止损未通过复核。", 409);
    }
    if (draft && (option.kind === "market" ? Math.abs(Number(option.price) - Number(draft.option.price)) / Number(draft.option.price) > 0.003 :
      option.price !== draft.option.price || option.triggerPrice !== draft.option.triggerPrice)) {
      throw new AppError("ORDER_QUOTE_CHANGED", "盘口相较确认草稿变化过大，请刷新。", 409);
    }
    await beforeAutomaticEntry?.(quote, option);
    const { quantity } = option;
    const intent: Intent = { ...(option.kind === "market" ? { version: 2, kind: "market" } :
      { version: 3, kind: option.kind, entryExpiresAt: now() + pendingEntryMs }),
      analysisId: plan.id, owner: plan.owner,
      clientId: `mse${digest(`${config.mode}/${plan.owner}/${plan.id}`).slice(0, 30)}`,
      apiKeyHash: credentials, side: plan.direction === "long" ? "LONG" : "SHORT", quantity,
      stop: option.stopLossPrice, target: option.takeProfitPrice,
      ...(plan.decisionSource === "deterministic" ? { decisionSource: plan.decisionSource } : {}),
      openingUntil: Math.min(expiresAt, plan.expiresAt, now() + 15000, deadline - autoProtectionBudgetMs) };
    if (deadline - now() <= autoProtectionBudgetMs + 3000) {
      throw new AppError("AUTO_ORDER_DEADLINE", "扫描调用剩余时间不足以开仓并提交保护单。", 409);
    }
    if (intent.openingUntil - now() <= 3000) throw new AppError("ORDER_DRAFT_EXPIRED", "草稿剩余时间不足，请刷新。", 409);
    if (!await store.create(activePath, intent)) {
      throw new AppError("ORDER_SUBMISSION_LOCKED", "已有 BTCUSDT 委托正在处理或持仓尚未结束。", 409);
    }
    if (!await store.create(`${path(intent)}/intent.json`, intent)) {
      // This invocation owns the new lock and has not sent anything. A
      // conflict here means a previous attempt completed during preflight.
      await store.removeLock(activePath);
      throw new AppError("ORDER_ALREADY_RESERVED", "本次研究已有委托记录，请查单。", 409);
    }
    const issuedAt = now();
    let entry: ExchangeOrder;
    const quoteExpired = issuedAt + 3000 >= intent.openingUntil || issuedAt - Math.min(quote.bookTime, quote.markTime) > 5000;
    if (quoteExpired) {
      entry = { state: "rejected", reason: "ORDER_DRAFT_EXPIRED" };
    } else {
      try { entry = await exchange.enter(intent.side, quantity, intent.clientId, issuedAt, option); }
      catch (error) {
        report({ event: "order_entry_unknown", ...context(intent), ...detailedError(error) });
        const outcome = result(intent, protectedStatus(intent, "pending"));
        await logExecution(intent, outcome, "submission", { issuedAt, option });
        return outcome;
      }
    }
    // The recovery task can query a filled order using its persisted client ID.
    // Give the stop request priority over persisting any post-trade receipt.
    if (entry.state === "rejected") await rememberEntry(intent, entry);
    // The timer may take over after this deadline. Keep both submit paths
    // in the same window when reconciling fills and placing protection.
    const until = intent.openingUntil + retryMs;
    entry = await reconcileEntry(intent, entry, until);
    const outcome = await settle(intent, entry, true, until);
    if (entry.state !== "rejected") await rememberEntry(intent, entry);
    report({ event: "order_execution_completed", ...context(intent), entry: entry.state,
      executedQty: entry.executedQty, protection: outcome.protection.state });
    await logExecution(intent, outcome, "submission", quoteExpired ? undefined : { issuedAt, option });
    return outcome;
  }
  return {
    ready,
    submit: (draft: ProtectedDraft) => submit(draft.plan, draft.expiresAt, draft),
    submitAutomatic: (plan: OrderPlan, deadline: number, beforeEntry?: (quote: Quote, option: OrderOption) => Promise<void>) =>
      submit(plan, plan.expiresAt, undefined, deadline, beforeEntry),
    async inspect(intent: Intent) {
      const closed = await store.read(`${path(intent)}/closed.json`);
      const cached = await knownOrder(intent);
      if (cached?.state === "rejected") return result(intent, protectedStatus(intent, "not_required"), cached);
      const finalState = object(closed) && (closed.state === "closed" || closed.state === "not_required") ? closed.state : undefined;
      if (finalState && cached) return result(intent, protectedStatus(intent, finalState), cached);
      if (intent.apiKeyHash !== credentials) return { ...result(intent, protectedStatus(intent, "attention")), lookupUnavailable: true };
      try {
        const [entry, stop, target] = await Promise.all([exchange.findEntry(intent.kind, intent.clientId), findLeg(intent, "stop"), findLeg(intent, "target")]);
        const active = stop === "NEW" && target === "NEW" && (intent.kind === "market" || entry !== null && hasFinalFill(entry));
        const state = finalState ?? (active ? "active" : Number(entry?.executedQty) > 0 ? "attention" : "pending");
        return result(intent, protectedStatus(intent, state, stop, target), entry ?? cached);
      } catch (error) {
        report({ event: "order_protection_lookup_failed", ...context(intent), ...detailedError(error) });
        return { ...result(intent, protectedStatus(intent, finalState ?? "attention"), cached), lookupUnavailable: true };
      }
    },
    async recover() {
      // Keep recovering outstanding obligations even when new entries are disabled.
      await store.assertAtomicWrites();
      const intent = await store.read(activePath);
      if (intent !== null && (!isProtectedIntent(intent) || intent.apiKeyHash !== credentials)) {
        throw new AppError("ORDER_RECOVERY_STATE", "存在旧版或与当前交易密钥不匹配的活跃委托。", 409);
      }
      if (intent !== null && await store.read(`${path(intent)}/closed.json`)) {
        throw new AppError("ORDER_RECOVERY_RELEASE", "上次交易已结束但 OSS 锁仍存在，请核对后清理。", 409);
      }
      if (intent === null || now() < intent.openingUntil + retryMs) {
        await store.write(heartbeatPath, { at: now(), apiKeyHash: credentials });
        return { recovered: false };
      }
      const slot = Math.floor(now() / recoverySlotMs);
      const until = (slot + 1) * recoverySlotMs;
      if (until - now() < 25000 || !await store.create(`${path(intent)}/recover-${slot}.json`, { at: now() })) {
        return { recovered: false, ...context(intent), reason: "recovery_slot_busy" };
      }
      const reserved = await store.read(`${path(intent)}/intent.json`);
      if (reserved === null) {
        await release(intent, "not_required");
        if (intent.decisionSource === "deterministic") await tradeResults?.logOutcome(intent.analysisId, "terminal", {
          finalStatus: "not_executed", reason: "entry_never_reserved",
        });
        return { recovered: true, ...context(intent), reason: "entry_never_reserved" };
      }
      if (!isProtectedIntent(reserved) || (Object.keys(intent) as (keyof Intent)[]).some(key => intent[key] !== reserved[key])) {
        throw new AppError("ORDER_RECOVERY_STATE", "恢复队列与确认的订单计划不一致。", 409);
      }
      const cached = await knownOrder(intent);
      let entry = cached ?? await exchange.findEntry(intent.kind, intent.clientId);
      if (!entry) {
        report({ event: "order_entry_unresolved", ...context(intent) });
        return { recovered: false, ...context(intent), reason: "entry_unknown" };
      }
      entry = await reconcileEntry(intent, entry, until);
      const outcome = await settle(intent, entry, false, until);
      if (!cached) await rememberEntry(intent, entry);
      await store.write(heartbeatPath, { at: now(), apiKeyHash: credentials });
      if (!cached || outcome.protection.state === "closed" || outcome.protection.state === "not_required") {
        await logExecution(intent, outcome, "recovery");
      }
      return { recovered: true, ...outcome };
    },
  };
}
