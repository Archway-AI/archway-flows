import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

const [subscriptions, connect, flag, ...extra] = process.argv.slice(2);
if (!subscriptions || !connect || (flag !== undefined && !['--postgres', '--reports', '--reports-postgres', '--consolidation', '--consolidation-postgres'].includes(flag)) || extra.length) {
  console.error('Usage: node scripts/recovery-balance/run.mjs <archway-subscriptions> <mcp-server> [--postgres|--reports|--reports-postgres|--consolidation|--consolidation-postgres]');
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
let stop;
// Keep signal handling in the parent until the synchronous child returns and cleanup runs.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.once(signal, () => { process.exitCode = 1; });
}
try {
  if (flag?.endsWith('-postgres')) {
    const { startPostgres } = await import('./postgres.mjs');
    stop = startPostgres(scratch);
  }
  const result = spawnSync(process.execPath, [vitest, 'run', '--config', 'vitest.config.mjs'], {
    cwd: root,
    stdio: 'inherit',
    timeout: 180000,
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'test',
      CI: '1',
      TZ: 'UTC',
      SUBSCRIPTIONS_SOURCE: realpathSync(subscriptions),
      CONNECT_SOURCE: realpathSync(connect),
      REVIEW_SUITE: flag?.startsWith('--consolidation') ? 'consolidation' : flag?.startsWith('--reports') ? 'reports' : 'balance',
      REVIEW_SCRATCH: resolve(scratch, 'cache'),
      ...(stop ? { REVIEW_PG: scratch } : {}),
    },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  if (stop) stop();
  rmSync(scratch, { recursive: true, force: true });
}
