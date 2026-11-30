import { AppError } from "./errors.js";
import { minimumM2RewardToRisk } from "./m2-order.js";
import type { OrderConfig, OrderPlan } from "./order-auth.js";

export type OrderKind = "market" | "limit" | "conditional";
export interface Quote {
  mark: string; markTime: number; bid: string; ask: string; bidQty: string; askQty: string; bookTime: number;
}
export interface Grid { min: string; max: string; step: string }
export interface TradingRules {
  kinds: string[]; times: string[]; price: Grid; lot: Grid; marketLot: Grid;
  notional: string; multiplierUp: string; multiplierDown: string;
}
export interface OrderOption {
  kind: OrderKind; price: string; quantity: string; timeInForce?: "IOC"; triggerPrice?: string;
  stopLossPrice: string; takeProfitPrice: string; risk: number; notional: number;
  priceImprovement?: { mark: string; limit: number };
}
export const DECIMAL = /^\d{1,16}(?:\.\d{1,12})?$/;
// Normalize to exchange decimal units to keep filter checks exact.
function units(value: string) {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole + fraction.padEnd(12, "0"));
}
export { units as decimalUnits };
function onGrid(value: string, limits: Grid) {
  if (!DECIMAL.test(value)) return false;
  const v = units(value), min = units(limits.min), max = units(limits.max), step = units(limits.step);
  return v > 0n && (min === 0n || v >= min) && (max === 0n || v <= max) && (step === 0n || v % step === 0n);
}
const decimalUnit = 10n ** 12n;
function leastCommonMultiple(a: bigint, b: bigint) {
  if (b === 0n) return a;
  let x = a, y = b;
  while (y) [x, y] = [y, x % y];
  return a / x * b;
}
function quantityText(value: bigint) {
  const whole = value / decimalUnit;
  const fraction = (value % decimalUnit).toString().padStart(12, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : String(whole);
}
function riskSizedQuantity(price: string, stop: string, budget: number, lots: Grid[], confirmedQuantity?: string) {
  let increment = lots.reduce((largest, lot) => units(lot.min) > largest ? units(lot.min) : largest, 0n);
  if (!increment) increment = units(lots[0]!.step);
  if (!increment || !DECIMAL.test(price) || !DECIMAL.test(stop)) return undefined;
  let distance = units(price) - units(stop);
  if (distance < 0n) distance = -distance;
  if (!distance) return undefined;
  for (const lot of lots) increment = leastCommonMultiple(increment, units(lot.step));
  let cap = units(budget.toFixed(8)) * decimalUnit / distance;
  for (const lot of lots) {
    const max = units(lot.max);
    if (max > 0n && max < cap) cap = max;
  }
  if (confirmedQuantity !== undefined && !DECIMAL.test(confirmedQuantity)) return undefined;
  const quantity = confirmedQuantity === undefined ? cap / increment * increment : units(confirmedQuantity);
  const text = quantityText(quantity);
  // Existing drafts may use a smaller quantity. They must still satisfy the current budget and filters.
  return quantity > 0n && quantity <= cap && lots.every(lot => onGrid(text, lot)) ? text : undefined;
}
function priceText(value: number) {
  return String(value);
}
const allowedDrift = 30;
const drift = (price: number, reference: number) => Math.abs(price - reference) / reference * 10000;
const TYPES: Record<OrderKind, string> = { market: "MARKET", limit: "LIMIT", conditional: "STOP" };

export function demoOrderPrices(direction: OrderPlan["direction"], quote: Quote, rules: TradingRules, config: OrderConfig) {
  const reject = () => new AppError("ORDER_DEMO_PRICE_RANGE", "测试网盘口、价格步长或风险上限不足以生成测试草稿。", 409);
  const tick = Number(rules.price.step);
  const decimals = (rules.price.step.split(".")[1] || "").length;
  const mark = Number(quote.mark);
  const minQty = Math.max(Number(rules.lot.min), Number(rules.marketLot.min), Number(rules.lot.step), Number(rules.marketLot.step));
  const distance = Math.min(mark * 0.0015, config.maxRisk / minQty * 0.75);
  if (tick <= 0 || distance < 4 * tick) throw reject();
  const band = Math.max(1, Math.floor(Math.min(distance / 4, mark * 0.0004) / tick));
  const price = (ticks: number) => Number((ticks * tick).toFixed(decimals));
  const min = price(Math.floor(Math.min(Number(quote.bid), mark) / tick) - band);
  const max = price(Math.ceil(Math.max(Number(quote.ask), mark) / tick) + band);
  const long = direction === "long";
  const entry = Number(long ? quote.ask : quote.bid);
  const lower = price(Math.ceil((entry - distance) / tick));
  const upper = price(Math.floor((entry + distance) / tick));
  if (!(lower < min && max < upper) || !onGrid(priceText(lower), rules.price) || !onGrid(priceText(upper), rules.price)) throw reject();
  return { min, max, stop: long ? lower : upper, target: long ? upper : lower, mark };
}

export function assertQuote(plan: OrderPlan, quote: Quote, now: number) {
  const mark = Number(quote.mark);
  const validRange = plan.direction === "long" ? mark > plan.stop && mark < plan.target : mark < plan.stop && mark > plan.target;
  if (plan.expiresAt <= now) throw new AppError("ORDER_DRAFT_EXPIRED", "机会已过期，请重新分析。", 409);
  const oldestQuoteAge = now - Math.min(quote.markTime, quote.bookTime);
  const newestQuoteLead = Math.max(quote.markTime, quote.bookTime) - now;
  const change = drift(mark, plan.mark);
  const failure = oldestQuoteAge > 5000 ? `最新标记价或盘口报价已过时（${oldestQuoteAge} 毫秒，上限 5000 毫秒）。` :
    newestQuoteLead > 2000 ? `报价时间超前 ${newestQuoteLead} 毫秒，上限 2000 毫秒。` :
    change > allowedDrift ? `标记价从 ${plan.mark} 变为 ${mark}，偏移 ${change.toFixed(2)} 基点，上限 ${allowedDrift} 基点。` :
    !validRange ? `标记价 ${mark} 已触及或越过止损 ${plan.stop} 或首个目标 ${plan.target}。` : undefined;
  if (failure) throw new AppError("ORDER_QUOTE_CHANGED", failure, 409);
}

export function orderOption(kind: OrderKind, plan: OrderPlan, quote: Quote, rules: TradingRules,
  config: OrderConfig, immediate = false, confirmedQuantity?: string): OrderOption | string {
  const buy = plan.direction === "long";
  const mark = Number(quote.mark);
  const higher = Number(quote.ask);
  const lower = Number(quote.bid);
  const bound = buy ? plan.max : plan.min;
  const market = kind === "market";
  const crossing = market || immediate;
  const conditional = kind === "conditional";
  if (crossing && plan.status !== "candidate") return "观望状态仅提供价格条件或回踩限价草稿。";
  const triggerPrice = conditional ? priceText(bound) : undefined;
  const price = crossing ? (buy ? quote.ask : quote.bid) :
    priceText(conditional ? bound : buy ? plan.min : plan.max);
  const reference = Number(price);
  const stopLossPrice = priceText(plan.stop);
  const takeProfitPrice = priceText(plan.target);
  const exitsOnSides = buy ? plan.stop < reference && reference < plan.target : plan.target < reference && reference < plan.stop;
  if (!exitsOnSides) return "止盈和止损须位于预计入场价的两侧，且符合开仓方向。";
  if (!onGrid(stopLossPrice, rules.price) || !onGrid(takeProfitPrice, rules.price)) return "止盈或止损价格不符合交易所价格步长与上下限。";
  if (!rules.kinds.includes(TYPES[kind]) || (!market && !rules.times.includes(immediate ? "IOC" : conditional ? "GTC" : "GTX"))) return "交易所未开放此委托类型。";
  let priceImprovement: OrderOption["priceImprovement"];
  if (reference < plan.min || reference > plan.max) {
    const limit = plan.betterQuoteLimit;
    const favorable = limit !== undefined && Number.isFinite(limit) &&
      (buy ? limit <= reference && reference < plan.min : plan.max < reference && reference <= limit);
    if (!immediate || kind !== "limit" || plan.decisionSource !== "deterministic" || !favorable || drift(reference, mark) > allowedDrift) {
      return `预计入场价格 ${reference} 超出研究入场区 ${plan.min}–${plan.max}。`;
    }
    const riskDistance = Math.abs(reference - plan.stop);
    if (Math.abs(plan.target - reference) + 1e-9 < minimumM2RewardToRisk * riskDistance) {
      return "对手价对应的预计盈亏比低于 1.5R。";
    }
    priceImprovement = { mark: quote.mark, limit };
  }
  if (crossing && (mark < plan.min || mark > plan.max)) return `标记价 ${mark} 超出研究入场区 ${plan.min}–${plan.max}。`;
  if (kind === "limit" && !immediate && (buy ? reference >= higher : reference <= lower)) return "限价已经跨过对手价，无法提交只挂单委托。";
  if (conditional && (triggerPrice !== price || (buy ? Number(triggerPrice) <= mark : Number(triggerPrice) >= mark))) return "标记价格已到达或越过条件触发价。";
  if (!market && !onGrid(price, rules.price)) return "价格不符合交易所步长与上下限。";
  if (!market && (reference > mark * Number(rules.multiplierUp) || reference < mark * Number(rules.multiplierDown))) return "委托价格超过交易所标记价浮动限制。";
  const lots = market ? [rules.lot, rules.marketLot] : [rules.lot];
  const sized = riskSizedQuantity(price, stopLossPrice, config.maxRisk, lots, confirmedQuantity);
  if (!sized) return confirmedQuantity === undefined
    ? `按入场价 ${reference} 和止损 ${plan.stop} 计算，风险预算 ${config.maxRisk} USDT 内没有满足交易所最小数量和步长的开仓量。`
    : `已确认的数量不满足当前风险预算 ${config.maxRisk} USDT 或交易所数量规则，请刷新草稿。`;
  const quantity = Number(sized);
  if (market && Number(buy ? quote.askQty : quote.bidQty) < quantity) return "盘口深度不足或盘口价格已变化。";
  const risk = Math.abs(reference - plan.stop) * quantity;
  const notional = reference * quantity;
  const checkedNotional = market ? mark * quantity : notional;
  if (checkedNotional + 1e-9 < Number(rules.notional)) return `委托名义金额 ${checkedNotional.toFixed(4)} USDT，低于交易所最低要求 ${rules.notional} USDT。`;
  if (risk > config.maxRisk + 1e-9) return `按研究失效价估算的价差风险 ${risk.toFixed(6)} USDT，超过配置上限 ${config.maxRisk} USDT。`;
  return { kind, price, quantity: sized, ...(immediate ? { timeInForce: "IOC" as const } : {}), ...(triggerPrice ? { triggerPrice } : {}),
    ...(priceImprovement ? { priceImprovement } : {}), stopLossPrice, takeProfitPrice, risk, notional };
}
