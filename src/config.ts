import { AppError } from "./errors.js";

export type Env = Record<string, string | undefined>;

function integer(env: Env, name: string, fallback: number, min: number, max: number): number {
  const value = env[name]?.trim();
  if (!value) return fallback;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new AppError("INVALID_CONFIGURATION", `${name} 配置无效。`, 503, undefined, undefined, { configurationField: name });
  }
  return parsed;
}

export function loadConfig(env: Env) {
  return {
    symbol: "BTCUSDT" as const,
    binanceTimeoutMs: integer(env, "BINANCE_TIMEOUT_MS", 8000, 1000, 15000),
    requestTimeoutMs: integer(env, "SIGNAL_REQUEST_TIMEOUT_MS", 90000, 5000, 110000),
    cooldownMs: integer(env, "SIGNAL_COOLDOWN_SECONDS", 10, 0, 300) * 1000,
  };
}

export type Config = ReturnType<typeof loadConfig>;
