import type { Env } from "./config.js";
import { AppError } from "./errors.js";
import { loadOssConfig } from "./oss-config.js";

export const ORDER_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const LIVE_SPOT_BASE = "https://api.binance.com";

export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function executionRequested(env: Env): boolean {
  return env.SIGNAL_ORDER_EXECUTE === "true" && env.SIGNAL_AUTO_ORDER_EXECUTE === "true";
}

export interface OrderConfig extends ReturnType<typeof loadOssConfig> {
  mode: "live";
  executionEnabled: boolean;
  base: string;
  apiKey: string;
  apiSecret: string;
  prefix: string;
}

export function loadOrderConfig(env: Env): OrderConfig {
  const bad = (field: string) => new AppError("ORDER_CONFIGURATION", `请检查订单环境变量 ${field}。`, 503,
    undefined, undefined, { configurationField: field });
  if (env.SIGNAL_ORDER_MODE !== "live") throw bad("SIGNAL_ORDER_MODE");
  const base = env.BINANCE_BASE_URL?.trim().replace(/\/$/, "");
  if (base !== LIVE_SPOT_BASE) throw bad("BINANCE_BASE_URL");
  const required = (field: string, pattern: RegExp) => {
    const value = env[field]?.trim() || "";
    if (!pattern.test(value)) throw bad(field);
    return value;
  };
  const prefix = env.SIGNAL_ORDER_OSS_PREFIX?.trim() || "private/market-signal-orders/v1";
  if (!/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+){0,7}$/.test(prefix) || prefix.length > 180) throw bad("SIGNAL_ORDER_OSS_PREFIX");
  return {
    ...loadOssConfig(env, "ORDER"),
    mode: "live",
    executionEnabled: executionRequested(env),
    base,
    prefix: `${prefix}/live`,
    apiKey: required("BINANCE_API_KEY", /^[A-Za-z0-9_-]{16,200}$/),
    apiSecret: required("BINANCE_API_SECRET", /^[A-Za-z0-9_-]{16,200}$/),
  };
}
