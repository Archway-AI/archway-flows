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
