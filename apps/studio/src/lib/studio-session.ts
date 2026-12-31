'use client';

import { createContext, useContext, useMemo } from 'react';
import { getStudioDataSource, type createStudioSession } from './studio-data-source';
import { getDefaultWave5cClient } from './wave5c-api';

export const StudioSessionContext = createContext<ReturnType<typeof createStudioSession> | null>(null);

export function useStudioDataSource(apiEnabled: boolean) {
  const session = useContext(StudioSessionContext);
  return useMemo(() => session?.dataSource ?? getStudioDataSource(apiEnabled), [session, apiEnabled]);
}

export function useStudioOperations() {
  return useContext(StudioSessionContext)?.operations ?? getDefaultWave5cClient();
}

export function useStudioApiEnabled(fallback = false): boolean {
  const session = useContext(StudioSessionContext);
  return session ? session.apiEnabled : fallback;
}
