import { CommerceMcpError, type ProviderName, type ToolCallContext } from './types.js';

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
      json = JSON.parse(text) as unknown;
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
