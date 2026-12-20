import { createHash, timingSafeEqual } from 'node:crypto';

export interface AuthIdentity { readonly orgId: string; readonly actorId: string }
export type AuthResolver = (token: string) => AuthIdentity | null | Promise<AuthIdentity | null>;

function digest(value: string): Buffer { return createHash('sha256').update(value).digest(); }

export function constantTimeEqual(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

export function createStaticTokenAuthResolver(tokens: Readonly<Record<string, AuthIdentity>>): AuthResolver {
  const entries = Object.entries(tokens).map(([token, identity]) => ({ hash: digest(token), identity }));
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
