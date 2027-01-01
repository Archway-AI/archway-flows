import pg from 'pg';
import type { Pool, PoolClient, PoolConfig, QueryResultRow } from 'pg';
import {
  getConcurrentIndexNames,
  getConcurrentMigrations,
  getTransactionalMigrations,
  loadMigrationsManifest,
  readSqlAsset,
} from './migrations-manifest.js';

export {
  MIGRATIONS_MANIFEST_URL,
  getConcurrentIndexNames,
  getConcurrentMigrations,
  getTransactionalMigrations,
  loadMigrationsManifest,
  readSqlAsset,
  validateMigrationsManifest,
  type MigrationEntry,
  type MigrationPhase,
  type MigrationsManifest,
} from './migrations-manifest.js';

export const DEFAULT_POOL_CONNECTION_TIMEOUT_MS = 10_000;
export const DEFAULT_POOL_IDLE_TIMEOUT_MS = 30_000;
export const MIN_POSTGRES_SERVER_VERSION_NUM = 180000;

export interface PoolOptions extends Omit<PoolConfig, 'connectionString'> {
  readonly onError?: (error: Error, client: PoolClient) => void;
}

export function createPool(connectionString: string, opts: PoolOptions = {}): Pool {
  const { onError, ...poolOpts } = opts;
  const pool = new pg.Pool({
    max: 32,
    connectionTimeoutMillis: DEFAULT_POOL_CONNECTION_TIMEOUT_MS,
    idleTimeoutMillis: DEFAULT_POOL_IDLE_TIMEOUT_MS,
    ...poolOpts,
    connectionString,
  });
  pool.on('error', (error: Error, client: PoolClient) => {
    if (onError) {
      try {
        onError(error, client);
      } catch {
      }
      return;
    }
    process.stderr.write(
      `${JSON.stringify({
        level: 'error',
        component: 'flows_db_pool',
        message: 'Idle PostgreSQL client error',
        error: error instanceof Error ? error.message : String(error),
      })}\n`,
    );
  });
  return pool;
}

export async function assertPostgresVersionSupported(
  pool: Pool,
  minVersionNum = MIN_POSTGRES_SERVER_VERSION_NUM,
): Promise<{ readonly serverVersionNum: number; readonly serverVersion: string }> {
  const result = await pool.query<{ server_version_num: string; server_version: string }>(
    `SELECT current_setting('server_version_num') AS server_version_num, current_setting('server_version') AS server_version`,
  );
  const row = result.rows[0];
  const rawNum = typeof row?.server_version_num === 'string' ? row.server_version_num.trim() : '';
  const serverVersion = typeof row?.server_version === 'string' && row.server_version.trim() ? row.server_version.trim() : 'unknown';
  const serverVersionNum = /^\d+$/.test(rawNum) ? Number(rawNum) : Number.NaN;
  if (!Number.isSafeInteger(serverVersionNum) || serverVersionNum < minVersionNum) {
    const requiredMajor = Math.floor(minVersionNum / 10000);
    throw new Error(
      `Archway Flows requires PostgreSQL ${requiredMajor}+ (server_version_num >= ${minVersionNum}) for PostgreSQL 18 RETURNING OLD.* compatibility; connected server reported PostgreSQL ${serverVersion} (server_version_num=${rawNum || 'unknown'}). Upgrade PostgreSQL before starting flows-api.`,
    );
  }
  return { serverVersionNum, serverVersion };
}

declare const orgScopedBrand: unique symbol;
export type OrgScopedClient = PoolClient & { readonly [orgScopedBrand]: true };

export interface OrgTxOptions {
  readonly isolationLevel?: 'repeatable_read';
  readonly readOnly?: boolean;
}

