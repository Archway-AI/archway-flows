import { generateKeyPairSync, randomBytes, sign, type JsonWebKey } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearConsoleJwksCache } from '@archwayai/flows-extensions/console-auth';

const cookieJar = new Map<string, string>();

vi.mock('react', () => ({
  cache: <T extends (...args: never[]) => unknown>(fn: T) => fn,
}));

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (cookieJar.has(name) ? { name, value: cookieJar.get(name)! } : undefined),
  }),
}));

import {
  completeConsoleSignInCallback,
  getConsoleSessionCookieName,
  readConsoleSignInEnvConfig,
  startConsoleSignIn,
} from '../console-session';
import { readServerFrameContext } from '../server-frame';
import { NextRequest } from 'next/server';
import * as proxy from '../../app/api/flows/[...path]/route';
import { createStudioSession } from '../studio-data-source';

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicJwk: JsonWebKey = {
  ...(rsa.publicKey.export({ format: 'jwk' }) as JsonWebKey),
  kid: 'sf-k1',
  alg: 'RS256',
  use: 'sig',
};

function signJwt(claims: Record<string, unknown>): string {
  const header = { alg: 'RS256', kid: 'sf-k1', typ: 'at+jwt' };
  const encoded = [header, claims]
    .map(part => Buffer.from(JSON.stringify(part)).toString('base64url'))
    .join('.');
  const sig = sign('sha256', Buffer.from(encoded), rsa.privateKey).toString('base64url');
  return `${encoded}.${sig}`;
}

function parseSetCookies(res: Response): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of res.headers.getSetCookie()) {
    const pair = raw.split(';')[0] ?? '';
    const eq = pair.indexOf('=');
    if (eq > 0) out.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return out;
}

