export {
  FlowsStudioWorkspace,
  type FlowsStudioWorkspaceProps,
  type StudioMode,
  type StudioQueryState,
  type StudioTab,
} from './components/FlowsStudioWorkspace';
export {
  FlowsApiClient,
  FlowsApiError,
  ReplayConflictError,
  buildActionLedgerUrl,
  buildConnectKeysUrl,
  createApiDataSource,
} from './lib/api-client';
export {
  STANDALONE_FLOWS,
  createStandaloneDataSource,
  standaloneDataSource,
} from './lib/standalone-catalog';
export * from './lib/types';
export * from './lib/graph';
export * from './lib/history';
export * from './lib/palette';
export * from './lib/validation';
export * from './lib/upstream-schema';
export * from './lib/wasm-preview';
export * from './lib/gitops';
export * from './lib/run-diff';
export * from './lib/run-replay';
export * from './lib/trigger-tester';
export * from './lib/import-flow';

export const CONSOLE_APP_MANIFEST = {
  schema: 'archway.console-app.v1',
  appSlug: 'flows',
  id: 'flows-studio',
  title: 'Flows Studio',
  path: '/flows',
  requiredScopes: ['flows:read'],
  writeScopes: ['flows:write'],
} as const;
