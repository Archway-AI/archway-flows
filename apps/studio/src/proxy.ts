import type { NextRequest } from 'next/server';
import { consolePageGate, readConsoleSessionDetailed, readConsoleSignInEnvConfig } from './lib/console-session';

// Public chat, forms, and playground never read a Console session. API routes verify their own callers.
export const config = {
  matcher: [{ source: '/((?!api/|_next/|forms/|chat/|playground(?:/|$)|favicon.ico).*)', has: [{ type: 'query', key: 'org_id' }] }],
};

export async function proxy(request: NextRequest) {
  const cfg = readConsoleSignInEnvConfig();
  if (!cfg) return;
  const page = new URL(cfg.redirectUri);
  page.pathname = request.nextUrl.pathname;
  page.search = request.nextUrl.search;
  const result = await readConsoleSessionDetailed(request, cfg);
  if (result.status === 'unavailable') {
    return new Response('Console could not verify your session. Try again in a moment.', {
      status: 503,
      headers: { 'Cache-Control': 'no-store' },
    });
  }
  return consolePageGate(page, result.status === 'authenticated' ? result.session.auth.orgId : undefined);
}
