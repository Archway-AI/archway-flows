import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

const [subscriptions, connect, ...extra] = process.argv.slice(2);
if (!subscriptions || !connect || extra.length) {
  console.error('Usage: node scripts/recovery-balance/run.mjs <archway-subscriptions> <mcp-server>');
  process.exit(2);
}
const root = import.meta.dirname;
const vitest = resolve(subscriptions, 'node_modules/vitest/vitest.mjs');
for (const file of [
  vitest,
  resolve(subscriptions, 'apps/api/src/mcp/flows.ts'),
  resolve(connect, 'lib/connect/federation/provider.ts'),
  resolve(root, '../../packages/config/dist/index.js'),
]) {
  if (!existsSync(file)) {
    console.error('Missing ' + file + '. See scripts/recovery-balance/README.md for prerequisites.');
    process.exit(2);
  }
}

// Exercise checked-out source. No package fetch, dotenv, inherited store settings or shared test cache.
const scratch = mkdtempSync(resolve(tmpdir(), 'flows-review-'));
try {
  const result = spawnSync(process.execPath, [vitest, 'run', '--config', 'vitest.config.mjs'], {
    cwd: root,
    stdio: 'inherit',
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'test',
      CI: '1',
      TZ: 'UTC',
      SUBSCRIPTIONS_SOURCE: realpathSync(subscriptions),
      CONNECT_SOURCE: realpathSync(connect),
      REVIEW_SCRATCH: scratch,
    },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
