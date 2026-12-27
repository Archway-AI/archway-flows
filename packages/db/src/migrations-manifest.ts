import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

export type MigrationPhase = 'transactional' | 'concurrent';

export interface MigrationEntry {
  readonly id: string;
  readonly file: string;
  readonly phase: MigrationPhase;
  readonly indexes?: readonly string[];
}

export interface MigrationsManifest {
  readonly schemaVersion: 1;
  readonly advisoryLocks: {
    readonly transactional: string;
    readonly concurrent: string;
  };
  readonly roleSetup: string;
  readonly backupRoleSetup: string;
  readonly migrations: readonly MigrationEntry[];
}

export const MIGRATIONS_MANIFEST_URL = new URL('../../../sql/migrations.json', import.meta.url);

const ID_RE = /^\d{4}$/;
const MIGRATION_FILE_RE = /^\d{4}_[a-z0-9_]+\.sql$/;
const ROLE_FILE_RE = /^[a-z0-9_-]+\.sql$/;
const LOCK_KEY_RE = /^[a-z0-9:_-]{3,128}$/;
const IDENT_RE = /^[a-z_][a-z0-9_]*$/;

export function validateMigrationsManifest(raw: unknown): MigrationsManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid sql/migrations.json: root must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    throw new Error(`Invalid sql/migrations.json: unsupported schemaVersion ${String(obj.schemaVersion)}`);
  }
  const locks = obj.advisoryLocks as Record<string, unknown> | undefined;
  if (
    !locks ||
    typeof locks !== 'object' ||
    typeof locks.transactional !== 'string' ||
    !LOCK_KEY_RE.test(locks.transactional) ||
    typeof locks.concurrent !== 'string' ||
    !LOCK_KEY_RE.test(locks.concurrent) ||
    locks.transactional === locks.concurrent
  ) {
    throw new Error('Invalid sql/migrations.json: advisoryLocks.transactional and advisoryLocks.concurrent must be distinct valid lock keys');
  }
  if (typeof obj.roleSetup !== 'string' || !ROLE_FILE_RE.test(obj.roleSetup)) {
    throw new Error('Invalid sql/migrations.json: roleSetup must be a valid SQL filename');
  }
  if (typeof obj.backupRoleSetup !== 'string' || !ROLE_FILE_RE.test(obj.backupRoleSetup)) {
    throw new Error('Invalid sql/migrations.json: backupRoleSetup must be a valid SQL filename');
  }
  if (!Array.isArray(obj.migrations) || obj.migrations.length === 0) {
    throw new Error('Invalid sql/migrations.json: migrations must be a non-empty array');
  }

  const seenIds = new Set<string>();
  const seenFiles = new Set<string>();
  const seenIndexes = new Set<string>();
  let seenConcurrent = false;
  const migrations: MigrationEntry[] = [];

  for (const item of obj.migrations) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Invalid sql/migrations.json: every migration entry must be an object');
    }
    const entry = item as Record<string, unknown>;
    if (typeof entry.id !== 'string' || !ID_RE.test(entry.id)) {
      throw new Error(`Invalid sql/migrations.json: invalid migration id ${String(entry.id)}`);
    }
    if (seenIds.has(entry.id)) {
      throw new Error(`Invalid sql/migrations.json: duplicate migration id ${entry.id}`);
    }
    seenIds.add(entry.id);

    if (typeof entry.file !== 'string' || !MIGRATION_FILE_RE.test(entry.file) || !entry.file.startsWith(`${entry.id}_`)) {
      throw new Error(`Invalid sql/migrations.json: invalid migration file ${String(entry.file)} for id ${entry.id}`);
    }
    if (seenFiles.has(entry.file)) {
      throw new Error(`Invalid sql/migrations.json: duplicate migration file ${entry.file}`);
    }
    seenFiles.add(entry.file);

    if (entry.phase !== 'transactional' && entry.phase !== 'concurrent') {
      throw new Error(`Invalid sql/migrations.json: invalid phase ${String(entry.phase)} for ${entry.file}`);
    }
    if (entry.phase === 'transactional') {
      if (seenConcurrent) {
        throw new Error(`Invalid sql/migrations.json: transactional migration ${entry.file} cannot appear after concurrent migrations`);
      }
      if (entry.indexes !== undefined) {
        throw new Error(`Invalid sql/migrations.json: transactional migration ${entry.file} must not declare concurrent indexes`);
      }
      migrations.push({ id: entry.id, file: entry.file, phase: 'transactional' });
    } else {
      seenConcurrent = true;
      if (!Array.isArray(entry.indexes) || entry.indexes.length === 0) {
        throw new Error(`Invalid sql/migrations.json: concurrent migration ${entry.file} must declare a non-empty indexes array`);
      }
      const indexes: string[] = [];
      for (const idx of entry.indexes) {
        if (typeof idx !== 'string' || !IDENT_RE.test(idx)) {
          throw new Error(`Invalid sql/migrations.json: invalid index name ${String(idx)} in ${entry.file}`);
        }
        if (seenIndexes.has(idx)) {
          throw new Error(`Invalid sql/migrations.json: duplicate concurrent index ${idx}`);
        }
        seenIndexes.add(idx);
        indexes.push(idx);
      }
      migrations.push({ id: entry.id, file: entry.file, phase: 'concurrent', indexes });
    }
  }

  return {
    schemaVersion: 1,
    advisoryLocks: {
      transactional: locks.transactional,
      concurrent: locks.concurrent,
    },
    roleSetup: obj.roleSetup,
    backupRoleSetup: obj.backupRoleSetup,
    migrations,
  };
}

