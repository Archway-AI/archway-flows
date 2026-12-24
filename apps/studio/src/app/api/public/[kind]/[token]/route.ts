import { timingSafeEqual } from 'node:crypto';
import { NextRequest } from 'next/server';
import { checkSameOriginRequest } from '../../../../../lib/request-guard';
import {
  MAX_REQUEST_BYTES,
  MAX_UPSTREAM_BYTES,
  clientAddress,
  createSlidingWindowLimiter,
  declaredLengthExceeds,
  projectMetadata,
  projectSubmitRequest,
  projectSubmitResponse,
  readBoundedBytes,
  trustedClientIp,
  trustedProxyConfig,
} from '../../../../../lib/public-proxy';
import { CSRF_COOKIE, CSRF_TOKEN_PATTERN, TOKEN_PATTERN, readCookie } from '../../../../../lib/wave5b-forms';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const UPSTREAM_SEGMENT: Record<string, { get?: string; post?: string; kind: 'form' | 'chat' }> = {
  forms: { get: 'forms', post: 'forms', kind: 'form' },
  chats: { get: 'chats', kind: 'chat' },
  chat: { post: 'chat', kind: 'chat' },
};

const READ_LIMITER = createSlidingWindowLimiter({ limit: 60, windowMs: 60_000 });
const WRITE_LIMITER = createSlidingWindowLimiter({ limit: 20, windowMs: 60_000 });
const READ_IP_LIMITER = createSlidingWindowLimiter({ limit: 120, windowMs: 60_000 });
const WRITE_IP_LIMITER = createSlidingWindowLimiter({ limit: 40, windowMs: 60_000 });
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

async function handle(request: NextRequest, context: { params: Promise<{ kind: string; token: string }> }): Promise<Response> {
  const { kind, token } = await context.params;
  const route = Object.hasOwn(UPSTREAM_SEGMENT, kind) ? UPSTREAM_SEGMENT[kind] : undefined;
  const isPost = request.method === 'POST';
  const upstreamSegment = isPost ? route?.post : route?.get;
  if (!route || !upstreamSegment || !TOKEN_PATTERN.test(token)) return unavailable();

  const proxyConfig = trustedProxyConfig();
  const address = clientAddress(request.headers, proxyConfig);
  const limited = [
    (isPost ? WRITE_IP_LIMITER : READ_IP_LIMITER).check(address),
    (isPost ? WRITE_LIMITER : READ_LIMITER).check(`${address}:${token}`),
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

  const apiBase = process.env.ARCHWAY_FLOWS_API_URL?.trim();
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
    const bytes = await readBoundedBytes(request.body, MAX_REQUEST_BYTES);
    if (!bytes) return json({ ok: false, error: 'payload_too_large' }, 413);
    const projected = projectSubmitRequest(route.kind, bytes);
    if (!projected.ok) return json({ ok: false, error: 'invalid_submission' }, 422);
    body = projected.body;
  }

  const forwardedIp = trustedClientIp(request.headers, proxyConfig);
  const target = `${base.origin}${base.pathname.replace(/\/+$/, '')}/v1/ingress/${upstreamSegment}/${encodeURIComponent(token)}`;
  try {
    const upstream = await fetch(target, {
      method: request.method,
      headers: {
        Accept: 'application/json',
        ...(forwardedIp ? { 'X-Forwarded-For': forwardedIp, 'X-Real-IP': forwardedIp } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      redirect: 'manual',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)]),
      ...(body !== undefined ? { body } : {}),
    });
    const bytes = await readBoundedBytes(upstream.body, MAX_UPSTREAM_BYTES);
    if (!bytes) return unavailable(502);
    const text = new TextDecoder().decode(bytes);

    if (isPost) {
      const projected = projectSubmitResponse(route.kind, upstream.status, text, upstream.headers.get('retry-after'));
      return json(projected.body, projected.status, projected.retryAfter ? { 'Retry-After': projected.retryAfter } : undefined);
    }

    if (!upstream.ok) return unavailable(upstream.status >= 500 ? 502 : 404);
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
}

export const GET = handle;
export const POST = handle;
