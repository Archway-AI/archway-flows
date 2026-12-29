import { createHash } from 'node:crypto';
import { cache } from 'react';
import { cookies } from 'next/headers';
import type { FrameConsole } from '@archwayai/ui/frame';
import {
  fetchConsoleFrameData,
  getConsoleSessionCookieName,
  readConsoleSessionFromCookieValueDetailed,
  readConsoleSignInEnvConfig,
} from './console-session';

export interface ServerFrameContext {
  readonly consoleConfigured: boolean;
  readonly consoleState: FrameConsole | 'unavailable' | 'none';
  readonly appName: string;
  readonly signedIn: boolean;
  readonly authUnavailable?: boolean;
  readonly accountEmail?: string;
  readonly accountName?: string;
  readonly organizationName?: string;
  readonly orgRole?: string;
  readonly replayScope?: string;
  readonly storeId?: string;
  readonly consoleUrl?: string;
}

export const readServerFrameContext = cache(async (): Promise<ServerFrameContext> => {
  let config;
  try {
    config = readConsoleSignInEnvConfig();
  } catch {
    return {
      consoleConfigured: true,
      consoleState: 'unavailable',
      appName: 'Automations',
      signedIn: false,
      authUnavailable: true,
    };
  }

  if (!config) {
    return {
      consoleConfigured: false,
      organizationName: process.env.ARCHWAY_FLOWS_ORGANIZATION_NAME?.trim() || undefined,
      ...(process.env.ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY === '1' && process.env.ARCHWAY_FLOWS_API_URL
        ? { replayScope: createHash('sha256').update('single-tenant:' + process.env.ARCHWAY_FLOWS_API_URL).digest('hex') }
        : {}),
      consoleState: 'none',
      appName: 'Automations',
      signedIn: false,
    };
  }

  const cookieStore = await cookies();
  const rawSession = cookieStore.get(getConsoleSessionCookieName(config))?.value;
  const sessionRes = await readConsoleSessionFromCookieValueDetailed(rawSession, config);
  if (sessionRes.status === 'unavailable') {
    return {
      consoleConfigured: true,
      consoleState: 'unavailable',
      appName: 'Automations',
      signedIn: false,
      authUnavailable: true,
      consoleUrl: config.consoleUrl,
    };
  }
  if (sessionRes.status !== 'authenticated') {
    return {
      consoleConfigured: true,
      consoleState: 'none',
      appName: 'Automations',
      signedIn: false,
      consoleUrl: config.consoleUrl,
    };
  }

  const { session } = sessionRes;
  const frame = await fetchConsoleFrameData(config, session.accessToken, {
    expectedOrgId: session.auth.orgId,
  });
  const flowsApp = frame?.apps.find(app => app.slug === 'flows');
  const appName = flowsApp?.name ?? 'Automations';

  return {
    consoleConfigured: true,
    consoleState: frame ?? 'unavailable',
    appName,
    signedIn: true,
    accountEmail: session.auth.email,
    accountName: session.auth.name ?? 'Your account',
    orgRole: session.auth.orgRole,
    replayScope: createHash('sha256').update(JSON.stringify([
      config.consoleUrl, config.clientId, session.auth.orgId, session.auth.subject, session.auth.storeId,
    ])).digest('hex'),
    storeId: session.auth.storeId,
    consoleUrl: config.consoleUrl,
  };
});
