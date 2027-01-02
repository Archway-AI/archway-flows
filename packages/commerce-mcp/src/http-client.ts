import { MAX_OPAQUE_CURSOR_BYTES } from '@archwayai/flows-extensions';
import { CommerceMcpError, type ProviderName, type ToolCallContext } from './types.js';

const MIN_SAFE_INTEGER_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function isJsonWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

/**
 * Pure zero-dependency RFC 8259 JSON parser that quotes integer literals
 * outside `Number.MIN_SAFE_INTEGER..Number.MAX_SAFE_INTEGER` before calling
 * `JSON.parse`, preserving exact 64-bit IDs as strings without altering
 * strings, floats, scientific notation, booleans, null, or safe integers.
 */
export function parseJsonPreservingUnsafeIds(rawText: string): unknown {
  const len = rawText.length;
  let out = '';
  let lastCopied = 0;
  let i = 0;
  let prevNonWs = '';

  while (i < len) {
    const ch = rawText.charCodeAt(i);

    if (isJsonWhitespace(ch)) {
      i += 1;
      continue;
    }

    if (ch === 0x22 /* " */) {
      i += 1;
      while (i < len) {
        const s = rawText.charCodeAt(i);
        if (s === 0x5c /* \ */) {
          i += 2;
          continue;
        }
        if (s === 0x22 /* " */) {
          i += 1;
          break;
        }
        i += 1;
      }
      prevNonWs = '"';
      continue;
    }

    if (ch === 0x2d /* - */ || isAsciiDigit(ch)) {
      const start = i;
      const validPrev = prevNonWs === '' || prevNonWs === ':' || prevNonWs === '[' || prevNonWs === ',';
      const isNeg = ch === 0x2d;
      if (isNeg) i += 1;

      const digitsStart = i;
      if (i < len && isAsciiDigit(rawText.charCodeAt(i))) {
        const firstDigit = rawText.charCodeAt(i);
        i += 1;
        let leadingZeroInvalid = false;
        if (firstDigit === 0x30 /* 0 */) {
          if (i < len && isAsciiDigit(rawText.charCodeAt(i))) {
            leadingZeroInvalid = true;
            while (i < len && isAsciiDigit(rawText.charCodeAt(i))) i += 1;
          }
        } else {
          while (i < len && isAsciiDigit(rawText.charCodeAt(i))) i += 1;
        }
        const digitsEnd = i;
        let isFloatOrExp = false;
        if (i < len && rawText.charCodeAt(i) === 0x2e /* . */) {
          isFloatOrExp = true;
          i += 1;
          while (i < len && isAsciiDigit(rawText.charCodeAt(i))) i += 1;
        }
        if (i < len && (rawText.charCodeAt(i) === 0x65 /* e */ || rawText.charCodeAt(i) === 0x45 /* E */)) {
          isFloatOrExp = true;
          i += 1;
          if (i < len && (rawText.charCodeAt(i) === 0x2b /* + */ || rawText.charCodeAt(i) === 0x2d /* - */)) {
            i += 1;
          }
          while (i < len && isAsciiDigit(rawText.charCodeAt(i))) i += 1;
        }

        const digitCount = digitsEnd - digitsStart;
        if (validPrev && !leadingZeroInvalid && !isFloatOrExp && digitCount >= 16) {
          const immediateOk =
            i === len ||
            isJsonWhitespace(rawText.charCodeAt(i)) ||
            rawText.charCodeAt(i) === 0x2c /* , */ ||
            rawText.charCodeAt(i) === 0x7d /* } */ ||
            rawText.charCodeAt(i) === 0x5d /* ] */;
          let lookahead = i;
          while (lookahead < len && isJsonWhitespace(rawText.charCodeAt(lookahead))) {
            lookahead += 1;
          }
          const nextNonWs = lookahead < len ? rawText[lookahead]! : '';
          const validNext =
            immediateOk && (nextNonWs === '' || nextNonWs === ',' || nextNonWs === '}' || nextNonWs === ']');

          if (validNext) {
            const token = rawText.slice(start, i);
            const big = BigInt(token);
            if (big < MIN_SAFE_INTEGER_BIGINT || big > MAX_SAFE_INTEGER_BIGINT) {
              out += `${rawText.slice(lastCopied, start)}"${token}"`;
              lastCopied = i;
            }
          }
        }
        prevNonWs = '0';
      } else {
        prevNonWs = '-';
      }
      continue;
    }

    prevNonWs = rawText[i]!;
    i += 1;
  }

  const rewritten = lastCopied === 0 ? rawText : out + rawText.slice(lastCopied);
  return JSON.parse(rewritten) as unknown;
}

