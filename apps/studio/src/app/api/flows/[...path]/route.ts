import { NextRequest } from 'next/server';
import {
  consoleSessionScope,
  readConsoleSessionDetailed,
  readConsoleSignInEnvConfig,
} from '../../../../lib/console-session';
import { checkSameOriginRequest } from '../../../../lib/request-guard';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const SAFE_SEGMENT = /^[A-Za-z0-9_.:-]{1,128}$/;

function isAllowedUpstreamRoute(method: string, segments: readonly string[]): boolean {
  if (segments.length < 2 || segments[0] !== 'v1') return false;
  if (segments.some(seg => !SAFE_SEGMENT.test(seg) || seg === '.' || seg.includes('..'))) return false;
  const [, resource, id, sub, tail] = segments;
  if (resource === 'flows') {
    if (segments.length === 2) return method === 'GET' || method === 'POST';
    if (segments.length === 3 && id === 'overlaps') return method === 'GET';
    if (segments.length === 3 && id) return method === 'GET' || method === 'PATCH' || method === 'DELETE';
    if (segments.length === 4 && id && sub === 'runs') return method === 'POST';
    if (segments.length === 4 && id && sub === 'analytics') return method === 'GET';
    if (segments.length === 4 && id && sub === 'audit') return method === 'POST';
    if (segments.length === 4 && id && sub === 'versions') return method === 'GET' || method === 'POST';
    if (segments.length === 4 && id && (sub === 'observed-schemas' || sub === 'recent-events')) return method === 'GET';
    if (segments.length === 4 && id && (sub === 'publish' || sub === 'simulate' || sub === 'test-step' || sub === 'shadow-replay')) return method === 'POST';
    if (segments.length === 4 && id && (sub === 'webhook-token' || sub === 'form-token' || sub === 'chat-token' || sub === 'email-token')) return method === 'POST';
    if (segments.length === 4 && id && sub === 'vendor-webhooks') return method === 'GET' || method === 'POST';
    if (segments.length === 5 && id && sub === 'vendor-webhooks' && tail === 'reconcile') return method === 'POST';
    if (segments.length === 5 && id && sub === 'pin-data' && tail) return method === 'PUT' || method === 'DELETE';
    return false;
  }
  if (resource === 'webhook-providers' && segments.length === 2) return method === 'GET';
  if (resource === 'blobs') {
    if (segments.length === 2) return method === 'POST';
    if (segments.length === 3 && id) return method === 'GET';
    return false;
  }
  if (resource === 'runs') {
    if (segments.length === 2) return method === 'GET';
    if (segments.length === 3 && (id === 'bulk-retry' || id === 'bulk-cancel')) return method === 'POST';
    if (segments.length === 3 && id) return method === 'GET';
    if (segments.length === 4 && id && (sub === 'steps' || sub === 'stream' || sub === 'bundle')) return method === 'GET';
    if (segments.length === 4 && id && (sub === 'replay' || sub === 'cancel' || sub === 'human-input' || sub === 'human-input-token')) return method === 'POST';
    if (segments.length === 5 && id && sub === 'reconciliation' && tail === 'resolve') return method === 'POST';
    return false;
  }
  if (resource === 'connectors' && segments.length === 2) return method === 'GET';
  if (resource === 'recipes' && id === 'shopify') {
    if (segments.length === 3) return method === 'GET' || method === 'POST';
    if (segments.length === 5 && sub && tail === 'install') return method === 'POST';
    return false;
  }
  if (resource === 'audit' && segments.length === 3 && id === 'export') return method === 'GET';
  if (resource === 'copilot' && segments.length === 3 && id === 'draft') return method === 'POST';
  if (resource === 'extensions' && segments.length === 2) return method === 'GET';
  if (resource === 'connect' && segments.length === 3 && id === 'tools') return method === 'GET';
  if (resource === 'connect' && id === 'bindings') {
    if (segments.length === 3) return method === 'GET';
    if (segments.length === 4) return method === 'PUT' || method === 'DELETE';
    if (segments.length === 5 && tail === 'test') return method === 'POST';
    return false;
  }
  if (resource === 'config' && segments.length === 3) {
    if (id === 'export') return method === 'GET';
    if (id === 'plan' || id === 'apply') return method === 'POST';
  }
  if (resource === 'quotas' && segments.length === 2) return method === 'GET' || method === 'PUT';
  if (resource === 'usage' && segments.length === 2) return method === 'GET';
  return false;
}

