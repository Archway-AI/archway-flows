import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createApiDataSource, FlowsApiClient } from '../api-client';
import { DELETE, GET, POST, PUT } from '../../app/api/flows/[...path]/route';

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

describe('What a person reads when the API fails', () => {
  const failure = async (answer: () => Promise<Response>): Promise<{ message: string; status: number }> => {
    const client = new FlowsApiClient({ baseUrl: '/api/flows', fetch: answer });
    return client.listFlows().then(
      () => { throw new Error('expected a failure'); },
      (reason: { message: string; status: number }) => ({ message: reason.message, status: reason.status }),
    );
  };
  const json = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });

  it('keeps status on an empty refusal without putting it into the message', async () => {
    expect(await failure(json(503, {}))).toEqual({ message: 'The server refused this request.', status: 503 });
  });

  it('never shows the page of a gateway', async () => {
    const page = '<!DOCTYPE html><html><body>upstream connect error</body></html>';
    expect(await failure(async () => new Response(page, { status: 503 }))).toEqual({
      message: 'The server is not answering. Try again in a moment.',
      status: 503,
    });
    expect((await failure(async () => new Response(page, { status: 404 }))).message).toBe(
      'The server refused this request (404).',
    );
  });

  it('says it when there is no answer at all', async () => {
    expect(await failure(() => Promise.reject(new TypeError('Failed to fetch')))).toEqual({
      message: 'The server is not answering. Try again in a moment.',
      status: 0,
    });
  });

  it('puts the codes a person meets into words and keeps every other message', async () => {
    expect((await failure(json(500, { error: 'internal' }))).message).toBe(
      'The server is not answering. Try again in a moment.',
    );
    expect((await failure(json(502, { ok: false, error: 'upstream_unavailable' }))).message).toBe(
      'The server is not answering. Try again in a moment.',
    );
    expect((await failure(json(401, { ok: false, error: 'unauthorized' }))).message).toBe(
      'You are not signed in, or your sign-in has ended. Sign in again.',
    );
    expect((await failure(json(400, { error: 'invalid', message: 'Cron needs five fields.' }))).message).toBe(
      'Cron needs five fields.',
    );
  });
});