export interface BoundedHttpResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Headers;
  readonly text: string;
  readonly json: unknown;
}

export interface HttpRetryOptions {
  readonly safeToRetry: boolean;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly nowMs?: () => number;
  readonly monotonicNowMs?: () => number;
  readonly random?: () => number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const DEFAULT_RETRY_MAX_ATTEMPTS = 3;
const MAX_ALLOWED_RETRY_ATTEMPTS = 5;
const DEFAULT_RETRY_BASE_DELAY_MS = 100;
const MAX_RETRY_BASE_DELAY_MS = 10_000;
const RETRYABLE_SERVER_STATUSES = new Set([502, 503, 504]);

/**
 * Parse RFC 7231 / RFC 9110 `Retry-After` header into milliseconds relative to `nowMs`.
 * Accepts non-negative delta-seconds (integer or decimal) or an HTTP-date string.
 */
export function parseRetryAfterMs(headerValue: string | null | undefined, nowMs = Date.now()): number | undefined {
  if (typeof headerValue !== 'string') return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return Math.ceil(seconds * 1000);
  }
  const parsedEpochMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedEpochMs)) return undefined;
  return Math.max(0, Math.ceil(parsedEpochMs - nowMs));
}

export function sleepWithAbortSignal(
  ms: number,
  signal: AbortSignal,
  provider: ProviderName,
  action = 'retry backoff',
): Promise<void> {
  if (ms <= 0) {
    if (signal.aborted) {
      return Promise.reject(new CommerceMcpError('UPSTREAM_TIMEOUT', `${provider} ${action} aborted`, { provider }));
    }
    return Promise.resolve();
  }
  if (signal.aborted) {
    return Promise.reject(new CommerceMcpError('UPSTREAM_TIMEOUT', `${provider} ${action} aborted`, { provider }));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new CommerceMcpError('UPSTREAM_TIMEOUT', `${provider} ${action} aborted`, { provider }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function computeExponentialBackoffMs(attempt: number, baseDelayMs: number, random: () => number): number {
  const raw = baseDelayMs * (2 ** Math.max(0, attempt - 1));
  const jitterFactor = 0.5 + 0.5 * Math.min(1, Math.max(0, random()));
  return Math.floor(raw * jitterFactor);
}

async function readBoundedResponseBody(
  provider: ProviderName,
  response: Response,
  ctx: ToolCallContext,
  activeSignal: AbortSignal,
): Promise<{ readonly text: string; readonly json: unknown }> {
  const contentLength = response.headers.get('content-length');
  if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > ctx.maxResponseBytes) {
    await response.body?.cancel().catch(() => {});
    throw new CommerceMcpError('RESPONSE_TOO_LARGE', `${provider} response exceeded byte limit`, {
      provider,
      status: response.status,
    });
  }

  let text = '';
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        total += part.value.byteLength;
        if (total > ctx.maxResponseBytes) {
          await reader.cancel().catch(() => {});
          throw new CommerceMcpError('RESPONSE_TOO_LARGE', `${provider} response exceeded byte limit`, {
            provider,
            status: response.status,
          });
        }
        chunks.push(part.value);
      }
      text = Buffer.concat(chunks).toString('utf8');
    } catch (error) {
      if (error instanceof CommerceMcpError) throw error;
      if (activeSignal.aborted) {
        throw new CommerceMcpError('UPSTREAM_TIMEOUT', `${provider} response timed out`, { provider });
      }
      throw new CommerceMcpError('UPSTREAM_NETWORK_ERROR', `${provider} response stream failed`, { provider });
    } finally {
      reader.releaseLock();
    }
  }

  let json: unknown = undefined;
  if (text.trim()) {
    try {
      json = parseJsonPreservingUnsafeIds(text);
    } catch {
      json = undefined;
    }
  }

  return { text, json };
}

