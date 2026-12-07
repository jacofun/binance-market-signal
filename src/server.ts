import { createServer, type IncomingMessage } from "node:http";
import { randomUUID } from "node:crypto";
import { analyze } from "./analysis.js";
import { isRetiredTrigger, runAutoAnalysis, validateAutoAnalysisTimer, AUTO_ANALYSIS_TRIGGER } from "./auto-analysis.js";
import { gatewayClaims, TOKEN_HEADER } from "./auth.js";
import { loadConfig, type Config, type Env } from "./config.js";
import { AppError, exceptionChain, publicError } from "./errors.js";
import { makeRestMarket, type MarketDataProvider } from "./market.js";
import { makeTradeResultLog } from "./trade-result-log.js";
import { SOURCE_COMMIT } from "./version.js";

const ORIGINS = new Set(["https://yanxiao.me", "https://www.yanxiao.me"]);
const ALLOWED_HEADERS = new Set(["x-jwt-token", "content-type", "accept"]);
const ANALYSIS_PATHS = new Set(["/", "/analyze", "/trade/api/signal", "/trade/api/signal/analyze"]);
const HEALTH_PATHS = new Set(["/", "/health", "/trade/api/signal", "/trade/api/signal/health"]);
const DEFAULT_FC_HOST = /\.(?:fcapp\.run|aliyuncs\.com)(?:\.)?(?::\d+)?$/i;

async function body(req: IncomingMessage, ramProbe = false): Promise<Record<string, unknown>> {
  const type = req.headers["content-type"] || "";
  if (!/^application\/json(?:\s*;|$)/i.test(type) && !(ramProbe && /^application\/octet-stream(?:\s*;|$)/i.test(type))) {
    throw new AppError("UNSUPPORTED_MEDIA_TYPE", "请使用 application/json。", 415);
  }
  if (Number(req.headers["content-length"] || 0) > 4096) throw new AppError("BODY_TOO_LARGE", "请求体超过 4 KiB。", 413);
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 4096) throw new AppError("BODY_TOO_LARGE", "请求体超过 4 KiB。", 413);
    chunks.push(chunk);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch (error) {
    throw new AppError("INVALID_REQUEST", "请求体必须为 JSON 对象。", 400, undefined, undefined, { cause: error });
  }
}

function health() {
  return { status: "ok", service: "binance-market-signal", codeVersion: SOURCE_COMMIT, nodeMajor: Number(process.versions.node.split(".")[0]) };
}