async function proxyRequest(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  const incomingAuth = request.headers.get('authorization')?.trim();
  const hasCallerBearer = Boolean(incomingAuth?.toLowerCase().startsWith('bearer '));
  const singleTenantFallback = process.env.ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY === '1';
  const isStateChanging = request.method !== 'GET' && request.method !== 'HEAD';
  const requireSameOriginHeader = isStateChanging || !hasCallerBearer;

  let consoleConfig;
  try {
    consoleConfig = readConsoleSignInEnvConfig();
  } catch {
    return Response.json({ ok: false, error: 'console_auth_misconfigured' }, { status: 500 });
  }

  const expectedOrigin = consoleConfig ? new URL(consoleConfig.redirectUri).origin : undefined;
  const originFailure = checkSameOriginRequest(request.headers, {
    requireSameOriginHeader,
    expectedOrigin,
  });
  if (originFailure) return originFailure;

  if (request.method === 'POST' || request.method === 'PUT' || request.method === 'PATCH') {
    const ct = request.headers.get('content-type')?.trim().toLowerCase() ?? '';
    if (!ct.startsWith('application/json')) {
      return Response.json({ ok: false, error: 'unsupported_media_type' }, { status: 415 });
    }
  }

  const apiBase = process.env.ARCHWAY_FLOWS_API_URL?.trim();
  if (!apiBase) {
    return Response.json({ ok: false, error: 'flows_api_not_configured' }, { status: 503 });
  }
  let upstreamOrigin: URL;
  try {
    upstreamOrigin = new URL(apiBase);
    if (upstreamOrigin.protocol !== 'http:' && upstreamOrigin.protocol !== 'https:') {
      return Response.json({ ok: false, error: 'invalid_flows_api_url' }, { status: 500 });
    }
  } catch {
    return Response.json({ ok: false, error: 'invalid_flows_api_url' }, { status: 500 });
  }

  const { path } = await context.params;
  if (!Array.isArray(path) || !isAllowedUpstreamRoute(request.method, path)) {
    return Response.json({ ok: false, error: 'forbidden_proxy_route' }, { status: 403 });
  }

  let effectiveAuth: string | null = null;
  if (hasCallerBearer) {
    effectiveAuth = incomingAuth!;
  } else if (consoleConfig) {
    const sessionRes = await readConsoleSessionDetailed(request, consoleConfig);
    if (sessionRes.status === 'unavailable') {
      return Response.json({ ok: false, error: 'console_auth_unavailable' }, { status: 503 });
    }
    if (sessionRes.status !== 'authenticated') {
      return Response.json({ ok: false, error: 'unauthorized' }, { status: 401 });
    }
    const { auth, accessToken } = sessionRes.session;
    const expectedOrg = request.headers.get('X-Archway-Expected-Org-Id');
    const expectedScope = request.headers.get('X-Archway-Expected-Scope');
    if ((isStateChanging || expectedOrg !== null || expectedScope !== null) &&
        (expectedOrg !== auth.orgId || expectedScope !== consoleSessionScope(consoleConfig, auth))) {
      return Response.json({
        ok: false,
        error: 'org_context_changed',
        message: 'Your organization or account changed. Switch back or reload this page before trying again.',
      }, { status: 409 });
    }
    effectiveAuth = `Bearer ${accessToken}`;
  } else if (singleTenantFallback) {
    const serverToken = process.env.ARCHWAY_FLOWS_TOKEN?.trim();
    effectiveAuth = serverToken ? `Bearer ${serverToken}` : null;
  }

  if (!effectiveAuth) {
    return Response.json({ ok: false, error: 'unauthorized' }, { status: 401 });
  }

  const cancel = request.method === 'POST' && path.length === 4 && path[1] === 'runs' && path[3] === 'cancel';
  const encodedPath = cancel ? 'v1/runs/bulk-cancel' : path.map(seg => encodeURIComponent(seg)).join('/');
  const basePath = upstreamOrigin.pathname.replace(/\/+$/, '');
  const target = new URL(`${upstreamOrigin.origin}${basePath}/${encodedPath}`);
  request.nextUrl.searchParams.forEach((value, key) => {
    target.searchParams.append(key, value);
  });

  const isSseRoute =
    request.method === 'GET' &&
    path.length === 4 &&
    path[0] === 'v1' &&
    path[1] === 'runs' &&
    path[3] === 'stream';

  const isBlobDownload =
    request.method === 'GET' &&
    path.length === 3 &&
    path[0] === 'v1' &&
    path[1] === 'blobs';

  const headers = new Headers({
    Accept: isSseRoute ? 'text/event-stream' : isBlobDownload ? 'application/octet-stream' : 'application/json',
    Authorization: effectiveAuth,
  });
  const contentType = request.headers.get('content-type');
  if (cancel) headers.set('Content-Type', 'application/json');
  else if (contentType) headers.set('Content-Type', contentType);

  const body = cancel ? JSON.stringify({ runIds: [path[2]] }) : isStateChanging ? await request.arrayBuffer() : undefined;
  try {
    const upstream = await fetch(target, {
      method: request.method,
      headers,
      redirect: 'manual',
      signal: request.signal,
      ...(body !== undefined ? { body } : {}),
    });
    const upstreamContentType = upstream.headers.get('content-type') ?? 'application/json';
    const retryAfter = upstream.headers.get('retry-after');
    if (isSseRoute && upstream.ok && upstreamContentType.toLowerCase().includes('text/event-stream') && upstream.body) {
      return new Response(upstream.body, {
        status: upstream.status,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
    const outHeaders = new Headers({
      'Content-Type': upstreamContentType,
      'X-Content-Type-Options': 'nosniff',
    });
    if (isBlobDownload && upstream.ok) {
      const disposition = upstream.headers.get('content-disposition');
      if (disposition) outHeaders.set('Content-Disposition', disposition);
      outHeaders.set('Cache-Control', 'private, no-store');
    }
    if (retryAfter) outHeaders.set('Retry-After', retryAfter);
    if (upstream.body) {
      return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
    }
    const text = await upstream.text();
    return new Response(text, { status: upstream.status, headers: outHeaders });
  } catch {
    return Response.json({ ok: false, error: 'upstream_unavailable' }, { status: 502 });
  }
}

export const GET = proxyRequest;
export const POST = proxyRequest;
export const PUT = proxyRequest;
export const PATCH = proxyRequest;
export const DELETE = proxyRequest;
