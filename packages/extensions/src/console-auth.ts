import { createPublicKey, verify, type JsonWebKey, type KeyObject } from 'node:crypto';
import { canonicalizeJson } from '@archwayai/flows-config';
import { isObject } from './json-schema.js';

export interface ConsoleJwks { keys: JsonWebKey[] }
export interface ConsoleAuthConfig { issuerUrl: string; resourceUri: string; jwks?: ConsoleJwks; jwksUri?: string; clockSkewSeconds?: number; requiredScopes?: readonly string[]; jwksCacheTtlSeconds?: number; jwksCooldownSeconds?: number }
export type ConsoleAuthResult = { ok: true; actorKind: 'person'; expiresAtMs: number; subject: string; orgId: string; orgRole: string; storeId?: string; storeRole?: string; scopes: string[] } | { ok: false; status: 401 | 403; error: string; reason: string };
const unauthorized = (reason: string): ConsoleAuthResult => ({ ok: false, status: 401, error: 'invalid_token', reason });
const forbidden = (reason: string): ConsoleAuthResult => ({ ok: false, status: 403, error: 'forbidden', reason });
interface CacheEntry { keys: JsonWebKey[]; fetchedAt: number; lastAttemptAt: number; pending?: Promise<JsonWebKey[]> }
const cache = new Map<string, CacheEntry>();
export interface ConsoleAuthOptions { now?: () => number; fetch?: typeof fetch; timeoutMs?: number }
export function clearConsoleJwksCache(): void { cache.clear(); }
export function extractBearerToken(header: string | null | undefined): string | null { const match = /^Bearer ([A-Za-z0-9._~-]+)$/i.exec(header ?? ''); return match?.[1] ?? null; }
function urlValid(value: unknown): value is string {
  if (typeof value !== 'string' || value.includes('?') || value.includes('#')) return false;
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && (url.href === value || (url.pathname === '/' && url.origin === value)); } catch { return false; }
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
  const response = await fetcher(uri, { redirect: 'error', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok || !response.body || Number(response.headers.get('content-length') ?? 0) > 262144) throw new Error('Invalid JWKS response');
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  try { for (;;) { const item = await reader.read(); if (item.done) break; size += item.value.length; if (size > 262144) { await reader.cancel(); throw new Error('JWKS too large'); } chunks.push(item.value); } } finally { reader.releaseLock(); }
  const bytes = Buffer.concat(chunks); const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!safeObject(parsed) || !Array.isArray(parsed.keys) || parsed.keys.length > 100 || !parsed.keys.every(isObject)) throw new Error('Invalid JWKS');
  return parsed.keys as JsonWebKey[];
}
async function getKeys(config: ConsoleAuthConfig, kid: string, now: number, options: ConsoleAuthOptions): Promise<JsonWebKey[]> {
  if (config.jwks) {
    if (!safeObject(config.jwks) || !Array.isArray(config.jwks.keys) || config.jwks.keys.length > 100 || !config.jwks.keys.every(isObject)) throw new Error('Invalid JWKS');
    return config.jwks.keys;
  }
  const uri = config.jwksUri!;
  const ttl = config.jwksCacheTtlSeconds ?? 300;
  const cooldown = config.jwksCooldownSeconds ?? 30;
  let entry = cache.get(uri);
  const valid = entry !== undefined && now - entry.fetchedAt < ttl;
  if (valid && entry!.keys.some(key => key.kid === kid)) return entry!.keys;
  if (entry?.pending) return entry.pending;
  if (entry && now - entry.lastAttemptAt < cooldown) {
    if (valid) return entry.keys;
    throw new Error('JWKS fetch cooldown');
  }
  if (!entry) { entry = { keys: [], fetchedAt: -Infinity, lastAttemptAt: -Infinity }; cache.set(uri, entry); }
  entry.lastAttemptAt = now;
  const current = entry;
  const pending = fetchKeys(uri, options.fetch ?? fetch, options.timeoutMs ?? 5000).then(keys => {
    current.keys = keys;
    current.fetchedAt = now;
    return keys;
  }).catch(error => {
    if (now - current.fetchedAt < ttl) return current.keys;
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
  const publicKey = createPublicKey({ key, format: 'jwk' });
  if (alg === 'RS256' && (publicKey.asymmetricKeyType !== 'rsa' || (publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048)) throw new Error('Weak RSA key');
  if (alg === 'ES256' && (publicKey.asymmetricKeyType !== 'ec' || publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1')) throw new Error('Invalid EC key');
  return publicKey;
}
export async function verifyConsoleToken(token: string, config: ConsoleAuthConfig, options: ConsoleAuthOptions = {}): Promise<ConsoleAuthResult> {
  try {
    const skew = config.clockSkewSeconds ?? 30;
    if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 2147483647) || !urlValid(config.issuerUrl) || !urlValid(config.resourceUri) || (config.jwks === undefined) === (config.jwksUri === undefined) || config.jwksUri !== undefined && !urlValid(config.jwksUri) || !Number.isInteger(skew) || skew < 0 || skew > 30 || !Number.isFinite(config.jwksCacheTtlSeconds ?? 300) || (config.jwksCacheTtlSeconds ?? 300) < 0 || !Number.isFinite(config.jwksCooldownSeconds ?? 30) || (config.jwksCooldownSeconds ?? 30) < 0) return unauthorized('invalid_config');
    if (typeof token !== 'string' || token.length > 8192) return unauthorized('malformed_token');
    const parts = token.split('.'); if (parts.length !== 3) return unauthorized('malformed_token');
    const header = decodeObject(parts[0]!); const payload = decodeObject(parts[1]!); const signature = decode(parts[2]!);
    if (!['RS256', 'ES256'].includes(String(header.alg)) || typeof header.kid !== 'string' || !header.kid || 'crit' in header || header.typ !== undefined && (typeof header.typ !== 'string' || !/^(?:(?:application\/)?at\+jwt|jwt)$/i.test(header.typ))) return unauthorized('invalid_header');
    const now = Math.floor((options.now ?? Date.now)() / 1000); if (!Number.isSafeInteger(now)) return unauthorized('invalid_config');
    const identifier = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(v);
    const timestamp = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
    if (payload.iss !== config.issuerUrl || !(payload.aud === config.resourceUri || Array.isArray(payload.aud) && payload.aud.every(x => typeof x === 'string') && payload.aud.includes(config.resourceUri)) || !identifier(payload.sub) || !identifier(payload.org_id) || typeof payload.org_role !== 'string' || !/^[a-z0-9_:-]{1,64}$/.test(payload.org_role) || !timestamp(payload.exp) || now >= payload.exp + skew || payload.iat !== undefined && (!timestamp(payload.iat) || payload.iat >= payload.exp || payload.iat > now + skew) || payload.nbf !== undefined && (!timestamp(payload.nbf) || payload.nbf >= payload.exp || payload.nbf > now + skew)) return unauthorized('invalid_claims');
    const keys = await getKeys(config, header.kid, now, options); const key = selectKey(keys, header.kid, header.alg as string);
    const valid = verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), header.alg === 'ES256' ? { key, dsaEncoding: 'ieee-p1363' } : key, signature);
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
    if ((config.requiredScopes ?? []).some(scope => !scopes.includes(scope))) return { ok: false, status: 403, error: 'insufficient_scope', reason: 'insufficient_scope' };
    return { ok: true, actorKind: 'person', expiresAtMs: payload.exp * 1000, subject: payload.sub, orgId: payload.org_id, orgRole: payload.org_role, storeId: hasStoreId ? payload.store_id as string : undefined, storeRole: hasStoreRole ? payload.store_role as string : undefined, scopes };
  } catch { return unauthorized('invalid_token'); }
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
    mcpPath: '/mcp',
  },
  auth: {
    mode: 'oidc_jwt_v1',
    actorKinds: ['person'],
    allowedRoles: ['owner', 'admin', 'member', 'viewer'],
    roleMap: { owner: 'operator', admin: 'operator', member: 'read_only', viewer: 'read_only' },
  },
  config: { schema: 'archway.flows.config.v1', supportsPlanHash: true, supportsDryRun: true },
  deepLinks: { flows: '/flows', runs: '/runs' },
  pairedApps: ['commerce', 'subscriptions', 'reviews', 'connections', 'connect'],
} as const;