export function makeServer({ env = process.env, provider, now = Date.now, logger = console, orderFetch = fetch, analysisFetch = fetch }: {
  env?: Env; provider?: MarketDataProvider; now?: () => number;
  logger?: Pick<Console, "info" | "error">; orderFetch?: typeof fetch; analysisFetch?: typeof fetch;
} = {}) {
  let config: Config | undefined;
  let market = provider;
  const getMarket = (settings: Config) => market ??= makeRestMarket(env, settings, analysisFetch, now);
  let active = false;
  const cooldowns = new Map<string, number>();
  const server = createServer(async (req, res) => {
    const requestId = randomUUID();
    const startedAt = now();
    const origin = req.headers.origin;
    const cors = origin && ORIGINS.has(origin) ? { "Access-Control-Allow-Origin": origin } : {};
    const headers = {
      "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      "X-Request-Id": requestId, Vary: "Origin", ...cors,
    };
    const send = (status: number, value: unknown, extra: Record<string, string> = {}) => {
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(status, { ...headers, ...extra });
        res.end(value === null ? "" : JSON.stringify(value));
      }
    };
    let acquired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = new AbortController();
    let cancellation: "client_disconnected" | "request_deadline" | undefined;
    const cancel = (reason: typeof cancellation) => { cancellation ??= reason; abort.abort(); };
    const disconnected = () => { if (!res.writableEnded) cancel("client_disconnected"); };
    try {
      const url = new URL(req.url || "/", "http://localhost");
      const path = url.pathname.length > 1 ? url.pathname.replace(/\/$/, "") : url.pathname;
      if (url.search) throw new AppError("INVALID_REQUEST", "接口不接受查询参数。", 400);
      if (HEALTH_PATHS.has(path) && (req.method === "GET" || req.method === "HEAD")) {
        send(200, req.method === "HEAD" ? null : health());
        return;
      }
      if (!ANALYSIS_PATHS.has(path) && path !== "/invoke") throw new AppError("NOT_FOUND", "接口不存在。", 404);
      if (req.method === "OPTIONS") {
        if (!origin || !ORIGINS.has(origin) || req.headers["access-control-request-method"] !== "POST" ||
          String(req.headers["access-control-request-headers"] || "").split(",").filter(Boolean)
            .some(value => !ALLOWED_HEADERS.has(value.trim().toLowerCase()))) {
          throw new AppError("CORS_FORBIDDEN", "不允许此跨域预检请求。", 403);
        }
        send(204, null, { "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": `${TOKEN_HEADER}, Content-Type, Accept` });
        return;
      }
      if (req.method !== "POST") throw new AppError("METHOD_NOT_ALLOWED", "分析接口仅支持 POST。", 405);
      if (origin && !ORIGINS.has(origin)) throw new AppError("CORS_FORBIDDEN", "来源不受信任。", 403);
      if ((path === "/" || path === "/invoke") && req.headers["x-fc-request-id"] && !req.headers[TOKEN_HEADER.toLowerCase()]) {
        const input = await body(req, true);
        if (Object.keys(input).length === 1 && input.action === "health") { send(200, health()); return; }
        const timerEvent = path === "/invoke" && !origin && req.headers["x-fc-control-path"] === "/invoke";
        if (timerEvent && isRetiredTrigger(input.triggerName)) {
          logger.info(JSON.stringify({ event: "retired_trigger", requestId, triggerName: input.triggerName }));
          send(200, { requestId, status: "retired" });
          return;
        }
        if (timerEvent && input.triggerName === AUTO_ANALYSIS_TRIGGER) {
          const triggeredAt = validateAutoAnalysisTimer(input, now());
          const result = await runAutoAnalysis(requestId, triggeredAt, {
            env, now, logger, request: analysisFetch, orderRequest: orderFetch,
            deadline: startedAt + 105_000, market: provider,
            acquire: () => {
              if (active) return undefined;
              active = true;
              return () => { active = false; };
            },
          });
          logger.info(JSON.stringify({ event: "market_auto_analysis_run", requestId, ...result, elapsedMs: now() - startedAt }));
          send(200, { requestId, ...result });
          return;
        }
        throw new AppError("UNAUTHORIZED", "分析请求需要 X-JWT-Token。", 401);
      }
      if (path === "/invoke") throw new AppError("NOT_FOUND", "接口不存在。", 404);
      if (DEFAULT_FC_HOST.test(req.headers.host || "")) throw new AppError("CUSTOM_DOMAIN_REQUIRED", "请使用启用 JWT 的 FC 自定义域名。", 403);
      if (req.rawHeaders.filter((_, index) => index % 2 === 0 && req.rawHeaders[index]!.toLowerCase() === TOKEN_HEADER.toLowerCase()).length !== 1) {
        throw new AppError("UNAUTHORIZED", "请提供唯一的 X-JWT-Token。", 401);
      }
      const token = req.headers[TOKEN_HEADER.toLowerCase()] as string;
      const claims = gatewayClaims(token, Math.floor(now() / 1000));
      const input = await body(req);
      if (Object.keys(input).some(key => key !== "symbol" && key !== "style") || input.symbol !== "BTCUSDT") {
        throw new AppError("INVALID_REQUEST", "只接受 BTCUSDT 现货。style 会被忽略。", 400);
      }
      config ??= loadConfig(env);
      if (active) throw new AppError("BUSY", "实例正在分析，请稍后重新获取行情。", 429, 5);
      const previous = cooldowns.get(claims.sub);
      if (previous !== undefined && now() - previous < config.cooldownMs) {
        throw new AppError("COOLDOWN", "请稍后重新获取行情。", 429, Math.ceil((config.cooldownMs - now() + previous) / 1000));
      }
      active = true;
      acquired = true;
      if (cooldowns.size >= 64) cooldowns.delete(cooldowns.keys().next().value!);
      cooldowns.set(claims.sub, now());
      req.on("aborted", disconnected);
      res.on("close", disconnected);
      timer = setTimeout(() => cancel("request_deadline"), config.requestTimeoutMs);
      timer.unref();
      const result = await analyze(getMarket(config), abort.signal, now);
      await makeTradeResultLog(env, now, analysisFetch, requestId, event => logger.error(JSON.stringify(event)))
        .logDecision(result, "manual");
      send(200, { requestId, ...result });
      logger.info(JSON.stringify({
        event: "analysis_completed", requestId, analysisId: result.analysisId, symbol: result.symbol, status: result.status,
        codeVersion: SOURCE_COMMIT, targetPos: result.lockedDecision.targetPos, executeWeight: result.lockedDecision.executeWeight,
        gateOn: result.lockedDecision.gateOn, reason: result.lockedDecision.reason, totalMs: result.timing.totalMs,
      }));
    } catch (error) {
      const safe = abort.signal.aborted ? new AppError("REQUEST_TIMEOUT", "分析已取消或超时，请重新获取行情。", 504) : publicError(error);
      send(safe.status, { requestId, error: { code: safe.code, message: safe.message, ...safe.upstream } },
        safe.retryAfter ? { "Retry-After": String(safe.retryAfter) } : {});
      const original = error instanceof AppError ? error : undefined;
      logger.error(JSON.stringify({
        event: "analysis_failed", requestId, codeVersion: SOURCE_COMMIT, elapsedMs: now() - startedAt, code: safe.code,
        httpStatus: safe.status, cancellation, configurationField: original?.configurationField,
        marketEndpoint: original?.marketEndpoint, marketHttpStatus: original?.marketHttpStatus,
        ...(original?.upstream ?? {}), exception: exceptionChain(error),
      }));
    } finally {
      clearTimeout(timer);
      req.off("aborted", disconnected);
      res.off("close", disconnected);
      if (acquired) active = false;
    }
  });
  server.requestTimeout = 120000;
  server.headersTimeout = 15000;
  server.keepAliveTimeout = 0;
  server.timeout = 0;
  server.maxHeadersCount = 64;
  server.on("close", () => market?.close());
  return server;
}

export function startServer() {
  const port = Number(process.env.PORT || "9000");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT is invalid");
  const server = makeServer();
  server.listen(port, "0.0.0.0", () => console.info(JSON.stringify({ event: "server_started", port, codeVersion: SOURCE_COMMIT })));
  const shutdown = () => {
    server.close();
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 10000).unref();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  return server;
}