export async function withOrgTx<T>(
  pool: Pool,
  orgId: string,
  fn: (client: OrgScopedClient) => Promise<T>,
  options: OrgTxOptions = {},
): Promise<T> {
  if (typeof orgId !== 'string' || orgId !== orgId.trim() || !/^[A-Za-z0-9_-]{1,128}$/.test(orgId)) {
    throw new Error('invalid orgId');
  }
  const client = await pool.connect();
  let rollbackError: Error | undefined;
  try {
    const modes = [options.isolationLevel === 'repeatable_read' ? 'ISOLATION LEVEL REPEATABLE READ' : '', options.readOnly === true ? 'READ ONLY' : '']
      .filter(mode => mode.length > 0)
      .join(' ');
    await client.query(modes ? `BEGIN ${modes}` : 'BEGIN');
    await client.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
    const result = await fn(client as OrgScopedClient);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (failure) { rollbackError = failure instanceof Error ? failure : new Error(String(failure)); }
    throw error;
  } finally {
    client.release(rollbackError);
  }
}

export async function applyControlPlaneSchema(adminPool: Pool, options: { appRole?: string; appPassword: string }): Promise<void> {
  const manifest = loadMigrationsManifest();
  const transactionalEntries = getTransactionalMigrations(manifest);
  const concurrentEntries = getConcurrentMigrations(manifest);
  const expectedConcurrentIndexes = getConcurrentIndexNames(manifest);
  const [transactionalSqls, concurrentSqls, setup] = await Promise.all([
    Promise.all(transactionalEntries.map((entry) => readSqlAsset(entry.file, manifest))),
    Promise.all(concurrentEntries.map((entry) => readSqlAsset(entry.file, manifest))),
    readSqlAsset(manifest.roleSetup, manifest),
  ]);
  const client = await adminPool.connect();
  let rollbackError: Error | undefined;
  let releaseError: Error | undefined;
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('${manifest.advisoryLocks.transactional}', 0))`);
    for (const sql of transactionalSqls) {
      await client.query(sql);
    }
    await client.query("SELECT set_config('flows.app_role', $1, true), set_config('flows.app_password', $2, true)", [options.appRole ?? 'flows_app', options.appPassword]);
    await client.query(setup);
    await client.query('COMMIT');
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (failure) { rollbackError = failure instanceof Error ? failure : new Error(String(failure)); }
    client.release(rollbackError);
    throw error;
  }
  // The name check below reads a statement from its first word, so comment lines go first.
  const indexStatements = concurrentSqls
    .flatMap((sql) => sql.replace(/^\s*--.*$/gm, '').split(';'))
    .map((stmt) => stmt.trim())
    .filter((stmt) => stmt.length > 0);
  const verifiedIndexes = new Set<string>();
  let locked = false;
  try {
    await client.query(`SELECT pg_advisory_lock(hashtextextended('${manifest.advisoryLocks.concurrent}', 0))`);
    locked = true;
    for (const stmt of indexStatements) {
      const match = /^CREATE\s+INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\s+([a-z_][a-z0-9_]*)\b/i.exec(stmt);
      const indexName = match?.[1];
      if (indexName) {
        const pre = await client.query<{ indisvalid: boolean; indisready: boolean }>(
          `SELECT i.indisvalid, i.indisready
           FROM pg_catalog.pg_class c
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid
           WHERE n.nspname = 'public' AND c.relname = $1`,
          [indexName],
        );
        if (pre.rows.length > 0 && pre.rows.some((r) => r.indisvalid === false || r.indisready === false)) {
          await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public."${indexName}"`);
        }
      }
      await client.query(stmt);
      if (indexName) {
        const post = await client.query<{ indisvalid: boolean; indisready: boolean }>(
          `SELECT i.indisvalid, i.indisready
           FROM pg_catalog.pg_class c
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid
           WHERE n.nspname = 'public' AND c.relname = $1`,
          [indexName],
        );
        if (post.rows.length !== 1 || (post.rows[0]?.indisvalid !== true || post.rows[0]?.indisready !== true)) {
          throw new Error(`Concurrent index ${indexName} missing, invalid, or not ready after creation`);
        }
        verifiedIndexes.add(indexName);
      }
    }
    for (const expectedIndex of expectedConcurrentIndexes) {
      if (!verifiedIndexes.has(expectedIndex)) {
        throw new Error(`Declared concurrent index ${expectedIndex} was not created by concurrent migrations`);
      }
    }
  } finally {
    if (locked) {
      try {
        await client.query(`SELECT pg_advisory_unlock(hashtextextended('${manifest.advisoryLocks.concurrent}', 0))`);
      } catch (failure) {
        releaseError = failure instanceof Error ? failure : new Error(String(failure));
      }
    }
    client.release(releaseError);
  }
}


