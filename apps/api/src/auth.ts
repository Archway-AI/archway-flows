import { createHash, timingSafeEqual } from 'node:crypto';
import { verifyConsoleToken, type ConsoleAuthConfig, type ConsoleAuthOptions, type ConsoleAuthSuccess } from '@archwayai/flows-extensions';

export interface AuthIdentity { readonly orgId: string; readonly actorId: string; readonly orgRole?: string; readonly storeId?: string; readonly storeRole?: string; readonly scopes?: readonly string[]; readonly consoleAuth?: ConsoleAuthSuccess }
export interface AuthFailure { readonly ok: false; readonly status: 401 | 403 | 503; readonly error: string }
export type AuthResolution = AuthIdentity | AuthFailure | null;
export type AuthResolver = (token: string) => AuthResolution | Promise<AuthResolution>;

export function createConsoleJwtAuthResolver(config: ConsoleAuthConfig, options?: ConsoleAuthOptions): AuthResolver {
  return async token => {
    const result = await verifyConsoleToken(token, config, options);
    if (!result.ok) return { ok: false, status: result.status, error: result.error };
    return { orgId: result.orgId, actorId: result.subject, orgRole: result.orgRole, storeId: result.storeId, storeRole: result.storeRole, scopes: result.scopes, consoleAuth: result };
  };
}

function digest(value: string): Buffer { return createHash('sha256').update(value).digest(); }

export function constantTimeEqual(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

export function createStaticTokenAuthResolver(tokens: Readonly<Record<string, AuthIdentity>>): AuthResolver {
  const entries = Object.entries(tokens).map(([token, identity]) => ({ hash: digest(token), identity: { ...identity, orgRole: identity.orgRole ?? 'admin', scopes: identity.scopes ?? ['flows:read', 'flows:write'] } }));
  return (token) => {
    if (!token) return null;
    const hash = digest(token);
    let identity: AuthIdentity | null = null;
    for (const entry of entries) if (timingSafeEqual(hash, entry.hash)) identity = entry.identity;
    return identity;
  };
}

export function bearer(header: string | undefined): string | null {
  const match = /^Bearer\s+([^\s]+)$/i.exec(header ?? '');
  return match?.[1] ?? null;
}
