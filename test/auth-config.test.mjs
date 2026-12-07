import test from "node:test";
import assert from "node:assert/strict";
import { gatewayClaims } from "../build/auth.js";
import { loadConfig } from "../build/config.js";
import { executionRequested, loadOrderConfig } from "../build/order-auth.js";
import { env, jwt, liveOrderEnv, NOW } from "./fixtures.mjs";

test("FC-only authorizer accepts the existing shared sync ticket without JWT environment settings", () => {
  assert.equal(gatewayClaims(jwt(), Math.floor(NOW / 1000)).sub, "owner");
  assert.equal(gatewayClaims(jwt({ aud: "shared-domain", scope: "trading:sync" }), Math.floor(NOW / 1000)).sub, "owner");
  for (const value of [undefined, "Basic abc", "Bearer malformed", jwt() + ", extra", jwt({ sub: "" }), jwt({ exp: Math.floor(NOW / 1000) })]) {
    assert.throws(() => gatewayClaims(value, Math.floor(NOW / 1000)), { code: "UNAUTHORIZED" });
  }
});

test("timeouts stay bounded and locked strategy parameters are not environment knobs", () => {
  assert.equal(loadConfig(env).symbol, "BTCUSDT");
  assert.equal(loadConfig({}).binanceTimeoutMs, 8000);
  assert.equal(loadConfig({}).requestTimeoutMs, 90000);
  assert.equal(loadConfig({}).cooldownMs, 10_000);
  assert.throws(() => loadConfig({ BINANCE_TIMEOUT_MS: "999999" }), { code: "INVALID_CONFIGURATION", configurationField: "BINANCE_TIMEOUT_MS" });
  assert.throws(() => loadConfig({ SIGNAL_REQUEST_TIMEOUT_MS: "1000" }), { code: "INVALID_CONFIGURATION" });
  assert.throws(() => loadConfig({ SIGNAL_COOLDOWN_SECONDS: "999" }), { code: "INVALID_CONFIGURATION" });
  const ignored = loadConfig({ DASHSCOPE_API_KEY: "secret", SIGNAL_ALLOWED_SYMBOLS: "ETHUSDT", LOCKED_TARGET_VOL: "0.9", MARKET_DATA_MODE: "websocket" });
  assert.equal(ignored.symbol, "BTCUSDT");
  assert.equal(ignored.binanceTimeoutMs, 8000);
});

test("live execution accepts only Binance spot and stays off unless both execute flags are true", () => {
  assert.equal(executionRequested({}), false);
  assert.equal(executionRequested({ SIGNAL_ORDER_EXECUTE: "true" }), false);
  assert.equal(executionRequested({ SIGNAL_AUTO_ORDER_EXECUTE: "true" }), false);
  assert.equal(executionRequested(liveOrderEnv), true);
  const config = loadOrderConfig(liveOrderEnv);
  assert.equal(config.base, "https://api.binance.com");
  assert.equal(config.mode, "live");
  assert.equal(config.executionEnabled, true);
  assert.throws(() => loadOrderConfig({ ...liveOrderEnv, SIGNAL_ORDER_MODE: "demo", BINANCE_BASE_URL: "https://demo-fapi.binance.com" }),
    { code: "ORDER_CONFIGURATION", configurationField: "SIGNAL_ORDER_MODE" });
  assert.throws(() => loadOrderConfig({ ...liveOrderEnv, BINANCE_BASE_URL: "https://fapi.binance.com" }),
    { code: "ORDER_CONFIGURATION", configurationField: "BINANCE_BASE_URL" });
  assert.throws(() => loadOrderConfig({ ...liveOrderEnv, BINANCE_BASE_URL: "https://testnet.binancefuture.com" }),
    { code: "ORDER_CONFIGURATION", configurationField: "BINANCE_BASE_URL" });
});
