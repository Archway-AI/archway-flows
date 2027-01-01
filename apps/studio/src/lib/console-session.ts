import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import type { FrameApp, FrameAppGroup, FrameAttention, FrameConsole, FrameLinks, FrameOrg, FrameStore } from '@archwayai/ui/frame';
import { verifyConsoleToken, type ConsoleAuthSuccess } from '@archwayai/flows-extensions/console-auth';
import { studioRetryPath } from './studio-return';

export const CONSOLE_FRAME_SCHEMA = 'archway.console-frame.v1' as const;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const RETURN_PATH_RE = /^\/(?!\/)[^\r\n\u0000-\u001f\u007f]*$/;
const IDENTIFIER_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const APP_SLUG_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const PENDING_TTL_SEC = 600;
const TOKEN_TIMEOUT_MS = 10_000;
const TOKEN_MAX_BYTES = 64 * 1024;
const FRAME_TIMEOUT_MS = 2_000;
const FRAME_MAX_BYTES = 512 * 1024;
const MAX_RETURN_PATH = 1024;
const MAX_SEALED_COOKIE_VALUE_BYTES = 3_600;
const APP_GROUPS = new Set<FrameAppGroup>(['sell', 'engage', 'data', 'run']);
const STORE_HOSTS = new Set<FrameStore['host']>(['archway', 'shopify']);

export interface ConsoleSignInEnvConfig {
  readonly consoleUrl: string;
  readonly clientId: string;
  readonly resourceUri: string;
  readonly redirectUri: string;
  readonly jwksUri: string;
  readonly cookieKeys: readonly string[];
  readonly allowLoopbackHttp: boolean;
}

export interface VerifiedConsoleSession {
  readonly accessToken: string;
  readonly auth: ConsoleAuthSuccess;
  readonly expiresAtSec: number;
}

export function consoleSessionScope(config: ConsoleSignInEnvConfig, auth: ConsoleAuthSuccess): string {
  return createHash('sha256').update(JSON.stringify([
    config.consoleUrl, config.clientId, auth.orgId, auth.subject, auth.storeId,
  ])).digest('hex');
}

export type ReadConsoleSessionResult =
  | { readonly status: 'authenticated'; readonly session: VerifiedConsoleSession }
  | { readonly status: 'unauthenticated' }
  | { readonly status: 'unavailable' };

interface PendingSignInPayload {
  readonly expectedOrgId?: string;
  readonly requestedStoreId?: string;
  readonly codeVerifier: string;
  readonly returnTo: string;
  readonly expiresAtMs: number;
}

interface SealedSessionPayload {
  readonly accessToken: string;
}

interface DerivedSealingKey {
  readonly id: string;
  readonly key: Buffer;
}

function parseStrictOriginOrUrl(value: string, allowLoopbackHttp: boolean, originOnly = false): URL | null {
  if (!value || value.includes('?') || value.includes('#')) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const schemeOk =
    url.protocol === 'https:' ||
    (allowLoopbackHttp && url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname));
  if (!schemeOk || url.username || url.password || url.search || url.hash) return null;
  if (originOnly) {
    return url.origin === value ? url : null;
  }
  return url.href === value || (url.pathname === '/' && url.origin === value) ? url : null;
}

function shortHash(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('base64url').slice(0, 10);
}

function deriveSealingKey(encoded: string): DerivedSealingKey {
  const secret = Buffer.from(encoded, 'base64');
  if (secret.length < 32 || secret.toString('base64') !== encoded) {
    throw new Error('Each Console cookie key must be base64 of at least 32 random bytes.');
  }
  const key = Buffer.from(hkdfSync('sha256', secret, '', 'archway.flows-console-session.v1', 32));
  return { id: shortHash(key), key };
}