export async function assertNonPrivilegedRuntimeRole(pool: Pool): Promise<void> {
  const result = await pool.query<{ safe: boolean }>(`SELECT NOT r.rolsuper AND NOT r.rolbypassrls AND c.oid IS NOT NULL
    AND NOT (c.relowner = r.oid OR pg_has_role(r.oid, c.relowner, 'MEMBER'))
    AND NOT has_table_privilege(current_user, 'public.fl_flow_versions', 'UPDATE, DELETE, TRUNCATE')
    AND NOT has_table_privilege(current_user, 'public.fl_config_revisions', 'UPDATE, DELETE, TRUNCATE')
    AND NOT has_table_privilege(current_user, 'public.fl_audit_log', 'UPDATE, DELETE, TRUNCATE')
    AND pg_catalog.to_regprocedure('public.fl_consume_run_quota(text, double precision, double precision, text, boolean, integer, integer, bigint, integer)') IS NOT NULL
    AND has_function_privilege(current_user, 'public.fl_consume_run_quota(text, double precision, double precision, text, boolean, integer, integer, bigint, integer)', 'EXECUTE')
    AND pg_catalog.to_regprocedure('public.fl_record_step_usage(text, double precision, integer)') IS NOT NULL
    AND has_function_privilege(current_user, 'public.fl_record_step_usage(text, double precision, integer)', 'EXECUTE')
    AND pg_catalog.to_regprocedure('public.archway_org_id()') IS NOT NULL
    AND has_function_privilege(current_user, 'public.archway_org_id()', 'EXECUTE') AS safe
    FROM pg_catalog.pg_roles r LEFT JOIN pg_catalog.pg_class c ON c.oid = pg_catalog.to_regclass('public.fl_flows')
    WHERE r.rolname = current_user`);
  if (result.rows[0]?.safe !== true) throw new Error('Runtime role must not be privileged, must not own or inherit ownership of public.fl_flows, and requires 0004 quota RPC and 0012 archway_org_id() migrations');
}

export async function assertEncKvWebhookSecretRefSupported(pool: Pool): Promise<void> {
  const result = await pool.query<{ supported: boolean }>(`SELECT COALESCE(bool_or(pg_catalog.pg_get_constraintdef(oid) LIKE '%enc_kv:whs_%'), false) AS supported
    FROM pg_catalog.pg_constraint
    WHERE conrelid = pg_catalog.to_regclass('public.fl_trigger_subscriptions')
      AND conname = 'fl_trigger_subscriptions_webhook_secret_ref_check'`);
  if (result.rows[0]?.supported !== true) throw new Error('fl_trigger_subscriptions.webhook_secret_ref does not allow enc_kv: references; apply sql/0009_enc_kv_webhook_secret_ref.sql before enabling ARCHWAY_FLOWS_CALLBACK_ENCRYPTION_KEYS');
}

export interface SubscriptionLookup {
  org_id: string;
  flow_id: string;
  subscription_id: string;
}
export async function lookupSubscriptionByTokenHash(pool: Pool, tokenHash: string): Promise<SubscriptionLookup | null> {
  const result = await pool.query<SubscriptionLookup>('SELECT * FROM public.fl_lookup_subscription_by_token_hash($1)', [tokenHash]);
  return result.rows[0] ?? null;
}

