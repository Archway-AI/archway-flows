import { generateKeyPairSync, randomBytes, sign, type JsonWebKey } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { clearConsoleJwksCache } from '@archwayai/flows-extensions/console-auth';
import {
  buildConsoleSignOutResponse,
  completeConsoleSignInCallback,
  consolePageGate,
  fetchConsoleFrameData,
  readConsoleSessionFromRequest,
  readConsoleSignInEnvConfig,
  sanitizeReturnTo,
  startConsoleSignIn,
  type ConsoleSignInEnvConfig,
} from '../console-session';
import { classifyFlowStep } from '../../components/FlowNodeCard';
import { checkSameOriginRequest } from '../request-guard';
import { GET as proxyGet } from '../../app/api/flows/[...path]/route';
import { POST as signOutPost } from '../../app/api/auth/sign-out/route';

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicJwk: JsonWebKey = {
  ...(rsa.publicKey.export({ format: 'jwk' }) as JsonWebKey),
  kid: 'console-k1',
  alg: 'RS256',
  use: 'sig',
};

function signJwt(claims: Record<string, unknown>): string {
  const header = { alg: 'RS256', kid: 'console-k1', typ: 'at+jwt' };
  const encoded = [header, claims]
    .map(part => Buffer.from(JSON.stringify(part)).toString('base64url'))
    .join('.');
  const sig = sign('sha256', Buffer.from(encoded), rsa.privateKey).toString('base64url');
  return `${encoded}.${sig}`;
}

function makeConfig(overrides: Partial<ConsoleSignInEnvConfig> = {}): ConsoleSignInEnvConfig {
  return {
    consoleUrl: 'https://console.archwayai.com',
    clientId: 'client_flows_first_party',
    resourceUri: 'https://api.flows.archwayai.com/v1',
    redirectUri: 'https://flows.archwayai.com/api/auth/callback',
    jwksUri: 'https://console.archwayai.com/api/auth/jwks',
    cookieKeys: [randomBytes(32).toString('base64')],
    allowLoopbackHttp: false,
    ...overrides,
  };
}