function sealRecord(sealingKey: DerivedSealingKey, cookieName: string, record: object): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', sealingKey.key, iv);
  cipher.setAAD(Buffer.from(cookieName, 'utf8'));
  const encrypted = Buffer.concat([
    iv,
    cipher.update(JSON.stringify(record), 'utf8'),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return `${sealingKey.id}.${encrypted.toString('base64url')}`;
}

function openRecord<T>(keys: readonly DerivedSealingKey[], cookieName: string, raw: string): T | null {
  const parts = raw.split('.');
  if (parts.length !== 2) return null;
  const [id, encoded] = parts;
  const match = keys.find(entry => entry.id === id);
  if (!match || !encoded) return null;
  const bytes = Buffer.from(encoded, 'base64url');
  if (bytes.length < 28 || bytes.toString('base64url') !== encoded) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', match.key, bytes.subarray(0, 12), { authTagLength: 16 });
    decipher.setAAD(Buffer.from(cookieName, 'utf8'));
    decipher.setAuthTag(bytes.subarray(-16));
    const plain = Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]);
    return JSON.parse(plain.toString('utf8')) as T;
  } catch {
    return null;
  }
}

export function sanitizeReturnTo(value: string | null | undefined, appOrigin: string, fallback = '/'): string {
  if (!value || !RETURN_PATH_RE.test(value)) return fallback;
  try {
    const parsed = new URL(value, appOrigin);
    if (parsed.origin !== appOrigin || parsed.pathname.startsWith('//') || /%2f|%5c/i.test(parsed.pathname)) {
      return fallback;
    }
    const normalized = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    return normalized.length <= MAX_RETURN_PATH ? normalized : fallback;
  } catch {
    return fallback;
  }
}

export function parseCookieHeader(cookieHeader: string | null | undefined): ReadonlyMap<string, string> {
  const cookies = new Map<string, string>();
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const pair = part.replace(/^[ \t]+/, '');
    const sep = pair.indexOf('=');
    if (sep <= 0) continue;
    const name = pair.slice(0, sep);
    if (!cookies.has(name)) cookies.set(name, pair.slice(sep + 1));
  }
  return cookies;
}

export function readConsoleSignInEnvConfig(env: NodeJS.ProcessEnv = process.env): ConsoleSignInEnvConfig | null {
  const consoleUrl = env.ARCHWAY_CONSOLE_URL?.trim();
  if (!consoleUrl) return null;
  const allowLoopbackHttp = env.ARCHWAY_CONSOLE_ALLOW_LOOPBACK_HTTP === '1';
  const parsedConsole = parseStrictOriginOrUrl(consoleUrl, allowLoopbackHttp, true);
  if (!parsedConsole) {
    throw new Error('ARCHWAY_CONSOLE_URL must be a canonical https origin (or loopback http with ARCHWAY_CONSOLE_ALLOW_LOOPBACK_HTTP=1).');
  }
  const clientId = env.ARCHWAY_CONSOLE_CLIENT_ID?.trim() ?? '';
  const resourceUri = env.ARCHWAY_CONSOLE_RESOURCE_URI?.trim() || env.ARCHWAY_FLOWS_API_URL?.trim() || '';
  const redirectUri = env.ARCHWAY_CONSOLE_REDIRECT_URI?.trim() ?? '';
  const jwksUri = env.ARCHWAY_CONSOLE_JWKS_URL?.trim() || `${parsedConsole.origin}/api/auth/jwks`;
  const cookieKeys = (env.ARCHWAY_CONSOLE_COOKIE_KEYS ?? '')
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean);

  if (!clientId || !resourceUri || !redirectUri || cookieKeys.length === 0) {
    throw new Error(
      'ARCHWAY_CONSOLE_URL requires ARCHWAY_CONSOLE_CLIENT_ID, ARCHWAY_CONSOLE_RESOURCE_URI (or ARCHWAY_FLOWS_API_URL), ARCHWAY_CONSOLE_REDIRECT_URI, and ARCHWAY_CONSOLE_COOKIE_KEYS.',
    );
  }
  if (!parseStrictOriginOrUrl(resourceUri, allowLoopbackHttp, false)) {
    throw new Error('ARCHWAY_CONSOLE_RESOURCE_URI must be a valid canonical URL.');
  }
  if (!parseStrictOriginOrUrl(redirectUri, allowLoopbackHttp, false)) {
    throw new Error('ARCHWAY_CONSOLE_REDIRECT_URI must be a valid canonical URL.');
  }
  const parsedJwks = parseStrictOriginOrUrl(jwksUri, allowLoopbackHttp, false);
  if (!parsedJwks || parsedJwks.origin !== parsedConsole.origin) {
    throw new Error('ARCHWAY_CONSOLE_JWKS_URL must be a valid canonical URL on the Console origin.');
  }
  cookieKeys.forEach(deriveSealingKey);

  return {
    consoleUrl: parsedConsole.origin,
    clientId,
    resourceUri,
    redirectUri,
    jwksUri,
    cookieKeys,
    allowLoopbackHttp,
  };
}