export interface FlowRow { id: string; org_id: string; store_id: string | null; slug: string; title: string; description: string | null; status: string; active_version_id: string | null; error_flow_id: string | null; created_at: Date; updated_at: Date }
export interface FlowVersionRow { id: string; org_id: string; flow_id: string; version_num: number; definition_json: unknown; content_sha256: string; schema_pins_json: unknown; published_by: string; published_at: Date }
export interface TriggerSubscriptionRow { id: string; org_id: string; flow_id: string; flow_version_id: string; trigger_kind: string; event_name: string | null; filter_ast: unknown; webhook_secret_ref: string | null; subscription_token_hash: string | null; schedule_id: string | null; enabled: boolean; created_at: Date; updated_at: Date }
export interface RunRow { id: string; org_id: string; flow_id: string; flow_version_id: string; workflow_id: string; run_id: string; status: string; trigger_event_id: string | null; trigger_payload_json: unknown; person_key: string | null; cancel_on_withdrawal: boolean; is_error_handler: boolean; is_embedded_child: boolean; started_at: Date; finished_at: Date | null; error_summary: string | null }
export interface RunStepRow { id: string; org_id: string; run_record_id: string; node_id: string; attempt: number; status: string; input_sha256: string | null; output_sha256: string | null; output_blob_ref: string | null; output_json: unknown; ledger_action_id: string | null; ledger_receipt_id: string | null; duration_ms: number | null; error_summary: string | null; started_at: Date | null; finished_at: Date | null }
export interface StateKvRow { org_id: string; namespace: string; key: string; value_json: unknown; updated_at: Date; expires_at: Date | null }
export interface DedupeKeyRow { org_id: string; scope: string; dedupe_key: string; metadata_json: unknown; created_at: Date; expires_at: Date | null }
export interface PinnedDataRow { org_id: string; flow_id: string; node_id: string; payload_json: unknown; updated_by: string; updated_at: Date }
export interface ConfigRevisionRow { id: string; org_id: string; revision: string; plan_hash: string; content_sha256: string; snapshot_json: unknown; applied_by: string; applied_at: Date }
export interface OrgQuotaRow { org_id: string; max_runs_per_day: number; max_runs_per_month: number; max_steps_per_month: number; max_concurrent_runs: number; updated_by: string; updated_at: Date }
export interface UsageMeterRow { org_id: string; period_kind: 'day' | 'month'; period_key: string; runs_started: number; steps_recorded: number; updated_at: Date }
export interface AuditLogRow { id: string; org_id: string; actor_id: string; actor_role: string; action: string; resource_type: string; resource_id: string; summary: string | null; metadata_json: unknown; created_at: Date }

function parseSafeInt(value: unknown): number {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new RangeError(`Unsafe integer value: ${value}`);
    return value;
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value)) {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || String(parsed) !== value) {
      throw new RangeError(`Integer value exceeds safe JavaScript range: ${value}`);
    }
    return parsed;
  }
  throw new RangeError(`Invalid integer value: ${String(value)}`);
}

class Repository<Row extends QueryResultRow> {
  constructor(protected readonly client: OrgScopedClient, private readonly table: string, private readonly columns: readonly (keyof Row & string)[]) {}

  async list(): Promise<Row[]> {
    return (await this.client.query<Row>(`SELECT * FROM public.${this.table}`)).rows;
  }

  async insert(values: Partial<Row>): Promise<Row> {
    const entries = Object.entries(values);
    if (entries.length === 0 || entries.some(([key]) => !this.columns.includes(key))) throw new Error('invalid repository columns');
    const names = entries.map(([key]) => `"${key}"`).join(', ');
    const placeholders = entries.map((_, index) => `$${index + 1}`).join(', ');
    const result = await this.client.query<Row>(`INSERT INTO public.${this.table} (${names}) VALUES (${placeholders}) RETURNING *`, entries.map(([, value]) => value));
    const row = result.rows[0];
    if (!row) throw new Error('insert returned no row');
    return row;
  }
}

