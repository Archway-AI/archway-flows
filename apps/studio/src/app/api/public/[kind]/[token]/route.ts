import { NextRequest } from 'next/server';
import { checkSameOriginRequest } from '../../../../../lib/request-guard';
import { CSRF_COOKIE, TOKEN_PATTERN, readCookie } from '../../../../../lib/wave5b-forms';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const UPSTREAM_SEGMENT: Record<string, { get?: string; post?: string }> = {
  forms: { get: 'forms', post: 'forms' },
  chats: { get: 'chats' },
  chat: { post: 'chat' },
};

const MAX_BODY_BYTES = 64 * 1024;

function unavailable(status = 404): Response {
  return Response.json({ ok: false, error: 'unavailable' }, { status, headers: { 'Cache-Control': 'no-store' } });
}

async function handle(request: NextRequest, context: { params: Promise<{ kind: string; token: string }> }): Promise<Response> {
  const { kind, token } = await context.params;
  const route = Object.hasOwn(UPSTREAM_SEGMENT, kind) ? UPSTREAM_SEGMENT[kind] : undefined;
  const isPost = request.method === 'POST';
  const upstreamSegment = isPost ? route?.post : route?.get;
  if (!upstreamSegment || !TOKEN_PATTERN.test(token)) return unavailable();

  if (isPost) {
    const originFailure = checkSameOriginRequest(request.headers, { requireSameOriginHeader: true });
    if (originFailure) return originFailure;
    if (!(request.headers.get('content-type')?.trim().toLowerCase() ?? '').startsWith('application/json')) {
      return Response.json({ ok: false, error: 'unsupported_media_type' }, { status: 415 });
    }
    const headerToken = request.headers.get('x-csrf-token')?.trim() ?? '';
    const cookieToken = readCookie(request.headers.get('cookie') ?? '', CSRF_COOKIE) ?? '';
    if (headerToken.length < 16 || headerToken !== cookieToken) {
      return Response.json({ ok: false, error: 'csrf_failed' }, { status: 403 });
    }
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

  const target = `${base.origin}${base.pathname.replace(/\/+$/, '')}/v1/ingress/${upstreamSegment}/${encodeURIComponent(token)}`;
  let body: ArrayBuffer | undefined;
  if (isPost) {
    body = await request.arrayBuffer();
    if (body.byteLength > MAX_BODY_BYTES) return Response.json({ ok: false, error: 'payload_too_large' }, { status: 413 });
  }
  try {
    const upstream = await fetch(target, {
      method: request.method,
      headers: { Accept: 'application/json', ...(isPost ? { 'Content-Type': 'application/json' } : {}) },
      redirect: 'manual',
      signal: request.signal,
      ...(body !== undefined ? { body } : {}),
    });
    if (upstream.status === 429) return Response.json({ ok: false, error: 'rate_limited' }, { status: 429, headers: { 'Cache-Control': 'no-store' } });
    if (!upstream.ok) return unavailable(upstream.status >= 500 ? 502 : upstream.status === 400 || upstream.status === 422 ? 422 : 404);
    const text = await upstream.text();
    return new Response(text, {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
    });
  } catch {
    return unavailable(502);
  }
}

export const GET = handle;
export const POST = handle;