function cookieNamesFor(config: ConsoleSignInEnvConfig) {
  const callbackUrl = new URL(config.redirectUri);
  const secure = callbackUrl.protocol === 'https:';
  const prefix = `${secure ? '__Host-' : ''}archway-flows`;
  const clientHash = shortHash(config.clientId);
  return {
    secure,
    appOrigin: callbackUrl.origin,
    sessionCookie: `${prefix}-session-${clientHash}`,
    pendingPrefix: `${prefix}-signin-${clientHash}.`,
    attributes: `; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`,
  };
}

export function getConsoleSessionCookieName(config: ConsoleSignInEnvConfig): string {
  return cookieNamesFor(config).sessionCookie;
}

function buildCookieHeader(name: string, value: string, attributes: string, maxAgeSec: number): string {
  return `${name}=${value}${attributes}; Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`;
}

function securityHeaders(setCookies: readonly string[] = []): Headers {
  const headers = new Headers({
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  for (const cookie of setCookies) headers.append('Set-Cookie', cookie);
  return headers;
}

async function fetchBoundedJson(
  url: string,
  init: RequestInit,
  options: { fetchImpl?: typeof fetch; timeoutMs: number; maxBytes: number },
): Promise<{ status: number; body: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const response = await (options.fetchImpl ?? fetch)(url, {
      ...init,
      redirect: 'error',
      signal: controller.signal,
    });
    if (response.redirected) throw new Error('Unexpected redirect');
    const declared = Number(response.headers.get('content-length') ?? 0);
    if (Number.isFinite(declared) && declared > options.maxBytes) {
      throw new Error('Response too large');
    }
    const reader = response.body?.getReader();
    if (!reader) return { status: response.status, body: null };
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        total += next.value.byteLength;
        if (total > options.maxBytes) {
          await reader.cancel();
          throw new Error('Response too large');
        }
        chunks.push(next.value);
      }
    } finally {
      reader.releaseLock();
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    let body: unknown = null;
    try {
      body = text.trim() ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyConsoleAccessTokenDetailed(
  accessToken: string,
  config: ConsoleSignInEnvConfig,
  options: { fetchImpl?: typeof fetch; nowMs?: () => number } = {},
): Promise<ReadConsoleSessionResult> {
  const nowMs = options.nowMs ?? Date.now;
  const result = await verifyConsoleToken(
    accessToken,
    {
      issuerUrl: config.consoleUrl,
      resourceUri: config.resourceUri,
      jwksUri: config.jwksUri,
      allowedClientIds: [config.clientId],
      firstPartyClientIds: [config.clientId],
      acceptProfileScope: true,
      allowLoopbackHttp: config.allowLoopbackHttp,
    },
    {
      fetch: options.fetchImpl,
      now: nowMs,
      timeoutMs: 5_000,
    },
  );
  if (!result.ok) {
    return result.status === 503 ? { status: 'unavailable' } : { status: 'unauthenticated' };
  }
  if (result.expiresAtMs <= nowMs()) return { status: 'unauthenticated' };
  return {
    status: 'authenticated',
    session: {
      accessToken,
      auth: result,
      expiresAtSec: Math.floor(result.expiresAtMs / 1000),
    },
  };
}

export async function verifyConsoleAccessToken(
  accessToken: string,
  config: ConsoleSignInEnvConfig,
  options: { fetchImpl?: typeof fetch; nowMs?: () => number } = {},
): Promise<VerifiedConsoleSession | null> {
  const res = await verifyConsoleAccessTokenDetailed(accessToken, config, options);
  return res.status === 'authenticated' ? res.session : null;
}

export async function readConsoleSessionFromCookieValueDetailed(
  cookieValue: string | undefined,
  config: ConsoleSignInEnvConfig,
  options: { fetchImpl?: typeof fetch; nowMs?: () => number } = {},
): Promise<ReadConsoleSessionResult> {
  if (!cookieValue) return { status: 'unauthenticated' };
  const { sessionCookie } = cookieNamesFor(config);
  const keys = config.cookieKeys.map(deriveSealingKey);
  const sealed = openRecord<SealedSessionPayload>(keys, sessionCookie, cookieValue);
  if (!sealed || typeof sealed.accessToken !== 'string' || !sealed.accessToken) {
    return { status: 'unauthenticated' };
  }
  return verifyConsoleAccessTokenDetailed(sealed.accessToken, config, options);
}

export async function readConsoleSessionFromCookieValue(
  cookieValue: string | undefined,
  config: ConsoleSignInEnvConfig,
  options: { fetchImpl?: typeof fetch; nowMs?: () => number } = {},
): Promise<VerifiedConsoleSession | null> {
  const res = await readConsoleSessionFromCookieValueDetailed(cookieValue, config, options);
  return res.status === 'authenticated' ? res.session : null;
}

export async function readConsoleSessionDetailed(
  request: Request,
  config: ConsoleSignInEnvConfig,
  options: { fetchImpl?: typeof fetch; nowMs?: () => number } = {},
): Promise<ReadConsoleSessionResult> {
  const { sessionCookie } = cookieNamesFor(config);
  const value = parseCookieHeader(request.headers.get('cookie')).get(sessionCookie);
  return readConsoleSessionFromCookieValueDetailed(value, config, options);
}

export async function readConsoleSessionFromRequest(
  request: Request,
  config: ConsoleSignInEnvConfig,
  options: { fetchImpl?: typeof fetch; nowMs?: () => number } = {},
): Promise<VerifiedConsoleSession | null> {
  const res = await readConsoleSessionDetailed(request, config, options);
  return res.status === 'authenticated' ? res.session : null;
}

// The link selects a destination, never a tenant. Recheck the verified session on the way back.
export function consolePageGate(page: URL, sessionOrgId?: string): Response | undefined {
  const orgs = page.searchParams.getAll('org_id');
  if (!orgs.length) return;
  const [org] = orgs;
  if (orgs.length !== 1 || !org || !IDENTIFIER_RE.test(org)) {
    return new Response('Open a new organization link from Console.', { status: 400 });
  }
  if (org === sessionOrgId) return;
  if (page.searchParams.get('flows_reauth') === '1') {
    return new Response('Choose the requested organization in Console and open Automations again.', {
      status: 403,
      headers: securityHeaders(),
    });
  }

  const back = new URL(page);
  for (const key of ['_rsc', 'code', 'state', 'error']) back.searchParams.delete(key);
  back.searchParams.set('flows_reauth', '1');
  const returnTo = sanitizeReturnTo(back.pathname + back.search, page.origin);
  const signIn = new URL('/api/auth/sign-in', page);
  signIn.search = new URLSearchParams({ org_id: org, returnTo }).toString();
  const storeId = page.searchParams.get('store_id');
  if (storeId) signIn.searchParams.set('store_id', storeId);
  const headers = securityHeaders();
  headers.set('Location', signIn.href);
  return new Response(null, { status: 302, headers });
}

export function startConsoleSignIn(
  request: Request,
  config: ConsoleSignInEnvConfig,
  options: { nowMs?: () => number } = {},
): Response {
  const names = cookieNamesFor(config);
  const sealingKey = deriveSealingKey(config.cookieKeys[0]!);
  const nowMs = options.nowMs ?? Date.now;
  const query = new URL(request.url).searchParams;
  const returnTo = sanitizeReturnTo(query.get('returnTo'), names.appOrigin, '/');
  const store = query.get('store_id')?.trim();
  const storeId = store && IDENTIFIER_RE.test(store) ? store : undefined;

  const existingCookies = parseCookieHeader(request.headers.get('cookie'));
  const setCookies: string[] = [];
  for (const name of existingCookies.keys()) {
    if (name.startsWith(names.pendingPrefix)) {
      setCookies.push(buildCookieHeader(name, '', names.attributes, 0));
    }
  }

  const state = randomBytes(32).toString('base64url');
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  const pendingCookieName = `${names.pendingPrefix}${shortHash(state)}`;
  const pendingValue = sealRecord(sealingKey, pendingCookieName, {
    codeVerifier,
    returnTo,
    ...(query.get('org_id') ? { expectedOrgId: query.get('org_id')! } : {}),
    ...(storeId ? { requestedStoreId: storeId } : {}),
    expiresAtMs: nowMs() + PENDING_TTL_SEC * 1000,
  } satisfies PendingSignInPayload);
  setCookies.push(buildCookieHeader(pendingCookieName, pendingValue, names.attributes, PENDING_TTL_SEC));

  const authorizeUrl = new URL(`${config.consoleUrl}/api/auth/oauth2/authorize`);
  authorizeUrl.searchParams.set('response_type', 'code');
  authorizeUrl.searchParams.set('client_id', config.clientId);
  authorizeUrl.searchParams.set('redirect_uri', config.redirectUri);
  authorizeUrl.searchParams.set('scope', 'profile');
  authorizeUrl.searchParams.set('resource', config.resourceUri);
  authorizeUrl.searchParams.set('state', state);
  authorizeUrl.searchParams.set('code_challenge', codeChallenge);
  authorizeUrl.searchParams.set('code_challenge_method', 'S256');
  if (storeId) {
    authorizeUrl.searchParams.set('store_id', storeId);
  }

  const headers = securityHeaders(setCookies);
  headers.set('Location', authorizeUrl.toString());
  return new Response(null, { status: 302, headers });
}

export async function completeConsoleSignInCallback(
  request: Request,
  config: ConsoleSignInEnvConfig,
  options: { fetchImpl?: typeof fetch; nowMs?: () => number } = {},
): Promise<Response> {
  const names = cookieNamesFor(config);
  const keys = config.cookieKeys.map(deriveSealingKey);
  const nowMs = options.nowMs ?? Date.now;
  const query = new URL(request.url).searchParams;

  const failRedirect = (reason: string, clearCookies: readonly string[] = [], retry?: URLSearchParams) => {
    const headers = securityHeaders(clearCookies);
    const params = new URLSearchParams({ error: reason });
    retry?.forEach((value, key) => params.set(key, value));
    headers.set('Location', '/sign-in?' + params);
    return new Response(null, { status: 302, headers });
  };

  const oauthError = query.get('error');
  const states = query.getAll('state');
  const codes = query.getAll('code');
  const cookies = parseCookieHeader(request.headers.get('cookie'));

  if (oauthError) {
    const clearCookies: string[] = [];
    if (states.length === 1 && states[0]) {
      const pendingCookieName = `${names.pendingPrefix}${shortHash(states[0])}`;
      if (cookies.has(pendingCookieName)) {
        clearCookies.push(buildCookieHeader(pendingCookieName, '', names.attributes, 0));
      }
    }
    return failRedirect('console_denied', clearCookies);
  }
  if (states.length !== 1 || codes.length !== 1 || !states[0] || !codes[0]) {
    return failRedirect('invalid_callback');
  }

  const state = states[0];
  const code = codes[0];
  const pendingCookieName = `${names.pendingPrefix}${shortHash(state)}`;
  const clearPending = buildCookieHeader(pendingCookieName, '', names.attributes, 0);
  const pendingRaw = cookies.get(pendingCookieName);
  if (!pendingRaw) {
    return failRedirect('expired_sign_in', [clearPending]);
  }
  const pending = openRecord<PendingSignInPayload>(keys, pendingCookieName, pendingRaw);
  if (
    !pending ||
    typeof pending.codeVerifier !== 'string' ||
    typeof pending.returnTo !== 'string' ||
    typeof pending.expiresAtMs !== 'number' ||
    pending.expiresAtMs <= nowMs()
  ) {
    return failRedirect('expired_sign_in', [clearPending]);
  }

  const returnTo = sanitizeReturnTo(pending.returnTo, names.appOrigin, '/');
  const retry = new URLSearchParams({ returnTo: studioRetryPath(new URL(returnTo, names.appOrigin)) });
  // An org_id on the error page itself would restart sign-in without a click.
  if (pending.expectedOrgId && IDENTIFIER_RE.test(pending.expectedOrgId)) retry.set('retryOrg', pending.expectedOrgId);
  if (pending.requestedStoreId) retry.set('retryStore', pending.requestedStoreId);

  let tokenResponse: { status: number; body: unknown };
  try {
    tokenResponse = await fetchBoundedJson(
      `${config.consoleUrl}/api/auth/oauth2/token`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          code_verifier: pending.codeVerifier,
          redirect_uri: config.redirectUri,
          client_id: config.clientId,
          resource: config.resourceUri,
        }).toString(),
      },
      { fetchImpl: options.fetchImpl, timeoutMs: TOKEN_TIMEOUT_MS, maxBytes: TOKEN_MAX_BYTES },
    );
  } catch {
    return failRedirect('console_unavailable', [clearPending], retry);
  }

  if (tokenResponse.status >= 500) {
    return failRedirect('console_unavailable', [clearPending], retry);
  }
  const tokenBody =
    tokenResponse.body && typeof tokenResponse.body === 'object'
      ? (tokenResponse.body as Record<string, unknown>)
      : null;
  const accessToken = typeof tokenBody?.access_token === 'string' ? tokenBody.access_token : null;
  const tokenType = tokenBody?.token_type;
  if (
    tokenResponse.status !== 200 ||
    !accessToken ||
    typeof tokenType !== 'string' ||
    tokenType.toLowerCase() !== 'bearer'
  ) {
    return failRedirect('token_exchange_failed', [clearPending], retry);
  }

  const verified = await verifyConsoleAccessTokenDetailed(accessToken, config, options);
  if (verified.status === 'unavailable') {
    return failRedirect('console_unavailable', [clearPending], retry);
  }
  if (verified.status !== 'authenticated') {
    return failRedirect('token_refused', [clearPending], retry);
  }

  if (pending.expectedOrgId && pending.expectedOrgId !== verified.session.auth.orgId) {
    return failRedirect('organization_mismatch', [clearPending]);
  }

  const sealedSession = sealRecord(keys[0]!, names.sessionCookie, {
    accessToken,
  } satisfies SealedSessionPayload);
  if (Buffer.byteLength(sealedSession, 'utf8') > MAX_SEALED_COOKIE_VALUE_BYTES) {
    return failRedirect('token_refused', [clearPending], retry);
  }

  const ttlSec = Math.max(1, Math.floor((verified.session.auth.expiresAtMs - nowMs()) / 1000));
  const headers = securityHeaders([
    clearPending,
    buildCookieHeader(names.sessionCookie, sealedSession, names.attributes, ttlSec),
  ]);
  headers.set('Location', returnTo);
  return new Response(null, { status: 302, headers });
}

