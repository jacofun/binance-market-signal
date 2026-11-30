import { createServer, type IncomingMessage } from "node:http";
import { randomUUID } from "node:crypto";
import { AppError, exceptionChain, publicError } from "./errors.js";
import { gatewayClaims, TOKEN_HEADER } from "./auth.js";
import { loadConfig, type Config, type Env } from "./config.js";
import { INTERVAL_MS, RestMarketDataProvider } from "./market.js";
import { WebSocketMarketDataProvider } from "./websocket-market.js";
import { analyze, type AnalysisStage, type Model } from "./analysis.js";
import type { MarketDataProvider, Snapshot, Style } from "./types.js";
import { SOURCE_COMMIT } from "./version.js";
import { loadOrderConfig, makeOrderPermit, orderSubject, storeOrderReference, validateRecoveryTimer, type OrderConfig } from "./order-auth.js";
import { makeOrderStore } from "./order-oss.js";
import { makeOrderExchange } from "./order-binance.js";
import { makeProtectedExecution } from "./order-execution.js";
import { makeOrders } from "./orders.js";
import { makeScanHistory } from "./scan-history.js";
import { ENTRY_RECHECK_TRIGGER, runEntryRecheck, validateEntryRecheckTimer } from "./entry-wait.js";
import { exportScanDecisions } from "./scan-export.js";
import { makeTradeResultLog, readTradeSettlement } from "./trade-result-log.js";
import { loadAnalysisArchiveConfig } from "./oss-config.js";
import { drainTradeReconciliation, queueHistoricalReconciliation, RECONCILE_TRIGGER, validateReconciliationTimer } from "./trade-reconciliation.js";
import { analysisIdPattern, attachAutomaticScanArchive, AUTO_ANALYSIS_TRIGGER, readAutomaticScanRows,
  readLinkedAnalysisArchive, readLinkedExecution, runAutoAnalysis, validateAutoAnalysisTimer, type AutomaticStrategy } from "./auto-analysis.js";

