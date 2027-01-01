#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCommerceMcpConfigFromEnv } from './config.js';
import { createCommerceMcpServer } from './server.js';
import type { CommerceMcpConfig } from './types.js';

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

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const started = await startCommerceMcpServer();
  const shutdown = (): void => {
    void started.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
