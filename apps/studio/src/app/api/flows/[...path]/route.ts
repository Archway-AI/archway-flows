import { NextRequest } from 'next/server';

const SAFE_SEGMENT = /^[A-Za-z0-9_.:-]{1,128}$/;

function isLoopbackHost(hostHeader: string): boolean {
  const lower = hostHeader.trim().toLowerCase();
  return (
    lower === 'localhost' ||
    /^localhost:\d{1,5}$/.test(lower) ||
    lower === '127.0.0.1' ||
    /^127\.0\.0\.1:\d{1,5}$/.test(lower) ||
    lower === '[::1]' ||
    /^\[::1\]:\d{1,5}$/.test(lower)
  );
}

function isAllowedHost(hostHeader: string | null): boolean {
  if (!hostHeader || !hostHeader.trim()) return false;
  const trimmed = hostHeader.trim().toLowerCase();
  if (isLoopbackHost(trimmed)) return true;
  const configured = (process.env.ARCHWAY_FLOWS_STUDIO_ALLOWED_HOSTS ?? '')
    .split(',')
    .map(entry => entry.trim().toLowerCase())
    .filter(Boolean);
  return configured.includes(trimmed);
}

function isAllowedUpstreamRoute(method: string, segments: readonly string[]): boolean {
  if (segments.length < 2 || segments[0] !== 'v1') return false;
  if (segments.some(seg => !SAFE_SEGMENT.test(seg) || seg === '.' || seg.includes('..'))) return false;
  const [, resource, id, sub, tail] = segments;
  if (resource === 'flows') {
    if (segments.length === 2) return method === 'GET' || method === 'POST';
    if (segments.length === 3 && id) return method === 'GET';
    if (segments.length === 4 && id && sub === 'versions') return method === 'GET' || method === 'POST';
    if (segments.length === 4 && id && (sub === 'publish' || sub === 'simulate')) return method === 'POST';
    if (segments.length === 5 && id && sub === 'pin-data' && tail) return method === 'PUT' || method === 'DELETE';
    return false;
  }
  if (resource === 'runs') {
    if (segments.length === 2) return method === 'GET';
    if (segments.length === 3 && id) return method === 'GET';
    if (segments.length === 4 && id && sub === 'steps') return method === 'GET';
    if (segments.length === 4 && id && sub === 'replay') return method === 'POST';
    return false;
  }
  if (resource === 'extensions' && segments.length === 2) return method === 'GET';
  if (resource === 'config' && segments.length === 3) {
    if (id === 'export') return method === 'GET';
    if (id === 'plan' || id === 'apply') return method === 'POST';
  }
  if ((resource === 'quotas' || resource === 'usage') && segments.length === 2) return method === 'GET';
  return false;
}

async function proxyRequest(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  const host = request.headers.get('host');
  if (!isAllowedHost(host)) {
    return Response.json({ ok: false, error: 'forbidden_host' }, { status: 403 });
  }
  const secFetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin') {
    return Response.json({ ok: false, error: 'cross_origin_forbidden' }, { status: 403 });
  }
  const origin = request.headers.get('origin')?.trim();
  if (origin) {
    let originHost: string;
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      return Response.json({ ok: false, error: 'invalid_origin' }, { status: 403 });
    }
    if (originHost !== host!.trim().toLowerCase()) {
      return Response.json({ ok: false, error: 'cross_origin_forbidden' }, { status: 403 });
    }
  }
  if (request.method === 'POST' || request.method === 'PUT') {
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

  const incomingAuth = request.headers.get('authorization')?.trim();
  const singleTenantFallback = process.env.ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY === '1';
  const serverToken = singleTenantFallback ? process.env.ARCHWAY_FLOWS_TOKEN?.trim() : undefined;
  const effectiveAuth = incomingAuth?.toLowerCase().startsWith('bearer ')
    ? incomingAuth
    : serverToken
      ? `Bearer ${serverToken}`
      : null;
  if (!effectiveAuth) {
    return Response.json({ ok: false, error: 'unauthorized' }, { status: 401 });
  }

  const encodedPath = path.map(seg => encodeURIComponent(seg)).join('/');
  const basePath = upstreamOrigin.pathname.replace(/\/+$/, '');
  const target = new URL(`${upstreamOrigin.origin}${basePath}/${encodedPath}`);
  request.nextUrl.searchParams.forEach((value, key) => {
    target.searchParams.append(key, value);
  });

  const headers = new Headers({
    Accept: 'application/json',
    Authorization: effectiveAuth,
  });
  const contentType = request.headers.get('content-type');
  if (contentType) headers.set('Content-Type', contentType);

  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  const body = hasBody ? await request.arrayBuffer() : undefined;
  try {
    const upstream = await fetch(target, {
      method: request.method,
      headers,
      redirect: 'manual',
      ...(body !== undefined ? { body } : {}),
    });
    const text = await upstream.text();
    const outHeaders = new Headers({
      'Content-Type': upstream.headers.get('content-type') ?? 'application/json',
      'X-Content-Type-Options': 'nosniff',
    });
    return new Response(text, { status: upstream.status, headers: outHeaders });
  } catch {
    return Response.json({ ok: false, error: 'upstream_unavailable' }, { status: 502 });
  }
}

export const GET = proxyRequest;
export const POST = proxyRequest;
export const PUT = proxyRequest;
export const DELETE = proxyRequest;