describe('Console PKCE OAuth sign-in, sealed session cookies, and frame loader', () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    process.env = { ...originalEnv };
    globalThis.fetch = originalFetch;
    clearConsoleJwksCache();
    vi.restoreAllMocks();
  });

  it('rejects open redirects and normalizes safe relative returnTo paths', () => {
    const origin = 'https://flows.archwayai.com';
    expect(sanitizeReturnTo('/flows/order-hold?mode=edit', origin)).toBe('/flows/order-hold?mode=edit');
    expect(sanitizeReturnTo('//evil.example/steal', origin)).toBe('/');
    expect(sanitizeReturnTo('https://evil.example/', origin)).toBe('/');
    expect(sanitizeReturnTo('/%2f/evil.example', origin)).toBe('/');
    expect(sanitizeReturnTo('/a\r\nb', origin)).toBe('/');
  });

  it('checks the session against the linked organization and retries a run only once', () => {
    const page = new URL('https://flows.example/runs?org_id=org_a&run=24&_rsc=private');
    expect(consolePageGate(new URL('/runs', page), 'org_b')).toBeUndefined();
    expect(consolePageGate(page, 'org_a')).toBeUndefined();
    for (const current of ['org_b', undefined]) {
      const retry = consolePageGate(page, current);
      expect(retry?.status).toBe(302);
      const signIn = new URL(retry!.headers.get('location')!, page);
      expect(signIn.pathname).toBe('/api/auth/sign-in');
      expect(signIn.searchParams.get('org_id')).toBe('org_a');
      const back = new URL(signIn.searchParams.get('returnTo')!, page);
      expect(back.pathname).toBe('/runs');
      expect(back.searchParams.get('run')).toBe('24');
      expect(back.searchParams.get('org_id')).toBe('org_a');
      expect(back.searchParams.has('_rsc')).toBe(false);
      expect(consolePageGate(back, 'org_a')).toBeUndefined();
      for (const stillWrong of ['org_b', undefined]) {
        const stop = consolePageGate(back, stillWrong);
        expect(stop?.status).toBe(403);
        expect(stop?.headers.has('location')).toBe(false);
      }
    }
    expect(consolePageGate(new URL('/?org_id=org_a&org_id=org_b', page), 'org_a')?.status).toBe(400);
  });

  it('keeps the requested run, organization and store on a temporary outage without restarting sign-in', async () => {
    const config = makeConfig();
    const page = new URL('https://flows.archwayai.com/runs?org_id=org_a&store_id=s1&run=24&q=example');
    const entry = consolePageGate(page)!;
    const start = startConsoleSignIn(new Request(entry.headers.get('location')!), config);
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const callback = new URL(config.redirectUri);
    callback.search = new URLSearchParams({ state, code: 'synthetic' }).toString();
    const result = await completeConsoleSignInCallback(
      new Request(callback, { headers: { cookie: start.headers.get('set-cookie')!.split(';')[0]! } }),
      config,
      { fetchImpl: async () => new Response('{}', { status: 503 }) },
    );
    const retry = new URL(result.headers.get('location')!, page);
    expect(retry.pathname).toBe('/sign-in');
    expect(consolePageGate(retry)).toBeUndefined();
    expect(retry.searchParams.get('retryOrg')).toBe('org_a');
    expect(retry.searchParams.get('retryStore')).toBe('s1');
    const back = new URL(retry.searchParams.get('returnTo')!, page);
    expect(back.pathname).toBe('/runs');
    expect(Object.fromEntries(back.searchParams)).toEqual({ run: '24', org_id: 'org_a', store_id: 's1', flows_reauth: '1' });
  });

  it('rejects cross-origin JWKS URL at config load time', () => {
    process.env.ARCHWAY_CONSOLE_URL = 'https://console.archwayai.com';
    process.env.ARCHWAY_CONSOLE_CLIENT_ID = 'client_1';
    process.env.ARCHWAY_CONSOLE_RESOURCE_URI = 'https://api.flows.archwayai.com/v1';
    process.env.ARCHWAY_CONSOLE_REDIRECT_URI = 'https://flows.archwayai.com/api/auth/callback';
    process.env.ARCHWAY_CONSOLE_JWKS_URL = 'https://evil.example/jwks';
    process.env.ARCHWAY_CONSOLE_COOKIE_KEYS = randomBytes(32).toString('base64');
    expect(() => readConsoleSignInEnvConfig()).toThrow(/JWKS_URL/);
  });

  it('completes PKCE round-trip, seals HttpOnly __Host- cookie, enforces CSRF, and never falls open to static token', async () => {
    const nowMs = 1_800_000_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    const config = makeConfig();

    const startRes = startConsoleSignIn(
      new Request('https://flows.archwayai.com/api/auth/sign-in?returnTo=%2Fruns&org_id=org_fieldwork'),
      config,
      { nowMs: () => nowMs },
    );
    expect(startRes.status).toBe(302);
    const location = new URL(startRes.headers.get('location')!);
    expect(location.origin).toBe('https://console.archwayai.com');
    expect(location.pathname).toBe('/api/auth/oauth2/authorize');
    expect(location.searchParams.get('scope')).toBe('profile');
    expect(location.searchParams.get('resource')).toBe(config.resourceUri);
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    const state = location.searchParams.get('state')!;
    const pendingSetCookie = startRes.headers.get('set-cookie')!;
    expect(pendingSetCookie).toContain('__Host-archway-flows-signin-');
    expect(pendingSetCookie).toContain('HttpOnly');
    expect(pendingSetCookie).toContain('Secure');

    const pendingPair = pendingSetCookie.split(';')[0]!;
    const issuedJwt = signJwt({
      iss: config.consoleUrl,
      aud: config.resourceUri,
      sub: 'user_42',
      org_id: 'org_fieldwork',
      org_role: 'member',
      actor_kind: 'person',
      client_id: config.clientId,
      scope: 'profile',
      iat: nowSec - 10,
      exp: nowSec + 600,
    });

    // OAuth error callback clears matching pending cookie
    const deniedRes = await completeConsoleSignInCallback(
      new Request(`https://flows.archwayai.com/api/auth/callback?error=access_denied&state=${encodeURIComponent(state)}`, {
        headers: { cookie: pendingPair },
      }),
      config,
      { nowMs: () => nowMs },
    );
    expect(deniedRes.status).toBe(302);
    expect(deniedRes.headers.get('location')).toBe('/sign-in?error=console_denied');
    expect(deniedRes.headers.get('set-cookie')).toContain('Max-Age=0');

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/api/auth/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: issuedJwt, token_type: 'Bearer' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/auth/jwks')) {
        return new Response(JSON.stringify({ keys: [publicJwk] }), {
          status: 200,
          headers: { 'content-type': 'application/jwk-set+json' },
        });
      }
      if (url.endsWith('/api/apps/v1/frame')) {
        return new Response(
          JSON.stringify({
            schema: 'archway.console-frame.v1',
            org: { id: 'org_fieldwork', name: 'Fieldwork Group', role: 'member' },
            otherOrgs: [],
            apps: [
              {
                slug: 'flows',
                name: 'Automations',
                url: 'https://flows.archwayai.com',
                group: 'run',
                storeScope: 'optional',
                storeIds: ['store_1'],
              },
            ],
            stores: [{ id: 'store_1', name: 'Fieldwork Goods', host: 'archway' }],
            attention: { total: 2, byApp: { 'action-ledger': 2 }, incomplete: [] },
            links: {
              home: '/',
              stores: '/stores',
              attention: '/attention',
              people: null,
              orgSettings: null,
              mySettings: '/settings/account',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const unavailable = await completeConsoleSignInCallback(
      new Request(`https://flows.archwayai.com/api/auth/callback?code=code_123&state=${encodeURIComponent(state)}`, {
        headers: { cookie: pendingPair },
      }),
      config,
      { fetchImpl: async () => new Response('{}', { status: 503 }), nowMs: () => nowMs },
    );
    expect(unavailable.status).toBe(302);
    expect(unavailable.headers.get('location')).toBe('/sign-in?error=console_unavailable&returnTo=%2Fruns&retryOrg=org_fieldwork');

    // Missing token_type fails RFC 6749 §5.1 validation
    const missingTokenTypeFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ access_token: issuedJwt }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const missingTypeRes = await completeConsoleSignInCallback(
      new Request(`https://flows.archwayai.com/api/auth/callback?code=code_123&state=${encodeURIComponent(state)}`, {
        headers: { cookie: pendingPair },
      }),
      config,
      { fetchImpl: missingTokenTypeFetch, nowMs: () => nowMs },
    );
    expect(missingTypeRes.status).toBe(302);
    expect(missingTypeRes.headers.get('location')).toBe('/sign-in?error=token_exchange_failed&returnTo=%2Fruns&retryOrg=org_fieldwork');

    const other = startConsoleSignIn(
      new Request('https://flows.archwayai.com/api/auth/sign-in?org_id=org_other'),
      config,
      { nowMs: () => nowMs },
    );
    const otherState = new URL(other.headers.get('location')!).searchParams.get('state')!;
    const mismatch = await completeConsoleSignInCallback(
      new Request(`https://flows.archwayai.com/api/auth/callback?code=other_code&state=${encodeURIComponent(otherState)}`, {
        headers: { cookie: other.headers.get('set-cookie')!.split(';')[0]! },
      }),
      config,
      { fetchImpl: mockFetch, nowMs: () => nowMs },
    );
    expect(mismatch.headers.get('location')).toBe('/sign-in?error=organization_mismatch');
    expect(mismatch.headers.get('set-cookie')).not.toContain('archway-flows-session-');

    const cbRes = await completeConsoleSignInCallback(
      new Request(`https://flows.archwayai.com/api/auth/callback?code=code_123&state=${encodeURIComponent(state)}`, {
        headers: { cookie: pendingPair },
      }),
      config,
      { fetchImpl: mockFetch, nowMs: () => nowMs },
    );
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get('location')).toBe('/runs');
    const setCookies = cbRes.headers.getSetCookie();
    const sessionSetCookie = setCookies.find(c => c.startsWith('__Host-archway-flows-session-'))!;
    expect(sessionSetCookie).toContain('HttpOnly');
    expect(sessionSetCookie).toContain('Secure');
    const sessionPair = sessionSetCookie.split(';')[0]!;

    const session = await readConsoleSessionFromRequest(
      new Request('https://flows.archwayai.com/', { headers: { cookie: sessionPair } }),
      config,
      { fetchImpl: mockFetch, nowMs: () => nowMs },
    );
    expect(session?.auth.orgId).toBe('org_fieldwork');
    expect(session?.auth.orgRole).toBe('member');
    expect(session?.auth.firstPartyProfileSession).toBe(true);

    // AAD prevents pending cookie from being replayed as a session cookie
    const [sessionName] = sessionPair.split('=');
    const [, pendingVal] = pendingPair.split('=');
    const replayed = await readConsoleSessionFromRequest(
      new Request('https://flows.archwayai.com/', { headers: { cookie: `${sessionName}=${pendingVal}` } }),
      config,
      { fetchImpl: mockFetch, nowMs: () => nowMs },
    );
    expect(replayed).toBeNull();

    const frame = await fetchConsoleFrameData(config, session!.accessToken, {
      fetchImpl: mockFetch,
      expectedOrgId: 'org_fieldwork',
    });
    expect(frame?.org.name).toBe('Fieldwork Group');
    expect(frame?.apps[0]?.name).toBe('Automations');
    expect(frame?.links.mySettings).toBe('https://console.archwayai.com/settings/account');

    // Mismatched org id fails closed
    expect(
      await fetchConsoleFrameData(config, session!.accessToken, {
        fetchImpl: mockFetch,
        expectedOrgId: 'org_other',
      }),
    ).toBeNull();

    // Proxy forwards verified server-side session token, requires same-origin on cookie GETs,
    // and never falls open to ARCHWAY_FLOWS_TOKEN when Console is configured
    process.env.ARCHWAY_FLOWS_API_URL = 'http://127.0.0.1:4101';
    process.env.ARCHWAY_FLOWS_TOKEN = 'should-never-be-used-when-console-on';
    process.env.ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY = '1';
    process.env.ARCHWAY_CONSOLE_URL = 'http://127.0.0.1:4100';
    process.env.ARCHWAY_CONSOLE_ALLOW_LOOPBACK_HTTP = '1';
    process.env.ARCHWAY_CONSOLE_CLIENT_ID = config.clientId;
    process.env.ARCHWAY_CONSOLE_RESOURCE_URI = 'http://127.0.0.1:4101';
    process.env.ARCHWAY_CONSOLE_REDIRECT_URI = 'http://127.0.0.1:4102/api/auth/callback';
    process.env.ARCHWAY_CONSOLE_COOKIE_KEYS = config.cookieKeys[0]!;

    const loopbackCfg = readConsoleSignInEnvConfig()!;
    const loopbackNowMs = Date.now();
    const loopbackNowSec = Math.floor(loopbackNowMs / 1000);
    const loopbackJwt = signJwt({
      iss: loopbackCfg.consoleUrl,
      aud: loopbackCfg.resourceUri,
      sub: 'user_42',
      org_id: 'org_fieldwork',
      org_role: 'admin',
      actor_kind: 'person',
      client_id: loopbackCfg.clientId,
      scope: 'profile',
      iat: loopbackNowSec - 10,
      exp: loopbackNowSec + 600,
    });
    let jwksDown = false;
    const seenUpstreamAuth: string[] = [];
    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/auth/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: loopbackJwt, token_type: 'Bearer' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/auth/jwks')) {
        if (jwksDown) return new Response('down', { status: 503 });
        return new Response(JSON.stringify({ keys: [publicJwk] }), {
          status: 200,
          headers: { 'content-type': 'application/jwk-set+json' },
        });
      }
      seenUpstreamAuth.push(new Headers(init?.headers).get('authorization') ?? '');
      return new Response(JSON.stringify({ flows: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    // Missing session with Console configured returns 401 even if single-tenant env is set
    const unauthWithConsole = await proxyGet(
      new NextRequest('http://127.0.0.1:4102/api/flows/v1/flows', {
        headers: { host: '127.0.0.1:4102', 'sec-fetch-site': 'same-origin' },
      }),
      { params: Promise.resolve({ path: ['v1', 'flows'] }) },
    );
    expect(unauthWithConsole.status).toBe(401);

    const lbStart = startConsoleSignIn(new Request('http://127.0.0.1:4102/api/auth/sign-in'), loopbackCfg);
    const lbState = new URL(lbStart.headers.get('location')!).searchParams.get('state')!;
    const lbPending = lbStart.headers.get('set-cookie')!.split(';')[0]!;
    const lbCb = await completeConsoleSignInCallback(
      new Request(`http://127.0.0.1:4102/api/auth/callback?code=ok&state=${encodeURIComponent(lbState)}`, {
        headers: { cookie: lbPending },
      }),
      loopbackCfg,
    );
    const lbSession = lbCb.headers.getSetCookie().find(c => c.startsWith('archway-flows-session-'))!.split(';')[0]!;

    // Non-loopback host rejects http:// origin (full RFC 6454 origin comparison)
    process.env.ARCHWAY_FLOWS_STUDIO_ALLOWED_HOSTS = 'flows.archwayai.com';
    const schemeMismatch = await proxyGet(
      new NextRequest('https://flows.archwayai.com/api/flows/v1/flows', {
        headers: { host: 'flows.archwayai.com', origin: 'http://flows.archwayai.com', cookie: lbSession },
      }),
      { params: Promise.resolve({ path: ['v1', 'flows'] }) },
    );
    expect(schemeMismatch.status).toBe(403);

    // Cookie-backed GET without same-origin header is rejected (blocks sibling-subdomain ambient reads)
    const missingSameOrigin = await proxyGet(
      new NextRequest('http://127.0.0.1:4102/api/flows/v1/flows', {
        headers: { host: '127.0.0.1:4102', cookie: lbSession },
      }),
      { params: Promise.resolve({ path: ['v1', 'flows'] }) },
    );
    expect(missingSameOrigin.status).toBe(403);

    const proxied = await proxyGet(
      new NextRequest('http://127.0.0.1:4102/api/flows/v1/flows', {
        headers: { host: '127.0.0.1:4102', 'sec-fetch-site': 'same-origin', cookie: lbSession },
      }),
      { params: Promise.resolve({ path: ['v1', 'flows'] }) },
    );
    expect(proxied.status).toBe(200);
    expect(seenUpstreamAuth).toEqual([`Bearer ${loopbackJwt}`]);

    // JWKS outage surfaces 503 instead of 401
    clearConsoleJwksCache();
    jwksDown = true;
    const jwksOutageRes = await proxyGet(
      new NextRequest('http://127.0.0.1:4102/api/flows/v1/flows', {
        headers: { host: '127.0.0.1:4102', 'sec-fetch-site': 'same-origin', cookie: lbSession },
      }),
      { params: Promise.resolve({ path: ['v1', 'flows'] }) },
    );
    expect(jwksOutageRes.status).toBe(503);

    // Cross-origin POST /api/auth/sign-out is refused
    const forgedSignOut = await signOutPost(
      new NextRequest('http://127.0.0.1:4102/api/auth/sign-out', {
        method: 'POST',
        headers: { host: '127.0.0.1:4102', origin: 'https://attacker.example' },
      }),
    );
    expect(forgedSignOut.status).toBe(403);

    // Misconfigured Console env fails sign-out closed with 500
    process.env.ARCHWAY_CONSOLE_COOKIE_KEYS = 'not-valid-key';
    const brokenSignOut = await signOutPost(
      new NextRequest('http://127.0.0.1:4102/api/auth/sign-out', {
        method: 'POST',
        headers: { host: '127.0.0.1:4102', 'sec-fetch-site': 'same-origin' },
      }),
    );
    expect(brokenSignOut.status).toBe(500);

    const cleanSignOut = buildConsoleSignOutResponse(
      new Request('https://flows.archwayai.com/api/auth/sign-out', {
        method: 'POST',
        headers: { cookie: sessionPair },
      }),
      config,
    );
    expect(cleanSignOut.status).toBe(303);
    expect(cleanSignOut.headers.get('set-cookie')).toContain('Max-Age=0');
  });

  it('fails closed on invalid Console frame payloads', async () => {
    const config = makeConfig();
    const badFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ schema: 'wrong.schema' }), { status: 200 });
    expect(await fetchConsoleFrameData(config, 'token', { fetchImpl: badFetch })).toBeNull();
  });
});

