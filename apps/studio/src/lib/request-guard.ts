export function isLoopbackHost(hostHeader: string): boolean {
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

export function isAllowedHost(hostHeader: string | null): boolean {
  if (!hostHeader || !hostHeader.trim()) return false;
  const trimmed = hostHeader.trim().toLowerCase();
  if (isLoopbackHost(trimmed)) return true;
  const configured = (process.env.ARCHWAY_FLOWS_STUDIO_ALLOWED_HOSTS ?? '')
    .split(',')
    .map(entry => entry.trim().toLowerCase())
    .filter(Boolean);
  return configured.includes(trimmed);
}

export function checkSameOriginRequest(
  headers: Headers,
  options: { requireSameOriginHeader?: boolean; expectedOrigin?: string } = {},
): Response | null {
  const host = headers.get('host');
  if (!isAllowedHost(host)) {
    return Response.json({ ok: false, error: 'forbidden_host' }, { status: 403 });
  }
  const normalizedHost = host!.trim().toLowerCase();
  const secFetchSite = headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin') {
    return Response.json({ ok: false, error: 'cross_origin_forbidden' }, { status: 403 });
  }
  const origin = headers.get('origin')?.trim();
  let originMatches = false;
  if (origin) {
    let originUrl: URL;
    try {
      originUrl = new URL(origin);
    } catch {
      return Response.json({ ok: false, error: 'invalid_origin' }, { status: 403 });
    }
    if (
      originUrl.origin === 'null' ||
      (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') ||
      originUrl.username !== '' ||
      originUrl.password !== '' ||
      originUrl.pathname !== '/' ||
      originUrl.search !== '' ||
      originUrl.hash !== '' ||
      origin.endsWith('/')
    ) {
      return Response.json({ ok: false, error: 'invalid_origin' }, { status: 403 });
    }
    if (options.expectedOrigin) {
      let expected: string;
      try {
        expected = new URL(options.expectedOrigin).origin.toLowerCase();
      } catch {
        return Response.json({ ok: false, error: 'invalid_origin' }, { status: 403 });
      }
      if (originUrl.origin.toLowerCase() !== expected) {
        return Response.json({ ok: false, error: 'cross_origin_forbidden' }, { status: 403 });
      }
    } else {
      const protocolOk = isLoopbackHost(normalizedHost)
        ? originUrl.protocol === 'http:' || originUrl.protocol === 'https:'
        : originUrl.protocol === 'https:';
      let hostUrl: URL;
      try {
        hostUrl = new URL(`${originUrl.protocol}//${normalizedHost}`);
      } catch {
        return Response.json({ ok: false, error: 'forbidden_host' }, { status: 403 });
      }
      if (!protocolOk || hostUrl.origin.toLowerCase() !== originUrl.origin.toLowerCase()) {
        return Response.json({ ok: false, error: 'cross_origin_forbidden' }, { status: 403 });
      }
    }
    originMatches = true;
  }
  if (options.requireSameOriginHeader && secFetchSite !== 'same-origin' && !originMatches) {
    return Response.json({ ok: false, error: 'csrf_header_required' }, { status: 403 });
  }
  return null;
}