describe('What the lists say about an automation and a run', () => {
  const source = (body: unknown) =>
    createApiDataSource(new FlowsApiClient({
      baseUrl: '/api/flows',
      fetch: async () => new Response(JSON.stringify(body), { status: 200 }),
    }));
  const flow = { slug: 'order-hold', title: 'Hold large orders', status: 'active' };

  it('reads the start and the last run', async () => {
    const [ran, never] = await source({
      flows: [
        {
          ...flow,
          trigger: { type: 'connections_event', event_name: 'order_created' },
          last_run: { id: 'run_1', status: 'failed', started_at: '2026-12-23T10:00:00Z', error_summary: 'timeout' },
        },
        { ...flow, last_run: null },
      ],
    }).listFlowSummaries();
    expect(ran).toMatchObject({
      trigger: { type: 'connections_event', eventName: 'order_created' },
      lastRun: { id: 'run_1', status: 'failed', startedAt: '2026-12-23T10:00:00Z', errorSummary: 'timeout' },
    });
    expect(never?.lastRun).toBeNull();
  });

  it('claims nothing when an older server says nothing', async () => {
    const [summary] = await source({ flows: [flow] }).listFlowSummaries();
    expect(summary).toEqual(flow);
  });

  it('reads the name and the open approval of a run', async () => {
    const [run] = await source({
      runs: [{ id: 'run_1', flow_slug: 'order-hold', flow_title: 'Hold large orders', status: 'waiting_approval', awaiting_approval: true, pending_action_id: 'act_9' }],
    }).listRuns();
    expect(run).toMatchObject({ flowTitle: 'Hold large orders', awaitingApproval: true, pendingActionId: 'act_9' });
  });

  it('reads that the last run waits for a person while its status still says running', async () => {
    const [summary] = await source({ flows: [{ ...flow, last_run: { id: 'run_1', status: 'running', awaiting_approval: true } }] }).listFlowSummaries();
    expect(summary?.lastRun).toMatchObject({ status: 'running', awaitingApproval: true });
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

  it('allows Wave 5C recent-events, past-run comparison, run bundle, and connected-account routes and rejects wrong methods', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'http://127.0.0.1:4101';
    const seen: Array<{ url: string; method: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), method: init?.method ?? 'GET' });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const okGetRecent = await GET(
      new NextRequest('http://127.0.0.1:4102/api/flows/v1/flows/order-vip/recent-events', {
        headers: { host: '127.0.0.1:4102', 'sec-fetch-site': 'same-origin', authorization: 'Bearer caller-token' },
      }),
      { params: Promise.resolve({ path: ['v1', 'flows', 'order-vip', 'recent-events'] }) },
    );
    expect(okGetRecent.status).toBe(200);

    const okGetBundle = await GET(
      new NextRequest('http://127.0.0.1:4102/api/flows/v1/runs/run_123/bundle', {
        headers: { host: '127.0.0.1:4102', 'sec-fetch-site': 'same-origin', authorization: 'Bearer caller-token' },
      }),
      { params: Promise.resolve({ path: ['v1', 'runs', 'run_123', 'bundle'] }) },
    );
    expect(okGetBundle.status).toBe(200);

    const okPostShadow = await POST(
      new NextRequest('http://127.0.0.1:4102/api/flows/v1/flows/order-vip/shadow-replay', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:4102',
          'sec-fetch-site': 'same-origin',
          authorization: 'Bearer caller-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ path: ['v1', 'flows', 'order-vip', 'shadow-replay'] }) },
    );
    expect(okPostShadow.status).toBe(200);

    const badPostRecent = await POST(
      new NextRequest('http://127.0.0.1:4102/api/flows/v1/flows/order-vip/recent-events', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:4102',
          'sec-fetch-site': 'same-origin',
          authorization: 'Bearer caller-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ path: ['v1', 'flows', 'order-vip', 'recent-events'] }) },
    );
    expect(badPostRecent.status).toBe(403);

    const badGetShadow = await GET(
      new NextRequest('http://127.0.0.1:4102/api/flows/v1/flows/order-vip/shadow-replay', {
        headers: { host: '127.0.0.1:4102', 'sec-fetch-site': 'same-origin', authorization: 'Bearer caller-token' },
      }),
      { params: Promise.resolve({ path: ['v1', 'flows', 'order-vip', 'shadow-replay'] }) },
    );
    expect(badGetShadow.status).toBe(403);

    const okGetBindings = await GET(
      new NextRequest('http://127.0.0.1:4102/api/flows/v1/connect/bindings', {
        headers: { host: '127.0.0.1:4102', 'sec-fetch-site': 'same-origin', authorization: 'Bearer caller-token' },
      }),
      { params: Promise.resolve({ path: ['v1', 'connect', 'bindings'] }) },
    );
    expect(okGetBindings.status).toBe(200);

    const okPutBinding = await PUT(
      new NextRequest('http://127.0.0.1:4102/api/flows/v1/connect/bindings/crm-main', {
        method: 'PUT',
        headers: {
          host: '127.0.0.1:4102',
          'sec-fetch-site': 'same-origin',
          authorization: 'Bearer caller-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ path: ['v1', 'connect', 'bindings', 'crm-main'] }) },
    );
    expect(okPutBinding.status).toBe(200);

    const badPutBindingsNoId = await PUT(
      new NextRequest('http://127.0.0.1:4102/api/flows/v1/connect/bindings', {
        method: 'PUT',
        headers: {
          host: '127.0.0.1:4102',
          'sec-fetch-site': 'same-origin',
          authorization: 'Bearer caller-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ path: ['v1', 'connect', 'bindings'] }) },
    );
    expect(badPutBindingsNoId.status).toBe(403);

    const badPostBindings = await POST(
      new NextRequest('http://127.0.0.1:4102/api/flows/v1/connect/bindings', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:4102',
          'sec-fetch-site': 'same-origin',
          authorization: 'Bearer caller-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ path: ['v1', 'connect', 'bindings'] }) },
    );
    expect(badPostBindings.status).toBe(403);

    expect(seen).toEqual([
      { url: 'http://127.0.0.1:4101/v1/flows/order-vip/recent-events', method: 'GET' },
      { url: 'http://127.0.0.1:4101/v1/runs/run_123/bundle', method: 'GET' },
      { url: 'http://127.0.0.1:4101/v1/flows/order-vip/shadow-replay', method: 'POST' },
      { url: 'http://127.0.0.1:4101/v1/connect/bindings', method: 'GET' },
      { url: 'http://127.0.0.1:4101/v1/connect/bindings/crm-main', method: 'PUT' },
    ]);
  });

  it('lets the overlap, analytics and audit routes through and refuses the other methods', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'http://127.0.0.1:4101';
    process.env.ARCHWAY_FLOWS_TOKEN = 'static-admin-token';
    process.env.ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY = '1';
    const seen: { url: string; method: string }[] = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      seen.push({ url: String(url), method: String(init?.method ?? 'GET') });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;
    const headers = { host: '127.0.0.1:4102', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' };
    const call = (handler: typeof GET, method: string, path: string[]) =>
      handler(
        new NextRequest(`http://127.0.0.1:4102/api/flows/${path.join('/')}`, {
          method,
          headers,
          ...(method === 'POST' ? { body: '{}' } : {}),
        }),
        { params: Promise.resolve({ path }) },
      );

    expect((await call(GET, 'GET', ['v1', 'flows', 'overlaps'])).status).toBe(200);
    expect((await call(GET, 'GET', ['v1', 'flows', 'welcome', 'analytics'])).status).toBe(200);
    expect((await call(POST, 'POST', ['v1', 'flows', 'welcome', 'audit'])).status).toBe(200);
    expect(seen.map(item => `${item.method} ${new URL(item.url).pathname}`)).toEqual([
      'GET /v1/flows/overlaps',
      'GET /v1/flows/welcome/analytics',
      'POST /v1/flows/welcome/audit',
    ]);

    const before = seen.length;
    expect((await call(DELETE, 'DELETE', ['v1', 'flows', 'overlaps'])).status).toBe(403);
    expect((await call(POST, 'POST', ['v1', 'flows', 'overlaps'])).status).toBe(403);
    expect((await call(POST, 'POST', ['v1', 'flows', 'welcome', 'analytics'])).status).toBe(403);
    expect((await call(GET, 'GET', ['v1', 'flows', 'welcome', 'audit'])).status).toBe(403);
    expect((await call(DELETE, 'DELETE', ['v1', 'flows', 'welcome', 'audit'])).status).toBe(403);
    expect((await call(GET, 'GET', ['v1', 'flows', 'welcome', 'analytics', 'extra'])).status).toBe(403);
    expect(seen).toHaveLength(before);
  });
});