describe('Step shape classification', () => {
  it('maps triggers, checks, waits, approvals, Campaigns messages, neutral external actions, and terminal ends', () => {
    expect(classifyFlowStep('trigger', { type: 'connections_event', eventName: 'order_created' }).shape).toBe('start');
    expect(classifyFlowStep('branch', { type: 'branch' }).shape).toBe('check');
    expect(classifyFlowStep('switch', { type: 'switch' }).shape).toBe('check');
    expect(classifyFlowStep('wait', { type: 'wait' }).shape).toBe('wait');
    expect(classifyFlowStep('hold_until', { type: 'hold_until' }).shape).toBe('wait');

    const approval = classifyFlowStep('approval', { type: 'approval' });
    expect(approval.shape).toBe('approval');
    expect(approval.appSlug).toBe('action-ledger');
    expect(approval.subtitle).toBe('Action Ledger');

    const campaignsFlow = classifyFlowStep('subflow', { type: 'subflow', flowSlug: 'campaigns-send-order-delay' });
    expect(campaignsFlow.shape).toBe('message');
    expect(campaignsFlow.appSlug).toBe('campaigns');

    const campaignsOpsSubflow = classifyFlowStep('subflow', {
      type: 'subflow',
      flowSlug: 'campaigns-deliverability-circuit-breaker',
    });
    expect(campaignsOpsSubflow.shape).toBe('action');

    const localCleanupSubflow = classifyFlowStep('subflow', {
      type: 'subflow',
      flowSlug: 'campaign-cleanup',
    });
    expect(localCleanupSubflow.shape).toBe('action');

    const campaignsTransactional = classifyFlowStep('connect_tool', {
      type: 'connect_tool',
      tool: 'campaigns_trigger_transactional',
    });
    expect(campaignsTransactional.shape).toBe('message');
    expect(campaignsTransactional.appSlug).toBe('campaigns');

    const campaignsSend = classifyFlowStep('connect_tool', { type: 'connect_tool', tool: 'campaigns_send_email' });
    expect(campaignsSend.shape).toBe('message');
    expect(campaignsSend.appSlug).toBe('campaigns');

    const campaignsPause = classifyFlowStep('connect_tool', { type: 'connect_tool', tool: 'campaigns_pause_campaign' });
    expect(campaignsPause.shape).toBe('action');
    expect(campaignsPause.appSlug).toBe('campaigns');

    const campaignsLookup = classifyFlowStep('query', { type: 'query', tool: 'campaigns_get_campaign' });
    expect(campaignsLookup.shape).toBe('action');
    expect(campaignsLookup.appSlug).toBe('campaigns');

    const campaignsSegmentStats = classifyFlowStep('query', { type: 'query', tool: 'campaigns_get_segment_stats' });
    expect(campaignsSegmentStats.shape).toBe('action');
    expect(campaignsSegmentStats.appSlug).toBe('campaigns');

    const campaignsReadMsg = classifyFlowStep('connect_tool', { type: 'connect_tool', tool: 'campaigns_get_message' });
    expect(campaignsReadMsg.shape).toBe('action');
    expect(campaignsReadMsg.appSlug).toBe('campaigns');

    const campaignsTemplates = classifyFlowStep('connect_tool', {
      type: 'connect_tool',
      tool: 'campaigns_list_email_templates',
    });
    expect(campaignsTemplates.shape).toBe('action');
    expect(campaignsTemplates.appSlug).toBe('campaigns');

    const klaviyoAction = classifyFlowStep('connect_tool', { type: 'connect_tool', tool: 'klaviyo_track_event' });
    expect(klaviyoAction.shape).toBe('action');
    expect(klaviyoAction.appSlug).toBeUndefined();
    expect(klaviyoAction.serviceMark).toBe('Kl');

    const commerceAction = classifyFlowStep('connect_tool', { type: 'connect_tool', tool: 'commerce.tag_order' });
    expect(commerceAction.shape).toBe('action');
    expect(commerceAction.appSlug).toBe('commerce');

    const slackAction = classifyFlowStep('connect_tool', { type: 'connect_tool', tool: 'slack_post_message' });
    expect(slackAction.shape).toBe('action');
    expect(slackAction.appSlug).toBeUndefined();
    expect(slackAction.serviceMark).toBe('Sl');

    const doneEnd = classifyFlowStep('noop', { type: 'noop' }, true);
    expect(doneEnd.shape).toBe('end');
    expect(doneEnd.isExitEnd).toBe(false);

    const midNoop = classifyFlowStep('noop', { type: 'noop' }, false);
    expect(midNoop.shape).toBe('action');

    const exitEnd = classifyFlowStep('stop_and_error', { type: 'stop_and_error' }, false);
    expect(exitEnd.shape).toBe('end');
    expect(exitEnd.isExitEnd).toBe(true);
  });
});