const ORIGINS = new Set(["https://yanxiao.me", "https://www.yanxiao.me"]);
const ALLOWED_HEADERS = new Set(["x-jwt-token", "content-type", "accept"]);
const ANALYSIS_PATHS = new Set(["/", "/analyze", "/trade/api/signal", "/trade/api/signal/analyze"]);
const ORDER_PATHS = new Set(["/orders", "/trade/api/signal/orders"]);
const SCAN_PATHS = new Set(["/scans", "/trade/api/signal/scans"]);
const HEALTH_PATHS = new Set(["/", "/health", "/trade/api/signal", "/trade/api/signal/health"]);
const DEFAULT_FC_HOST = /\.(?:fcapp\.run|aliyuncs\.com)(?:\.)?(?::\d+)?$/i;
async function body(req: IncomingMessage, ramProbe = false): Promise<Record<string, unknown>> {
  const type = req.headers["content-type"] || "";
  if (!/^application\/json(?:\s*;|$)/i.test(type) && !(ramProbe && /^application\/octet-stream(?:\s*;|$)/i.test(type))) throw new AppError("UNSUPPORTED_MEDIA_TYPE", "请使用 application/json。", 415);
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
  } catch (error) { throw new AppError("INVALID_REQUEST", "请求体必须为 JSON 对象。", 400, undefined, undefined, { cause: error }); }
}
function health() { return { status: "ok", service: "binance-market-signal", codeVersion: SOURCE_COMMIT, nodeMajor: Number(process.versions.node.split(".")[0]) }; }
export function makeServer({ env = process.env, provider, model, now = Date.now, logger = console, orderFetch = fetch, analysisFetch = fetch,
  entryRecheckPause, automaticStrategy }: {
  env?: Env; provider?: MarketDataProvider; model?: Model; now?: () => number;
  logger?: Pick<Console, "info" | "error">; orderFetch?: typeof fetch; analysisFetch?: typeof fetch;
  entryRecheckPause?: (ms: number) => Promise<boolean>; automaticStrategy?: AutomaticStrategy;
} = {}) {
  let config: Config | undefined;
  let orderConfig: OrderConfig | undefined;
  const ordersConfig = () => orderConfig ??= loadOrderConfig(env);
  let market = provider;
  const getMarket = (settings: Config) => market ||= settings.mode === "websocket" ?
    new WebSocketMarketDataProvider(settings) : new RestMarketDataProvider(settings);
  let active = false;
  const cooldowns = new Map<string, number>();
  const server = createServer(async (req, res) => {
    const requestId = randomUUID();
    const tradeResults = makeTradeResultLog(env, now, analysisFetch, requestId, event => logger.error(JSON.stringify(event)));
    const startedAt = now();
    const trace: { stage: "request" | AnalysisStage; symbol?: string; style?: Style } = { stage: "request" };
    const origin = req.headers.origin;
    const cors = origin && ORIGINS.has(origin) ? { "Access-Control-Allow-Origin": origin } : {};
    const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Request-Id": requestId, Vary: "Origin", ...cors };
    const send = (status: number, value: unknown, extra: Record<string, string> = {}) => {
      if (!res.destroyed && !res.writableEnded) { res.writeHead(status, { ...headers, ...extra }); res.end(value === null ? "" : JSON.stringify(value)); }
    };
    let isOrder = false;
    let scanAction: "list" | "analysis" | "execution" | "export" | undefined;
    let archiveId: string | undefined;
    let orderAction: string | undefined;
    let acquired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = new AbortController();
    let cancellation: "client_disconnected" | "request_deadline" | undefined;
    const cancel = (reason: typeof cancellation) => {
      cancellation ??= reason;
      abort.abort();
    };
    const disconnected = () => { if (!res.writableEnded) cancel("client_disconnected"); };
    try {
      const url = new URL(req.url || "/", "http://localhost");
      const path = url.pathname.length > 1 ? url.pathname.replace(/\/$/, "") : url.pathname;
      isOrder = ORDER_PATHS.has(path);
      if (SCAN_PATHS.has(path)) scanAction = "list";
      if (url.search) throw new AppError("INVALID_REQUEST", "接口不接受查询参数。", 400);
      if (HEALTH_PATHS.has(path) && (req.method === "GET" || req.method === "HEAD")) { send(200, req.method === "HEAD" ? null : health()); return; }
      if (!isOrder && !scanAction && !ANALYSIS_PATHS.has(path) && path !== "/invoke") throw new AppError("NOT_FOUND", "接口不存在。", 404);
      if (req.method === "OPTIONS") {
        if (!origin || !ORIGINS.has(origin) || req.headers["access-control-request-method"] !== "POST" ||
          String(req.headers["access-control-request-headers"] || "").split(",").filter(Boolean).some(v => !ALLOWED_HEADERS.has(v.trim().toLowerCase()))) {
          throw new AppError("CORS_FORBIDDEN", "不允许此跨域预检请求。", 403);
        }
        send(204, null, { "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": `${TOKEN_HEADER}, Content-Type, Accept` }); return;
      }
      if (req.method !== "POST") throw new AppError("METHOD_NOT_ALLOWED", isOrder ? "订单接口仅支持 POST。" : scanAction ? "扫描记录接口仅支持 POST。" : "分析接口仅支持 POST。", 405);
      if (origin && !ORIGINS.has(origin)) throw new AppError("CORS_FORBIDDEN", "来源不受信任。", 403);
      // A harmless RAM-invoked boot probe. No model/market configuration is read.
      // The ordinary HTTP /health endpoint serves the same minimal information.
      if ((path === "/" || path === "/invoke") && req.headers["x-fc-request-id"] && !req.headers[TOKEN_HEADER.toLowerCase()]) {
        const input = await body(req, true);
        if (Object.keys(input).length === 1 && input.action === "health") { send(200, health()); return; }
        // FC reserves x-fc-* headers and marks event invocations as /invoke.
        const timerEvent = path === "/invoke" && !origin && req.headers["x-fc-control-path"] === "/invoke";
        if (timerEvent && input.triggerName === RECONCILE_TRIGGER) {
          isOrder = true;
          orderAction = "reconcile";
          validateReconciliationTimer(input, now());
          const settings = ordersConfig();
          const deadline = startedAt + 95000;
          const market = new RestMarketDataProvider(loadConfig({ ...env, MARKET_DATA_MODE: "rest", USE_DETERMINISTIC_MODELS: "true" }),
            analysisFetch, now, settings.base);
          const result = await drainTradeReconciliation({ store: makeOrderStore(settings, now, orderFetch),
            archive: makeOrderStore(loadAnalysisArchiveConfig(env), now, analysisFetch, "SCAN"),
            apiKey: settings.apiKey, exchange: makeOrderExchange(settings, now, orderFetch), now, deadline,
            markPath: (entry, exit) => market.holdingMarkPriceExtremes("BTCUSDT", entry, exit,
              AbortSignal.timeout(Math.max(1, Math.min(18000, deadline - now() - 7000)))),
            report: event => logger.info(JSON.stringify({ requestId, ...event })) });
          logger.info(JSON.stringify({ event: "market_trades_reconciled", requestId, ...result }));
          send(200, { requestId, ...result }); return;
        }
        if (timerEvent && input.action === "reconcile-trade-results" && Object.keys(input).length === 2) {
          isOrder = true;
          orderAction = "reconcile_backfill";
          const settings = ordersConfig();
          const records = await queueHistoricalReconciliation(makeOrderStore(settings, now, orderFetch), settings.apiKey, input.analysisIds, now());
          send(200, { requestId, records }); return;
        }
        if (timerEvent && input.triggerName === AUTO_ANALYSIS_TRIGGER) {
          const triggeredAt = validateAutoAnalysisTimer(input, now());
          const result = await runAutoAnalysis(requestId, triggeredAt, {
            env, now, logger, request: analysisFetch, orderRequest: orderFetch, strategy: automaticStrategy,
            deadline: startedAt + 105_000,
            orderDeadline: startedAt + 115_000,
            acquire: () => {
              if (active) return undefined;
              active = true;
              return () => { active = false; };
            },
          });
          const { m1Trigger, ...outcome } = { m1Trigger: undefined, ...result };
          logger.info(JSON.stringify({ event: "market_auto_analysis_run", requestId, ...outcome,
            m1Triggered: m1Trigger?.triggered, m1Score: m1Trigger?.score, elapsedMs: now() - startedAt }));
          send(200, { requestId, ...result }); return;
        }
        if (timerEvent && input.triggerName === "market-order-protection") {
          isOrder = true;
          orderAction = "recover";
          validateRecoveryTimer(input, now());
          const settings = ordersConfig();
          const execution = makeProtectedExecution(settings, makeOrderStore(settings, now, orderFetch),
            makeOrderExchange(settings, now, orderFetch), now, event => logger.info(JSON.stringify({ requestId, ...event })), tradeResults);
          const result = await execution.recover();
          logger.info(JSON.stringify({ event: "order_protection_recovery", requestId, ...result }));
          send(200, { requestId, ...result }); return;
        }
        if (timerEvent && input.triggerName === ENTRY_RECHECK_TRIGGER) {
          isOrder = true;
          orderAction = "entry_recheck";
          const triggeredAt = validateEntryRecheckTimer(input, now());
          const result = await runEntryRecheck({ env, now, request: analysisFetch, orderRequest: orderFetch,
            pollUntil: triggeredAt + INTERVAL_MS["1m"], deadline: startedAt + 110_000, pause: entryRecheckPause,
            tradeResults, report: event => logger.info(JSON.stringify({ requestId, ...event })) });
          logger.info(JSON.stringify({ event: "market_entry_rechecked", requestId, ...result }));
          send(200, { requestId, ...result }); return;
        }
        throw new AppError("UNAUTHORIZED", "分析请求需要 X-JWT-Token。", 401);
      }
      if (path === "/invoke") throw new AppError("NOT_FOUND", "接口不存在。", 404);
      // The gateway routes HTTP using Host and forwards the original request.
      // Default FC URLs may be anonymous, so business routes use the JWT domain.
      if (DEFAULT_FC_HOST.test(req.headers.host || "")) {
        throw new AppError("CUSTOM_DOMAIN_REQUIRED", "请使用启用 JWT 的 FC 自定义域名。", 403);
      }
      if (req.rawHeaders.filter((_, i) => i % 2 === 0 && req.rawHeaders[i]!.toLowerCase() === TOKEN_HEADER.toLowerCase()).length !== 1) {
        throw new AppError("UNAUTHORIZED", "请提供唯一的 X-JWT-Token。", 401);
      }
      const token = req.headers[TOKEN_HEADER.toLowerCase()] as string;
      if (isOrder) {
        const settings = ordersConfig();
        const input = await body(req);
        if (input.action === "preview" || input.action === "submit" || input.action === "status" || input.action === "demo-plan") orderAction = input.action;
        const orders = makeOrders(settings, makeOrderStore(settings, now, orderFetch), makeOrderExchange(settings, now, orderFetch),
          now, event => logger.info(JSON.stringify({ requestId, ...event })), tradeResults,
          id => readTradeSettlement(makeOrderStore(loadAnalysisArchiveConfig(env), now, analysisFetch, "SCAN"), id));
        const result = await orders(input, token);
        send(200, { requestId, ...result });
        return;
      }
      const claims = gatewayClaims(token, Math.floor(now() / 1000));
      const { sub } = claims;
      const input = await body(req);
      if (scanAction === "list") {
        if (input.action === "export") {
          scanAction = "export";
          if (claims.scope !== "trading:sync") throw new AppError("UNAUTHORIZED", "请通过站点所有者会话导出扫描记录。", 401);
          const result = await exportScanDecisions(env, now, analysisFetch, input);
          logger.info(JSON.stringify({ event: "market_scan_exported", requestId, exportId: result.exportId, count: result.count,
            skippedCount: result.skippedCount }));
          send(200, { requestId, ...result }); return;
        }
        if (input.action === "analysis" || input.action === "execution") {
          scanAction = input.action;
          if (claims.scope !== "trading:sync") throw new AppError("UNAUTHORIZED", "请通过站点所有者会话获取分析归档凭证。", 401);
          const { analysisId, scanId } = input;
          if (Object.keys(input).length !== 3 || typeof analysisId !== "string" || !analysisIdPattern.test(analysisId) ||
            typeof scanId !== "string" || !analysisIdPattern.test(scanId)) {
            throw new AppError("INVALID_REQUEST", "分析编号或扫描编号无效。", 400);
          }
          archiveId = analysisId;
          if (scanAction === "execution") {
            const execution = await readLinkedExecution(env, now, analysisFetch, scanId, analysisId);
            send(200, { requestId, execution }); return;
          }
          const result = await readLinkedAnalysisArchive(env, now, analysisFetch, scanId, analysisId);
          send(200, { requestId, result }); return;
        }
        if (input.version === 5 && claims.scope !== "trading:sync") {
          throw new AppError("UNAUTHORIZED", "请通过站点所有者会话读取扫描记录。", 401);
        }
        const result = await makeScanHistory(env, now, analysisFetch, {
          read: (from, to) => readAutomaticScanRows(env, now, analysisFetch, from, to, input.version === 4 || input.version === 5, input.version === 5),
          attachArchive: row => attachAutomaticScanArchive(env, now, analysisFetch, row),
        }).list(input);
        send(200, { requestId, ...result }); return;
      }
      if (Object.keys(input).some(k => !["symbol", "style"].includes(k)) || typeof input.symbol !== "string" ||
        (input.style !== undefined && !["trend", "reversal", "neutral"].includes(String(input.style)))) {
        throw new AppError("INVALID_REQUEST", "只接受 symbol 和可选 style（trend/reversal/neutral）。", 400);
      }
      config ||= loadConfig(env);
      if (!config.symbols.includes(input.symbol)) throw new AppError("SYMBOL_NOT_ALLOWED", "交易对不在 SIGNAL_ALLOWED_SYMBOLS 中。", 400);
      trace.symbol = input.symbol;
      trace.style = (input.style || "trend") as Style;
      if (active) throw new AppError("BUSY", "实例正在分析，请稍后重新获取行情。", 429, 5);
      const previous = cooldowns.get(sub);
      if (previous !== undefined && now() - previous < config.cooldownMs) throw new AppError("COOLDOWN", "请稍后重新获取行情。", 429, Math.ceil((config.cooldownMs - now() + previous) / 1000));
      active = true; acquired = true;
      if (cooldowns.size >= 64) cooldowns.delete(cooldowns.keys().next().value!);
      cooldowns.set(sub, now());
      req.on("aborted", disconnected); res.on("close", disconnected);
      timer = setTimeout(() => cancel("request_deadline"), config.requestTimeoutMs); timer.unref();
      let snapshot: Snapshot | undefined;
      const result = await analyze(config, getMarket(config), trace.symbol, trace.style, abort.signal, model, now,
        stage => { trace.stage = stage; }, input => { snapshot = input; });
      let orderPermit: string | undefined;
      if (result.decisionSource === "deterministic" && (env.SIGNAL_ORDER_MODE === "demo" || env.SIGNAL_ORDER_MODE === "live") &&
          result.symbol === "BTCUSDT" && result.opportunity.direction && (result.status === "candidate" || result.status === "watch")) {
        try {
          const settings = ordersConfig();
          const owner = orderSubject(token, settings, "trading:sync", now());
          const plan = makeOrderPermit(result, owner, now());
          if (plan) orderPermit = await storeOrderReference(makeOrderStore(settings, now, orderFetch), settings, "research", plan);
        } catch (error) {
          logger.info(JSON.stringify({ event: "order_permit_unavailable", requestId,
            code: error instanceof AppError ? error.code : "INTERNAL_ERROR",
            configurationField: error instanceof AppError ? error.configurationField : undefined,
            ...(error instanceof AppError ? error.upstream : {}),
          }));
        }
      }
      if (result.decisionSource === "deterministic" && snapshot) {
        await Promise.all([tradeResults.logDecision(result, snapshot, { source: "manual", orderPermitIssued: !!orderPermit }),
          !orderPermit && tradeResults.logOutcome(result.analysisId, "analysis", {
            finalStatus: result.status === "expired" ? "expired" : "not_executed",
            reason: result.decision.reasons[0]?.code ?? "no_order_permit",
          })]);
      }
      send(200, { requestId, ...result, ...(orderPermit ? { orderPermit } : {}) });
      logger.info(JSON.stringify({ event: "analysis_completed", requestId, analysisId: result.analysisId,
        symbol: trace.symbol, style: trace.style, status: result.status, codeVersion: SOURCE_COMMIT,
        decisionSource: result.decisionSource, deterministicMs: result.timing.deterministicMs,
        modelStatus: result.decision.modelStatus, modelDirection: result.decision.modelDirection,
        decisionReasons: result.decision.reasons.map(reason => reason.code),
        marketMs: result.timing.marketMs, modelMs: result.timing.modelMs, verificationMs: result.timing.verificationMs, totalMs: result.timing.totalMs,
      }));
    } catch (error) {
      const safe = abort.signal.aborted ? new AppError("REQUEST_TIMEOUT", "分析已取消或超时，请重新获取行情。", 504) : publicError(error);
      send(safe.status, { requestId, error: { code: safe.code, message: safe.message, ...safe.upstream } }, safe.retryAfter ? { "Retry-After": String(safe.retryAfter) } : {});
      const original = error instanceof AppError ? error : undefined;
      if (scanAction) {
        logger.error(JSON.stringify({ event: "market_scan_request_failed", requestId, action: scanAction, code: safe.code,
          analysisId: archiveId, httpStatus: safe.status, elapsedMs: now() - startedAt, configurationField: original?.configurationField,
          ...original?.upstream, exception: exceptionChain(error) }));
        return;
      }
      if (isOrder) {
        logger.error(JSON.stringify({ event: "order_request_failed", requestId, action: orderAction, code: safe.code,
          httpStatus: safe.status, elapsedMs: now() - startedAt, configurationField: original?.configurationField,
          ...original?.upstream, exception: exceptionChain(error) }));
        return;
      }
      logger.error(JSON.stringify({ event: "analysis_failed", requestId, ...trace,
        stage: original?.validation ? "proposal_validation" : trace.stage,
        codeVersion: SOURCE_COMMIT, elapsedMs: now() - startedAt, code: safe.code, httpStatus: safe.status, cancellation,
        ...original?.upstream, validation: original?.validation, marketEndpoint: original?.marketEndpoint,
        marketHttpStatus: original?.marketHttpStatus, exception: exceptionChain(error),
      }));
    } finally {
      clearTimeout(timer); req.off("aborted", disconnected); res.off("close", disconnected);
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
  // Only an explicitly enabled continuous worker starts background subscriptions.
  // Ordinary FC startup is lightweight and does not require model secrets for health.
  const worker = process.env.MARKET_DATA_MODE === "websocket"
    ? new WebSocketMarketDataProvider(loadConfig(process.env)) : undefined;
  const server = makeServer({ provider: worker });
  server.listen(port, "0.0.0.0", () => console.info(JSON.stringify({ event: "server_started", port, codeVersion: SOURCE_COMMIT })));
  const shutdown = () => {
    server.close(); server.closeIdleConnections();
    setTimeout(() => process.exit(0), 10000).unref();
  };
  process.once("SIGTERM", shutdown); process.once("SIGINT", shutdown);
  return server;
}
