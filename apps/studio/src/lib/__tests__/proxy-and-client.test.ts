import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { FlowsApiClient } from '../api-client';
import { GET, POST } from '../../app/api/flows/[...path]/route';

describe('FlowsApiClient browser fetch receiver safety', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('invokes default globalThis.fetch with globalThis receiver', async () => {
    function strictWebIdlFetch(this: unknown): Promise<Response> {
      if (this !== globalThis) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
      }
      return Promise.resolve(new Response(JSON.stringify({ flows: [] }), { status: 200 }));
    }
    globalThis.fetch = strictWebIdlFetch as unknown as typeof fetch;
    const client = new FlowsApiClient({ baseUrl: '/api/flows' });
    const result = await client.listFlows();
    expect(result).toEqual({ flows: [] });
  });
});

describe('Studio /api/flows proxy CSRF, host pinning, and caller auth isolation', () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    process.env = { ...originalEnv };
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('rejects untrusted hosts, cross-site headers, and non-JSON writes', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'http://127.0.0.1:4101';
    process.env.ARCHWAY_FLOWS_TOKEN = 'admin-token';
    process.env.ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY = '1';

    const evilHost = new NextRequest('http://evil.example/api/flows/v1/flows', {
      headers: { host: 'evil.example' },
    });
    expect((await GET(evilHost, { params: Promise.resolve({ path: ['v1', 'flows'] }) })).status).toBe(403);

    const crossSite = new NextRequest('http://127.0.0.1:4102/api/flows/v1/flows', {
      method: 'POST',
      headers: { host: '127.0.0.1:4102', 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' },
      body: '{}',
    });
    expect((await POST(crossSite, { params: Promise.resolve({ path: ['v1', 'flows'] }) })).status).toBe(403);

    const badOrigin = new NextRequest('http://127.0.0.1:4102/api/flows/v1/flows', {
      method: 'POST',
      headers: { host: '127.0.0.1:4102', origin: 'https://attacker.example', 'content-type': 'application/json' },
      body: '{}',
    });
    expect((await POST(badOrigin, { params: Promise.resolve({ path: ['v1', 'flows'] }) })).status).toBe(403);

    const plainPost = new NextRequest('http://127.0.0.1:4102/api/flows/v1/flows', {
      method: 'POST',
      headers: { host: '127.0.0.1:4102', 'sec-fetch-site': 'same-origin', 'content-type': 'text/plain' },
      body: '{"slug":"x","title":"y"}',
    });
    expect((await POST(plainPost, { params: Promise.resolve({ path: ['v1', 'flows'] }) })).status).toBe(415);

    const bearerWithoutCsrf = new NextRequest('http://127.0.0.1:4102/api/flows/v1/flows', {
      method: 'POST',
      headers: {
        host: '127.0.0.1:4102',
        authorization: 'Bearer caller-oidc-jwt',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect((await POST(bearerWithoutCsrf, { params: Promise.resolve({ path: ['v1', 'flows'] }) })).status).toBe(403);
  });

  it('forwards caller Authorization and fails closed without explicit single-tenant proxy opt-in', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'http://127.0.0.1:4101';
    process.env.ARCHWAY_FLOWS_TOKEN = 'static-admin-token';
    delete process.env.ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY;

    const seenAuth: string[] = [];
    globalThis.fetch = vi.fn(async (_url, init) => {
      const headers = new Headers(init?.headers);
      seenAuth.push(headers.get('authorization') ?? '');
      return new Response(JSON.stringify({ flows: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    const unauth = new NextRequest('http://127.0.0.1:4102/api/flows/v1/flows', {
      headers: { host: '127.0.0.1:4102', 'sec-fetch-site': 'same-origin' },
    });
    expect((await GET(unauth, { params: Promise.resolve({ path: ['v1', 'flows'] }) })).status).toBe(401);

    const withJwt = new NextRequest('http://127.0.0.1:4102/api/flows/v1/flows', {
      headers: { host: '127.0.0.1:4102', 'sec-fetch-site': 'same-origin', authorization: 'Bearer caller-oidc-jwt' },
    });
    expect((await GET(withJwt, { params: Promise.resolve({ path: ['v1', 'flows'] }) })).status).toBe(200);
    expect(seenAuth).toEqual(['Bearer caller-oidc-jwt']);

    process.env.ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY = '1';
    expect((await GET(unauth, { params: Promise.resolve({ path: ['v1', 'flows'] }) })).status).toBe(200);
    expect(seenAuth).toEqual(['Bearer caller-oidc-jwt', 'Bearer static-admin-token']);
  });
});
