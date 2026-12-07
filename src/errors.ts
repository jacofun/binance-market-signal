export interface UpstreamDetails {
  upstreamStatus?: number;
  upstreamCode?: string;
  upstreamRequestId?: string;
}

interface ErrorOptionsForLogs extends ErrorOptions {
  configurationField?: string;
  marketEndpoint?: string;
  marketHttpStatus?: number;
}

export class AppError extends Error {
  configurationField?: string;
  marketEndpoint?: string;
  marketHttpStatus?: number;

  constructor(public code: string, message: string, public status = 400, public retryAfter?: number,
    public upstream?: UpstreamDetails, options?: ErrorOptionsForLogs) {
    super(message, options);
    this.name = "AppError";
    this.configurationField = options?.configurationField;
    this.marketEndpoint = options?.marketEndpoint;
    this.marketHttpStatus = options?.marketHttpStatus;
  }
}

const nativeErrorNames = new Set(["Error", "TypeError", "SyntaxError", "RangeError", "ReferenceError", "AggregateError", "AbortError", "TimeoutError"]);
const nativeErrorCodes = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENETUNREACH", "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_ABORTED",
  "UND_ERR_RESPONSE_CONTENT_LENGTH_MISMATCH", "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "SELF_SIGNED_CERT_IN_CHAIN", "DEPTH_ZERO_SELF_SIGNED_CERT", "ERR_TLS_CERT_ALTNAME_INVALID", "ABORT_ERR",
]);
const frameModules = "analysis|auth|auto-analysis|config|errors|http|locked-tight-gate|market|order-auth|order-binance|order-oss|oss-config|rv-cache|server|spot-rebalance|trade-result-log";

export function exceptionChain(error: unknown) {
  const chain: { name: string; code?: string; frames?: string[] }[] = [];
  const seen = new Set<Error>();
  const framePattern = new RegExp(`\\/build\\/((?:${frameModules})\\.js:\\d{1,7}:\\d{1,5})\\)?$`);
  while (error instanceof Error && !seen.has(error) && chain.length < 4) {
    seen.add(error);
    const rawCode = (error as NodeJS.ErrnoException).code;
    const code = error instanceof AppError ? error.code : rawCode && nativeErrorCodes.has(rawCode) ? rawCode : undefined;
    const frames = (typeof error.stack === "string" ? error.stack : "").split("\n").slice(1, 20).flatMap(line => {
      if (!/^\s+at /.test(line)) return [];
      const match = framePattern.exec(line);
      return match ? [match[1]!] : [];
    }).slice(0, 4);
    chain.push({
      name: error instanceof AppError ? "AppError" : nativeErrorNames.has(error.name) ? error.name : "Error",
      ...(code ? { code } : {}), ...(frames.length ? { frames } : {}),
    });
    error = error.cause;
  }
  return chain.length ? chain : [{ name: "NonErrorThrown" }];
}

export function publicError(error: unknown): AppError {
  return error instanceof AppError ? error : new AppError("INTERNAL_ERROR", "服务内部错误，请使用 requestId 检查函数日志。", 500);
}
