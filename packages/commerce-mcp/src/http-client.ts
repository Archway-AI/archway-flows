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

export async function boundedHttpFetch(
  provider: ProviderName,
  url: string,
  init: {
    readonly method: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  },
  ctx: ToolCallContext,
): Promise<BoundedHttpResponse> {
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(ctx.timeoutMs)]);
  let response: Response;
  try {
    response = await ctx.fetchImpl(url, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      redirect: 'error',
      signal,
    });
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
      throw new CommerceMcpError('UPSTREAM_TIMEOUT', `${provider} request timed out`, { provider });
    }
    throw new CommerceMcpError('UPSTREAM_NETWORK_ERROR', `${provider} network request failed`, { provider });
  }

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
      if (signal.aborted) {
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