let cachedManifest: MigrationsManifest | undefined;

export function loadMigrationsManifest(): MigrationsManifest {
  if (!cachedManifest) {
    const raw = JSON.parse(readFileSync(MIGRATIONS_MANIFEST_URL, 'utf8')) as unknown;
    cachedManifest = validateMigrationsManifest(raw);
  }
  return cachedManifest;
}

export function getTransactionalMigrations(manifest: MigrationsManifest = loadMigrationsManifest()): readonly MigrationEntry[] {
  return manifest.migrations.filter((entry) => entry.phase === 'transactional');
}

export function getConcurrentMigrations(manifest: MigrationsManifest = loadMigrationsManifest()): readonly MigrationEntry[] {
  return manifest.migrations.filter((entry) => entry.phase === 'concurrent');
}

export function getConcurrentIndexNames(manifest: MigrationsManifest = loadMigrationsManifest()): readonly string[] {
  return getConcurrentMigrations(manifest).flatMap((entry) => entry.indexes ?? []);
}

const SQL_ASSET_URLS: Readonly<Record<string, URL>> = {
  '0001_init.sql': new URL('../../../sql/0001_init.sql', import.meta.url),
  '0002_phase1_runtime.sql': new URL('../../../sql/0002_phase1_runtime.sql', import.meta.url),
  '0003_phase4_quotas_audit.sql': new URL('../../../sql/0003_phase4_quotas_audit.sql', import.meta.url),
  '0004_perf_quota_rpcs.sql': new URL('../../../sql/0004_perf_quota_rpcs.sql', import.meta.url),
  '0005_agent_ops_quota_reap_ids.sql': new URL('../../../sql/0005_agent_ops_quota_reap_ids.sql', import.meta.url),
  '0006_agent_callback_indexes.sql': new URL('../../../sql/0006_agent_callback_indexes.sql', import.meta.url),
  '0007_replay_audit_index.sql': new URL('../../../sql/0007_replay_audit_index.sql', import.meta.url),
  '0008_run_list_indexes.sql': new URL('../../../sql/0008_run_list_indexes.sql', import.meta.url),
  '0009_enc_kv_webhook_secret_ref.sql': new URL('../../../sql/0009_enc_kv_webhook_secret_ref.sql', import.meta.url),
  '0010_harden_definer_search_path_and_temp.sql': new URL('../../../sql/0010_harden_definer_search_path_and_temp.sql', import.meta.url),
  '0011_table_comments.sql': new URL('../../../sql/0011_table_comments.sql', import.meta.url),
  '0012_rls_org_helper.sql': new URL('../../../sql/0012_rls_org_helper.sql', import.meta.url),
  'setup-app-role.sql': new URL('../../../sql/setup-app-role.sql', import.meta.url),
  'setup-backup-role.sql': new URL('../../../sql/setup-backup-role.sql', import.meta.url),
};

export async function readSqlAsset(fileName: string, manifest: MigrationsManifest = loadMigrationsManifest()): Promise<string> {
  const allowed = new Set<string>([
    manifest.roleSetup,
    manifest.backupRoleSetup,
    ...manifest.migrations.map((entry) => entry.file),
  ]);
  if (!allowed.has(fileName)) {
    throw new Error(`SQL asset ${fileName} is not declared in sql/migrations.json`);
  }
  const assetUrl = SQL_ASSET_URLS[fileName];
  if (!assetUrl) {
    throw new Error(`SQL asset ${fileName} is missing from SQL_ASSET_URLS in packages/db/src/migrations-manifest.ts`);
  }
  return readFile(assetUrl, 'utf8');
}
