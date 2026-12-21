'use client';

import { createApiDataSource, FlowsApiClient } from './api-client';
import { standaloneDataSource } from './standalone-catalog';
import type { StudioDataSource } from './types';

let cachedApiSource: StudioDataSource | null = null;

export function getStudioDataSource(apiEnabled: boolean): StudioDataSource {
  if (!apiEnabled) return standaloneDataSource;
  if (!cachedApiSource) {
    cachedApiSource = createApiDataSource(new FlowsApiClient({ baseUrl: '/api/flows' }));
  }
  return cachedApiSource;
}
