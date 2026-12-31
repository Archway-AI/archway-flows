import { timingSafeEqual } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { checkSameOriginRequest } from './request-guard';
import {
  BODY_READ_TIMEOUT_MS,
  FORWARDED_CLIENT_HEADER,
  FORWARDED_CLIENT_SIGNATURE_HEADER,
  MAX_REQUEST_BYTES,
  MAX_UPSTREAM_BYTES,
  clientAddress,
  createSlidingWindowLimiter,
  declaredLengthExceeds,
  forwardedIpSecretConfig,
  forwardedIpSecretReady,
  isSingleTenantLoopbackProxyAllowed,
  projectMetadata,
  projectSubmitRequest,
  projectSubmitResponse,
  readBoundedBytes,
  signForwardedClient,
  trustedClientIp,
  trustedProxyConfig,
  trustedProxyReady,
} from './public-proxy';
import { CSRF_COOKIE, CSRF_TOKEN_PATTERN, TOKEN_PATTERN, readCookie } from './wave5b-forms';

const UPSTREAM_SEGMENT: Record<string, { get?: string; post?: string; kind: 'form' | 'chat' }> = {
  forms: { get: 'forms', post: 'forms', kind: 'form' },
  chats: { get: 'chats', kind: 'chat' },
  chat: { post: 'chat', kind: 'chat' },
};

const UPSTREAM_TIMEOUT_MS = 20_000;

const BASE_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};

function json(body: unknown, status: number, extra?: Record<string, string>): Response {
  return Response.json(body, { status, headers: { ...BASE_HEADERS, ...(extra ?? {}) } });
}

function unavailable(status = 404): Response {
  return json({ ok: false, error: 'unavailable' }, status);
}

function csrfMatches(headerToken: string, cookieToken: string): boolean {
  if (!CSRF_TOKEN_PATTERN.test(headerToken) || !CSRF_TOKEN_PATTERN.test(cookieToken)) return false;
  return timingSafeEqual(Buffer.from(headerToken), Buffer.from(cookieToken));
}

export interface PublicHandlerOptions {
  bodyTimeoutMs?: number;
  env?: Record<string, string | undefined>;
  nowSec?: () => number;
}

export type PublicRouteContext = { params: Promise<{ kind: string; token: string }> };

