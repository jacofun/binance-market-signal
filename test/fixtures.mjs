import { generateKeyPairSync, sign } from "node:crypto";

export const NOW = Date.parse("2026-12-07T00:02:30.000Z");
export const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
export const env = { SIGNAL_COOLDOWN_SECONDS: "0" };
export const silent = { info() {}, error() {} };

export function jwt(delta = {}) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ typ: "JWT", alg: "RS256", kid: "trade-sync-v1" });
  const payload = encode({
    iss: "https://www.yanxiao.me", aud: "binance-trade-sync", scope: "trading:sync", sub: "owner",
    jti: "test-id", iat: Math.floor(NOW / 1000), exp: Math.floor(NOW / 1000) + 120, ...delta,
  });
  const data = `${header}.${payload}`;
  return `Bearer ${data}.${sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url")}`;
}

const DAY = 86_400_000;
export function uptrend(count, lastDay = "2026-12-06", rv) {
  const volf = 0.25 / 0.785;
  const variance = rv ?? (volf * volf) / 365;
  const last = Date.parse(`${lastDay}T00:00:00.000Z`);
  return Array.from({ length: count }, (_, index) => ({
    day: new Date(last - (count - 1 - index) * DAY).toISOString().slice(0, 10),
    close: Math.exp(0.002 * index),
    rv: variance,
  }));
}

export function memoryStore() {
  const files = new Map();
  return {
    files,
    async assertAtomicWrites() {},
    async create(path, value) {
      if (files.has(path)) return false;
      files.set(path, structuredClone(value));
      return true;
    },
    async write(path, value) { files.set(path, structuredClone(value)); },
    async read(path) { return files.has(path) ? structuredClone(files.get(path)) : null; },
    async removeLock(path) { files.delete(path); },
  };
}

export const liveOrderEnv = {
  SIGNAL_ORDER_MODE: "live",
  SIGNAL_ORDER_EXECUTE: "true",
  SIGNAL_AUTO_ORDER_EXECUTE: "true",
  BINANCE_BASE_URL: "https://api.binance.com",
  BINANCE_API_KEY: "a".repeat(32),
  BINANCE_API_SECRET: "b".repeat(32),
  OSS_BUCKET: "signal-bucket",
  OSS_REGION: "cn-hangzhou",
  ACCESS_KEY_ID: "testididid",
  ACCESS_KEY_SECRET: "testsecretvalue1",
};
