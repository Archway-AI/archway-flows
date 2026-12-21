import { NextRequest } from 'next/server';

const SAFE_SEGMENT = /^[A-Za-z0-9_.:-]{1,128}$/;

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
  const encodedPath = path.map(seg => encodeURIComponent(seg)).join('/');
  const basePath = upstreamOrigin.pathname.replace(/\/+$/, '');
  const target = new URL(`${upstreamOrigin.origin}${basePath}/${encodedPath}`);
  request.nextUrl.searchParams.forEach((value, key) => {
    target.searchParams.append(key, value);
  });

  const headers = new Headers({ Accept: 'application/json' });
  const token = process.env.ARCHWAY_FLOWS_TOKEN?.trim();
  if (token) headers.set('Authorization', `Bearer ${token}`);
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