export function buildConsoleSignOutResponse(request: Request, config: ConsoleSignInEnvConfig | null): Response {
  const clearCookies: string[] = [];
  if (config) {
    const names = cookieNamesFor(config);
    clearCookies.push(buildCookieHeader(names.sessionCookie, '', names.attributes, 0));
    for (const name of parseCookieHeader(request.headers.get('cookie')).keys()) {
      if (name.startsWith(names.pendingPrefix)) {
        clearCookies.push(buildCookieHeader(name, '', names.attributes, 0));
      }
    }
  }
  const accept = request.headers.get('accept') ?? '';
  const headers = securityHeaders(clearCookies);
  if (accept.includes('application/json')) {
    headers.set('Content-Type', 'application/json; charset=utf-8');
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
  }
  headers.set('Location', config ? '/sign-in' : '/');
  return new Response(null, { status: 303, headers });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readShortString(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLen ? trimmed : null;
}

function joinConsolePath(consoleOrigin: string, rawPath: unknown): string | null {
  if (typeof rawPath !== 'string' || !RETURN_PATH_RE.test(rawPath)) return null;
  try {
    const joined = new URL(rawPath, consoleOrigin);
    if (joined.origin !== consoleOrigin || joined.pathname.startsWith('//')) return null;
    return joined.toString();
  } catch {
    return null;
  }
}

function parseFrameOrg(raw: unknown): FrameOrg | null {
  if (!isRecord(raw)) return null;
  const id = readShortString(raw.id, 128);
  const name = readShortString(raw.name, 80);
  const role = readShortString(raw.role, 32);
  if (!id || !name || !role) return null;
  return { id, name, role };
}

function parseConsoleFramePayload(
  raw: unknown,
  consoleOrigin: string,
  allowLoopbackHttp: boolean,
  expectedOrgId?: string,
): FrameConsole | null {
  if (!isRecord(raw) || raw.schema !== CONSOLE_FRAME_SCHEMA) return null;
  const org = parseFrameOrg(raw.org);
  if (!org) return null;
  if (expectedOrgId !== undefined && org.id !== expectedOrgId) return null;
  if (!Array.isArray(raw.otherOrgs) || !Array.isArray(raw.apps) || !Array.isArray(raw.stores)) return null;

  const otherOrgs: FrameOrg[] = [];
  for (const item of raw.otherOrgs) {
    const parsed = parseFrameOrg(item);
    if (!parsed) return null;
    otherOrgs.push(parsed);
  }

  const apps: FrameApp[] = [];
  for (const item of raw.apps) {
    if (!isRecord(item)) return null;
    const slug = readShortString(item.slug, 64);
    const name = readShortString(item.name, 80);
    const url = readShortString(item.url, 512);
    const group = item.group as FrameAppGroup;
    if (!slug || !APP_SLUG_RE.test(slug) || !name || !url || !APP_GROUPS.has(group) || !Array.isArray(item.storeIds)) return null;
    if (!parseStrictOriginOrUrl(url, allowLoopbackHttp, false)) return null;
    const storeIds: string[] = [];
    for (const sid of item.storeIds) {
      const parsedId = readShortString(sid, 128);
      if (!parsedId) return null;
      storeIds.push(parsedId);
    }
    apps.push({ slug, name, url, group, storeIds });
  }

  const stores: FrameStore[] = [];
  for (const item of raw.stores) {
    if (!isRecord(item)) return null;
    const id = readShortString(item.id, 128);
    const name = readShortString(item.name, 80);
    const host = item.host as FrameStore['host'];
    if (!id || !name || !STORE_HOSTS.has(host)) return null;
    stores.push({ id, name, host });
  }

  if (!isRecord(raw.attention)) return null;
  const total = raw.attention.total;
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) return null;
  if (!isRecord(raw.attention.byApp) || !Array.isArray(raw.attention.incomplete)) return null;
  const byApp: Record<string, number> = {};
  for (const [slug, count] of Object.entries(raw.attention.byApp)) {
    if (!APP_SLUG_RE.test(slug) || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
      return null;
    }
    byApp[slug] = count;
  }
  const incomplete: string[] = [];
  for (const slug of raw.attention.incomplete) {
    const parsedSlug = readShortString(slug, 64);
    if (!parsedSlug || !APP_SLUG_RE.test(parsedSlug)) return null;
    incomplete.push(parsedSlug);
  }
  const attention: FrameAttention = { total, byApp, incomplete };

  if (!isRecord(raw.links)) return null;
  const home = joinConsolePath(consoleOrigin, raw.links.home);
  const storesLink = joinConsolePath(consoleOrigin, raw.links.stores);
  const attentionLink = joinConsolePath(consoleOrigin, raw.links.attention);
  const mySettings = joinConsolePath(consoleOrigin, raw.links.mySettings);
  const people = raw.links.people === null ? null : joinConsolePath(consoleOrigin, raw.links.people);
  const orgSettings = raw.links.orgSettings === null ? null : joinConsolePath(consoleOrigin, raw.links.orgSettings);
  if (
    !home ||
    !storesLink ||
    !attentionLink ||
    !mySettings ||
    (raw.links.people !== null && !people) ||
    (raw.links.orgSettings !== null && !orgSettings)
  ) {
    return null;
  }
  const links: FrameLinks = {
    home,
    stores: storesLink,
    attention: attentionLink,
    people,
    orgSettings,
    mySettings,
  };

  return { org, otherOrgs, apps, stores, attention, links };
}

export async function fetchConsoleFrameData(
  config: ConsoleSignInEnvConfig,
  accessToken: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number; expectedOrgId?: string } = {},
): Promise<FrameConsole | null> {
  try {
    const answer = await fetchBoundedJson(
      `${config.consoleUrl}/api/apps/v1/frame`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
      },
      {
        fetchImpl: options.fetchImpl,
        timeoutMs: options.timeoutMs ?? FRAME_TIMEOUT_MS,
        maxBytes: FRAME_MAX_BYTES,
      },
    );
    if (answer.status !== 200) return null;
    return parseConsoleFramePayload(
      answer.body,
      config.consoleUrl,
      config.allowLoopbackHttp,
      options.expectedOrgId,
    );
  } catch {
    return null;
  }
}
