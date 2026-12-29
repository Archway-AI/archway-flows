import { createPublicKey, verify, type JsonWebKey, type KeyObject } from 'node:crypto';
import { canonicalizeJson } from '@archwayai/flows-config';
import { isObject } from './json-schema.js';

export interface ConsoleJwks { keys: JsonWebKey[] }
export interface ConsoleAuthConfig { issuerUrl: string; resourceUri: string; jwks?: ConsoleJwks; jwksUri?: string; clockSkewSeconds?: number; requiredScopes?: readonly string[]; acceptProfileScope?: boolean; firstPartyClientIds?: readonly string[]; allowLoopbackHttp?: boolean; jwksCacheTtlSeconds?: number; jwksCooldownSeconds?: number; jwksRefreshCooldownMs?: number; allowedJwksOrigins?: readonly string[]; allowedClientIds?: readonly string[]; maxTokenLifetimeSeconds?: number; now?: () => number }
export type ConsoleAuthSuccess = { ok: true; actorKind: 'person'; expiresAtMs: number; subject: string; orgId: string; orgRole: string; storeId?: string; storeRole?: string; scopes: string[]; clientId?: string; firstPartyProfileSession?: boolean; name?: string; email?: string };
/** Failure reason is internal audit data. HTTP callers must expose only error, never reason, in response bodies or WWW-Authenticate. */
export type ConsoleAuthResult = ConsoleAuthSuccess | { ok: false; status: 401 | 403 | 503; error: string; reason: string };
const unauthorized = (reason: string): ConsoleAuthResult => ({ ok: false, status: 401, error: 'invalid_token', reason });
const forbidden = (reason: string): ConsoleAuthResult => ({ ok: false, status: 403, error: 'forbidden', reason });
class JwksUnavailable extends Error {}
class InvalidJwks extends Error {}
interface CacheEntry { keys: JsonWebKey[]; fetchedAt: number; lastAttemptAt: number; pending?: Promise<JsonWebKey[]>; lastFailure?: unknown }
const cache = new Map<string, CacheEntry>();
export interface ConsoleAuthOptions { now?: () => number; fetch?: typeof fetch; timeoutMs?: number }
export function clearConsoleJwksCache(): void { cache.clear(); }
export function extractBearerToken(header: string | null | undefined): string | null { const match = /^Bearer ([A-Za-z0-9._~-]+)$/i.exec(header ?? ''); return match?.[1] ?? null; }
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
function urlValid(value: unknown, allowLoopbackHttp = false): value is string {
  if (typeof value !== 'string' || value.includes('?') || value.includes('#')) return false;
  try {
    const url = new URL(value);
    const schemeOk = url.protocol === 'https:' || (allowLoopbackHttp && url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname));
    return schemeOk && !url.username && !url.password && !url.search && !url.hash && (url.href === value || (url.pathname === '/' && url.origin === value));
  } catch { return false; }
}
function safeObject(value: unknown): value is Record<string, unknown> {
  try { canonicalizeJson(value); } catch { return false; }
  const visit = (v: unknown): boolean => Array.isArray(v) ? v.every(visit) : isObject(v) ? Object.entries(v).every(([k, item]) => !['__proto__', 'constructor', 'prototype'].includes(k) && visit(item)) : true;
  return isObject(value) && visit(value);
}
function decode(part: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(part) || part.length % 4 === 1) throw new Error('Invalid base64url');
  const bytes = Buffer.from(part, 'base64url');
  if (bytes.toString('base64url') !== part) throw new Error('Invalid base64url');
  return bytes;
}
function decodeObject(part: string): Record<string, unknown> {
  const bytes = decode(part); const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); const parsed: unknown = JSON.parse(text);
  if (!safeObject(parsed)) throw new Error('Invalid JSON');
  return parsed;
}
async function fetchKeys(uri: string, fetcher: typeof fetch, timeoutMs: number): Promise<JsonWebKey[]> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new JwksUnavailable('JWKS timeout')); }, timeoutMs); });
  const load = async (): Promise<JsonWebKey[]> => {
  let response: Response;
  try { response = await fetcher(uri, { redirect: 'error', headers: { accept: 'application/json' }, signal: controller.signal }); } catch { throw new JwksUnavailable('JWKS network error'); }
  if (response.status === 429 || response.status >= 500) throw new JwksUnavailable('JWKS server error');
  if (!response.ok || response.redirected || !response.body || !/^(?:application\/json|application\/jwk-set\+json)(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '') || Number(response.headers.get('content-length') ?? 0) > 262144) throw new InvalidJwks('Invalid JWKS response');
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  try { for (;;) { const item = await reader.read(); if (item.done) break; size += item.value.length; if (size > 262144) { await reader.cancel(); throw new Error('JWKS too large'); } chunks.push(item.value); } } finally { reader.releaseLock(); }
  const bytes = Buffer.concat(chunks); const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!safeObject(parsed) || !Array.isArray(parsed.keys) || parsed.keys.length > 100 || !parsed.keys.every(isObject)) throw new Error('Invalid JWKS');
  return parsed.keys as JsonWebKey[];
  };
  try { return await Promise.race([load(), timeout]); } finally { if (timer) clearTimeout(timer); }
}
async function getKeys(config: ConsoleAuthConfig, kid: string, now: number, options: ConsoleAuthOptions): Promise<JsonWebKey[]> {
  if (config.jwks) {
    if (!safeObject(config.jwks) || !Array.isArray(config.jwks.keys) || config.jwks.keys.length > 100 || !config.jwks.keys.every(isObject)) throw new Error('Invalid JWKS');
    return config.jwks.keys;
  }
  const uri = config.jwksUri!;
  const ttl = config.jwksCacheTtlSeconds ?? 300;
  const cooldown = (config.jwksRefreshCooldownMs ?? (config.jwksCooldownSeconds === undefined ? 10000 : config.jwksCooldownSeconds * 1000)) / 1000;
  let entry = cache.get(uri);
  const valid = entry !== undefined && now - entry.fetchedAt < ttl;
  if (valid && entry!.keys.some(key => key.kid === kid)) return entry!.keys;
  if (entry?.pending) return entry.pending;
  if (entry && now - entry.lastAttemptAt < cooldown) {
    if (valid && !entry.lastFailure) return entry.keys;
    throw entry.lastFailure ?? new JwksUnavailable('JWKS fetch cooldown');
  }
  if (!entry) { entry = { keys: [], fetchedAt: -Infinity, lastAttemptAt: -Infinity }; cache.set(uri, entry); }
  entry.lastAttemptAt = now;
  const current = entry;
  const pending = fetchKeys(uri, options.fetch ?? fetch, options.timeoutMs ?? 5000).then(keys => {
    current.keys = keys;
    current.fetchedAt = now;
    delete current.lastFailure;
    return keys;
  }).catch(error => {
    current.lastFailure = error;
    if (now - current.fetchedAt < ttl && current.keys.some(key => key.kid === kid)) return current.keys;
    throw error;
  }).finally(() => { delete current.pending; });
  current.pending = pending;
  return pending;
}
function selectKey(keys: JsonWebKey[], kid: string, alg: string): KeyObject {
  const matches = keys.filter(key => key.kid === kid);
  if (matches.length !== 1) throw new Error('Unknown or ambiguous key');
  const key = matches[0]!;
  if (key.use !== undefined && key.use !== 'sig' || key.alg !== undefined && key.alg !== alg || key.key_ops !== undefined && (!Array.isArray(key.key_ops) || key.key_ops.length !== 1 || key.key_ops[0] !== 'verify') || key.d !== undefined) throw new Error('Invalid key usage');
  if (alg === 'RS256' && key.kty !== 'RSA' || alg === 'ES256' && (key.kty !== 'EC' || key.crv !== 'P-256')) throw new Error('Invalid key type');
  if (alg === 'RS256') {
    if (typeof key.e !== 'string') throw new Error('Invalid RSA exponent');
    const bytes = decode(key.e);
    if (!bytes.length || bytes[0] === 0) throw new Error('Invalid RSA exponent');
    const exponent = BigInt(`0x${bytes.toString('hex')}`);
    if (exponent < 65537n || exponent % 2n !== 1n) throw new Error('Weak RSA exponent');
  }
  const publicKey = createPublicKey({ key, format: 'jwk' });
  if (alg === 'RS256' && (publicKey.asymmetricKeyType !== 'rsa' || (publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048)) throw new Error('Weak RSA key');
  if (alg === 'ES256' && (publicKey.asymmetricKeyType !== 'ec' || publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1')) throw new Error('Invalid EC key');
  return publicKey;
}
export async function verifyConsoleToken(token: string, config: ConsoleAuthConfig, options: ConsoleAuthOptions = {}): Promise<ConsoleAuthResult> {
  try {
    const skew = config.clockSkewSeconds ?? 30;
    const cooldown = config.jwksRefreshCooldownMs ?? (config.jwksCooldownSeconds === undefined ? 10000 : config.jwksCooldownSeconds * 1000);
    const maxLifetime = config.maxTokenLifetimeSeconds ?? 86400;
    const allowLoopback = config.allowLoopbackHttp === true;
    if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 2147483647) || !urlValid(config.issuerUrl, allowLoopback) || !urlValid(config.resourceUri, allowLoopback) || (config.jwks === undefined) === (config.jwksUri === undefined) || config.jwksUri !== undefined && (!urlValid(config.jwksUri, allowLoopback) || new URL(config.jwksUri).origin !== new URL(config.issuerUrl).origin && !config.allowedJwksOrigins?.includes(new URL(config.jwksUri).origin)) || !Number.isInteger(skew) || skew < 0 || skew > 30 || !Number.isFinite(config.jwksCacheTtlSeconds ?? 300) || (config.jwksCacheTtlSeconds ?? 300) < 0 || !Number.isFinite(cooldown) || cooldown < 5000 || !Number.isSafeInteger(maxLifetime) || maxLifetime < 1 || config.allowedClientIds !== undefined && (!Array.isArray(config.allowedClientIds) || config.allowedClientIds.length === 0 || config.allowedClientIds.some(x => typeof x !== 'string' || !x)) || config.firstPartyClientIds !== undefined && (!Array.isArray(config.firstPartyClientIds) || config.firstPartyClientIds.length === 0 || config.firstPartyClientIds.some(x => typeof x !== 'string' || !x)) || config.acceptProfileScope === true && (!Array.isArray(config.firstPartyClientIds) || config.firstPartyClientIds.length === 0)) return unauthorized('invalid_config');
    if (typeof token !== 'string' || token.length > 8192) return unauthorized('malformed_token');
    const parts = token.split('.'); if (parts.length !== 3) return unauthorized('malformed_token');
    const header = decodeObject(parts[0]!); const payload = decodeObject(parts[1]!); const signature = decode(parts[2]!);
    if (!['RS256', 'ES256'].includes(String(header.alg)) || typeof header.kid !== 'string' || !header.kid || 'crit' in header || typeof header.typ !== 'string' || !/^(?:application\/)?at\+jwt$/i.test(header.typ)) return unauthorized('invalid_header');
    const now = Math.floor((options.now ?? config.now ?? Date.now)() / 1000); if (!Number.isSafeInteger(now)) return unauthorized('invalid_config');
    const identifier = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(v);
    const timestamp = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
    if (payload.iss !== config.issuerUrl || !(payload.aud === config.resourceUri || Array.isArray(payload.aud) && payload.aud.every(x => typeof x === 'string') && payload.aud.includes(config.resourceUri)) || !identifier(payload.sub) || !identifier(payload.org_id) || typeof payload.org_role !== 'string' || !/^[a-z0-9_:-]{1,64}$/.test(payload.org_role) || !timestamp(payload.exp) || now >= payload.exp + skew || !timestamp(payload.iat) || payload.iat >= payload.exp || payload.iat > now + skew || payload.exp - payload.iat > maxLifetime || payload.nbf !== undefined && (!timestamp(payload.nbf) || payload.nbf >= payload.exp || payload.nbf > now + skew) || config.allowedClientIds !== undefined && (typeof (payload.client_id ?? payload.azp) !== 'string' || !config.allowedClientIds.includes((payload.client_id ?? payload.azp) as string))) return unauthorized('invalid_claims');
    const keys = await getKeys(config, header.kid, now, options); const key = selectKey(keys, header.kid, header.alg as string);
    const valid = header.alg === 'ES256' && signature.length !== 64 ? false : verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), header.alg === 'ES256' ? { key, dsaEncoding: 'ieee-p1363' } : key, signature);
    if (!valid) return unauthorized('invalid_signature');
    if (payload.actor_kind !== 'person') return forbidden('invalid_actor_kind');
    const hasStoreId = Object.hasOwn(payload, 'store_id'); const hasStoreRole = Object.hasOwn(payload, 'store_role');
    if (hasStoreId || hasStoreRole) {
      if (!hasStoreId || !hasStoreRole) return forbidden('incomplete_store_claim');
      if (payload.org_role !== 'owner' && payload.org_role !== 'admin') return forbidden('non_admin_store_claim');
      if (!identifier(payload.store_id) || payload.store_role !== payload.org_role) return forbidden('invalid_store_claim');
    }
    if (payload.scope !== undefined && typeof payload.scope !== 'string') return unauthorized('invalid_scope');
    const scopes = typeof payload.scope === 'string' ? payload.scope.split(/\s+/).filter(Boolean) : [];
    const clientIdClaim = typeof (payload.client_id ?? payload.azp) === 'string' ? ((payload.client_id ?? payload.azp) as string) : undefined;
    const email = scopes.includes('email') && typeof payload.email === 'string' ? payload.email.trim() : '';
    const name = scopes.includes('profile') && typeof payload.name === 'string' ? payload.name.replace(/[\p{Cc}\p{Cf}]/gu, '').trim() : '';
    const isFirstPartyProfile = config.acceptProfileScope === true && Boolean(clientIdClaim && config.firstPartyClientIds?.includes(clientIdClaim)) && scopes.includes('profile') && !scopes.some(s => s.startsWith('flows:'));
    const required = config.requiredScopes?.length ? config.requiredScopes : (isFirstPartyProfile ? [] : ['flows:read']);
    if (required.some(scope => !scopes.includes(scope))) return { ok: false, status: 403, error: 'insufficient_scope', reason: 'insufficient_scope' };
    return { ok: true, actorKind: 'person', expiresAtMs: payload.exp * 1000, subject: payload.sub, orgId: payload.org_id, orgRole: payload.org_role, storeId: hasStoreId ? payload.store_id as string : undefined, storeRole: hasStoreRole ? payload.store_role as string : undefined, scopes, ...(clientIdClaim ? { clientId: clientIdClaim } : {}), ...(isFirstPartyProfile ? { firstPartyProfileSession: true } : {}), ...(email.length <= 254 && /^[^@\s\p{Cc}\p{Cf}]+@[^@\s\p{Cc}\p{Cf}]+$/u.test(email) ? { email } : {}), ...(name && name.length <= 200 ? { name } : {}) };
  } catch (error) { return error instanceof JwksUnavailable ? { ok: false, status: 503, error: 'temporarily_unavailable', reason: 'jwks_unavailable' } : unauthorized('invalid_token'); }
}
export const FLOWS_CONSOLE_APP_MANIFEST = {
  schema: 'archway.console-app.v1',
  appSlug: 'flows',
  displayName: 'Flows',
  category: 'automation',
  tier: 1,
  launcherOrder: 65,
  storeScope: 'optional',
  surfaces: {
    studioUrl: 'https://flows.archwayai.com',
    apiBaseUrl: 'https://api.flows.archwayai.com',
    healthPath: '/healthz',
    readyPath: '/readyz',
    configBasePath: '/v1/config',
    mcpPath: '/v1/mcp',
    openapiPath: '/v1/openapi.json',
    agentCardPath: '/.well-known/agent-card.json',
    llmsTxtPath: '/llms.txt',
  },
  auth: {
    mode: 'oidc_jwt_v1',
    actorKinds: ['person'],
    allowedRoles: ['owner', 'admin', 'member', 'viewer'],
    roleMap: { owner: 'operator', admin: 'operator', member: 'read_only', viewer: 'read_only' },
  },
  config: { schema: 'archway.flows.config.v1', supportsPlanHash: true, supportsDryRun: true },
  deepLinks: { flows: '/flows', runs: '/runs', extensions: '/extensions' },
  pairedApps: [
    'connections',
    'commerce',
    'subscriptions',
    'reviews',
    'campaigns',
    'convert',
    'helpdesk',
    'crm',
    'action-ledger',
  ],
} as const;
