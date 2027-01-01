'use client';

import { createApiDataSource, FlowsApiClient } from './api-client';
import type { ServerFrameContext } from './server-frame';
import { createStandaloneDataSource, standaloneDataSource } from './standalone-catalog';
import type { StudioDataSource } from './types';
import { createWave5bClient } from './wave5b-api';
import { createWave5cClient } from './wave5c-api';

export function getStudioDataSource(apiEnabled: boolean, fetcher?: typeof fetch): StudioDataSource {
  if (!apiEnabled) return standaloneDataSource;
  return createApiDataSource(new FlowsApiClient({ baseUrl: '/api/flows', fetch: fetcher }));
}

export function createStudioSession(
  apiEnabled: boolean,
  { orgId, replayScope }: Pick<ServerFrameContext, 'orgId' | 'replayScope'>,
  onContextChanged: (changed: boolean) => void,
) {
  let activeConflict: symbol | undefined;
  const scopedFetch: typeof fetch | undefined = orgId && replayScope ? async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('X-Archway-Expected-Org-Id', orgId);
    headers.set('X-Archway-Expected-Scope', replayScope);
    const conflictAtStart = activeConflict;
    const response = await globalThis.fetch(input, { ...init, headers });
    if (response.status === 409) {
      const conflict = await response.clone().json().catch(() => null);
      if (conflict?.error === 'org_context_changed') {
        activeConflict = Symbol();
        onContextChanged(true);
      }
    } else if (response.ok && activeConflict && conflictAtStart === activeConflict) {
      // An older response cannot confirm a return after a later switch.
      activeConflict = undefined;
      onContextChanged(false);
    }
    return response;
  } : undefined;
  return {
    apiEnabled,
    dataSource: !apiEnabled && orgId ? createStandaloneDataSource() : getStudioDataSource(apiEnabled, scopedFetch),
    bindings: createWave5bClient({ fetch: scopedFetch }),
    operations: createWave5cClient({ fetch: scopedFetch }),
  };
}
