#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCommerceMcpConfigFromEnv } from './config.js';
import { createCommerceMcpServer } from './server.js';
import type { CommerceMcpConfig } from './types.js';

const USAGE = [
  'Usage:',
  '  archway-commerce-mcp [--help]',
  '',
  'Starts the Archway Flows Commerce MCP sidecar server (88 executable tools across 25 providers).',
  '',
  'Required environment:',
  '  COMMERCE_MCP_TOKEN             Bearer token required on /api/mcp and /api/credentials/resolve',
  '',
  'Common environment variables:',
  '  HOST                           Bind address (default: 0.0.0.0)',
  '  PORT                           Listen port (default: 4105; set 0 for an ephemeral port)',
  '  COMMERCE_MCP_MODE              "demo" (simulated fixtures) or "live" (configured providers)',
  '  COMMERCE_MCP_CREDENTIALS_FILE  Path to AES-256-GCM vault sealed by archway-commerce-mcp-seal',
  '  COMMERCE_MCP_MASTER_KEY        Master key used to unseal COMMERCE_MCP_CREDENTIALS_FILE',
  '',
  'Endpoints:',
  '  GET  /healthz                  Liveness and available tool count',
  '  POST /api/mcp                  Streamable HTTP MCP endpoint (Bearer auth)',
  '  POST /api/credentials/resolve  Scoped credential broker (Bearer auth)',
].join('\n');

function isDirectExecution(argv1: string | undefined, moduleUrl: string): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(path.resolve(argv1)) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

export interface StartedCommerceMcpServer {
  readonly url: string;
  readonly port: number;
  readonly close: () => Promise<void>;
}

export async function startCommerceMcpServer(
  config: CommerceMcpConfig = loadCommerceMcpConfigFromEnv(),
): Promise<StartedCommerceMcpServer> {
  const { server, registry } = createCommerceMcpServer(config);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : config.port;
  const displayHost = config.host === '0.0.0.0' ? '127.0.0.1' : config.host;
  const url = `http://${displayHost}:${actualPort}`;
  process.stderr.write(`${JSON.stringify({
    level: 'info',
    service: 'archway-commerce-mcp',
    listen: `${config.host}:${actualPort}`,
    mode: registry.mode,
    demoMode: registry.mode === 'demo',
    configuredProviders: [...registry.configuredProviders],
    unconfiguredProviders: [...registry.unconfiguredProviders],
    availableToolCount: registry.availableToolCount,
    catalogToolCount: registry.catalogToolCount,
    toolCount: registry.availableToolCount,
  })}\n`);

  const close = () => new Promise<void>((resolve, reject) => {
    server.close(err => (err ? reject(err) : resolve()));
  });
  return { url, port: actualPort, close };
}

if (isDirectExecution(process.argv[1], import.meta.url)) {
  const cliArgs = process.argv.slice(2).filter(arg => arg !== '--');
  if (cliArgs.includes('-h') || cliArgs.includes('--help')) {
    process.stdout.write(`${USAGE}\n`);
    process.exit(0);
  }
  if (cliArgs.length > 0) {
    process.stderr.write(`Unknown argument "${cliArgs[0]}"\n\n${USAGE}\n`);
    process.exit(2);
  }
  const started = await startCommerceMcpServer();
  const shutdown = (): void => {
    void started.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
