import { NextRequest } from 'next/server';
import { buildConsoleSignOutResponse, readConsoleSignInEnvConfig } from '../../../../lib/console-session';
import { checkSameOriginRequest } from '../../../../lib/request-guard';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: NextRequest): Promise<Response> {
  let config;
  try {
    config = readConsoleSignInEnvConfig();
  } catch {
    return Response.json({ ok: false, error: 'console_auth_misconfigured' }, { status: 500 });
  }
  const expectedOrigin = config ? new URL(config.redirectUri).origin : undefined;
  const originFailure = checkSameOriginRequest(request.headers, {
    requireSameOriginHeader: true,
    expectedOrigin,
  });
  if (originFailure) return originFailure;
  return buildConsoleSignOutResponse(request, config);
}