export class FlowsRepository extends Repository<FlowRow> { constructor(client: OrgScopedClient) { super(client, 'fl_flows', ['id','org_id','store_id','slug','title','description','status','active_version_id','error_flow_id','created_at','updated_at']); } }
export class FlowVersionsRepository extends Repository<FlowVersionRow> { constructor(client: OrgScopedClient) { super(client, 'fl_flow_versions', ['id','org_id','flow_id','version_num','definition_json','content_sha256','schema_pins_json','published_by','published_at']); } }
export class TriggerSubscriptionsRepository extends Repository<TriggerSubscriptionRow> { constructor(client: OrgScopedClient) { super(client, 'fl_trigger_subscriptions', ['id','org_id','flow_id','flow_version_id','trigger_kind','event_name','filter_ast','webhook_secret_ref','subscription_token_hash','schedule_id','enabled','created_at','updated_at']); } }
export class RunsRepository extends Repository<RunRow> { constructor(client: OrgScopedClient) { super(client, 'fl_runs', ['id','org_id','flow_id','flow_version_id','workflow_id','run_id','status','trigger_event_id','trigger_payload_json','person_key','cancel_on_withdrawal','is_error_handler','is_embedded_child','started_at','finished_at','error_summary']); } }
export class RunStepsRepository extends Repository<RunStepRow> {
  constructor(client: OrgScopedClient) { super(client, 'fl_run_steps', ['id','org_id','run_record_id','node_id','attempt','status','input_sha256','output_sha256','output_blob_ref','output_json','ledger_action_id','ledger_receipt_id','duration_ms','error_summary','started_at','finished_at']); }
  private normalize(row: RunStepRow): RunStepRow {
    if (typeof row.duration_ms === 'string' && /^-?\d+$/.test(row.duration_ms)) {
      const parsed = Number(row.duration_ms);
      if (Number.isSafeInteger(parsed)) return { ...row, duration_ms: parsed };
    }
    return row;
  }
  override async list(): Promise<RunStepRow[]> { return (await super.list()).map(row => this.normalize(row)); }
  override async insert(values: Partial<RunStepRow>): Promise<RunStepRow> { return this.normalize(await super.insert(values)); }
}
export class StateKvRepository extends Repository<StateKvRow> { constructor(client: OrgScopedClient) { super(client, 'fl_state_kv', ['org_id','namespace','key','value_json','updated_at','expires_at']); } }
export class DedupeKeysRepository extends Repository<DedupeKeyRow> { constructor(client: OrgScopedClient) { super(client, 'fl_dedupe_keys', ['org_id','scope','dedupe_key','metadata_json','created_at','expires_at']); } }
export class PinnedDataRepository extends Repository<PinnedDataRow> { constructor(client: OrgScopedClient) { super(client, 'fl_pinned_data', ['org_id','flow_id','node_id','payload_json','updated_by','updated_at']); } }
export class ConfigRevisionsRepository extends Repository<ConfigRevisionRow> { constructor(client: OrgScopedClient) { super(client, 'fl_config_revisions', ['id','org_id','revision','plan_hash','content_sha256','snapshot_json','applied_by','applied_at']); } }
export class OrgQuotasRepository extends Repository<OrgQuotaRow> {
  constructor(client: OrgScopedClient) { super(client, 'fl_org_quotas', ['org_id','max_runs_per_day','max_runs_per_month','max_steps_per_month','max_concurrent_runs','updated_by','updated_at']); }
  private normalize(row: OrgQuotaRow): OrgQuotaRow { return { ...row, max_steps_per_month: parseSafeInt(row.max_steps_per_month) }; }
  override async list(): Promise<OrgQuotaRow[]> { return (await super.list()).map(row => this.normalize(row)); }
  override async insert(values: Partial<OrgQuotaRow>): Promise<OrgQuotaRow> { return this.normalize(await super.insert(values)); }
}
export class UsageMetersRepository extends Repository<UsageMeterRow> {
  constructor(client: OrgScopedClient) { super(client, 'fl_usage_meters', ['org_id','period_kind','period_key','runs_started','steps_recorded','updated_at']); }
  private normalize(row: UsageMeterRow): UsageMeterRow { return { ...row, runs_started: parseSafeInt(row.runs_started), steps_recorded: parseSafeInt(row.steps_recorded) }; }
  override async list(): Promise<UsageMeterRow[]> { return (await super.list()).map(row => this.normalize(row)); }
  override async insert(values: Partial<UsageMeterRow>): Promise<UsageMeterRow> { return this.normalize(await super.insert(values)); }
}
export class AuditLogRepository extends Repository<AuditLogRow> { constructor(client: OrgScopedClient) { super(client, 'fl_audit_log', ['id','org_id','actor_id','actor_role','action','resource_type','resource_id','summary','metadata_json','created_at']); } }
