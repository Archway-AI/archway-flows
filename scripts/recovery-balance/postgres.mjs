import { execFileSync } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

export function startPostgres(root) {
  const data = resolve(root, 'cluster');
  const password = resolve(root, 'pw');
  const port = randomInt(20000, 50000);
  const run = (name, args) => execFileSync(name, args, {
    env: { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC' },
    encoding: 'utf8',
  });
  if (!/^initdb .* 18\./.test(run('initdb', ['--version']))) {
    throw Error('Use PostgreSQL 18 initdb and pg_ctl on PATH.');
  }
  writeFileSync(password, randomBytes(24).toString('hex'), { mode: 0o600, flag: 'wx' });
  writeFileSync(resolve(root, 'port'), String(port), { flag: 'wx' });
  run('initdb', [
    '-D', data, '-U', 'postgres', '-E', 'UTF8', '--no-locale', '--no-sync',
    '--auth-host=scram-sha-256', '--auth-local=reject', '--pwfile=' + password,
  ]);
  const stop = () => run('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
  try {
    run('pg_ctl', ['-D', data, '-l', resolve(root, 'postgres.log'), '-w',
      '-o', "-c unix_socket_directories='' -c listen_addresses=127.0.0.1 -p " + port, 'start']);
  } catch (error) {
    if (existsSync(resolve(data, 'postmaster.pid'))) stop();
    throw error;
  }
  return stop;
}

export async function setupDatabase(root, subscriptions) {
  const { Pool } = createRequire(resolve(subscriptions, 'package.json'))('pg');
  const pool = new Pool({
    host: '127.0.0.1', port: Number(readFileSync(resolve(root, 'port'), 'utf8')),
    user: 'postgres', database: 'postgres', ssl: false, connectionTimeoutMillis: 5000,
    password: readFileSync(resolve(root, 'pw'), 'utf8'),
  });
  try {
    const version = await pool.query('SHOW server_version_num');
    if (Math.floor(Number(version.rows[0].server_version_num) / 10000) !== 18) {
      throw Error('Expected PostgreSQL 18.');
    }
    const cluster = await pool.query('SHOW data_directory');
    if (realpathSync(cluster.rows[0].data_directory) !== realpathSync(resolve(root, 'cluster'))) {
      throw Error('The connected cluster does not belong to this replay.');
    }
    const sql = resolve(subscriptions, 'migrations');
    const files = readdirSync(sql).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
    for (const file of files) await pool.query(readFileSync(resolve(sql, file), 'utf8'));
    await pool.query("SELECT subs.ensure_monthly_partitions('2026-12-01'::date, 2)");
    console.log('Applied', files.length, 'migrations on PostgreSQL 18.');
    return pool;
  } catch (error) {
    await pool.end();
    throw error;
  }
}