export async function boundedHttpFetch(
  provider: ProviderName,
  url: string,
  init: {
    readonly method: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
    readonly retry?: HttpRetryOptions;
  },
  ctx: ToolCallContext,
): Promise<BoundedHttpResponse> {
  const method = init.method.toUpperCase();
  const safeToRetry = init.retry?.safeToRetry ?? (method === 'GET' || method === 'HEAD');
  const maxAttempts = safeToRetry
    ? Math.max(1, Math.min(Math.trunc(init.retry?.maxAttempts ?? DEFAULT_RETRY_MAX_ATTEMPTS), MAX_ALLOWED_RETRY_ATTEMPTS))
    : 1;
  const baseDelayMs = Math.max(
    0,
    Math.min(Math.trunc(init.retry?.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS), MAX_RETRY_BASE_DELAY_MS),
  );
  const wallClockNowMs = init.retry?.nowMs ?? (() => Date.now());
  const monotonicNowMs = init.retry?.monotonicNowMs ?? init.retry?.nowMs ?? (() => performance.now());
  const random = init.retry?.random ?? Math.random;
  const sleep = init.retry?.sleep ?? ((ms: number, signal: AbortSignal) => sleepWithAbortSignal(ms, signal, provider));

  const startMs = monotonicNowMs();
  const deadlineMs = startMs + ctx.timeoutMs;

  let response!: Response;
  let activeSignal!: AbortSignal;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (ctx.signal.aborted) {
      throw new CommerceMcpError('UPSTREAM_TIMEOUT', `${provider} request timed out`, { provider });
    }
    const remainingBudgetMs = deadlineMs - monotonicNowMs();
    if (remainingBudgetMs <= 0) {
      throw new CommerceMcpError('UPSTREAM_TIMEOUT', `${provider} request timed out`, { provider });
    }

    const attemptSignal = AbortSignal.any([
      ctx.signal,
      AbortSignal.timeout(Math.max(1, Math.ceil(remainingBudgetMs))),
    ]);
    activeSignal = attemptSignal;

    let fetched: Response;
    try {
      fetched = await ctx.fetchImpl(url, {
        method: init.method,
        headers: init.headers,
        body: init.body,
        redirect: 'error',
        signal: attemptSignal,
      });
    } catch (error) {
      if (ctx.signal.aborted || attemptSignal.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
        throw new CommerceMcpError('UPSTREAM_TIMEOUT', `${provider} request timed out`, { provider });
      }
      if (safeToRetry && attempt < maxAttempts) {
        const delayMs = computeExponentialBackoffMs(attempt, baseDelayMs, random);
        const budgetLeft = deadlineMs - monotonicNowMs();
        if (delayMs < budgetLeft) {
          await sleep(delayMs, attemptSignal);
          continue;
        }
      }
      throw new CommerceMcpError('UPSTREAM_NETWORK_ERROR', `${provider} network request failed`, { provider });
    }

    if (fetched.status === 429) {
      const retryAfterMs = parseRetryAfterMs(fetched.headers.get('retry-after'), wallClockNowMs());
      const budgetLeft = deadlineMs - monotonicNowMs();
      if (retryAfterMs !== undefined && retryAfterMs >= budgetLeft) {
        const { json: responseJson } = await readBoundedResponseBody(provider, fetched, ctx, attemptSignal);
        throw new CommerceMcpError(
          'UPSTREAM_RATE_LIMITED',
          `${provider} rate limited (HTTP 429; Retry-After ${retryAfterMs}ms exceeds timeout budget)`,
          { provider, status: 429, retryAfterMs, ...(responseJson !== undefined ? { responseJson } : {}) },
        );
      }
      if (safeToRetry && attempt < maxAttempts) {
        const delayMs = retryAfterMs !== undefined
          ? retryAfterMs
          : computeExponentialBackoffMs(attempt, baseDelayMs, random);
        if (delayMs >= budgetLeft) {
          const { json: responseJson } = await readBoundedResponseBody(provider, fetched, ctx, attemptSignal);
          throw new CommerceMcpError(
            'UPSTREAM_RATE_LIMITED',
            `${provider} rate limited (HTTP 429; backoff ${delayMs}ms exceeds timeout budget)`,
            { provider, status: 429, retryAfterMs: delayMs, ...(responseJson !== undefined ? { responseJson } : {}) },
          );
        }
        await fetched.body?.cancel().catch(() => {});
        await sleep(delayMs, attemptSignal);
        continue;
      }
      const { json: responseJson } = await readBoundedResponseBody(provider, fetched, ctx, attemptSignal);
      throw new CommerceMcpError(
        'UPSTREAM_RATE_LIMITED',
        `${provider} rate limited (HTTP 429)`,
        {
          provider,
          status: 429,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          ...(responseJson !== undefined ? { responseJson } : {}),
        },
      );
    }

    if (safeToRetry && attempt < maxAttempts && RETRYABLE_SERVER_STATUSES.has(fetched.status)) {
      const retryAfterMs = parseRetryAfterMs(fetched.headers.get('retry-after'), wallClockNowMs());
      const budgetLeft = deadlineMs - monotonicNowMs();
      const delayMs = retryAfterMs !== undefined
        ? retryAfterMs
        : computeExponentialBackoffMs(attempt, baseDelayMs, random);
      if (delayMs < budgetLeft) {
        await fetched.body?.cancel().catch(() => {});
        await sleep(delayMs, attemptSignal);
        continue;
      }
    }

    response = fetched;
    break;
  }

  const { text, json } = await readBoundedResponseBody(provider, response, ctx, activeSignal);

  return {
    status: response.status,
    ok: response.ok,
    headers: response.headers,
    text,
    json,
  };
}

