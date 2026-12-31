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
