/** Structured crawl failure taxonomy shared by the scheduler, recovery and diagnostics. */
export const NON_RETRYABLE_CRAWL_ERROR_CODES = new Set([
  // Upstream refusal / business failures must never be retried to bypass throttling.
  'schedule_upstream_rejected',
  'schedule_batch_rejected',
  // Deterministic schema, parsing, selection and input failures.
  'invalid_schema',
  'invalid_flight',
  'invalid_json',
  'unavailable_date',
  'missing_card',
  'missing_airport_option',
  'missing_airport_options',
  'ambiguous_airport_option',
  'invalid_date',
  'invalid_cards',
  'invalid_airports',
  'ambiguous_airport',
  'schedule_invalid_schema',
  'schedule_http_failure',
  // Legacy generic JSON wrapper failures and explicit cancellation are not retried.
  'schedule_query_failed',
  'schedule_query_aborted',
  'schedule_queue_full',
  'CRAWL_VALIDATION_FAILURE',
]);

export const RETRYABLE_CRAWL_ERROR_CODES = new Set([
  'page_closed',
  'page_error',
  'trigger_failure',
  'ambiguous_query',
  'schedule_browser_disconnected',
  'schedule_network_failure',
  'schedule_http_transient',
  'schedule_query_timeout',
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
]);

const SAFE_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_:-]{0,63}$/;

/** Return the original known error code, or fall back to a stable sanitized code. */
export function extractCrawlErrorCode(error: unknown, fallback = 'schedule_query_failed'): string {
  if (error && typeof error === 'object') {
    const raw = (error as { code?: unknown }).code;
    if (typeof raw === 'string' && (NON_RETRYABLE_CRAWL_ERROR_CODES.has(raw) || RETRYABLE_CRAWL_ERROR_CODES.has(raw))) {
      return raw;
    }
    if (typeof raw === 'string' && (raw === 'CRAWL_VALIDATION_FAILURE' || /^SQLITE_CONSTRAINT_[A-Z_]{1,40}$/.test(raw))) {
      return raw;
    }
    const name = (error as { name?: unknown }).name;
    const message = error instanceof Error ? error.message : '';
    if (name === 'TimeoutError' || (name === 'ProtocolError' && /timed out/i.test(message))) return 'schedule_query_timeout';
  }
  if (error instanceof Error) {
    const message = error.message;
    if (NON_RETRYABLE_CRAWL_ERROR_CODES.has(message) || RETRYABLE_CRAWL_ERROR_CODES.has(message)) return message;
    if (message === 'aborted') return 'schedule_query_aborted';
  }
  return fallback;
}

/** Return only a bounded, whitelisted diagnostic code; arbitrary messages are discarded. */
export function safeCrawlErrorCode(error: unknown, fallback = 'crawl_failed'): string {
  if (error && typeof error === 'object') {
    const raw = (error as { code?: unknown }).code;
    if (typeof raw === 'string' && (NON_RETRYABLE_CRAWL_ERROR_CODES.has(raw) || RETRYABLE_CRAWL_ERROR_CODES.has(raw))) {
      return raw;
    }
    if (typeof raw === 'string' && /^SQLITE_CONSTRAINT_[A-Z_]{1,40}$/.test(raw)) return raw;
    if (typeof raw === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(raw)) return raw;
    const name = (error as { name?: unknown }).name;
    const message = error instanceof Error ? error.message : '';
    if (name === 'TimeoutError' || (name === 'ProtocolError' && /timed out/i.test(message))) return 'schedule_query_timeout';
  }
  if (error instanceof Error) {
    const message = error.message;
    if (NON_RETRYABLE_CRAWL_ERROR_CODES.has(message) || RETRYABLE_CRAWL_ERROR_CODES.has(message)) return message;
  }
  return fallback;
}

/** Whether executeDailyTask should spend its single bounded retry on this code. */
export function shouldRetryDailyError(code: string, strategy: 'dom' | 'json'): boolean {
  if (NON_RETRYABLE_CRAWL_ERROR_CODES.has(code)) return false;
  if (RETRYABLE_CRAWL_ERROR_CODES.has(code)) return true;
  // Legacy DOM capture failures are often untyped page errors; keep its existing single retry.
  // JSON failures are conservative: only classified transient failures are retried.
  return strategy === 'dom';
}

/** Strip secrets, URLs and control characters, and bound diagnostic length. */
export function sanitizeDiagnostic(input: unknown, maxLength = 300): string {
  const raw = input instanceof Error ? input.message : typeof input === 'string' ? input : String(input ?? '');
  let text = raw
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]+/gi, '[redacted]')
    .replace(/\b(?:set-cookie|cookie|authorization|token|secret|password|api[_-]?key)\b\s*[:=]?\s*[^\s,;]+/gi, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > maxLength) text = `${text.slice(0, Math.max(0, maxLength - 12))}...[truncated]`;
  return text;
}

export function isSafeStoredErrorCode(value: unknown): value is string {
  return typeof value === 'string' && SAFE_CODE_PATTERN.test(value) && value.length <= 64;
}