export function assertUpstreamOk(provider: ProviderName, response: BoundedHttpResponse, action: string): void {
  if (response.ok) return;
  throw new CommerceMcpError(
    'UPSTREAM_HTTP_ERROR',
    `${provider} ${action} failed with HTTP ${response.status}`,
    { provider, status: response.status },
  );
}

const MAX_PERCENT_DECODE_PASSES = 8;

function decodePercentBytesOnce(input: string): string {
  return input.replace(/%([0-9a-fA-F]{2})/g, (_match, hex: string) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
}

export function encodeSafePathSegment(
  provider: ProviderName,
  paramName: string,
  value: unknown,
): string {
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new CommerceMcpError('INVALID_ARGUMENTS', `Path parameter "${paramName}" must be a string`, {
      provider,
    });
  }
  const raw = String(value).trim();
  if (!raw) {
    throw new CommerceMcpError('INVALID_ARGUMENTS', `Path parameter "${paramName}" must not be empty`, {
      provider,
    });
  }
  let candidate = raw;
  for (let pass = 0; pass <= MAX_PERCENT_DECODE_PASSES; pass += 1) {
    const trimmed = candidate.trim();
    if (
      candidate === '.' ||
      candidate === '..' ||
      trimmed === '.' ||
      trimmed === '..' ||
      candidate.includes('/') ||
      candidate.includes('\\') ||
      candidate.includes('?') ||
      candidate.includes('#') ||
      /[\x00-\x1f\x7f]/.test(candidate)
    ) {
      throw new CommerceMcpError(
        'INVALID_ARGUMENTS',
        `Path parameter "${paramName}" contains forbidden path traversal or control characters`,
        { provider },
      );
    }
    const decoded = decodePercentBytesOnce(candidate);
    if (decoded === candidate) break;
    if (pass === MAX_PERCENT_DECODE_PASSES) {
      throw new CommerceMcpError(
        'INVALID_ARGUMENTS',
        `Path parameter "${paramName}" contains excessive percent-encoding`,
        { provider },
      );
    }
    candidate = decoded;
  }
  return encodeURIComponent(raw);
}

export { MAX_OPAQUE_CURSOR_BYTES };
export const MAX_OPAQUE_CURSOR_LENGTH = MAX_OPAQUE_CURSOR_BYTES;

export function assertOpaqueCursorLength(
  provider: ProviderName,
  fieldName: string,
  token: string | undefined,
  status?: number,
): string | undefined {
  if (token === undefined) return undefined;
  if (Buffer.byteLength(token, 'utf8') > MAX_OPAQUE_CURSOR_BYTES) {
    throw new CommerceMcpError(
      'UPSTREAM_ERROR',
      `${provider} ${fieldName} exceeded maximum length of ${MAX_OPAQUE_CURSOR_BYTES} UTF-8 bytes`,
      { provider, ...(status !== undefined ? { status } : {}) },
    );
  }
  return token;
}

export function assertOpaqueCursorInputLength(
  provider: ProviderName,
  fieldName: string,
  token: string | undefined,
): string | undefined {
  if (token === undefined) return undefined;
  if (Buffer.byteLength(token, 'utf8') > MAX_OPAQUE_CURSOR_BYTES) {
    throw new CommerceMcpError(
      'INVALID_ARGUMENTS',
      `${provider} ${fieldName} exceeded maximum length of ${MAX_OPAQUE_CURSOR_BYTES} UTF-8 bytes`,
      { provider },
    );
  }
  return token;
}

export function assertUrlWithinBase(provider: ProviderName, baseUrl: string, resolvedUrl: URL): void {
  const base = new URL(baseUrl);
  if (resolvedUrl.origin !== base.origin) {
    throw new CommerceMcpError('INVALID_ARGUMENTS', `${provider} request URL escaped configured origin`, {
      provider,
    });
  }
  const basePathNoSlash = base.pathname.replace(/\/+$/, '');
  if (
    basePathNoSlash.length > 0 &&
    resolvedUrl.pathname !== basePathNoSlash &&
    !resolvedUrl.pathname.startsWith(`${basePathNoSlash}/`)
  ) {
    throw new CommerceMcpError('INVALID_ARGUMENTS', `${provider} request URL escaped configured base path`, {
      provider,
    });
  }
}