describe('checkSameOriginRequest', () => {
  it('enforces https fallback, RFC 6454 default-port equivalence, and strict Origin grammar', () => {
    process.env.ARCHWAY_FLOWS_STUDIO_ALLOWED_HOSTS = 'flows.archwayai.com,flows.archwayai.com:443';

    expect(
      checkSameOriginRequest(
        new Headers({ host: 'flows.archwayai.com', origin: 'https://flows.archwayai.com' }),
        { requireSameOriginHeader: true },
      ),
    ).toBeNull();
    expect(
      checkSameOriginRequest(
        new Headers({ host: 'flows.archwayai.com', origin: 'https://flows.archwayai.com:443' }),
        { requireSameOriginHeader: true },
      ),
    ).toBeNull();
    expect(
      checkSameOriginRequest(
        new Headers({ host: 'flows.archwayai.com:443', origin: 'https://flows.archwayai.com' }),
        { requireSameOriginHeader: true },
      ),
    ).toBeNull();
    expect(
      checkSameOriginRequest(
        new Headers({ host: 'flows.archwayai.com', origin: 'http://flows.archwayai.com' }),
        { requireSameOriginHeader: true },
      )?.status,
    ).toBe(403);
    expect(
      checkSameOriginRequest(
        new Headers({ host: 'flows.archwayai.com', origin: 'https://flows.archwayai.com/path' }),
        { requireSameOriginHeader: true },
      )?.status,
    ).toBe(403);
    expect(
      checkSameOriginRequest(
        new Headers({ host: 'flows.archwayai.com', origin: 'https://flows.archwayai.com/' }),
        { requireSameOriginHeader: true },
      )?.status,
    ).toBe(403);
    expect(
      checkSameOriginRequest(
        new Headers({ host: 'flows.archwayai.com', origin: 'https://user@flows.archwayai.com' }),
        { requireSameOriginHeader: true },
      )?.status,
    ).toBe(403);

    // Console-configured expectedOrigin rejects scheme-only mismatch on identical host
    expect(
      checkSameOriginRequest(
        new Headers({ host: 'flows.archwayai.com', origin: 'https://flows.archwayai.com:443' }),
        { requireSameOriginHeader: true, expectedOrigin: 'https://flows.archwayai.com' },
      ),
    ).toBeNull();
    expect(
      checkSameOriginRequest(
        new Headers({ host: 'flows.archwayai.com', origin: 'http://flows.archwayai.com' }),
        { requireSameOriginHeader: true, expectedOrigin: 'https://flows.archwayai.com' },
      )?.status,
    ).toBe(403);

    // Loopback default HTTP port equivalence
    expect(
      checkSameOriginRequest(
        new Headers({ host: '127.0.0.1:80', origin: 'http://127.0.0.1' }),
        { requireSameOriginHeader: true },
      ),
    ).toBeNull();
  });
});