export function createPublicHandler(options: PublicHandlerOptions = {}): (request: NextRequest, context: PublicRouteContext) => Promise<Response> {
  const readLimiter = createSlidingWindowLimiter({ limit: 60, windowMs: 60_000 });
  const writeLimiter = createSlidingWindowLimiter({ limit: 20, windowMs: 60_000 });
  const readIpLimiter = createSlidingWindowLimiter({ limit: 120, windowMs: 60_000 });
  const writeIpLimiter = createSlidingWindowLimiter({ limit: 40, windowMs: 60_000 });
  const bodyTimeoutMs = options.bodyTimeoutMs ?? BODY_READ_TIMEOUT_MS;

  return async function handle(request, context) {
    const env = options.env ?? process.env;
    const { kind, token } = await context.params;
    const route = Object.hasOwn(UPSTREAM_SEGMENT, kind) ? UPSTREAM_SEGMENT[kind] : undefined;
    const isPost = request.method === 'POST';
    const upstreamSegment = isPost ? route?.post : route?.get;
    if (!route || !upstreamSegment || !TOKEN_PATTERN.test(token)) return unavailable();

    const proxyConfig = trustedProxyConfig(env);
    const secretConfig = forwardedIpSecretConfig(env);
    const loopbackDirect = isSingleTenantLoopbackProxyAllowed(request.headers, proxyConfig, secretConfig, env);
    if (!loopbackDirect && (!trustedProxyReady(proxyConfig, env) || !forwardedIpSecretReady(secretConfig, env))) return unavailable(503);
    const address = clientAddress(request.headers, proxyConfig);
    const limited = [
      (isPost ? writeIpLimiter : readIpLimiter).check(address),
      (isPost ? writeLimiter : readLimiter).check(`${address}:${token}`),
    ].find(result => !result.allowed) ?? { allowed: true, retryAfterSec: 0 };
    if (!limited.allowed) return json({ ok: false, error: 'rate_limited' }, 429, { 'Retry-After': String(limited.retryAfterSec) });

    if (isPost) {
      const originFailure = checkSameOriginRequest(request.headers, { requireSameOriginHeader: true });
      if (originFailure) return originFailure;
      if (!(request.headers.get('content-type')?.trim().toLowerCase() ?? '').startsWith('application/json')) {
        return json({ ok: false, error: 'unsupported_media_type' }, 415);
      }
      const headerToken = request.headers.get('x-csrf-token')?.trim() ?? '';
      const cookieToken = readCookie(request.headers.get('cookie') ?? '', CSRF_COOKIE) ?? '';
      if (!csrfMatches(headerToken, cookieToken)) return json({ ok: false, error: 'csrf_failed' }, 403);
      if (declaredLengthExceeds(request.headers.get('content-length'), MAX_REQUEST_BYTES)) return json({ ok: false, error: 'payload_too_large' }, 413);
    }

    const apiBase = env.ARCHWAY_FLOWS_API_URL?.trim();
    if (!apiBase) return unavailable(503);
    let base: URL;
    try {
      base = new URL(apiBase);
      if (base.protocol !== 'http:' && base.protocol !== 'https:') return unavailable(503);
    } catch {
      return unavailable(503);
    }

    let body: string | undefined;
    if (isPost) {
      const read = await readBoundedBytes(request.body, MAX_REQUEST_BYTES, bodyTimeoutMs);
      if (!read.ok) {
        return read.reason === 'timeout'
          ? json({ ok: false, error: 'request_timeout' }, 408, { Connection: 'close' })
          : json({ ok: false, error: 'payload_too_large' }, 413);
      }
      const projected = projectSubmitRequest(route.kind, read.bytes);
      if (!projected.ok) {
        return projected.reason === 'malformed'
          ? json({ ok: false, error: 'invalid_json' }, 400)
          : json({ ok: false, error: 'invalid_submission' }, 422);
      }
      body = projected.body;
    }

    const forwardedIp = trustedClientIp(request.headers, proxyConfig);
    const forwardedHeaders: Record<string, string> =
      forwardedIp && secretConfig.kind === 'set'
        ? {
            [FORWARDED_CLIENT_HEADER]: forwardedIp,
            [FORWARDED_CLIENT_SIGNATURE_HEADER]: signForwardedClient(
              forwardedIp,
              secretConfig.secret,
              Math.floor(options.nowSec ? options.nowSec() : Date.now() / 1000),
            ),
          }
        : {};
    const target = `${base.origin}${base.pathname.replace(/\/+$/, '')}/v1/ingress/${upstreamSegment}/${encodeURIComponent(token)}`;
    try {
      const upstream = await fetch(target, {
        method: request.method,
        headers: {
          Accept: 'application/json',
          ...forwardedHeaders,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        redirect: 'manual',
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)]),
        ...(body !== undefined ? { body } : {}),
      });
      const read = await readBoundedBytes(upstream.body, MAX_UPSTREAM_BYTES);
      if (!read.ok) return unavailable(502);
      const text = new TextDecoder().decode(read.bytes);

      if (isPost) {
        const projected = projectSubmitResponse(route.kind, upstream.status, text, upstream.headers.get('retry-after'));
        return json(projected.body, projected.status, projected.retryAfter ? { 'Retry-After': projected.retryAfter } : undefined);
      }

      if (!upstream.ok) {
        if (upstream.status === 429 || upstream.status === 503) {
          const retryAfter = upstream.headers.get('retry-after');
          const extra = retryAfter && /^\d{1,4}$/.test(retryAfter) ? { 'Retry-After': retryAfter } : undefined;
          return upstream.status === 429
            ? json({ ok: false, error: 'rate_limited' }, 429, extra)
            : json({ ok: false, error: 'unavailable' }, 503, extra);
        }
        return unavailable(upstream.status >= 500 ? 502 : 404);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return unavailable(502);
      }
      const metadata = projectMetadata(route.kind, parsed);
      return metadata ? json(metadata, 200) : unavailable();
    } catch {
      return unavailable(502);
    }
  };
}
