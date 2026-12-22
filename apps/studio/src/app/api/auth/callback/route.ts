import { NextRequest } from 'next/server';
import { completeConsoleSignInCallback, readConsoleSignInEnvConfig } from '../../../../lib/console-session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: NextRequest): Promise<Response> {
  let config;
  try {
    config = readConsoleSignInEnvConfig();
  } catch {
    return Response.json({ ok: false, error: 'console_auth_misconfigured' }, { status: 500 });
  }
  if (!config) {
    return Response.json({ ok: false, error: 'console_auth_not_configured' }, { status: 404 });
  }
  return completeConsoleSignInCallback(request, config);
}