async function mintSealedSessionCookie(subject = 'usr_sf_1', orgId = 'org_sf'): Promise<{ name: string; value: string }> {
  const config = readConsoleSignInEnvConfig()!;
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const startRes = startConsoleSignIn(
    new Request('https://flows.archwayai.com/api/auth/sign-in?returnTo=%2F'),
    config,
    { nowMs: () => nowMs },
  );
  const state = new URL(startRes.headers.get('location')!).searchParams.get('state')!;
  const pendingCookies = [...parseSetCookies(startRes).entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  const accessToken = signJwt({
    iss: config.consoleUrl,
    aud: config.resourceUri,
    sub: subject,
    client_id: config.clientId,
    actor_kind: 'person',
    scope: 'profile',
    org_id: orgId,
    org_role: 'admin',
    name: 'Alex',
    iat: nowSec,
    exp: nowSec + 3600,
  });
  const cbRes = await completeConsoleSignInCallback(
    new Request(`https://flows.archwayai.com/api/auth/callback?code=code_1&state=${encodeURIComponent(state)}`, {
      headers: { cookie: pendingCookies },
    }),
    config,
    {
      nowMs: () => nowMs,
      fetchImpl: async url => {
        const href = String(url);
        if (href.endsWith('/api/auth/oauth2/token')) {
          return new Response(JSON.stringify({ access_token: accessToken, token_type: 'Bearer' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ keys: [publicJwk] }), {
          status: 200,
          headers: { 'content-type': 'application/jwk-set+json' },
        });
      },
    },
  );
  expect(cbRes.status).toBe(302);
  const sessionName = getConsoleSessionCookieName(config);
  const value = parseSetCookies(cbRes).get(sessionName);
  expect(value).toBeTruthy();
  return { name: sessionName, value: value! };
}

describe('readServerFrameContext', () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    cookieJar.clear();
    clearConsoleJwksCache();
    process.env.ARCHWAY_CONSOLE_URL = 'https://console.archwayai.com';
    process.env.ARCHWAY_CONSOLE_CLIENT_ID = 'client_flows_sf';
    process.env.ARCHWAY_CONSOLE_RESOURCE_URI = 'https://flows.archwayai.com';
    process.env.ARCHWAY_CONSOLE_REDIRECT_URI = 'https://flows.archwayai.com/api/auth/callback';
    process.env.ARCHWAY_CONSOLE_JWKS_URL = 'https://console.archwayai.com/api/auth/jwks';
    process.env.ARCHWAY_CONSOLE_COOKIE_KEYS = randomBytes(32).toString('base64');
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    globalThis.fetch = originalFetch;
    cookieJar.clear();
    clearConsoleJwksCache();
    vi.restoreAllMocks();
  });

  it('returns consoleState none without a session cookie', async () => {
    const ctx = await readServerFrameContext();
    expect(ctx).toEqual({
      consoleConfigured: true,
      consoleState: 'none',
      appName: 'Automations',
      signedIn: false,
      consoleUrl: 'https://console.archwayai.com',
    });
  });

  it('returns consoleState unavailable and authUnavailable when Console JWKS is away', async () => {
    const cookie = await mintSealedSessionCookie();
    cookieJar.set(cookie.name, cookie.value);
    clearConsoleJwksCache();
    globalThis.fetch = vi.fn(async () => new Response('down', { status: 503 })) as unknown as typeof fetch;

    const ctx = await readServerFrameContext();
    expect(ctx).toEqual({
      consoleConfigured: true,
      consoleState: 'unavailable',
      appName: 'Automations',
      signedIn: false,
      authUnavailable: true,
      consoleUrl: 'https://console.archwayai.com',
    });
  });

  it('returns consoleState unavailable while signed in when Console frame endpoint is away', async () => {
    const cookie = await mintSealedSessionCookie();
    cookieJar.set(cookie.name, cookie.value);
    clearConsoleJwksCache();
    globalThis.fetch = vi.fn(async url => {
      if (String(url).endsWith('/api/auth/jwks')) {
        return new Response(JSON.stringify({ keys: [publicJwk] }), {
          status: 200,
          headers: { 'content-type': 'application/jwk-set+json' },
        });
      }
      return new Response('down', { status: 503 });
    }) as unknown as typeof fetch;

    const ctx = await readServerFrameContext();
    expect(ctx).toEqual({
      consoleConfigured: true,
      consoleState: 'unavailable',
      appName: 'Automations',
      signedIn: true,
      accountName: 'Alex',
      replayScope: expect.stringMatching(/^[a-f0-9]{64}$/),
      orgId: 'org_sf',
      orgRole: 'admin',
      storeId: undefined,
      consoleUrl: 'https://console.archwayai.com',
    });
  });

  it('keeps retries scoped to the same signed-in person and organization across sign-ins', async () => {
    globalThis.fetch = vi.fn(async () => new Response('down', { status: 503 })) as unknown as typeof fetch;
    async function scopeFor(person: string, org: string) {
      const cookie = await mintSealedSessionCookie(person, org);
      cookieJar.set(cookie.name, cookie.value);
      return (await readServerFrameContext()).replayScope;
    }
    const original = await scopeFor('usr_sf_1', 'org_sf');
    expect(original).toBeTruthy();
    expect(await scopeFor('usr_sf_2', 'org_sf')).not.toBe(original);
    expect(await scopeFor('usr_sf_1', 'org_other')).not.toBe(original);
    expect(await scopeFor('usr_sf_1', 'org_sf')).toBe(original);
  });

  it('clears the warning only for a success started after the latest switch', async () => {
    const changed = vi.fn();
    const { dataSource } = createStudioSession(true, { orgId: 'org_a', replayScope: 'original' }, changed);
    const conflict = () => Response.json({ error: 'org_context_changed' }, { status: 409 });
    const ok = () => Response.json({ runs: [] });
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    globalThis.fetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(conflict())
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(conflict())
      .mockResolvedValueOnce(ok());

    await expect(dataSource.listRuns()).rejects.toMatchObject({ status: 409 });
    const previous = dataSource.listRuns();
    await expect(dataSource.listRuns()).rejects.toMatchObject({ status: 409 });
    finish(ok());
    await previous;
    expect(changed.mock.calls).toEqual([[true], [true]]);
    await dataSource.listRuns();
    expect(changed.mock.calls).toEqual([[true], [true], [false]]);
  });

  it('rejects a stale save across tabs with the same slug, even if the cookie changes after the flow list loads', async () => {
    const origin = 'https://flows.archwayai.com';
    const api = 'http://127.0.0.1:4101';
    process.env.ARCHWAY_FLOWS_STUDIO_ALLOWED_HOSTS = 'flows.archwayai.com';
    process.env.ARCHWAY_FLOWS_API_URL = api;
    const slug = 'orders';
    const a = await mintSealedSessionCookie('operator', 'org_a');
    const b = await mintSealedSessionCookie('operator', 'org_b');
    const other = await mintSealedSessionCookie('another', 'org_b');
    let current = a;
    let switchAfterList = false;
    const forwarded: string[] = [];
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/auth/jwks')) return Response.json({ keys: [publicJwk] });
      if (url.startsWith('/api/flows/')) {
        const headers = new Headers(init?.headers);
        headers.set('host', 'flows.archwayai.com');
        headers.set('sec-fetch-site', 'same-origin');
        headers.set('cookie', `${current.name}=${current.value}`);
        const request = new NextRequest(origin + url, { method: init?.method, body: init?.body, headers });
        const method = request.method as 'GET' | 'POST' | 'PUT' | 'DELETE';
        const path = url.slice('/api/flows/'.length).split('/');
        return proxy[method](request, { params: Promise.resolve({ path }) });
      }
      if (!url.startsWith(api)) return new Response(null, { status: 503 });
      const path = new URL(url).pathname;
      forwarded.push(`${init?.method} ${path}`);
      if (path === '/v1/flows') {
        if (switchAfterList) current = b;
        return Response.json({ flows: [{ slug }] });
      }
      if (path === '/v1/flows/orders') {
        const tenant = current === a ? 'A' : 'B';
        return Response.json({ definition: { slug, title: tenant, pinData: { start: tenant } }, loaded_version_id: tenant });
      }
      if (path.endsWith('/versions')) return Response.json({ id: 'saved' });
      if (path.endsWith('/shadow-replay')) return Response.json({ results: [] });
      if (path.endsWith('/simulate')) return Response.json({ finalStatus: 'succeeded', steps: [] });
      if (path === '/v1/runs') return Response.json({ runs: [] });
      return Response.json({});
    };
    async function openTab(cookie: typeof a) {
      current = cookie;
      cookieJar.set(cookie.name, cookie.value);
      const frame = await readServerFrameContext();
      expect(frame.orgRole).toBe('admin');
      return createStudioSession(true, frame, vi.fn());
    }

    const { dataSource: first, operations, bindings } = await openTab(a);
    const draft = { ...await first.getFlow(slug), title: 'Private edits in A' };
    await first.saveDraft(draft);
    await first.setPinData!(slug, 'start', 'private');
    await first.simulateFlow(slug);
    await bindings.deleteBinding('store-primary');
    expect((await operations.runShadowReplay(slug, { definition: draft })).runs).toEqual([]);
    expect(forwarded).toContain('DELETE /v1/connect/bindings/store-primary');
    expect(forwarded).toContain('POST /v1/flows/orders/shadow-replay');
    expect((await first.getFlow(slug)).pinData).toEqual({ start: 'private' });
    expect(await first.listRuns()).toHaveLength(1);

    const { dataSource: second } = await openTab(b);
    forwarded.length = 0;
    const conflict = { status: 409, body: { error: 'org_context_changed' } };
    await expect(first.saveDraft(draft)).rejects.toMatchObject(conflict);
    await expect(first.setPinData!(slug, 'start', {})).rejects.toMatchObject(conflict);
    await expect(first.setPinData!(slug, 'start', null)).rejects.toMatchObject(conflict);
    await expect(operations.runShadowReplay(slug, { definition: draft })).rejects.toMatchObject({ status: 409 });
    await expect(bindings.deleteBinding('store-primary')).rejects.toMatchObject({ status: 409 });
    const unbound = await fetch('/api/flows/v1/flows', {
      method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' },
    });
    expect(unbound.status).toBe(409);
    expect(forwarded).toEqual([]);

    current = a;
    switchAfterList = true;
    await expect(first.saveDraft(draft)).rejects.toMatchObject(conflict);
    expect(forwarded).toEqual(['GET /v1/flows']);
    switchAfterList = false;
    expect(second.getLoadedVersionId!(slug)).toBeUndefined();
    const bFlow = await second.getFlow(slug);
    expect(bFlow).toMatchObject({ title: 'B', pinData: { start: 'B' } });
    expect(second.getLoadedVersionId!(slug)).toBe('B');
    expect(second.getLoadedVersionPinData!(slug)).toEqual({ start: 'B' });
    expect(await second.listRuns()).toEqual([]);
    await second.saveDraft({ ...bFlow, title: 'B edits' });
    expect(forwarded.filter(call => call.startsWith('POST'))).toEqual(['POST /v1/flows/orders/versions']);

    const { dataSource: third } = await openTab(other);
    forwarded.length = 0;
    await expect(second.publishFlow(slug)).rejects.toMatchObject(conflict);
    expect(forwarded).toEqual([]);
    expect((await third.getFlow(slug)).title).toBe('B');
  });

  it('enables standalone recovery only for an explicitly configured single-tenant proxy', async () => {
    delete process.env.ARCHWAY_CONSOLE_URL;
    process.env.ARCHWAY_FLOWS_API_URL = 'http://127.0.0.1:4101';
    process.env.ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY = '0';
    expect((await readServerFrameContext()).replayScope).toBeUndefined();
    process.env.ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY = '1';
    const first = (await readServerFrameContext()).replayScope;
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    process.env.ARCHWAY_FLOWS_API_URL = 'http://127.0.0.1:4201';
    expect((await readServerFrameContext()).replayScope).not.toBe(first);
  });

  it('ships non-empty favicon.ico and icon.svg assets', () => {
    const ico = path.resolve(process.cwd(), 'src/app/favicon.ico');
    const svg = path.resolve(process.cwd(), 'src/app/icon.svg');
    expect(existsSync(ico)).toBe(true);
    expect(statSync(ico).size).toBeGreaterThan(0);
    expect(existsSync(svg)).toBe(true);
    expect(statSync(svg).size).toBeGreaterThan(0);
  });
});
